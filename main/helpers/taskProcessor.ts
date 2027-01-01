import { ipcMain } from '../automation/handlers';
import fse from 'fs-extra';
import { backgroundEvent } from '../automation/events';
import { BrowserWindow, Notification } from 'electron';
import { processFile } from './fileProcessor';
import { getPath } from './whisper';
import { logMessage, store } from './storeManager';
import path from 'path';
import { randomUUID } from 'crypto';
import { isAppleSilicon } from './utils';
import { IFiles } from '../../types';
import { isTaskSubtitleInput } from '../../types/taskStages';
import type {
  TaskSubmission,
  TaskSubmissionResult,
} from '../../types/taskSubmission';
import { persistTaskSubmission } from './taskSubmission';
import {
  acceptTaskRun,
  taskRunService,
  setLegacyTaskBusyResolver,
} from './taskRuns/access';
import { isRunLocked } from '../../types/taskRun';
import { executeFileRun } from './taskRuns/execution';
import { resolveProviderFallbacks } from './providerMigration';
import { applyTaskEventToProjects } from './taskManager';
import { createExtendedProvider } from './extendedProvider';
import { getWorkItemById } from './workItemStore';
import { getTaskContext, runWithTaskContext } from './taskContext';
import { killFfmpegForFiles } from './audioProcessor';
import {
  listEngineAdapters,
  getEngineAdapterForTask,
} from './engines/registry';
import { getPythonRuntimeManager } from './pythonRuntime';
import { withPythonSidecarSlot } from './qwenGpu/sidecar';
import {
  acquireTaskPowerSaveBlocker,
  releaseTaskPowerSaveBlocker,
} from './powerSaveManager';

const TASK_EVENT_CHANNELS = new Set([
  'taskActivityChange',
  'taskStatusChange',
  'taskProgressChange',
  'taskErrorChange',
  'taskFileChange',
]);

/**
 * 包装 IPC event：任务事件除发往渲染层外，同步镜像进任务工程存储。
 * 这样用户中途离开任务页（无渲染层监听）时，工程状态也不会停留在 loading。
 */
function wrapTaskEvent(event: any) {
  const sender = event.sender;
  return {
    ...event,
    sender: {
      id: sender.id,
      isAutomation: sender.isAutomation,
      send: (channel: string, ...args: any[]) => {
        if (TASK_EVENT_CHANNELS.has(channel)) {
          applyTaskEventToProjects(channel, ...args);
          args[0] = {
            ...args[0],
            taskProjectId:
              getTaskContext()?.projectId ?? args[0]?.taskProjectId,
          };
        }
        try {
          sender.send(channel, ...args);
        } catch (error) {
          // 窗口销毁等场景下发送失败，但镜像已落库
          console.error('send task event failed', error);
        }
      },
    },
  };
}

interface QueueItem {
  runId?: string;
  file: IFiles;
  formData: any;
  projectId: string;
}

interface ProjectRuntime {
  /** 正在执行的文件数 */
  active: number;
  /** 正在执行的文件 uuid（取消时定位 ffmpeg 进程） */
  activeFiles: Set<string>;
  paused: boolean;
  cancelled: boolean;
  /** 取消信号：翻译批次边界与阶段边界检查 */
  controller: AbortController;
  /** 本轮入列的文件总数（Dock/任务栏进度分母） */
  total: number;
  /** 已结束（成功/失败/取消）的文件数（进度分子） */
  completed: number;
}

const DEFAULT_PROJECT_ID = 'default';
const TRANSCRIPTION_POWER_SAVE_REASON = 'transcription';

let processingQueue: QueueItem[] = [];
const projectRuntimes = new Map<string, ProjectRuntime>();
let isProcessing = false;
let maxConcurrentTasks = 3;
let activeTasksCount = 0;

/** 最近一次 handleTask 的 event：resume 触发派发时复用 */
let dispatchEvent: any = null;
/** Dock/任务栏进度条目标窗口 */
let progressWindow: BrowserWindow | null = null;

function hasRunnableQueuedTasks(): boolean {
  return processingQueue.some((item) => {
    const runtime = projectRuntimes.get(item.projectId);
    return !runtime?.paused && !runtime?.cancelled;
  });
}

function syncTranscriptionPowerSaveBlocker() {
  try {
    if (activeTasksCount > 0 || hasRunnableQueuedTasks()) {
      acquireTaskPowerSaveBlocker(TRANSCRIPTION_POWER_SAVE_REASON);
    } else {
      releaseTaskPowerSaveBlocker(TRANSCRIPTION_POWER_SAVE_REASON);
    }
  } catch (error) {
    logMessage(`Task power save blocker failed: ${error}`, 'warning');
  }
}

/**
 * 正在执行 + 排队中的转写任务总数。供关闭窗口提示展示「仍在处理 N 个任务」。
 */
export function getTranscriptionBusyCount(): number {
  return activeTasksCount + processingQueue.length;
}

/**
 * 是否有转写任务在执行或排队。供升级/下载 IPC 在运行中拒绝操作（避免 Windows 文件锁）。
 */
export function isTranscriptionBusy(): boolean {
  return getTranscriptionBusyCount() > 0;
}

export function isTaskProjectBusy(projectId: string): boolean {
  return (
    isRunLocked(taskRunService()?.get(projectId)) ||
    (projectRuntimes.get(projectId)?.active || 0) > 0 ||
    processingQueue.some((item) => item.projectId === projectId)
  );
}

/** Capture the accepted run's signal; it survives removal of a drained runtime. */
export function getTaskProjectSignal(
  projectId: string,
): AbortSignal | undefined {
  return projectRuntimes.get(projectId)?.controller.signal;
}

function ensureRuntime(projectId: string): ProjectRuntime {
  let runtime = projectRuntimes.get(projectId);
  if (!runtime) {
    runtime = {
      active: 0,
      activeFiles: new Set(),
      paused: false,
      cancelled: false,
      controller: new AbortController(),
      total: 0,
      completed: 0,
    };
    projectRuntimes.set(projectId, runtime);
  }
  return runtime;
}

/** 按文件粒度聚合全部工程，更新 macOS Dock / Windows 任务栏进度条 */
function updateTaskbarProgress() {
  if (!progressWindow || progressWindow.isDestroyed()) return;
  try {
    let total = 0;
    let completed = 0;
    projectRuntimes.forEach((runtime) => {
      total += runtime.total;
      completed += runtime.completed;
    });
    if (total === 0) {
      progressWindow.setProgressBar(-1);
    } else {
      progressWindow.setProgressBar(Math.min(completed / total, 1));
    }
  } catch (error) {
    logMessage(`updateTaskbarProgress error: ${error}`, 'warning');
  }
}

function queuedCount(projectId: string): number {
  return processingQueue.filter((item) => item.projectId === projectId).length;
}

function sendTaskComplete(event: any, projectId: string, status: string) {
  try {
    event?.sender?.send('taskComplete', { projectId, status });
  } catch (error) {
    console.error('send taskComplete failed', error);
  }
}

/** 工程内已无排队与执行中文件时收尾：发完成事件并清理运行时 */
function finalizeProjectIfDrained(event: any, projectId: string) {
  const runtime = projectRuntimes.get(projectId);
  if (!runtime) return;
  if (runtime.active > 0 || queuedCount(projectId) > 0) return;
  const run = taskRunService()?.get(projectId);
  if (
    run &&
    ['paused', 'pausing', 'queued', 'running', 'preparing'].includes(run.status)
  )
    return;
  const status = run
    ? run.status === 'succeeded'
      ? 'completed'
      : run.status
    : runtime.cancelled
      ? 'cancelled'
      : 'completed';
  projectRuntimes.delete(projectId);
  updateTaskbarProgress();
  sendTaskComplete(event, projectId, status);
  if (status === 'completed') notifyProjectDone(event, projectId);
}

/** 任务派发共用体：渲染层 handleTask 与主进程内部派发（闸门放行）同路径。 */
function startTaskRun(event: any, input: TaskSubmission): TaskSubmissionResult {
  const pid = input.projectId;
  const managed = acceptTaskRun(input);
  const busyFiles = new Set([
    ...Array.from(projectRuntimes.get(pid)?.activeFiles || []),
    ...processingQueue
      .filter((item) => item.projectId === pid)
      .map((item) => item.file.uuid),
  ]);
  const {
    result,
    submission: { files, formData },
  } = managed
    ? {
        result: managed.result,
        submission: {
          files: managed.run.files.map((f) => f.projection),
          formData: managed.run.config,
        },
      }
    : persistTaskSubmission(input, busyFiles);
  if (result.duplicate) return result;
  // The durable intent and in-memory queue are published without an await gap.
  dispatchEvent = event;
  const runtime = ensureRuntime(pid);
  // 重新开始：清除上一轮的暂停/取消残留
  runtime.paused = false;
  runtime.cancelled = false;
  if (runtime.controller.signal.aborted) {
    runtime.controller = new AbortController();
  }
  processingQueue.push(
    ...files.map((file) => ({
      file,
      formData,
      projectId: pid,
      runId: managed?.run.runId,
    })),
  );
  runtime.total += files.length;
  updateTaskbarProgress();
  syncTranscriptionPowerSaveBlocker();
  // 每批都刷新并发上限：流水线跑着时追加新批次，用户最新设置也能生效
  const concurrency = Number(formData.maxConcurrentTasks);
  maxConcurrentTasks =
    Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 3;
  if (!isProcessing) {
    isProcessing = true;
    if (managed) void processNextTasks(event);
    else void initializeTaskRun(event, formData, files);
  }
  return result;
}

async function initializeTaskRun(event: any, formData: any, files: IFiles[]) {
  // 预热 sidecar：把冷启动成本移出首个文件关键路径（faster-whisper 等需运行时引擎）。
  // ensureStarted 成功后再 prewarm（按引擎预加载模型），与首个文件的音频抽取并行，
  // 避免 FunASR 等首个 transcribe 因首次加载原生库/ONNX 过慢而长时间卡在 0%。
  try {
    if (
      files.every(
        (file) =>
          file.providedSubtitlePath || isTaskSubtitleInput(file.filePath),
      )
    ) {
      processNextTasks(event);
      return;
    }
    // 按本批任务携带的引擎预热（缺省回退全局/默认）。
    const batchAdapter = getEngineAdapterForTask(formData);
    if (batchAdapter.requiresRuntime && batchAdapter.pyEngineId) {
      // 预热启动也会切换 sidecar，不能在转写或模型导入提交中途抢占。
      const engineId = batchAdapter.pyEngineId;
      void withPythonSidecarSlot(async () => {
        await getPythonRuntimeManager().ensureStarted(engineId);
        batchAdapter.prewarm?.(formData);
      }).catch((e) =>
        logMessage(`engine warmup failed (non-fatal): ${e}`, 'warning'),
      );
    } else if (batchAdapter.prewarm) {
      // 无 Python 的引擎（funasr/sherpa）：worker 线程直接预加载模型。
      batchAdapter.prewarm(formData);
    }
  } catch (e) {
    logMessage(`engine warmup skipped: ${e}`, 'warning');
  }
  processNextTasks(event);
}

/**
 * 主进程内部派发入口（闸门放行续跑用）：以主窗口 webContents 合成事件 sender，
 * 走与渲染层 handleTask 完全相同的队列/并发/快照路径。窗口不可用时返回 false。
 */
function queueManagedRun(
  projectId: string,
  fileIds?: string[],
  event = backgroundEvent,
) {
  const run = taskRunService()?.get(projectId);
  if (!run || !['queued', 'running', 'waiting_review'].includes(run.status))
    return;
  const runtime = ensureRuntime(projectId);
  runtime.paused = false;
  runtime.cancelled = false;
  if (runtime.controller.signal.aborted)
    runtime.controller = new AbortController();
  for (const file of run.files) {
    if (fileIds && !fileIds.includes(file.fileId)) continue;
    if (
      runtime.activeFiles.has(file.fileId) ||
      processingQueue.some(
        (item) =>
          item.projectId === projectId && item.file.uuid === file.fileId,
      )
    )
      continue;
    if (
      !Object.values(file.stages).some(
        (stage) =>
          stage.status === 'pending' &&
          stage.dependencies.every(
            (id) => file.stages[id]?.status === 'succeeded',
          ),
      )
    )
      continue;
    processingQueue.push({
      projectId,
      runId: run.runId,
      file: file.projection,
      formData: run.config,
    });
  }
  runtime.completed = run.files.filter((f) => {
    const stages = Object.values(f.stages);
    return (
      stages.length > 0 &&
      stages.every((s) =>
        ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(s.status),
      )
    );
  }).length;
  runtime.total = run.files.length;
  updateTaskbarProgress();
  syncTranscriptionPowerSaveBlocker();
  dispatchEvent = event;
  isProcessing = true;
  void processNextTasks(event);
}
function cancelManagedRuntime(projectId: string, event: any) {
  processingQueue = processingQueue.filter(
    (item) => item.projectId !== projectId,
  );
  const runtime = projectRuntimes.get(projectId);
  if (runtime) {
    runtime.cancelled = true;
    runtime.paused = false;
    runtime.controller.abort();
    killFfmpegForFiles([...runtime.activeFiles]);
  }
  finalizeProjectIfDrained(event, projectId);
}
export function enqueueProjectFiles(
  projectId: string,
  files: IFiles[],
  formData: any,
): boolean {
  const event = backgroundEvent;
  try {
    const run = taskRunService()?.get(projectId);
    if (run && isRunLocked(run)) {
      queueManagedRun(
        projectId,
        files.map((file) => file.uuid),
        event,
      );
      return true;
    }
    return startTaskRun(event, {
      files,
      formData,
      projectId,
      resumeLegacy: true,
      requestId: randomUUID(),
    }).success;
  } catch (error) {
    logMessage(`enqueueProjectFiles failed: ${error}`, 'error');
    return false;
  }
}

/** Durable, idempotent handoff from another main-process workflow. */
export function enqueueTaskSubmission(
  input: TaskSubmission,
): TaskSubmissionResult {
  return startTaskRun(backgroundEvent, input);
}

export function setupTaskProcessor(mainWindow: BrowserWindow) {
  setLegacyTaskBusyResolver(
    (projectId) =>
      (projectRuntimes.get(projectId)?.active || 0) > 0 ||
      processingQueue.some((item) => item.projectId === projectId),
  );
  progressWindow = mainWindow;
  ipcMain.handle('taskRuns:command', (event, input) => {
    const service = taskRunService();
    if (!service) throw new Error('TASK_RUNTIME_NOT_INITIALIZED');
    const run = service.command(input);
    if (input.command === 'pause') ensureRuntime(input.projectId).paused = true;
    if (input.command === 'resume' || input.command === 'retry')
      queueManagedRun(input.projectId, undefined, event);
    if (input.command === 'cancel')
      cancelManagedRuntime(input.projectId, event);
    return run;
  });
  ipcMain.handle(
    'taskRuns:appendFiles',
    (
      event,
      input: { projectId: string; expectedRunId: string; files: IFiles[] },
    ) => {
      const service = taskRunService();
      if (!service) throw new Error('TASK_RUNTIME_NOT_INITIALIZED');
      const res = service.appendFiles(input);
      if (
        res.addedFileIds.length > 0 &&
        !['paused', 'pausing', 'cancelling', 'cancelled'].includes(
          res.run.status,
        )
      ) {
        queueManagedRun(input.projectId, res.addedFileIds, event);
      }
      return res;
    },
  );
  ipcMain.handle(
    'submitTask',
    (event, payload: TaskSubmission): TaskSubmissionResult => {
      try {
        return startTaskRun(event, payload);
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
  ipcMain.on(
    'handleTask',
    async (
      event,
      payload: { files: IFiles[]; formData: any; projectId?: string },
    ) => {
      try {
        startTaskRun(event, {
          ...payload,
          projectId: payload.projectId || DEFAULT_PROJECT_ID,
          requestId: randomUUID(),
        });
      } catch (error) {
        event.sender.send(
          'message',
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  );

  ipcMain.on('pauseTask', (event, projectId?: string) => {
    if (projectId) {
      const run = taskRunService()?.get(projectId);
      if (run)
        taskRunService()!.command({
          projectId,
          expectedRunId: run.runId,
          requestId: randomUUID(),
          command: 'pause',
        });
      ensureRuntime(projectId).paused = true;
      syncTranscriptionPowerSaveBlocker();
      return;
    }
    projectRuntimes.forEach((runtime, id) => {
      const run = taskRunService()?.get(id);
      if (run && isRunLocked(run))
        taskRunService()!.command({
          projectId: id,
          expectedRunId: run.runId,
          requestId: randomUUID(),
          command: 'pause',
        });
      runtime.paused = true;
    });
    syncTranscriptionPowerSaveBlocker();
  });

  ipcMain.on('resumeTask', (event, projectId?: string) => {
    if (projectId) {
      const run = taskRunService()?.get(projectId);
      if (run) {
        taskRunService()!.command({
          projectId,
          expectedRunId: run.runId,
          requestId: randomUUID(),
          command: ['failed', 'interrupted'].includes(run.status)
            ? 'retry'
            : 'resume',
        });
        queueManagedRun(projectId, undefined, event);
        return;
      }
      ensureRuntime(projectId).paused = false;
    } else {
      projectRuntimes.forEach((runtime, id) => {
        const run = taskRunService()?.get(id);
        if (run?.status === 'paused') {
          taskRunService()!.command({
            projectId: id,
            expectedRunId: run.runId,
            requestId: randomUUID(),
            command: 'resume',
          });
          queueManagedRun(id, undefined, event);
        }
        runtime.paused = false;
      });
    }
    syncTranscriptionPowerSaveBlocker();
    if (processingQueue.length > 0) {
      isProcessing = true;
      processNextTasks(dispatchEvent || event);
    }
  });

  ipcMain.on('cancelTask', (event, projectId?: string) => {
    const ids = projectId
      ? [projectId]
      : Array.from(
          new Set([
            ...Array.from(projectRuntimes.keys()),
            ...processingQueue.map((item) => item.projectId),
          ]),
        );
    for (const id of ids) {
      const run = taskRunService()?.get(id);
      if (run && isRunLocked(run))
        taskRunService()!.command({
          projectId: id,
          expectedRunId: run.runId,
          requestId: randomUUID(),
          command: 'cancel',
        });
      const beforeCount = processingQueue.length;
      processingQueue = processingQueue.filter((item) => item.projectId !== id);
      const removedCount = beforeCount - processingQueue.length;
      const runtime = projectRuntimes.get(id);
      if (runtime) {
        runtime.total = Math.max(runtime.total - removedCount, 0);
      }
      if (runtime && runtime.active > 0) {
        runtime.cancelled = true;
        runtime.paused = false;
        // 取消经各任务的 AbortSignal 精确中断：引擎适配器都监听了 signal
        // （builtin/localCli/cloud 原生中断；faster-whisper/sherpa 系按转写 id 通知
        // 各自 runtime 取消），不再对全部适配器广播 cancelActive——任务级并发下
        // 广播会误伤其它工程正在执行的转写。
        runtime.controller.abort();
        // kill ffmpeg 提取；whisper 转写经 AbortSignal 同步中断
        killFfmpegForFiles(Array.from(runtime.activeFiles));
        logMessage(
          `cancel project ${id}: aborting ${runtime.active} running file(s)`,
          'warning',
        );
      } else {
        if (removedCount > 0) runtime?.controller.abort();
        projectRuntimes.delete(id);
        sendTaskComplete(event, id, 'cancelled');
      }
    }
    // 全局取消（未指定工程）时仍广播 cancelActive 作为兜底：
    // 此时所有工程都要停，不存在误伤面。
    if (!projectId) {
      for (const adapter of listEngineAdapters()) {
        try {
          adapter.cancelActive();
        } catch (err) {
          logMessage(`cancelActive(${adapter.id}) failed: ${err}`, 'warning');
        }
      }
    }
    updateTaskbarProgress();
    syncTranscriptionPowerSaveBlocker();
  });

  // 获取指定工程的任务状态（无 projectId 时回退全局语义）
  ipcMain.handle('getTaskStatus', (event, projectId?: string) => {
    if (!projectId) {
      return activeTasksCount > 0 || processingQueue.length > 0
        ? 'running'
        : 'idle';
    }
    const runtime = projectRuntimes.get(projectId);
    const run = taskRunService()?.get(projectId);
    if (run)
      return ['succeeded', 'failed', 'interrupted', 'cancelled'].includes(
        run.status,
      )
        ? 'idle'
        : run.status;
    const queued = queuedCount(projectId);
    if (!runtime) return queued > 0 ? 'running' : 'idle';
    if (runtime.cancelled) return runtime.active > 0 ? 'cancelling' : 'idle';
    if (runtime.paused) return 'paused';
    if (runtime.active > 0 || queued > 0) return 'running';
    return 'idle';
  });

  ipcMain.handle('checkMlmodel', async (event, modelName) => {
    // 如果不是苹果芯片，不需要该文件，直接返回true
    if (!isAppleSilicon()) {
      return true;
    }
    // 判断模型目录下是否存在 `ggml-${modelName}-encoder.mlmodelc` 文件或者目录
    const modelsPath = getPath('modelsPath');
    const modelPath = path.join(
      modelsPath,
      `ggml-${modelName}-encoder.mlmodelc`,
    );
    const exists = await fse.pathExists(modelPath);
    return exists;
  });
}

/** 工程执行排空且应用不在前台时发系统通知（有停靠文件时表达「等待校对」） */
function notifyProjectDone(event, projectId?: string) {
  if (event.sender?.isAutomation) return;
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win?.isFocused()) return;
    if (!Notification.isSupported()) return;
    const lang = store.get('settings')?.language || 'zh';

    // 排空但有文件停靠在人工检查点：不误报「全部完成」
    let reviewCount = 0;
    if (projectId) {
      const item = getWorkItemById(projectId);
      for (const file of item?.pipelineFiles ?? []) {
        const f = file as { subtitleGate?: string; dubbingGate?: string };
        if (f?.subtitleGate === 'review' || f?.dubbingGate === 'review') {
          reviewCount += 1;
        }
      }
    }

    const notification = new Notification(
      reviewCount > 0
        ? {
            title: lang === 'zh' ? '等待人工校对' : 'Waiting for review',
            body:
              lang === 'zh'
                ? `有 ${reviewCount} 个文件等待校对，处理后将自动继续`
                : `${reviewCount} file(s) are waiting for review; they continue automatically once released`,
          }
        : {
            title: lang === 'zh' ? '任务全部完成' : 'All tasks completed',
            body:
              lang === 'zh'
                ? '字幕任务已处理完毕，点击查看结果'
                : 'Your subtitle tasks are done — click to view results',
          },
    );
    notification.on('click', () => {
      win?.show();
      win?.focus();
    });
    notification.show();
  } catch (error) {
    logMessage(`notifyProjectDone error: ${error}`, 'warning');
  }
}

/** 取出最多 limit 个可派发项（跳过暂停/已取消工程），其余留在队列 */
function takeEligibleItems(limit: number): QueueItem[] {
  const taken: QueueItem[] = [];
  const rest: QueueItem[] = [];
  for (const item of processingQueue) {
    const runtime = projectRuntimes.get(item.projectId);
    if (taken.length < limit && !runtime?.paused && !runtime?.cancelled) {
      taken.push(item);
    } else {
      rest.push(item);
    }
  }
  processingQueue = rest;
  return taken;
}

async function processNextTasks(event) {
  syncTranscriptionPowerSaveBlocker();
  // 队列与执行均清空：全局收工
  if (processingQueue.length === 0 && activeTasksCount === 0) {
    isProcessing = false;
    return;
  }

  // 任务级并发统一遵循用户配置的 maxConcurrentTasks。
  // 受限引擎（faster-whisper / sherpa ASR 共享单 sidecar/worker）
  // 不再在此钳制整个队列：其「转写阶段」由 transcribeGate 按执行体组排队，
  // 排队期间同批其它文件的音频提取 / 翻译 / 云端转写照常并行（阶段流水线）。
  const availableSlots = maxConcurrentTasks - activeTasksCount;

  if (availableSlots > 0) {
    const tasksToProcess = takeEligibleItems(availableSlots);
    if (tasksToProcess.length > 0) {
      const translationProviders = store.get('translationProviders');

      tasksToProcess.forEach(async (task) => {
        const runtime = ensureRuntime(task.projectId);
        const fileUuid = task.file?.uuid;
        activeTasksCount++;
        runtime.active++;
        if (fileUuid) runtime.activeFiles.add(fileUuid);
        try {
          if (task.runId) {
            const { createDesktopStageExecutor } = await import(
              './taskRuns/adapters'
            );
            const result = await executeFileRun({
              service: taskRunService()!,
              projectId: task.projectId,
              runId: task.runId,
              fileId: fileUuid,
              signal: runtime.controller.signal,
              execute: createDesktopStageExecutor(event.sender),
            });
            if (result === 'paused') {
              runtime.paused = true;
              processingQueue.push(task);
              runtime.completed--;
            }
            return;
          }
          const baseProvider = translationProviders.find(
            (p) => p.id === task.formData.translateProvider,
          );

          // 找不到服务商（'-1' 残留或已删除）时不加载扩展参数；
          // 是否报错由翻译阶段判定，转写等阶段照常执行
          const fallbackBaseProviders = resolveProviderFallbacks(
            translationProviders,
            baseProvider,
          );
          const providerCandidates = baseProvider
            ? await Promise.all(
                [baseProvider, ...fallbackBaseProviders].map((candidate) =>
                  createExtendedProvider(candidate),
                ),
              )
            : [];
          const extendedProvider = providerCandidates[0];

          await runWithTaskContext(
            {
              projectId: task.projectId,
              fileUuid,
              signal: runtime.controller.signal,
            },
            () =>
              processFile(
                wrapTaskEvent(event),
                task.file as IFiles,
                task.formData,
                extendedProvider,
                providerCandidates.slice(1),
              ),
          );
        } catch (error) {
          event.sender.send('message', error);
        } finally {
          activeTasksCount--;
          runtime.active--;
          runtime.completed++;
          if (fileUuid) runtime.activeFiles.delete(fileUuid);
          finalizeProjectIfDrained(event, task.projectId);
          syncTranscriptionPowerSaveBlocker();
          updateTaskbarProgress();
          // 处理完一个任务后，检查是否可以启动新任务
          processNextTasks(event);
        }
      });
    }
  }

  // 有任务在跑（100ms）或队列里还躺着暂停项（500ms）：保持轮询，
  // 这样 handleTask/resumeTask 之后的新增项总能被派发
  if (activeTasksCount > 0) {
    setTimeout(() => processNextTasks(event), 100);
  } else if (processingQueue.length > 0) {
    setTimeout(() => processNextTasks(event), 500);
  }
}
