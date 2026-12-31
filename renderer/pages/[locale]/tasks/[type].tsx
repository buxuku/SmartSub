import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useRouter } from 'next/router';
import { useAssistantSource } from '@/context/AssistantContext';
import Link from 'next/link';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import {
  ArrowLeft,
  AudioLines,
  Check,
  Diamond,
  Edit2,
  FolderOpen,
  Import,
  LayoutGrid,
  List,
  Pencil,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { cn, isSubtitleFile } from 'lib/utils';
import { resolveDefaultTranslateProviderId } from 'lib/providerPanelUtils';
import { releasePipelineGate } from 'lib/pipelineGate';
import {
  TASK_TYPES,
  getPipelineTitleKey,
  getTaskTypeBySlug,
} from 'lib/taskTypes';
import {
  getEngineModelGroups,
  isEngineModelSelected,
  pickDefaultEngineModel,
} from 'lib/engineModels';
import { useTaskSubmission } from 'hooks/useTaskSubmission';
import { useTaskCloudConsent } from 'hooks/useTaskCloudConsent';
import {
  buildTaskSnapshotFromConfig,
  readTaskDefaults,
} from 'hooks/useUnifiedTaskConfig';
import type { TranscriptionEngine } from '../../../../types/engine';
import useTaskDependencies from 'hooks/useTaskDependencies';
import useUnifiedTaskConfig from 'hooks/useUnifiedTaskConfig';
import useIpcCommunication from 'hooks/useIpcCommunication';
import { useConfirmOrUndo } from 'hooks/useConfirmOrUndo';
import { useUndoableFileRemoval } from 'hooks/useUndoableFileRemoval';
import { useHotkeys } from 'hooks/useHotkeys';
import {
  useTaskProjectPersistence,
  taskProjectSaveKey,
  type TaskProjectSave,
} from 'hooks/useTaskProjectPersistence';
import { useNavigationGuard } from '@/context/NavigationGuardContext';
import TaskControls from '@/components/TaskControls';
import InlineConfigBar from '@/components/tasks/InlineConfigBar';
import TaskConfigSections from '@/components/tasks/TaskConfigSections';
import TaskSettingsSheet from '@/components/tasks/TaskSettingsSheet';
import type { TaskSettingsTab } from '@/components/tasks/settings/types';
import TaskLoadStatus from '@/components/tasks/TaskLoadStatus';
import TaskRowList from '@/components/tasks/TaskRowList';
import TaskGridList from '@/components/tasks/TaskGridList';
import CompletionBanner from '@/components/tasks/CompletionBanner';
import LogPanel from '@/components/tasks/LogPanel';
import { ProofreadEditor } from '@/components/proofread';
import { getProofreadUnavailableReason } from '@/components/tasks/stageUtils';
import {
  isManuscriptPath,
  pairMediaWithManuscriptsManual,
} from '@/lib/filePairing';
import { getI18nProperties } from '../../../lib/get-static';
import { IFiles } from '../../../../types';
import { isPinnedTaskConfigSnapshot } from '../../../../types/taskSnapshot';
import {
  assertTaskConfig,
  newTaskDefaults,
} from '../../../../types/taskConfig';
import { validateTaskConfigReady, validateTaskStart } from 'lib/taskReadiness';
import { enqueueMidRunAppendFiles } from 'lib/midRunAppend';
import { isTaskRouteHydrated, taskRouteKey } from 'lib/taskRoute';
import { getProofreadSourcePath } from '../../../../types/subtitleOutput';
import { correctedSourceSrtSaveOption } from '../../../../types/sourceSrtSave';
import { useTranslation } from 'next-i18next';
import { toast } from 'sonner';
import { useTaskRuns } from 'hooks/useTaskRuns';
import { editableRunState, taskDraftInput } from 'lib/taskRunDraft';
import isEqual from 'lodash/isEqual';
import { isRunLocked } from '../../../../types/taskRun';

export default function TaskPage() {
  const router = useRouter();
  const slug = typeof router.query.type === 'string' ? router.query.type : '';
  const locale =
    typeof router.query.locale === 'string' ? router.query.locale : 'zh';
  const typeDef = getTaskTypeBySlug(slug);

  const { t } = useTranslation('tasks');
  const cloudConsent = useTaskCloudConsent();
  const { t: tHome } = useTranslation('home');
  const confirmOrUndo = useConfirmOrUndo();
  const [files, setFiles] = useState([]);
  const taskListViewportRef = useRef<HTMLDivElement>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const { currentRun } = useTaskRuns(projectId);
  const [editableRunId, setEditableRunId] = useState<string | null>(null);
  const [expectedRunId, setExpectedRunId] = useState<string | null>(null);
  const [draftLoadError, setDraftLoadError] = useState<string | null>(null);
  const [draftRevision, setDraftRevision] = useState(0);
  const [projectName, setProjectName] = useState<string | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [taskStatus, setTaskStatus] = useState('idle');
  const processingLocked =
    isRunLocked(currentRun) ||
    [
      'preparing',
      'queued',
      'running',
      'pausing',
      'paused',
      'cancelling',
      'review',
      'waiting_review',
    ].includes(taskStatus);
  const configLocked =
    processingLocked ||
    Boolean(expectedRunId && !currentRun) ||
    Boolean(currentRun && editableRunId !== currentRun.runId);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 更多设置停在哪一页：再次打开回到上次停留的页，场景弹层的「专家设置」直达专家页 */
  const [settingsTab, setSettingsTab] = useState<TaskSettingsTab>('common');
  const openSettings = (tab?: TaskSettingsTab) => {
    if (tab) setSettingsTab(tab);
    setSettingsOpen(true);
  };
  const [refinePopoverOpen, setRefinePopoverOpen] = useState(false);
  const [summaryPopoverOpen, setSummaryPopoverOpen] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  /** 固定任务的配置快照（附加阶段/参考文稿）：阶段轨道与横幅按它渲染 */
  const [configSnapshot, setConfigSnapshot] = useState<any>(null);
  const [proofreadFile, setProofreadFile] = useState<IFiles | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const dependencies = useTaskDependencies();
  const { systemInfo, providers, asrProviders, settings } = dependencies;
  const systemInfoLoaded = dependencies.loaded;
  const providersLoaded = dependencies.loaded;
  const useLocalWhisper = settings.useLocalWhisper || false;
  const lastUsedTranscription = settings.lastUsedTranscription || null;
  const {
    form,
    formData,
    loaded: configLoaded,
    hydrateSnapshot,
    correctValue,
    flushDefaults,
  } = useUnifiedTaskConfig({
    autoLoad: false,
    // 用户在任务页调整的参数实时记为新任务默认值；固定快照页只读，不记。
    syncDefaults: !configLocked && !draftLoadError,
  });
  /** 列表/横幅的有效配置：固定任务用快照，否则使用当前表单。 */
  const listFormData = configSnapshot ?? formData;
  const resultTypeDef =
    TASK_TYPES.find((def) => def.taskType === configSnapshot?.taskType) ||
    typeDef;
  const runConfigChanged = Boolean(
    currentRun &&
      !isEqual(
        buildTaskSnapshotFromConfig(formData),
        buildTaskSnapshotFromConfig(currentRun.config),
      ),
  );
  const runInputsChanged = Boolean(
    currentRun &&
      !isEqual(
        files.map((file) => taskDraftInput(file, currentRun)),
        currentRun.files.map((file) => taskDraftInput(file.input)),
      ),
  );
  const canAppendMidRun = Boolean(
    currentRun &&
      !currentRun.legacy &&
      projectId &&
      typeDef &&
      [
        'preparing',
        'queued',
        'running',
        'pausing',
        'paused',
        'waiting_review',
      ].includes(currentRun.status),
  );
  const importDisabled = configLocked && !canAppendMidRun;
  const pendingNewFiles = useMemo(() => {
    if (!currentRun) return [] as IFiles[];
    const existingIds = new Set(currentRun.files.map((f) => f.fileId));
    const existingPaths = new Set(currentRun.files.map((f) => f.input.filePath));
    return (files as IFiles[]).filter(
      (f) => !existingIds.has(f.uuid) && !existingPaths.has(f.filePath),
    );
  }, [currentRun, files]);
  const retainsAllCurrentRunFiles = useMemo(() => {
    if (!currentRun) return false;
    const activeIds = new Set((files as IFiles[]).map((f) => f.uuid));
    return currentRun.files.every((f) => activeIds.has(f.fileId));
  }, [currentRun, files]);
  const canAppendNewFilesOnly = Boolean(
    currentRun &&
      !currentRun.legacy &&
      !canAppendMidRun &&
      projectId &&
      pendingNewFiles.length > 0 &&
      retainsAllCurrentRunFiles &&
      !runConfigChanged,
  );
  /** 来自加载（而非用户/任务事件）的 files 引用，避免回写存储 */
  const loadedFilesRef = useRef<any[] | null>(null);
  const projectIdRef = useRef<string | null>(null);
  const [manuscriptPool, setManuscriptPool] = useState<IFiles[]>([]);
  const queryProject =
    typeof router.query.project === 'string' ? router.query.project : '';
  const routeKey = taskRouteKey(slug, queryProject);
  const [hydratedRoute, setHydratedRoute] = useState<string | null>(null);
  const [projectLoadError, setProjectLoadError] = useState<string | null>(null);
  const taskErrors = [
    projectLoadError,
    ...files.flatMap((file) => [
      file.exportSubtitleError
        ? `${file.fileName}: ${file.exportSubtitleError}`
        : undefined,
      file.refineSubtitleError
        ? `${file.fileName}: ${file.refineSubtitleError}`
        : undefined,
      file.speakerDiarizationError
        ? `${file.fileName}: ${file.speakerDiarizationError}`
        : undefined,
      file.dubbingError ? `${file.fileName}: ${file.dubbingError}` : undefined,
      ...(file.translationFailures || []).map((tf) =>
        tf.error ? `${file.fileName}: ${tf.error}` : undefined,
      ),
    ]),
  ].filter((entry): entry is string => Boolean(entry));
  useAssistantSource(
    {
      priority: 10,
      snapshot: () => ({
        projectId: projectId || undefined,
        files: files.map((file) => file.filePath).filter(Boolean),
        task: {
          name: projectName,
          status: taskStatus,
          config: listFormData,
          ...(taskErrors.length ? { errors: taskErrors.slice(0, 5) } : {}),
        },
        ...(taskErrors.length ? { recentErrors: taskErrors.slice(0, 5) } : {}),
      }),
    },
    [
      projectId,
      projectName,
      files,
      taskStatus,
      listFormData,
      taskErrors.join('|'),
    ],
  );
  const [loadAttempt, setLoadAttempt] = useState(0);
  const loadedSlugRef = useRef('');
  const baselineRef = useRef('');
  const editedProjectsRef = useRef(new Set<string>());
  // 首次自动保存后页面会把 ?project= 补进 URL：工程已装载，不能因此退回整页加载态，
  // 否则配置条被卸载重建，已打开的弹层（词库等）会被关掉（见 lib/taskRoute）。
  const projectReady = Boolean(
    projectId &&
      isTaskRouteHydrated({ hydratedRoute, slug, queryProject, projectId }) &&
      configLoaded,
  );
  const runLocked = isRunLocked(currentRun);
  useEffect(() => {
    if (!currentRun || !projectReady) return;
    let disposed = false;
    setConfigSnapshot(currentRun.config);
    setTaskStatus(currentRun.status);
    setDraftLoadError(null);
    if (runLocked) {
      setEditableRunId(null);
      hydrateSnapshot(currentRun.config);
      setSettingsOpen(false);
      setRefinePopoverOpen(false);
      setSummaryPopoverOpen(false);
    } else {
      void window.ipc
        .invoke('taskRuns:getDraft', currentRun.projectId)
        .then((draft) => {
          if (disposed) return;
          const next = editableRunState(currentRun, draft);
          setDraftRevision(next.draftRevision);
          hydrateSnapshot(next.config);
          setFiles(next.files);
          setEditableRunId(currentRun.runId);
        })
        .catch((error) => {
          if (!disposed) setDraftLoadError(String(error));
        });
    }
    return () => {
      disposed = true;
    };
  }, [currentRun?.runId, runLocked, projectReady, loadAttempt, slug]);

  const projectPayload: TaskProjectSave | null =
    projectReady && typeDef && !configLocked && !draftLoadError
      ? {
          id: projectId!,
          ...(currentRun ? { runId: currentRun.runId, draftRevision } : {}),
          taskType: typeDef.taskType,
          files: currentRun
            ? files.map((file) => taskDraftInput(file, currentRun))
            : files,
          taskDraft: {
            config: buildTaskSnapshotFromConfig(formData, {
              taskType: typeDef.taskType,
            }),
            manuscripts: manuscriptPool,
          },
          preserveTaskProgress: true,
        }
      : null;
  if (
    projectPayload &&
    taskProjectSaveKey(projectPayload) !== baselineRef.current
  )
    editedProjectsRef.current.add(projectPayload.id);
  const persistence = useTaskProjectPersistence(
    projectPayload && editedProjectsRef.current.has(projectPayload.id)
      ? projectPayload
      : null,
    (saved) => {
      if (saved.name) setProjectName(saved.name);
    },
  );
  useNavigationGuard('task-project-save', {
    isDirty: persistence.isDirty,
    getIsDirty: persistence.getIsDirty,
    onSave: persistence.save,
    onDiscard: persistence.discard,
  });
  useEffect(() => {
    if (
      !projectReady ||
      !projectName ||
      persistence.isDirty ||
      router.query.project === projectId
    )
      return;
    void router
      .replace(
        {
          pathname: router.pathname,
          query: { ...router.query, project: projectId },
        },
        undefined,
        { shallow: true },
      )
      .catch(() => {});
  }, [
    projectReady,
    projectName,
    persistence.isDirty,
    router.query.project,
    projectId,
  ]);

  const handleIncomingMediaAndManuscripts = useCallback(
    (incomingMedia: IFiles[], incomingManuscripts: IFiles[]) => {
      const seen = new Set(files.map((f) => f.filePath));
      const freshMedia: IFiles[] = [];
      let skipped = 0;
      for (const file of incomingMedia) {
        if (file?.filePath && seen.has(file.filePath)) {
          skipped++;
          continue;
        }
        if (file?.filePath) seen.add(file.filePath);
        freshMedia.push(file);
      }
      if (skipped > 0) {
        toast.info(t('skippedDuplicates', { count: skipped }));
      }

      // 维护文稿池：合并已有的 manuscriptPool 与新传入的 incomingManuscripts
      const poolMap = new Map<string, IFiles>();
      for (const s of manuscriptPool) {
        if (s?.filePath) poolMap.set(s.filePath, s);
      }
      for (const s of incomingManuscripts || []) {
        if (s?.filePath) poolMap.set(s.filePath, s);
      }
      const currentPool = Array.from(poolMap.values());
      if (currentPool.length !== manuscriptPool.length) {
        setManuscriptPool(currentPool);
      }

      const allMedia = [...files, ...freshMedia];

      // 若当前没有媒体文件（仅导入了文稿）
      if (allMedia.length === 0) {
        if (incomingManuscripts && incomingManuscripts.length > 0) {
          if (incomingManuscripts.length === 1) {
            toast.info(
              t('manuscript.poolSingleAddedToast', {
                defaultValue: t('manuscript.poolAddedToast', {
                  count: 1,
                  name: incomingManuscripts[0].fileName,
                }),
                name: incomingManuscripts[0].fileName,
              }),
            );
          } else {
            toast.info(
              t('manuscript.poolAddedToast', {
                count: incomingManuscripts.length,
              }),
            );
          }
        }
        return;
      }

      // 若文稿池为空且没有传入新文稿，直接追加媒体
      if (currentPool.length === 0) {
        if (freshMedia.length > 0) {
          setFiles((prev) => [...prev, ...freshMedia]);
        }
        return;
      }

      // 存在媒体和候选文稿池，执行配对
      const manualPairs = new Map<string, string>();
      for (const m of allMedia) {
        if (m.manuscriptPath) {
          manualPairs.set(m.filePath, m.manuscriptPath);
        }
      }

      const pairing = pairMediaWithManuscriptsManual(
        allMedia,
        currentPool,
        manualPairs,
      );

      const newlyMatched = pairing.pairs.filter(
        (p) => p.media.manuscriptPath !== p.manuscript.filePath,
      );

      const matchedByMediaPath = new Map(
        pairing.pairs.map((p) => [p.media.filePath, p.manuscript]),
      );

      setFiles((prev) => {
        const combined = [...prev, ...freshMedia];
        return combined.map((file) => {
          const matched = matchedByMediaPath.get(file.filePath);
          if (matched && file.manuscriptPath !== matched.filePath) {
            return {
              ...file,
              manuscriptPath: matched.filePath,
              manuscriptName: matched.fileName,
            };
          }
          return file;
        });
      });

      if (newlyMatched.length === 1) {
        toast.success(
          t('manuscript.singleMatchedToast', {
            scriptName: newlyMatched[0].manuscript.fileName,
            videoName: newlyMatched[0].media.fileName,
          }),
        );
      } else if (newlyMatched.length > 1) {
        toast.success(
          t('manuscript.autoMatchedToast', {
            count: newlyMatched.length,
          }),
        );
      }

      // 仅针对本次新增的 incomingManuscripts 中未匹配成功的给出 toast 提示
      if (incomingManuscripts && incomingManuscripts.length > 0) {
        const allMatchedPaths = new Set(
          pairing.pairs.map((p) => p.manuscript.filePath),
        );
        const unmatchedFresh = incomingManuscripts.filter(
          (s) => !allMatchedPaths.has(s.filePath),
        );
        for (const s of unmatchedFresh) {
          toast.info(t('manuscript.unmatchedToast', { name: s.fileName }));
        }
      }
    },
    [files, manuscriptPool, t],
  );

  const enqueueFilesToCurrentRun = useCallback(
    async (incomingFiles: IFiles[]) => {
      if (!projectId || !currentRun || !typeDef || !incomingFiles?.length) {
        return null;
      }
      return enqueueMidRunAppendFiles({
        projectId,
        currentRun,
        typeDef,
        incomingFiles,
        validateStart: (validNewFiles) =>
          validateTaskStart(
            {
              files: validNewFiles,
              typeDef,
              formData: currentRun.config,
            },
            { deferResourceValidation: true },
          ),
        requestConsent: cloudConsent.requestConsent,
        invokeAppend: (payload) =>
          window.ipc.invoke('taskRuns:appendFiles', payload),
        onInvalid: (readiness) =>
          toast.error(
            t(`readiness.${readiness.errors[0] || 'files_required'}`),
          ),
        onAdded: (res) =>
          toast.success(
            t(
              ['paused', 'pausing'].includes(res.run?.status)
                ? 'processing.midRunAddedPaused'
                : 'processing.midRunAdded',
              { count: res.addedFileIds.length },
            ),
          ),
        onDuplicates: (count) =>
          toast.info(t('skippedDuplicates', { count })),
        onIncompatible: () =>
          toast.error(
            t(
              typeDef.accepts === 'subtitle'
                ? 'processing.midRunSubtitleOnly'
                : 'processing.midRunMediaOnly',
            ),
          ),
        onError: (error) =>
          toast.error(error instanceof Error ? error.message : String(error)),
      });
    },
    [projectId, currentRun, typeDef, cloudConsent.requestConsent, t],
  );

  // 统一导入入口：支持文件选择对话框（file-selected）与外部事件传入
  const appendFiles = useCallback(
    (incoming: IFiles[]) => {
      if (!incoming?.length) return;
      if (canAppendMidRun) {
        void enqueueFilesToCurrentRun(incoming);
        return;
      }
      if (configLocked) return;

      // 若当前任务为需要模型的媒体转写类任务，支持自动分离媒体与参考文稿并进行同名配对
      if (typeDef?.needsModel) {
        const incomingManuscripts = incoming.filter((f) =>
          isManuscriptPath(f.filePath),
        );
        const incomingMedia = incoming.filter(
          (f) => !isManuscriptPath(f.filePath),
        );
        handleIncomingMediaAndManuscripts(incomingMedia, incomingManuscripts);
        return;
      }

      const seen = new Set(files.map((f) => f.filePath));
      const fresh: IFiles[] = [];
      let skipped = 0;
      for (const file of incoming) {
        if (file?.filePath && seen.has(file.filePath)) {
          skipped++;
          continue;
        }
        if (file?.filePath) seen.add(file.filePath);
        fresh.push(file);
      }
      if (fresh.length) setFiles((prev) => [...prev, ...fresh]);
      if (skipped > 0) {
        toast.info(t('skippedDuplicates', { count: skipped }));
      }
    },
    [
      files,
      typeDef?.needsModel,
      handleIncomingMediaAndManuscripts,
      t,
      configLocked,
      canAppendMidRun,
      enqueueFilesToCurrentRun,
    ],
  );

  const { hydrateFiles } = useIpcCommunication(
    setFiles,
    appendFiles,
    typeof router.query.project === 'string' ? router.query.project : projectId,
    currentRun && !configLocked ? currentRun.runId : undefined,
  );

  useEffect(() => {
    if (settings.taskViewMode === 'grid' || settings.taskViewMode === 'list')
      setViewMode(settings.taskViewMode);
  }, [settings.taskViewMode]);

  // 任务状态按工程获取与监听
  useEffect(() => {
    if (!projectId) return;
    let disposed = false;
    (async () => {
      const status = await window?.ipc?.invoke('getTaskStatus', projectId);
      if (!disposed && status) setTaskStatus(status);
    })();
    const unsubComplete = window?.ipc?.on(
      'taskComplete',
      (payload: { projectId?: string; status?: string } | string) => {
        const status = typeof payload === 'string' ? payload : payload?.status;
        const pid =
          typeof payload === 'string' ? undefined : payload?.projectId;
        if (pid && pid !== projectId) return;
        if (status) setTaskStatus(status);
      },
    );
    return () => {
      disposed = true;
      unsubComplete?.();
    };
  }, [projectId]);

  // 解析任务工程：带 ?project= 恢复既有工程，否则开新工程
  useEffect(() => {
    if (!router.isReady || !typeDef) return;
    const q =
      typeof router.query.project === 'string' ? router.query.project : '';
    if (q && q === projectIdRef.current && slug === loadedSlugRef.current) {
      setHydratedRoute(routeKey);
      return;
    }

    let cancelled = false;
    setProjectLoadError(null);
    (async () => {
      let nextFiles: any[] = [];
      let name: string | null = null;
      let snapshot: any = null;
      let rawSnap: any = null;
      let nextExpectedRunId: string | null = null;
      let savedManuscripts: IFiles[] | undefined;
      const id = q || uuidv4();
      if (!q) {
        setExpectedRunId(null);
        setEditableRunId(null);
        setTaskStatus('idle');
      }
      if (q) {
        const project = await window?.ipc?.invoke('getTaskProject', q);
        if (project) {
          nextFiles = project.files || [];
          name = project.name || null;
        }
        // 附加阶段、参考文稿及角色分离是任务级输入：创建后固定快照。
        const workItem = await window?.ipc?.invoke('getWorkItem', q);
        if (!workItem) throw new Error('TASK_PROJECT_NOT_FOUND');
        nextExpectedRunId = workItem.currentRunId || null;
        rawSnap = workItem.configSnapshot;
        if (
          workItem.currentRunId &&
          ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(
            workItem.runStatus,
          )
        ) {
          const draft = await window.ipc.invoke('taskRuns:getDraft', q);
          if (cancelled) return;
          const draftType =
            draft?.basedOnRunId === workItem.currentRunId &&
            TASK_TYPES.find((def) => def.taskType === draft.config.taskType);
          if (draftType && draftType.slug !== slug) {
            await router.replace(
              `/${locale}/tasks/${draftType.slug}?project=${encodeURIComponent(q)}`,
            );
            return;
          }
        }
        if (workItem.currentRunId || isPinnedTaskConfigSnapshot(rawSnap))
          snapshot = rawSnap;
        if (!snapshot && workItem.taskDraft) {
          rawSnap = workItem.taskDraft.config;
          savedManuscripts = workItem.taskDraft.manuscripts;
        }
      }
      if (!rawSnap) {
        // 刚在上一个任务里改完参数就新建任务：先把还在防抖中的改动写进默认值，再读取。
        await flushDefaults();
        rawSnap = newTaskDefaults(await readTaskDefaults(), typeDef.taskType);
      }
      assertTaskConfig(rawSnap);
      if (cancelled) return;
      setExpectedRunId(nextExpectedRunId);
      projectIdRef.current = id;
      loadedSlugRef.current = slug;
      // 经 hydrateFiles 合并装载窗口内暂存的任务事件（向导起跑后立刻跳转时，
      // 秒级阶段事件先于文件加载到达），并以实际写入的数组标记「来自加载」。
      loadedFilesRef.current = hydrateFiles(nextFiles);
      const pool: IFiles[] = savedManuscripts || [];
      if (!savedManuscripts && nextFiles && nextFiles.length > 0) {
        const seen = new Set<string>();
        for (const f of nextFiles) {
          if (
            f.manuscriptPath &&
            f.manuscriptPath !== '__none__' &&
            !seen.has(f.manuscriptPath)
          ) {
            seen.add(f.manuscriptPath);
            pool.push({
              uuid: uuidv4(),
              filePath: f.manuscriptPath,
              fileName:
                f.manuscriptName ||
                f.manuscriptPath
                  .split(/[\\/]/)
                  .pop()
                  ?.replace(/\.[^.]+$/, '') ||
                '',
              originPath: f.manuscriptPath,
              ext: f.manuscriptPath.split('.').pop() || '',
            } as unknown as IFiles);
          }
        }
      }
      setManuscriptPool(pool);
      setProjectName(name);
      setEditingName(false);
      setProjectId(id);
      const hydratedConfig = buildTaskSnapshotFromConfig(rawSnap, {
        taskType: typeDef.taskType,
      });
      hydrateSnapshot(hydratedConfig);
      setConfigSnapshot(snapshot);
      baselineRef.current = taskProjectSaveKey({
        id,
        taskType: typeDef.taskType,
        files: loadedFilesRef.current,
        ...(snapshot
          ? {}
          : { taskDraft: { config: hydratedConfig, manuscripts: pool } }),
        preserveTaskProgress: true,
      });
      setHydratedRoute(routeKey);
      setBannerDismissed(false);
    })().catch((error) => {
      if (!cancelled) setProjectLoadError(String(error));
    });
    return () => {
      cancelled = true;
    };
  }, [
    router.isReady,
    router.query.project,
    slug,
    typeDef,
    hydrateFiles,
    loadAttempt,
  ]);

  // ?autostart=1 一次性消费进 state 并从 URL 剥离:避免刷新/回退重新触发自动开始
  const [autoStartPending, setAutoStartPending] = useState(false);
  useEffect(() => {
    if (!router.isReady) return;
    if (router.query.autostart === '1') {
      setAutoStartPending(true);
      const { autostart: _autostart, ...rest } = router.query;
      router.replace({ pathname: router.pathname, query: rest }, undefined, {
        shallow: true,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router.isReady, router.query.autostart]);

  // 进入任务页 = 选择任务类型：表单里的 taskType 跟随页面（它属于单个任务，
  // 不会被记为新任务默认值，新任务的类型由所进入的页面决定）。
  useEffect(() => {
    if (!typeDef || !projectReady || configSnapshot) return;
    if (
      formData &&
      Object.keys(formData).length > 0 &&
      formData.taskType !== typeDef.taskType
    ) {
      form.setValue('taskType', typeDef.taskType);
    }
  }, [typeDef, formData, form, projectReady, configSnapshot]);

  // 记录最后访问的标准字幕模式，以便左侧导航栏智能联动
  useEffect(() => {
    if (
      slug &&
      ['generate-translate', 'generate', 'translate'].includes(slug) &&
      !configSnapshot
    ) {
      try {
        localStorage.setItem('lastSubtitleTaskType', slug);
        window.dispatchEvent(
          new CustomEvent('last-subtitle-task-type-changed', {
            detail: slug,
          }),
        );
      } catch {
        /* ignore */
      }
    }
  }, [slug, configSnapshot]);

  // 带翻译的任务类型不存在「不翻译」：清理历史残留 '-1' 或已被删除的服务商 id
  useEffect(() => {
    if (
      !projectReady ||
      configSnapshot ||
      !typeDef?.hasTranslate ||
      !providers.length
    )
      return;
    if (!formData || Object.keys(formData).length === 0) return; // 配置未加载完
    const current = formData?.translateProvider;
    const valid = providers.some((p: any) => p.id === current);
    if (current && current !== '-1' && valid) return;
    const defaultId = resolveDefaultTranslateProviderId(
      providers as any[],
      current,
    );
    // 自动纠正不是用户的选择：只改表单，不记为新任务默认值。
    correctValue('translateProvider', defaultId);
  }, [
    typeDef,
    providers,
    formData?.translateProvider,
    correctValue,
    projectReady,
    configSnapshot,
  ]);

  // 默认 (引擎,模型)：取"上次使用"（缺省 builtin + 该引擎首个可用模型），并校验当前
  // (引擎,模型) 仍在分组选项中；失配/未选则回填默认值，避免空模型或悬空引擎直接开跑报错。
  // systemInfo / useLocalWhisper / lastUsed 变化时复跑，修正残留旧选择。
  useEffect(() => {
    if (!projectReady || configSnapshot || !typeDef?.needsModel) return;
    // 分组数据源（本地模型清单 / 云实例 / lastUsed）未齐前不校正：早跑会把
    // 仍有效的选择（如云实例）误判失配、回填本地默认并随表单持久化，覆盖用户上次选择。
    if (!systemInfoLoaded || !providersLoaded) return;
    if (!formData || Object.keys(formData).length === 0) return; // 配置未加载完
    const groups = getEngineModelGroups(systemInfo, {
      includeLocalCli: useLocalWhisper,
      asrProviders,
    });
    if (!groups.length) return; // 无可选：保持空，InlineConfigBar 展示「去下载模型」

    const currentValid = groups.some((g) =>
      isEngineModelSelected(g, {
        engine: formData.transcriptionEngine as TranscriptionEngine | undefined,
        model: formData.model,
        asrProviderId: formData.asrProviderId,
      }),
    );
    if (currentValid) return;

    const next = pickDefaultEngineModel(
      groups,
      formData.transcriptionEngine === 'parakeet'
        ? { engine: 'parakeet', model: formData.model }
        : (lastUsedTranscription ?? undefined),
    );
    if (next) {
      // 自动回填不是用户的选择：只改表单，不记为新任务默认值。
      correctValue('transcriptionEngine', next.engine);
      correctValue('model', next.model);
      correctValue('asrProviderId', next.asrProviderId ?? '');
    }
  }, [
    typeDef,
    systemInfo,
    systemInfoLoaded,
    providersLoaded,
    useLocalWhisper,
    asrProviders,
    lastUsedTranscription,
    formData?.transcriptionEngine,
    formData?.model,
    formData?.asrProviderId,
    correctValue,
    projectReady,
    configSnapshot,
  ]);

  // 「仅生成字幕」任务的源字幕就是最终交付物，不能停在 noSave（否则落盘成 `<视频名>_temp.srt`）。
  // 修正默认/历史残留的 noSave 或空值，下拉框也不再显示为空。规则与向导、设置面板、下载流水线共用。
  useEffect(() => {
    if (!projectReady || configSnapshot) return;
    if (!formData || Object.keys(formData).length === 0) return;
    const corrected = correctedSourceSrtSaveOption(
      typeDef?.taskType,
      formData.sourceSrtSaveOption,
    );
    if (corrected) {
      // 只对本页生效的修正：不能把 'fileName' 记进翻译类任务的默认值。
      correctValue('sourceSrtSaveOption', corrected);
    }
  }, [
    typeDef,
    formData?.sourceSrtSaveOption,
    correctValue,
    projectReady,
    configSnapshot,
  ]);

  // 新一轮任务开始时恢复完成横幅
  useEffect(() => {
    if (taskStatus === 'running') setBannerDismissed(false);
  }, [taskStatus]);

  const handleStatusChange = useCallback((status: string) => {
    setTaskStatus(status);
  }, []);

  const handleTaskDispatched = useCallback((effectiveFormData: any) => {
    setConfigSnapshot({ ...effectiveFormData });
  }, []);

  const handleViewModeChange = useCallback((mode: 'list' | 'grid') => {
    setViewMode(mode);
    window?.ipc?.invoke('setSettings', { taskViewMode: mode });
  }, []);

  const retrySubmission = useTaskSubmission();
  const handleRetryFiles = useCallback(
    async (retryFiles: any[]) => {
      if (retrySubmission.starting || configLocked || draftLoadError) return;
      try {
        if (
          currentRun &&
          !runConfigChanged &&
          !runInputsChanged &&
          ['failed', 'interrupted'].includes(currentRun.status)
        ) {
          await window.ipc.invoke('taskRuns:command', {
            projectId,
            expectedRunId: currentRun.runId,
            requestId: uuidv4(),
            command: 'retry',
          });
          return;
        }
        if (
          typeDef?.accepts === 'subtitle' &&
          retryFiles.some(
            (file) => !isSubtitleFile(file?.filePath?.toLowerCase()),
          )
        ) {
          toast.error(t('subtitleFilesRequired'));
          return;
        }
        const snapshot = buildTaskSnapshotFromConfig(
          currentRun ? formData : listFormData,
        );
        // A retry reproduces the configuration the task already ran with, so it never
        // asks again whether to use the embedded subtitles.
        const outcome = await retrySubmission.submit(
          {
            projectId,
            files: currentRun ? files : retryFiles,
            resumeLegacy: !currentRun,
            typeDef,
            formData: { ...snapshot, taskType: typeDef.taskType },
          },
          { promptEmbeddedSubtitles: false },
        );
        if (outcome.status === 'invalid') {
          toast.error(t(`readiness.${outcome.readiness.errors[0]}`));
          return;
        }
        if (outcome.status !== 'accepted') return;
        const status = await window.ipc.invoke('getTaskStatus', projectId);
        setTaskStatus(status || 'idle');
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
    },
    [
      listFormData,
      formData,
      runConfigChanged,
      runInputsChanged,
      projectId,
      typeDef,
      retrySubmission,
      configLocked,
      draftLoadError,
      t,
      currentRun,
      files,
    ],
  );

  const handleRetry = useCallback(
    (file: any) => handleRetryFiles([file]),
    [handleRetryFiles],
  );

  // ── 人工检查点：统计、放行、检查配音 ─────────────────────────────────────
  const reviewCounts = useMemo(() => {
    let subtitle = 0;
    let dubbing = 0;
    for (const file of files as any[]) {
      if (file?.subtitleGate === 'review') subtitle += 1;
      if (file?.dubbingGate === 'review') dubbing += 1;
    }
    return { subtitle, dubbing };
  }, [files]);

  /** 全部放行确认对话框的目标检查点（null=关闭） */
  const [releaseAllGate, setReleaseAllGate] = useState<
    'subtitle' | 'dubbing' | null
  >(null);
  const gateReleaseToken = useRef<object>();
  const [gateReleaseError, setGateReleaseError] = useState<string | null>(null);
  const [gateReleasing, setGateReleasing] = useState(false);
  const beforeReviewRelease = useRef<(() => Promise<boolean>) | null>(null);
  const [reviewSaving, setReviewSaving] = useState(false);
  const reviewSavingRef = useRef(false);
  const lastGateRelease = useRef<{
    gate: 'subtitle' | 'dubbing';
    fileUuids?: string[];
  }>();
  useEffect(() => {
    gateReleaseToken.current = undefined;
    setGateReleaseError(null);
    setGateReleasing(false);
    lastGateRelease.current = undefined;
    return () => {
      gateReleaseToken.current = undefined;
    };
  }, [projectId]);

  const handleReleaseGate = useCallback(
    async (gate: 'subtitle' | 'dubbing', fileUuids?: string[]) => {
      if (!projectId || gateReleaseToken.current) return false;
      const token = {};
      gateReleaseToken.current = token;
      lastGateRelease.current = { gate, fileUuids };
      setGateReleasing(true);
      setGateReleaseError(null);
      try {
        if (
          gate === 'subtitle' &&
          proofreadFile &&
          (!fileUuids || fileUuids.includes(proofreadFile.uuid))
        ) {
          if (!(await beforeReviewRelease.current?.())) return false;
        }
        await releasePipelineGate(
          {
            projectId,
            gate,
            fileUuids,
          },
          () => gateReleaseToken.current === token,
          setGateReleaseError,
          (ids) => {
            lastGateRelease.current = { gate, fileUuids: ids };
          },
        );
        setGateReleaseError(null);
        void window.ipc
          .invoke('getTaskStatus', projectId)
          .then((status) => {
            if (projectIdRef.current === projectId)
              setTaskStatus(status || 'idle');
          })
          .catch(() => {});
        return true;
      } catch (error) {
        if (gateReleaseToken.current === token)
          setGateReleaseError(
            error instanceof Error ? error.message : String(error),
          );
        return false;
      } finally {
        if (gateReleaseToken.current === token) {
          gateReleaseToken.current = undefined;
          setGateReleasing(false);
        }
      }
    },
    [projectId, proofreadFile],
  );

  const gateReleaseBanner = gateReleaseError && (
    <div
      role="alert"
      className="flex shrink-0 items-start gap-2 bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      <div className="min-w-0 flex-1">
        {t(
          gateReleasing
            ? 'common:gateRelease.pending'
            : 'common:gateRelease.failed',
        )}
        <details className="mt-1">
          <summary>{t('common:gateRelease.details')}</summary>
          <p className="break-words">{gateReleaseError}</p>
        </details>
      </div>
      <Button
        variant="outline"
        size="sm"
        disabled={gateReleasing}
        onClick={() => {
          const last = lastGateRelease.current;
          if (last) void handleReleaseGate(last.gate, last.fileUuids);
        }}
      >
        <RotateCcw className="mr-1 h-3 w-3" />
        {t('common:gateRelease.retry')}
      </Button>
    </div>
  );

  const handleInspectDubbing = useCallback(
    (file: any) => {
      if (!projectId) return;
      const params = new URLSearchParams();
      if (file?.dubbingSessionId) params.set('session', file.dubbingSessionId);
      params.set('gateProject', projectId);
      params.set('gateFile', file?.uuid || '');
      router.push(`/${locale}/dubbing?${params.toString()}`);
    },
    [projectId, router, locale],
  );

  /** 字幕校对点的待校清单（检查员包壳「放行并继续下一个」用） */
  const subtitleReviewQueue = useMemo(
    () => (files as any[]).filter((f) => f?.subtitleGate === 'review'),
    [files],
  );

  const handleReleaseAndNext = useCallback(async () => {
    if (!proofreadFile || reviewSavingRef.current) return;
    reviewSavingRef.current = true;
    setReviewSaving(true);
    try {
      if (!(await handleReleaseGate('subtitle', [proofreadFile.uuid]))) return;
      const next = subtitleReviewQueue.find(
        (f) => f.uuid !== proofreadFile.uuid,
      );
      setProofreadFile(next ?? null);
    } finally {
      reviewSavingRef.current = false;
      setReviewSaving(false);
    }
  }, [proofreadFile, subtitleReviewQueue, handleReleaseGate]);

  const handleRetryFailed = handleRetryFiles;

  const handleImport = useCallback(() => {
    if (importDisabled) return;
    const fileType = canAppendMidRun
      ? typeDef?.accepts === 'subtitle'
        ? 'srt'
        : 'media'
      : typeDef?.accepts === 'subtitle'
        ? 'srt'
        : typeDef?.needsModel
          ? 'media-and-manuscript'
          : 'media';
    window?.ipc?.send('openDialog', { dialogType: 'openDialog', fileType });
  }, [typeDef, importDisabled, canAppendMidRun]);

  const handleImportFolder = useCallback(() => {
    if (configLocked) return;
    const fileType =
      typeDef?.accepts === 'subtitle'
        ? 'srt'
        : typeDef?.needsModel
          ? 'media-and-manuscript'
          : 'media';
    window?.ipc?.send('openDialog', {
      dialogType: 'openDialog',
      fileType,
      directory: true,
    });
  }, [typeDef, configLocked]);

  // Cmd/Ctrl+O 导入文件（任务页范围）
  useHotkeys([
    { combo: 'mod+o', allowInInput: true, handler: () => handleImport() },
  ]);

  // 任务运行/取消中禁止破坏性列表操作（删行/清空），避免主进程仍处理已移除文件
  const queueBusy =
    configLocked ||
    taskStatus === 'running' ||
    taskStatus === 'paused' ||
    taskStatus === 'cancelling';

  const handleClearList = () => {
    if (!files.length || queueBusy) return;
    const prevFiles = files;
    const prevPool = manuscriptPool;
    setFiles([]);
    setManuscriptPool([]);
    setBannerDismissed(false);
    confirmOrUndo(t('listCleared'), () => {
      setFiles(prevFiles);
      setManuscriptPool(prevPool);
    });
  };

  // 移除单个文件：立即生效，5 秒内可撤销并按原位置恢复（与「清空列表」同一套交互）
  const announceFileRemoved = useCallback(
    (file: { fileName?: string; fileExtension?: string }, undo: () => void) =>
      confirmOrUndo(
        t('rowRemoved', {
          name: `${file.fileName ?? ''}${file.fileExtension ?? ''}`,
        }),
        undo,
      ),
    [confirmOrUndo, t],
  );
  const handleRemoveFile = useUndoableFileRemoval({
    files,
    setFiles,
    locked: queueBusy,
    projectIdRef,
    onRemoved: announceFileRemoved,
  });

  const handleProofread = useCallback(
    (file: IFiles) => {
      if (!resultTypeDef) return;
      const unavailableReason = getProofreadUnavailableReason(
        file,
        resultTypeDef,
      );
      if (unavailableReason === 'txt') {
        toast.info(t('row.proofreadTxtUnsupported'));
        return;
      }
      setProofreadFile(file);
    },
    [t, resultTypeDef],
  );

  const startRename = () => {
    setNameDraft(projectName || '');
    setEditingName(true);
  };

  const commitRename = async () => {
    setEditingName(false);
    const name = nameDraft.trim();
    if (!projectId || !name || name === projectName) return;
    const saved = await window?.ipc?.invoke('renameTaskProject', {
      id: projectId,
      name,
    });
    if (saved?.name) setProjectName(saved.name);
  };

  // 模式切换确认弹窗与暂存目标
  const [switchConfirmOpen, setSwitchConfirmOpen] = useState(false);
  const [pendingTargetSlug, setPendingTargetSlug] = useState<string | null>(
    null,
  );
  const [isSwitchingMode, setIsSwitchingMode] = useState(false);
  const switchingModeRef = useRef(false);

  const executeModeSwitch = useCallback(
    async (targetSlug: string, shouldClearFiles: boolean) => {
      const targetTypeDef = getTaskTypeBySlug(targetSlug);
      if (!targetTypeDef) return;

      switchingModeRef.current = true;
      setIsSwitchingMode(true);

      try {
        if (!(await persistence.save())) return;
        try {
          localStorage.setItem('lastSubtitleTaskType', targetSlug);
          window.dispatchEvent(
            new CustomEvent('last-subtitle-task-type-changed', {
              detail: targetSlug,
            }),
          );
        } catch {
          /* ignore */
        }

        if (shouldClearFiles) {
          if (projectId) {
            try {
              await window?.ipc?.invoke('deleteTaskProject', projectId);
            } catch {
              toast.error(t('modeSwitch.saveFailed'));
              return;
            }
          }
          setFiles([]);
          setBannerDismissed(false);
          loadedFilesRef.current = null;
          projectIdRef.current = null;
          setProjectId(null);
          setProjectName(null);
          form.setValue('taskType', targetTypeDef.taskType);
          await router.push(`/${locale}/tasks/${targetSlug}`);
        } else {
          if (projectId) {
            try {
              let saved;
              if (currentRun) {
                const previous = await window.ipc.invoke(
                  'taskRuns:getDraft',
                  projectId,
                );
                saved = await window.ipc.invoke('taskRuns:saveDraft', {
                  projectId,
                  expectedDraftRevision: previous?.revision || 0,
                  config: buildTaskSnapshotFromConfig(form.getValues(), {
                    taskType: targetTypeDef.taskType,
                  }),
                  files: files.map((file) => taskDraftInput(file, currentRun)),
                });
                setEditableRunId(null);
              } else {
                saved = await window?.ipc?.invoke('saveTaskProject', {
                  id: projectId,
                  taskType: targetTypeDef.taskType,
                  files,
                  taskDraft: {
                    config: buildTaskSnapshotFromConfig(form.getValues(), {
                      taskType: targetTypeDef.taskType,
                    }),
                    manuscripts: manuscriptPool,
                  },
                  preserveTaskProgress: true,
                });
              }
              if (!saved) {
                toast.error(t('modeSwitch.saveFailed'));
                return;
              }
            } catch (err) {
              console.error('Failed to save task project mode:', err);
              toast.error(t('modeSwitch.saveFailed'));
              return;
            }
          }
          const query = projectId
            ? `?project=${encodeURIComponent(projectId)}`
            : '';
          await router.push(`/${locale}/tasks/${targetSlug}${query}`);
        }
      } finally {
        switchingModeRef.current = false;
        setIsSwitchingMode(false);
      }
    },
    [
      locale,
      projectId,
      files,
      form,
      router,
      t,
      persistence.save,
      manuscriptPool,
      currentRun,
    ],
  );

  const handleModeChange = useCallback(
    async (targetSlug: string) => {
      if (targetSlug === slug) return;
      if (switchingModeRef.current || isSwitchingMode) return;
      if (queueBusy) {
        toast.warning(t('modeSwitch.busyHint'));
        return;
      }
      const targetTypeDef = getTaskTypeBySlug(targetSlug);
      if (!targetTypeDef || !typeDef) return;

      const isCurrentMedia = typeDef.accepts === 'media';
      const isTargetMedia = targetTypeDef.accepts === 'media';

      // 媒体与字幕不兼容且当前列表中存在文件
      if (isCurrentMedia !== isTargetMedia && files.length > 0) {
        setPendingTargetSlug(targetSlug);
        setSwitchConfirmOpen(true);
        return;
      }

      await executeModeSwitch(targetSlug, false);
    },
    [
      slug,
      isSwitchingMode,
      queueBusy,
      typeDef,
      files.length,
      t,
      executeModeSwitch,
    ],
  );

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!importDisabled) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    // 指针移到面板内的子元素上也会触发 dragleave；只有真正离开面板才收起浮层，
    // 否则拖动时浮层会随经过每一行/卡片而闪烁。
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragging(false);
  };

  const handleAssignManuscript = useCallback(
    (targetFile: IFiles, manuscriptPath: string, manuscriptName?: string) => {
      if (configLocked) return;
      if (manuscriptPath && manuscriptPath !== '__none__') {
        const name =
          manuscriptName ||
          manuscriptPath
            .split(/[\\/]/)
            .pop()
            ?.replace(/\.[^.]+$/, '') ||
          '';
        setManuscriptPool((prev) => {
          if (prev.some((f) => f.filePath === manuscriptPath)) return prev;
          return [
            ...prev,
            {
              uuid: uuidv4(),
              filePath: manuscriptPath,
              fileName: name,
              originPath: manuscriptPath,
              ext: manuscriptPath.split('.').pop() || '',
            } as unknown as IFiles,
          ];
        });
      }
      setFiles((prev) =>
        prev.map((f) => {
          if (f.uuid !== targetFile.uuid) return f;
          if (!manuscriptPath) {
            const next = { ...f };
            delete next.manuscriptPath;
            delete next.manuscriptName;
            return next;
          }
          return {
            ...f,
            manuscriptPath,
            manuscriptName:
              manuscriptPath === '__none__'
                ? ''
                : manuscriptName ||
                  manuscriptPath
                    .split(/[\\/]/)
                    .pop()
                    ?.replace(/\.[^.]+$/, '') ||
                  '',
          };
        }),
      );
    },
    [configLocked],
  );

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (!typeDef || importDisabled) return;

    const paths: string[] = [];
    const droppedFiles = e.dataTransfer.files;
    for (let i = 0; i < droppedFiles.length; i++) {
      // Electron 32+ 移除 File.path，优先 webUtils；旧 preload 场景回退 .path
      const filePath =
        window?.ipc?.getPathForFile?.(droppedFiles[i]) ??
        (droppedFiles[i] as any).path;
      if (filePath) {
        paths.push(filePath);
      }
    }

    if (paths.length > 0) {
      if (canAppendMidRun) {
        if (typeDef.accepts === 'subtitle') {
          const dropped = await window?.ipc?.invoke('getDroppedFiles', {
            files: paths,
            taskType: 'translate',
          });
          if (!dropped?.length) {
            toast.error(t('processing.midRunSubtitleOnly'));
          } else {
            appendFiles(dropped);
          }
        } else {
          const dropped = await window?.ipc?.invoke('getDroppedFiles', {
            files: paths,
            taskType: 'media',
          });
          if (!dropped?.length) {
            toast.error(t('processing.midRunMediaOnly'));
          } else {
            appendFiles(dropped);
          }
        }
        return;
      }
      if (typeDef.accepts === 'subtitle') {
        const dropped = await window?.ipc?.invoke('getDroppedFiles', {
          files: paths,
          taskType: 'translate',
        });
        appendFiles(dropped || []);
      } else {
        const [droppedMedia, droppedManuscript] = await Promise.all([
          window?.ipc?.invoke('getDroppedFiles', {
            files: paths,
            taskType: 'media',
          }),
          window?.ipc?.invoke('getDroppedFiles', {
            files: paths,
            taskType: 'manuscript',
          }),
        ]);
        handleIncomingMediaAndManuscripts(
          droppedMedia || [],
          droppedManuscript || [],
        );
      }
    }
  };

  // 将 IFiles 转换为 ProofreadEditor 需要的 PendingFile 格式（沿用原 home 逻辑）
  const pendingFileForProofread = useMemo(() => {
    if (!proofreadFile || !typeDef) return null;

    const isGenerateOnly = listFormData.taskType === 'generateOnly';

    const videoPath = isSubtitleFile(proofreadFile.filePath)
      ? undefined
      : proofreadFile.filePath;

    const sourceSubtitlePath =
      getProofreadSourcePath(proofreadFile) ||
      (isSubtitleFile(proofreadFile.filePath)
        ? proofreadFile.filePath
        : path.join(proofreadFile.directory, `${proofreadFile.fileName}.srt`));

    const targetSubtitlePath = isGenerateOnly
      ? undefined
      : proofreadFile.tempTranslatedSrtFile || proofreadFile.translatedSrtFile;

    const finalTargetPath = isGenerateOnly
      ? undefined
      : proofreadFile.translatedSrtFile;

    return {
      id: proofreadFile.uuid,
      videoPath,
      fileName: proofreadFile.fileName,
      selectedSource: sourceSubtitlePath,
      selectedTarget: targetSubtitlePath,
      sourceLanguage: listFormData.sourceLanguage,
      targetLanguage: listFormData.targetLanguage,
      status: 'proofreading' as const,
      finalTargetPath,
      translateContent: listFormData.translateContent,
      proofreadDataFile: proofreadFile.proofreadDataFile,
    };
  }, [proofreadFile, typeDef, listFormData]);

  const readiness =
    typeDef && dependencies.loaded
      ? validateTaskConfigReady({
          files,
          typeDef,
          formData: listFormData,
          systemInfo,
          providers,
          asrProviders,
          includeLocalCli: useLocalWhisper,
          whisperCommand: settings.whisperCommand,
        })
      : null;
  const readinessErrors =
    readiness?.errors.filter((error) => error !== 'files_required') || [];
  const suggestedProvider = providers.find(
    (provider) => provider.id === resolveDefaultTranslateProviderId(providers),
  );
  const readinessResource = readinessErrors.some((error) =>
    [
      'provider_required',
      'refine_provider_required',
      'translation_style_requires_ai',
    ].includes(error),
  )
    ? 'translation'
    : readinessErrors.some((error) =>
          [
            'model_required',
            'model_unavailable',
            'local_command_required',
            'speaker_diarization_unavailable',
          ].includes(error),
        )
      ? 'engines'
      : null;

  if (!typeDef) return null;
  if (!projectReady)
    return (
      <TaskLoadStatus
        project
        error={projectLoadError}
        loading={!projectLoadError}
        onRetry={() => setLoadAttempt((value) => value + 1)}
      />
    );

  if (!dependencies.loaded)
    return (
      <TaskLoadStatus
        error={dependencies.error}
        loading={dependencies.loading}
        onRetry={() => void dependencies.load()}
      />
    );

  // 向导任务标题：来自已存配方的任务显示配方名，否则按快照的实际流程
  // （配音/成片）命名，而非固定的字幕段类型
  const pipelineTitleKey = getPipelineTitleKey(formData, typeDef.accepts);
  const pageTitle =
    formData?.recipeName || t(`pageTitle.${pipelineTitleKey ?? typeDef.slug}`);

  if (proofreadFile && pendingFileForProofread) {
    // 检查员包壳：停靠在字幕校对点的文件叠加「放行并继续」动线（流式审片）
    const atSubtitleGate = (proofreadFile as any).subtitleGate === 'review';
    const queueIndex = subtitleReviewQueue.findIndex(
      (f) => f.uuid === proofreadFile.uuid,
    );
    return (
      <div className="flex h-full flex-col gap-2 p-4">
        {gateReleaseBanner}
        {atSubtitleGate && (
          <div className="flex flex-none flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/[0.06] px-3 py-2">
            <Diamond className="h-3.5 w-3.5 flex-none text-warning" />
            <span className="min-w-0 flex-1 truncate text-xs font-medium">
              {t('gate.inspectorLabel', {
                index: Math.max(queueIndex, 0) + 1,
                total: subtitleReviewQueue.length,
              })}
              <span className="ml-2 text-muted-foreground">
                {proofreadFile.fileName}
                {proofreadFile.fileExtension}
              </span>
            </span>
            <Button
              size="sm"
              className="h-7 gap-1 text-xs"
              disabled={gateReleasing || reviewSaving}
              onClick={handleReleaseAndNext}
            >
              <Play className="h-3 w-3" />
              {subtitleReviewQueue.length > 1
                ? t('gate.releaseAndNext')
                : t('gate.releaseAndFinish')}
            </Button>
          </div>
        )}
        <div
          className="min-h-0 flex-1"
          ref={(node) => {
            if (node) node.inert = reviewSaving || gateReleasing;
          }}
        >
          <ProofreadEditor
            beforeReleaseRef={beforeReviewRelease}
            projectId={projectId || undefined}
            file={pendingFileForProofread}
            onMarkComplete={() => setProofreadFile(null)}
            onBack={() => setProofreadFile(null)}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-2.5 p-3 overflow-hidden">
      {gateReleaseBanner}
      {persistence.error && (
        <div
          role="alert"
          className="flex flex-none items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <div className="min-w-0 flex-1">
            {t('projectSave.failed')}
            <details className="text-xs">
              <summary>{t('projectSave.details')}</summary>
              <p className="break-words">{persistence.error}</p>
            </details>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void persistence.save()}
          >
            {t('projectSave.retry')}
          </Button>
        </div>
      )}
      <div className="flex flex-col items-stretch justify-between gap-2 flex-shrink-0 xl:flex-row xl:items-center xl:gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 flex-shrink-0"
                  aria-label={t('backToLaunchpad')}
                  onClick={() => router.push(`/${locale}/home`)}
                >
                  <ArrowLeft className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t('backToLaunchpad')}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
          {pipelineTitleKey ? (
            <h1
              className="min-w-0 shrink truncate text-base font-semibold"
              title={pageTitle}
              data-testid="task-pipeline-title"
            >
              {pageTitle}
            </h1>
          ) : (
            <Tabs
              value={slug}
              onValueChange={handleModeChange}
              className="shrink-0"
            >
              <TabsList className="h-8">
                <TabsTrigger
                  value="generate-translate"
                  disabled={queueBusy || isSwitchingMode}
                  className="h-7 text-xs px-2.5 sm:px-3"
                >
                  {t('pageTitle.generate-translate')}
                </TabsTrigger>
                <TabsTrigger
                  value="generate"
                  disabled={queueBusy || isSwitchingMode}
                  className="h-7 text-xs px-2.5 sm:px-3"
                >
                  {t('pageTitle.generate')}
                </TabsTrigger>
                <TabsTrigger
                  value="translate"
                  disabled={queueBusy || isSwitchingMode}
                  className="h-7 text-xs px-2.5 sm:px-3"
                >
                  {t('pageTitle.translate')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          )}
          {editingName ? (
            <div className="flex items-center gap-1 min-w-0">
              <Input
                autoFocus
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitRename();
                  if (e.key === 'Escape') setEditingName(false);
                }}
                onBlur={commitRename}
                className="h-7 w-56 text-xs"
              />
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 flex-shrink-0"
                aria-label={t('renameTask')}
                onMouseDown={(e) => e.preventDefault()}
                onClick={commitRename}
              >
                <Check className="h-3.5 w-3.5" />
              </Button>
            </div>
          ) : projectName ? (
            <div className="group/name flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
              <span
                className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                title={projectName}
              >
                {projectName}
              </span>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 flex-shrink-0 opacity-0 group-hover/name:opacity-100 transition-opacity"
                aria-label={t('renameTask')}
                onClick={startRename}
              >
                <Pencil className="h-3 w-3" />
              </Button>
            </div>
          ) : (
            <span className="text-xs text-muted-foreground whitespace-nowrap truncate">
              {t('newTaskHint')}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs gap-1.5"
            onClick={handleImport}
            disabled={importDisabled}
            title={
              canAppendMidRun
                ? t(
                    typeDef?.accepts === 'subtitle'
                      ? 'processing.midRunImportSubtitleTip'
                      : 'processing.midRunImportMediaTip',
                  )
                : undefined
            }
          >
            <Import className="h-3.5 w-3.5" />
            {t('import')}
          </Button>
          <Button
            variant="outline"
            size="icon"
            className="h-8 w-8"
            aria-label={t('importFolder')}
            title={t('importFolder')}
            onClick={handleImportFolder}
            disabled={configLocked}
          >
            <FolderOpen className="h-3.5 w-3.5" />
          </Button>
          <div className="flex items-center rounded-md border p-0.5">
            <Button
              variant={viewMode === 'list' ? 'secondary' : 'ghost'}
              size="icon"
              className="h-7 w-7"
              aria-label={t('view.list')}
              onClick={() => handleViewModeChange('list')}
            >
              <List className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant={viewMode === 'grid' ? 'secondary' : 'ghost'}
              size="icon"
              className="h-7 w-7"
              aria-label={t('view.grid')}
              onClick={() => handleViewModeChange('grid')}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
            </Button>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs gap-1.5"
            onClick={handleClearList}
            disabled={!files.length || queueBusy}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t('clearList')}
          </Button>
          {(() => {
            const hasActiveManuscript = Boolean(
              formData?.manuscriptPath &&
                formData.manuscriptPath !== '__none__',
            );
            return (
              <Button
                variant="outline"
                size="sm"
                className="relative h-8 text-xs gap-1.5"
                onClick={() => openSettings()}
                disabled={configLocked}
                title={
                  hasActiveManuscript
                    ? `${t('settings.title')} (${t('manuscript.label')})`
                    : t('settings.title')
                }
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                {t('settings.title')}
                {hasActiveManuscript && (
                  <span
                    className="absolute -top-1 -right-1 flex h-2 w-2 rounded-full bg-primary"
                    aria-hidden="true"
                  />
                )}
              </Button>
            );
          })()}
        </div>
      </div>

      <div className="flex-shrink-0">
        {router.query.project && !projectIdRef.current ? (
          <div className="h-12 w-full animate-pulse rounded-lg border bg-muted/20" />
        ) : (
          <TaskConfigSections
            key={projectId}
            form={form}
            formData={formData}
            disabled={configLocked}
            composePreferences={
              configLocked
                ? currentRun?.resolvedConfig.mergePreferences
                : undefined
            }
          >
            <InlineConfigBar
              disabled={configLocked}
              form={form}
              formData={formData}
              systemInfo={systemInfo}
              providers={providers}
              asrProviders={asrProviders as any}
              typeDef={typeDef}
              useLocalWhisper={useLocalWhisper}
              refineOpen={refinePopoverOpen}
              onRefineOpenChange={setRefinePopoverOpen}
              summaryOpen={summaryPopoverOpen}
              onSummaryOpenChange={setSummaryPopoverOpen}
              onOpenSettings={openSettings}
            />
          </TaskConfigSections>
        )}
      </div>

      <CompletionBanner
        files={files}
        typeDef={resultTypeDef!}
        formData={listFormData}
        taskStatus={taskStatus}
        dismissed={bannerDismissed}
        projectId={projectId}
        onDismiss={() => setBannerDismissed(true)}
        onProofread={handleProofread}
        onRetryFailed={handleRetryFailed}
        retryDisabled={configLocked || Boolean(draftLoadError)}
      />

      {/* 人工检查点聚合操作条：有停靠文件时常驻 */}
      {(reviewCounts.subtitle > 0 || reviewCounts.dubbing > 0) && (
        <div className="flex flex-shrink-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-warning/40 bg-warning/[0.06] px-4 py-2.5">
          <Diamond className="h-4 w-4 flex-none text-warning" />
          <div className="min-w-0 flex-1 space-y-0.5 text-sm">
            {reviewCounts.subtitle > 0 && (
              <p className="font-medium">
                {t('gate.barSubtitle', { count: reviewCounts.subtitle })}
              </p>
            )}
            {reviewCounts.dubbing > 0 && (
              <p className="font-medium">
                {t('gate.barDubbing', { count: reviewCounts.dubbing })}
              </p>
            )}
          </div>
          <div className="flex flex-none items-center gap-2">
            {reviewCounts.subtitle > 0 && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  onClick={() => {
                    const first = subtitleReviewQueue[0];
                    if (first) setProofreadFile(first);
                  }}
                >
                  <Edit2 className="h-3 w-3" />
                  {t('gate.reviewOneByOne')}
                </Button>
                <Button
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  onClick={() => setReleaseAllGate('subtitle')}
                >
                  <Play className="h-3 w-3" />
                  {t('gate.releaseAll')}
                </Button>
              </>
            )}
            {reviewCounts.dubbing > 0 && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  onClick={() => {
                    const first = (files as any[]).find(
                      (f) => f?.dubbingGate === 'review',
                    );
                    if (first) handleInspectDubbing(first);
                  }}
                >
                  <AudioLines className="h-3 w-3" />
                  {t('gate.inspectDubbing')}
                </Button>
                <Button
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  onClick={() => setReleaseAllGate('dubbing')}
                >
                  <Play className="h-3 w-3" />
                  {t('gate.releaseAll')}
                </Button>
              </>
            )}
          </div>
        </div>
      )}

      <div
        data-testid="task-list-panel"
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg bg-muted/40 p-2.5"
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
      >
        {/* 拖入提示是脱离文档流的浮层：不占位，列表内容不会因为边框出现而重排 */}
        <div
          aria-hidden="true"
          data-testid="task-list-drop-overlay"
          className={cn(
            'pointer-events-none absolute inset-0 z-10 rounded-lg border-2 border-dashed border-primary bg-primary/5 opacity-0 transition-opacity',
            isDragging && 'opacity-100',
          )}
        />
        <ScrollArea
          className="flex-1 min-h-0"
          viewportRef={taskListViewportRef}
        >
          {viewMode === 'grid' ? (
            <TaskGridList
              inputsLocked={configLocked}
              files={files}
              typeDef={resultTypeDef!}
              formData={listFormData}
              taskStatus={taskStatus}
              manuscriptPool={manuscriptPool}
              onProofread={handleProofread}
              onDelete={handleRemoveFile}
              onRetry={handleRetry}
              onReleaseGate={(file, gate) =>
                handleReleaseGate(gate, [file.uuid])
              }
              onInspectDubbing={handleInspectDubbing}
              onAssignManuscript={handleAssignManuscript}
              onImport={handleImport}
              onImportFolder={handleImportFolder}
            />
          ) : (
            <TaskRowList
              scrollElementRef={taskListViewportRef}
              inputsLocked={configLocked}
              files={files}
              typeDef={resultTypeDef!}
              formData={listFormData}
              taskStatus={taskStatus}
              manuscriptPool={manuscriptPool}
              onProofread={handleProofread}
              onDelete={handleRemoveFile}
              onRetry={handleRetry}
              onReleaseGate={(file, gate) =>
                handleReleaseGate(gate, [file.uuid])
              }
              onInspectDubbing={handleInspectDubbing}
              onAssignManuscript={handleAssignManuscript}
              onImport={handleImport}
              onImportFolder={handleImportFolder}
            />
          )}
        </ScrollArea>
        {files.length > 0 &&
          !configSnapshot &&
          taskStatus !== 'running' &&
          readinessErrors.length > 0 && (
            <div
              role="status"
              className="mt-2 flex flex-wrap items-center gap-2 text-xs text-warning"
            >
              {readinessErrors.map((error) => (
                <span key={error}>{t(`readiness.${error}`)}</span>
              ))}
              {readinessErrors.includes('provider_required') &&
                suggestedProvider &&
                !configSnapshot && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      form.setValue('translateProvider', suggestedProvider.id, {
                        shouldDirty: true,
                      })
                    }
                  >
                    {tHome('useTranslationService', {
                      name: suggestedProvider.name,
                    })}
                  </Button>
                )}
              {readinessResource && (
                <Link
                  className="underline"
                  href={`/${locale}/${readinessResource}`}
                >
                  {tHome('configureTaskResources')}
                </Link>
              )}
            </div>
          )}
        <div className="mt-3 flex items-center justify-between flex-shrink-0">
          <span className="text-xs text-muted-foreground">
            {currentRun
              ? canAppendMidRun
                ? t('processing.configLockedAppendable')
                : canAppendNewFilesOnly
                  ? t('processing.pendingNewFilesHint', {
                      count: pendingNewFiles.length,
                    })
                  : t(
                      configLocked
                        ? 'processing.configLocked'
                        : 'processing.adjustAndRepeat',
                    )
              : files.length > 0
                ? t('taskCount', { count: files.length })
                : ''}
          </span>
          <TaskControls
            allowRetry={!runConfigChanged && !runInputsChanged}
            preferStartLabel={canAppendNewFilesOnly}
            ready={
              projectReady &&
              dependencies.loaded &&
              !configLocked &&
              !draftLoadError &&
              (Boolean(currentRun) ||
                Boolean(configSnapshot) ||
                Boolean(readiness?.valid))
            }
            beforeStart={persistence.save}
            promptEmbeddedSubtitles={!currentRun}
            formData={formData}
            files={files}
            typeDef={typeDef}
            projectId={projectId}
            onOpenRefine={() => {
              setRefinePopoverOpen(true);
              const el = document.getElementById('ai-refine-control-container');
              el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }}
            onOpenSummary={() => {
              setSummaryPopoverOpen(true);
              const el = document.getElementById('summary-control-container');
              el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }}
            onStatusChange={handleStatusChange}
            onTaskDispatched={handleTaskDispatched}
            autoStart={
              autoStartPending &&
              configLoaded &&
              (!router.query.project || Boolean(projectIdRef.current))
            }
          />
        </div>
      </div>

      {draftLoadError && (
        <div role="alert" className="text-sm text-destructive">
          {draftLoadError}
          <Button
            variant="outline"
            size="sm"
            onClick={() => setLoadAttempt((value) => value + 1)}
          >
            {t('projectSave.retry')}
          </Button>
        </div>
      )}
      <LogPanel className="flex-shrink-0" projectId={projectId} />
      {retrySubmission.dialog}

      <TaskSettingsSheet
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        form={form}
        formData={formData}
        typeDef={typeDef}
        tab={settingsTab}
        onTabChange={setSettingsTab}
      />

      {/* 全部放行二次确认（含文件数） */}
      <AlertDialog
        open={releaseAllGate !== null}
        onOpenChange={(open) => {
          if (!open) setReleaseAllGate(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('gate.releaseAllTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('gate.releaseAllDesc', {
                count:
                  releaseAllGate === 'subtitle'
                    ? reviewCounts.subtitle
                    : reviewCounts.dubbing,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('gate.releaseAllCancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (releaseAllGate) handleReleaseGate(releaseAllGate);
                setReleaseAllGate(null);
              }}
            >
              {t('gate.releaseAllConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 模式切换确认弹窗（媒体与字幕不兼容时） */}
      <AlertDialog
        open={switchConfirmOpen}
        onOpenChange={(open) => {
          setSwitchConfirmOpen(open);
          if (!open) setPendingTargetSlug(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('modeSwitch.confirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('modeSwitch.incompatibleDesc')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setPendingTargetSlug(null)}>
              {t('modeSwitch.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (pendingTargetSlug) {
                  executeModeSwitch(pendingTargetSlug, true);
                  setPendingTargetSlug(null);
                }
              }}
            >
              {t('modeSwitch.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {cloudConsent.dialog}
    </div>
  );
}

export function getStaticPaths() {
  const locales = ['en', 'zh'];
  return {
    fallback: false,
    paths: locales.flatMap((locale) =>
      TASK_TYPES.map((type) => ({
        params: { locale, type: type.slug },
      })),
    ),
  };
}

export async function getStaticProps(context) {
  return {
    // translateControl：「生成摘要」弹层里的摘要提示词编辑弹窗所需
    props: await getI18nProperties(context, [
      'common',
      'home',
      'tasks',
      'dubbing',
      'subtitleMerge',
      'translateControl',
    ]),
  };
}
