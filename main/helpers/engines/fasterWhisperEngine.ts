import fs from 'fs';
import path from 'node:path';
import type { EngineStatus, PyEngineManifest } from '../../../types/engine';
import {
  isRuntimeInstalled,
  readEngineManifest,
  normalizePyEngineVariant,
  getParkedVariant,
} from '../pythonRuntime/paths';
import {
  getFasterWhisperModelsPath,
  inspectCt2ModelSnapshot,
  resolveCt2ModelSnapshotDir,
} from '../modelCatalog';
import { formatSrtContent } from '../fileUtils';
import { logMessage, store } from '../storeManager';
import { getPythonRuntimeManager } from '../pythonRuntime';
import {
  subtitleCueFromSegment,
  trimSubtitleTrailingSilence,
} from '../subtitleTiming';
import {
  composeWordCues,
  getSubtitleCueOptions,
  wordsToTriples,
  resplitSubtitleCues,
  type TokenTriple,
  type TimedWord,
} from '../subtitleSegmentation';
import { writeWordTimelineSidecar } from '../wordTimelineSidecar';
import { refineWordsFromTimedWords } from '../subtitleRefine';
import {
  getTaskContext,
  isTaskCancelledError,
  TaskCancelledError,
} from '../taskContext';
import { toFasterWhisperModel } from './modelMap';
import {
  getNumericSetting,
  getWhisperLanguage,
  getFasterWhisperAntiRepetitionParams,
} from './transcribeShared';
import { resolveEffectiveSettings } from './outcomePresets';
import type { TranscribeContext, TranscriptionEngineAdapter } from './types';
import { buildFasterWhisperAdvancedParams } from '../../../types/transcriptionParams';

/**
 * 判定是否为 CUDA 运行库（cuBLAS/cuDNN/cudart）缺失或无法加载类错误。
 * 典型：CTranslate2 抛 "Library cublas64_12.dll is not found or cannot be loaded"。
 */
function isCudaRuntimeError(error: unknown): boolean {
  const msg = (
    error instanceof Error ? error.message : String(error ?? '')
  ).toLowerCase();
  if (!msg) return false;
  return (
    msg.includes('cublas') ||
    msg.includes('cudnn') ||
    msg.includes('cudart') ||
    msg.includes('cuda')
  );
}

/**
 * CUDA 运行库不可用时面向用户的可操作提示：引导改用 CPU 设备或更换引擎。
 */
function formatCudaRuntimeHint(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  return `faster-whisper GPU(CUDA) 加速所需的运行库（cuBLAS/cuDNN）缺失或无法加载，无法使用 CUDA。请在「资源中心 → 引擎 → faster-whisper」将「计算设备」改为 CPU，或改用其他转写引擎。原始错误：${raw}`;
}

/** 在途转写 id 集合：任务级并发下可能同时存在多个（排队+执行），取消须精确到 id。 */
const activeFasterWhisperTranscribeIds = new Set<string>();

function cancelFasterWhisperTranscription(): void {
  const manager = getPythonRuntimeManager();
  activeFasterWhisperTranscribeIds.forEach((id) => manager.cancel(id));
  activeFasterWhisperTranscribeIds.clear();
}

/**
 * 安装版本展示：优先真实 engineVersion；老安装（version='latest'）回退 sha256 短哈希，
 * 避免显示无意义的 "vlatest"。
 */
function formatInstalledVersion(
  manifest: PyEngineManifest | null,
): string | undefined {
  if (!manifest) return undefined;
  if (manifest.engineVersion) return manifest.engineVersion;
  if (manifest.version && manifest.version !== 'latest')
    return manifest.version;
  if (manifest.sha256) return manifest.sha256.slice(0, 7);
  return undefined;
}

/**
 * 批次预热：在音频抽取的同时，让 sidecar 预加载所选 CT2 模型并写满 _model_cache，
 * 使首个 transcribe 直接命中。sidecar 为「先加载模型、再发 progress(0%)」，且重依赖
 * （ctranslate2/av/tokenizers）已惰性推迟到首个 transcribe/preload；若不预热，首个文件
 * 会把导入 + 模型加载的冷启动成本全压在关键路径上，表现为长时间「卡在 0% 无进度」
 * （取消重试因缓存命中而恢复）。预热与 ffmpeg 抽取并行，失败一律非致命。
 *
 * 参数（model/device/compute_type/download_root）必须与 transcribe 完全一致，
 * 否则 _get_model 的缓存 key 不匹配、预热白做。
 */
function prewarmFasterWhisper(formData: Record<string, unknown>): void {
  try {
    if (!isRuntimeInstalled('faster-whisper')) return;
    const { model } = formData as { model?: string };
    const modelId = toFasterWhisperModel(model);
    const modelSnapshotDir = resolveCt2ModelSnapshotDir(modelId);
    if (!modelSnapshotDir) return;
    const settings = store.get('settings');
    const params = {
      engine: 'faster_whisper',
      model: modelSnapshotDir,
      local_files_only: true,
      download_root: getFasterWhisperModelsPath(),
      device: settings.fasterWhisperDevice || 'auto',
      compute_type: settings.fasterWhisperComputeType || 'auto',
    };
    const manager = getPythonRuntimeManager();
    // taskProcessor 在 ensureStarted('faster-whisper') 成功后才调用本函数，
    // 此处再确认一次 sidecar 在跑且正服务 faster-whisper，避免引擎已被切走时空发。
    if (manager.activeEngineId !== 'faster-whisper' || !manager.isRunning)
      return;
    // 预加载在 sidecar worker 线程进行，给足冗余超时；任何错误（含旧引擎
    // method_not_found）都吞掉——首个 transcribe 仍会按需加载，预热只是优化。
    manager
      .request('preload', params, { timeoutMs: 10 * 60_000 })
      .then(() => logMessage('faster-whisper model prewarm done', 'info'))
      .catch((error) =>
        logMessage(`faster-whisper model prewarm skipped: ${error}`, 'warning'),
      );
    logMessage('faster-whisper model prewarm started', 'info');
  } catch (error) {
    logMessage(`faster-whisper prewarm error (non-fatal): ${error}`, 'warning');
  }
}

/**
 * 使用 Python sidecar 中的 faster-whisper 生成字幕。
 * 取消与内置 whisper 一致走 AbortSignal：信号触发即通知 sidecar 逐段取消。
 */
async function transcribeFasterWhisper(
  ctx: TranscribeContext,
): Promise<string> {
  const { event, file, formData } = ctx;
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'loading' });

  const { tempAudioFile, srtFile } = file;
  const { model, sourceLanguage, prompt } = formData as {
    model?: string;
    sourceLanguage?: string;
    prompt?: string;
  };
  // 逐任务运行时派生（字幕效果档位 → useVAD / 抗重复参数包），不回写全局。
  const settings = resolveEffectiveSettings(
    formData,
    store.get('settings') as Record<string, unknown>,
  );

  const manager = getPythonRuntimeManager();
  let engineInfo;
  try {
    engineInfo = await manager.ensureStarted('faster-whisper');
  } catch (error) {
    throw new Error(
      `faster-whisper engine unavailable: ${error?.message || error}`,
    );
  }
  if (!engineInfo?.engines?.faster_whisper) {
    throw new Error(
      'faster-whisper is not available in the python engine runtime',
    );
  }

  const modelId = toFasterWhisperModel(model);
  const modelInspection = inspectCt2ModelSnapshot(modelId);
  const modelSnapshotDir = modelInspection.snapshotDir;
  if (!modelSnapshotDir) {
    if (modelInspection.incompleteSnapshotDir) {
      throw new Error(
        `faster-whisper model "${modelId}" is incomplete (${modelInspection.issues.join(', ')}). Download it again from Resource Hub > Models to repair the missing files; deleting it first is not required.`,
      );
    }
    throw new Error(
      `faster-whisper model "${modelId}" not found in ${getFasterWhisperModelsPath()}. Download it from Resource Hub > Models.`,
    );
  }
  const configuredDevice = (settings.fasterWhisperDevice || 'auto') as
    | 'auto'
    | 'cpu'
    | 'cuda';
  // device 逐次尝试注入，便于 CUDA 运行库缺失时回退 CPU 重试；其余参数对各设备一致。
  const baseParams = {
    engine: 'faster_whisper',
    audio_file: tempAudioFile,
    model: modelSnapshotDir,
    local_files_only: true,
    download_root: getFasterWhisperModelsPath(),
    language: getWhisperLanguage(sourceLanguage),
    compute_type: settings.fasterWhisperComputeType || 'auto',
    initial_prompt: prompt || '',
    // faster-whisper #1119：开启词级时间戳，让 segment.end 对齐到真实末词，
    // 避免开 VAD 时段尾时间被拉到下一段开头。旧 sidecar 忽略该参数也无害。
    word_timestamps: true,
    speech_review: true,
    vad: settings.useVAD !== false,
    vad_threshold: getNumericSetting(settings.vadThreshold, 0.5),
    vad_min_speech_duration_ms: getNumericSetting(
      settings.vadMinSpeechDuration,
      250,
    ),
    vad_min_silence_duration_ms: getNumericSetting(
      settings.vadMinSilenceDuration,
      100,
    ),
    // SmartSub 约定 0 = 不限制；sidecar 会映射为 faster-whisper 的 inf。
    vad_max_speech_duration_s: getNumericSetting(
      settings.vadMaxSpeechDuration,
      0,
    ),
    vad_speech_pad_ms: getNumericSetting(settings.vadSpeechPad, 200),
    // 抗幻觉/抗重复参数（仅开关开启时注入；关闭则不下发，sidecar 回落默认）。
    ...getFasterWhisperAntiRepetitionParams(settings),
    // 任务级高级解码参数：只下发新版 sidecar 契约支持且通过类型/范围校验的显式值；
    // 未设置或非法值保持缺键，完整保留 faster-whisper 默认行为。旧 runtime 可能
    // 忽略新增字段，UI 会明确提示用户先更新。
    ...buildFasterWhisperAdvancedParams(formData),
  };

  // CUDA 回退 CPU 时，GPU 专用精度会导致 CPU 初始化失败，此时回落 auto。
  const GPU_ONLY_COMPUTE_TYPES = new Set([
    'float16',
    'bfloat16',
    'int8_float16',
    'int8_bfloat16',
  ]);

  const signal = ctx.signal ?? getTaskContext()?.signal;

  // 单次转写尝试：按指定 device 下发，内含进度回传与取消处理。
  const runAttempt = async (
    device: 'auto' | 'cpu' | 'cuda',
    computeTypeOverride?: string,
  ) => {
    const params = {
      ...baseParams,
      device,
      compute_type: computeTypeOverride ?? baseParams.compute_type,
    };
    logMessage(
      `fasterWhisperParams: ${JSON.stringify(params, null, 2)}`,
      'info',
    );
    ctx.onActivity?.({
      phase: 'preparing',
      units: [],
      processedSeconds: undefined,
    });
    event.sender.send('taskProgressChange', file, 'extractSubtitle', 0);

    // 诊断：记录「下发 transcribe → sidecar 首个 progress」的墙钟间隔。首任务卡 0% 时，
    // 这段间隔即为 sidecar 侧导入重依赖 + 加载模型（或等待 preload 占用的模型锁）的耗时；
    // 配合 sidecar 端 [py-engine] 日志即可定位卡在哪一步。
    const dispatchAt = Date.now();
    logMessage(
      `faster-whisper: dispatching transcribe to sidecar (device=${device})`,
      'info',
    );
    let firstProgressLogged = false;
    const { id, result } = manager.transcribe(params, {
      onSegment: (segment) => {
        if (!signal?.aborted && Number.isFinite(segment.end))
          ctx.onActivity?.({
            phase: 'recognizing',
            processedSeconds: segment.end,
            durationSeconds: (file as any).duration,
          });
      },
      onReview: ({ stage, completed, total }) => {
        if (signal?.aborted) return;
        ctx.onActivity?.({
          phase: 'reviewing',
          completed,
          total,
          unit: 'chunks',
        });
        file.speechReviewStage = stage;
        event.sender.send('taskFileChange', { ...file });
      },
      onProgress: (percent) => {
        if (signal?.aborted) return;
        // 语音复核期间（长音频的 VAD 扫描尤其久）sidecar 只发 progress、不发 review，
        // 这里同样要刷新活动时间，否则 60 秒后界面会提示「暂未收到新的处理进度」。
        ctx.onActivity?.({
          phase: file.speechReviewStage ? 'reviewing' : 'recognizing',
        });
        if (!firstProgressLogged) {
          firstProgressLogged = true;
          logMessage(
            `faster-whisper: first progress from sidecar after ${Date.now() - dispatchAt}ms`,
            'info',
          );
        }
        event.sender.send(
          'taskProgressChange',
          file,
          'extractSubtitle',
          percent,
        );
      },
    });
    activeFasterWhisperTranscribeIds.add(id);

    const onAbort = () => {
      if (activeFasterWhisperTranscribeIds.has(id)) manager.cancel(id);
    };
    if (signal?.aborted) {
      manager.cancel(id);
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }

    try {
      return await result;
    } catch (error) {
      // 用户取消：sidecar 回 {code:'cancelled'}。转成取消语义，避免被标记为转写错误。
      if (
        signal?.aborted ||
        (error as { code?: string })?.code === 'cancelled'
      ) {
        throw new TaskCancelledError();
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      activeFasterWhisperTranscribeIds.delete(id);
    }
  };

  let transcription;
  try {
    transcription = await runAttempt(configuredDevice);
  } catch (error) {
    if (isTaskCancelledError(error)) throw error;
    // CUDA 运行库（cuBLAS/cuDNN）缺失或加载失败：
    // device=auto 时自动回退 CPU 重试一次；显式选 cuda 则给出可操作的中文提示。
    if (isCudaRuntimeError(error)) {
      if (configuredDevice === 'auto') {
        logMessage(
          `faster-whisper: CUDA 运行库加载失败，自动回退 CPU 重试（原始错误：${
            error instanceof Error ? error.message : String(error)
          }）`,
          'warning',
        );
        try {
          const fallbackComputeType = GPU_ONLY_COMPUTE_TYPES.has(
            String(baseParams.compute_type),
          )
            ? 'auto'
            : undefined;
          transcription = await runAttempt('cpu', fallbackComputeType);
        } catch (cpuError) {
          if (isTaskCancelledError(cpuError)) throw cpuError;
          throw new Error(formatCudaRuntimeHint(cpuError));
        }
      } else {
        throw new Error(formatCudaRuntimeHint(error));
      }
    } else {
      throw error;
    }
  }

  // 边界：转写正常返回但此刻已被取消，同样按取消处理，避免写出半截字幕。
  if (signal?.aborted) {
    throw new TaskCancelledError();
  }

  // Explicit task limits use real word times when available. Legacy defaults
  // retain native segment boundaries; missing word times use segment fallback.
  ctx.onActivity?.({ phase: 'organizing', units: [] });
  const segments = transcription?.segments || [];
  file.speechReviewStage = undefined;
  const review = transcription?.speechReview;
  if (review && transcription.beforeReviewSegments) {
    // Different tasks can share the same extracted WAV. Keep each task's
    // original recognition available when a later task uses another model.
    const reviewBase = getTaskContext()?.stageOutputDirectory
      ? path.join(getTaskContext()!.stageOutputDirectory!, 'speech')
      : `${tempAudioFile}.${file.uuid.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const reviewPath = `${reviewBase}.review.json`;
    try {
      await fs.promises.writeFile(
        reviewPath,
        JSON.stringify({
          version: 1,
          engine: 'fasterWhisper',
          originalSegments: transcription.beforeReviewSegments,
          review,
        }),
      );
      file.speechReviewFile = reviewPath;
      if (review.recovered || review.retimed) {
        const originalPath = `${reviewBase}.before-review.srt`;
        await fs.promises.writeFile(
          originalPath,
          formatSrtContent(
            transcription.beforeReviewSegments.map(subtitleCueFromSegment),
          ),
        );
        file.speechReviewOriginalFile = originalPath;
      }
    } catch (error) {
      logMessage(`speech review audit save failed: ${error}`, 'warning');
    }
  }
  file.speechReviewSummary = review
    ? {
        status: review.status,
        checked: review.checked,
        recovered: review.recovered,
        retimed: review.retimed,
        pending: review.pending,
        changes: review.changes?.map(({ start, end, original, text }) => ({
          start,
          end,
          original,
          text,
        })),
      }
    : undefined;
  ctx.onDiagnostics?.({
    vadAvailable: false,
    reviewSpeechSegments: transcription?.reviewSpeechSegments?.map((s) => ({
      startMs: s.start * 1000,
      endMs: s.end * 1000,
    })),
    reviewCompleted: review?.status === 'complete',
    reviewPending: review?.unresolved?.map((s) => ({
      startMs: s.start * 1000,
      endMs: s.end * 1000,
      suggestedText: s.suggestedText,
      originalText: s.originalText,
      issue: s.issue,
    })),
    wordSegments: segments.flatMap((segment: any) =>
      (segment?.words || []).map((word: any) => ({
        startMs: Number(word.start) * 1000,
        endMs: Number(word.end) * 1000,
      })),
    ),
  });
  const cueOptions = getSubtitleCueOptions(formData as Record<string, unknown>);
  let subtitles;
  if (
    cueOptions &&
    (Number.isFinite(cueOptions.maxWidth) ||
      cueOptions.maxDurationSeconds !== undefined ||
      cueOptions.maxGapSeconds !== undefined ||
      formData.preserveSpeechPauses === true)
  ) {
    const config = formData as Record<string, unknown>;
    let pendingWords: TokenTriple[] = [];
    subtitles = [] as TokenTriple[];
    const flushWords = () => {
      subtitles.push(...composeWordCues(pendingWords, config));
      pendingWords = [];
    };
    for (const segment of segments) {
      const triples = wordsToTriples(segment?.words);
      if (triples.length) pendingWords.push(...triples);
      else {
        flushWords();
        subtitles.push(
          ...resplitSubtitleCues([subtitleCueFromSegment(segment)], config),
        );
      }
    }
    flushWords();
  } else {
    subtitles = segments.map(subtitleCueFromSegment);
  }
  subtitles = trimSubtitleTrailingSilence(subtitles, tempAudioFile);
  const formattedSrt = formatSrtContent(subtitles);
  ctx.onActivity?.({ phase: 'saving' });
  await fs.promises.writeFile(srtFile, formattedSrt);

  // 词级时间轴 sidecar（openspec: add-ai-subtitle-refine D6）：word_timestamps 恒开，
  // segments[].words 缺失（旧 sidecar/异常返回）时不落盘——精修阶段自动走近似模式。
  const timelineWords = segments.flatMap(
    (segment: { words?: Array<TimedWord & { probability?: number }> }) =>
      segment?.words ?? [],
  );
  file.wordTimelineFile =
    timelineWords.length > 0
      ? writeWordTimelineSidecar(
          tempAudioFile,
          'fasterWhisper',
          refineWordsFromTimedWords(timelineWords),
        )
      : undefined;

  event.sender.send('taskProgressChange', file, 'extractSubtitle', 100);
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'done' });
  logMessage(
    `generate subtitle done (faster-whisper, language=${transcription?.language})`,
    'info',
  );
  return srtFile;
}

export const fasterWhisperEngineAdapter: TranscriptionEngineAdapter = {
  id: 'fasterWhisper',
  displayName: 'faster-whisper',
  requiresRuntime: true,
  pyEngineId: 'faster-whisper',

  async isAvailable(): Promise<EngineStatus> {
    // 安装状态以「自包含运行时已落盘（内嵌解释器 + main.py + site-packages）+ manifest 存在」为准；
    // 运行时探活（冷启动 ping）推迟到真正转写时进行，避免解释器首次冷启动耗时
    // 超过探活超时，被误报为「安装异常 / ping timeout」（实际安装是成功的）。
    if (!isRuntimeInstalled('faster-whisper')) {
      return {
        state: 'not_installed',
        message: 'faster-whisper runtime not installed',
      };
    }
    const manifest = readEngineManifest('faster-whisper');
    return {
      state: 'ready',
      version: formatInstalledVersion(manifest),
      variant: normalizePyEngineVariant(manifest?.variant),
      parkedVariant: getParkedVariant('faster-whisper') ?? undefined,
    };
  },

  async transcribe(ctx: TranscribeContext): Promise<string> {
    return transcribeFasterWhisper(ctx);
  },

  cancelActive(): void {
    cancelFasterWhisperTranscription();
  },

  prewarm(formData: Record<string, unknown>): void {
    prewarmFasterWhisper(formData);
  },
};
