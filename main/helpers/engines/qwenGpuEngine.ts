import fs from 'fs';
import path from 'node:path';
import type { EngineStatus } from '../../../types/engine';
import { buildQwenGpuAdvancedParams } from '../../../types/transcriptionParams';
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
  resplitSubtitleCues,
  wordsToTriples,
  type TimedWord,
  type TokenTriple,
} from '../subtitleSegmentation';
import { writeWordTimelineSidecar } from '../wordTimelineSidecar';
import { refineWordsFromTimedWords } from '../subtitleRefine';
import {
  getTaskContext,
  TaskCancelledError,
  throwIfSignalCancelled,
} from '../taskContext';
import { getExtraResourcesPath } from '../utils';
import { getNumericSetting, getWhisperLanguage } from './transcribeShared';
import { resolveEffectiveSettings } from './outcomePresets';
import { sanitizeQwenAsrText } from './qwenText';
import type { TranscribeContext, TranscriptionEngineAdapter } from './types';
import {
  DEFAULT_QWEN_GPU_MODEL_ID,
  findGpuModelSpec,
  type GpuModelCatalogItem,
} from '../../../types/qwenGpuModels';
import {
  FIRERED2_GPU_ENGINE_ID,
  OMNIASR_GPU_ENGINE_ID,
  QWEN_GPU_ENGINE_ID,
  getInstalledQwenGpuModels,
  getQwenGpuAlignerModelDir,
  getQwenGpuAsrModelDir,
  getQwenGpuTokenizerDir,
  hasCompleteCanaryTokenizer,
  isQwenGpuFireRed2Installed,
  isQwenGpuHf5Installed,
  isQwenGpuModelInstalled,
  isQwenGpuRuntimeInstalled,
  readQwenGpuRuntimeManifest,
} from '../qwenGpu/paths';
import { ensureCanaryTokenizerFiles } from '../qwenGpu/modelDownloader';
import {
  getQwenGpuRuntimeInstaller,
  syncQwenGpuEngineScripts,
} from '../qwenGpu/runtimeInstaller';

const activeQwenGpuTranscribeIds = new Set<string>();

function cancelQwenGpuTranscription(): void {
  const manager = getPythonRuntimeManager();
  activeQwenGpuTranscribeIds.forEach((id) => manager.cancel(id));
  activeQwenGpuTranscribeIds.clear();
}

function getVadModelPath(): string {
  return path.join(getExtraResourcesPath(), 'sherpa', 'vad', 'silero_vad.onnx');
}

function resolveTargetGpuModel(
  formData?: Record<string, unknown>,
): GpuModelCatalogItem {
  const requested =
    typeof formData?.model === 'string' ? formData.model.trim() : '';
  const explicit = findGpuModelSpec(requested);
  if (explicit) return explicit;
  const firstInstalled = getInstalledQwenGpuModels()[0];
  return (
    findGpuModelSpec(firstInstalled) ??
    findGpuModelSpec(DEFAULT_QWEN_GPU_MODEL_ID)!
  );
}

function prewarmQwenGpu(formData: Record<string, unknown>): void {
  try {
    const spec = resolveTargetGpuModel(formData);
    if (!isQwenGpuRuntimeInstalled() || !isQwenGpuModelInstalled(spec.id)) return;
    const targetPyEngineId =
      spec.family === 'omniasr'
        ? OMNIASR_GPU_ENGINE_ID
        : spec.family === 'firered2'
          ? FIRERED2_GPU_ENGINE_ID
          : QWEN_GPU_ENGINE_ID;
    const settings = store.get('settings');
    const manager = getPythonRuntimeManager();
    if (manager.activeEngineId !== targetPyEngineId || !manager.isRunning) {
      return;
    }
    // 升级后先预热再转写时，不能让 Python 缓存旧版 Canary 等推理模块。
    syncQwenGpuEngineScripts();
    const adv = buildQwenGpuAdvancedParams(formData);
    const params =
      spec.family === 'omniasr'
        ? {
            engine: 'omniasr_gpu',
            arch: spec.arch,
            model_dir: getQwenGpuAsrModelDir(spec.id),
            device: settings.qwenGpuDevice || 'cuda',
            dtype: settings.qwenGpuDtype || 'bfloat16',
          }
        : spec.family === 'canary'
          ? {
              engine: 'canary_gpu',
              model_dir: getQwenGpuAsrModelDir(spec.id),
              tokenizer_dir: getQwenGpuTokenizerDir(spec.id),
              device: settings.qwenGpuDevice || 'cuda',
              dtype: settings.qwenGpuDtype || 'bfloat16',
            }
          : spec.family === 'firered2'
            ? {
                engine: 'firered2_gpu',
                arch: spec.arch,
                model_dir: getQwenGpuAsrModelDir(spec.id),
                device: settings.qwenGpuDevice || 'cuda',
                dtype: settings.qwenGpuDtype || 'bfloat16',
              }
            : {
                engine: 'qwen_gpu',
                asr_model_dir: getQwenGpuAsrModelDir(spec.id),
                aligner_model_dir: getQwenGpuAlignerModelDir(spec.id),
                use_forced_aligner: adv.use_forced_aligner !== false,
                device: settings.qwenGpuDevice || 'cuda',
                dtype: settings.qwenGpuDtype || 'bfloat16',
              };
    manager
      .request('preload', params, { timeoutMs: 10 * 60_000 })
      .then(() => logMessage(`${targetPyEngineId} model prewarm done (${spec.id})`, 'info'))
      .catch((error) =>
        logMessage(`${targetPyEngineId} prewarm skipped: ${error}`, 'warning'),
      );
  } catch (error) {
    logMessage(`qwen3-asr-gpu prewarm error (non-fatal): ${error}`, 'warning');
  }
}

async function transcribeQwenGpu(ctx: TranscribeContext): Promise<string> {
  const signal = ctx.signal ?? getTaskContext()?.signal;
  throwIfSignalCancelled(signal);
  const { event, file, formData } = ctx;
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'loading' });

  const spec = resolveTargetGpuModel(formData);
  const { tempAudioFile, srtFile } = file;
  const { sourceLanguage, prompt } = formData as {
    sourceLanguage?: string;
    prompt?: string;
  };
  const settings = resolveEffectiveSettings(
    formData,
    store.get('settings') as Record<string, unknown>,
  );

  if (!isQwenGpuRuntimeInstalled()) {
    throw new Error(
      'PyTorch CUDA runtime not installed. Install it from Resource Hub > Engines.',
    );
  }
  if (!isQwenGpuModelInstalled(spec.id)) {
    throw new Error(
      `Model ${spec.displayName} not installed. Download it from Resource Hub > Engines.`,
    );
  }

  syncQwenGpuEngineScripts();

  if (spec.family === 'omniasr' && !isQwenGpuHf5Installed()) {
    const overlayRes =
      await getQwenGpuRuntimeInstaller().ensureHf5Overlay(signal);
    throwIfSignalCancelled(signal);
    if (!overlayRes.success) {
      throw new Error(
        `Failed to prepare Transformers 5.27.0 overlay for OmniASR: ${overlayRes.error || 'unknown error'}`,
      );
    }
  }
  if (spec.family === 'firered2' && !isQwenGpuFireRed2Installed()) {
    const overlayRes = await getQwenGpuRuntimeInstaller().ensureFireRed2Overlay(
      { sidecarSlotHeld: true, signal },
    );
    throwIfSignalCancelled(signal);
    if (!overlayRes.success) {
      throw new Error(
        `Failed to prepare FireRedASR2 dependencies: ${overlayRes.error || 'unknown error'}`,
      );
    }
  }
  if (spec.family === 'canary') {
    const tokDir = getQwenGpuTokenizerDir(spec.id);
    const asrDir = getQwenGpuAsrModelDir(spec.id);
    if (
      !hasCompleteCanaryTokenizer(tokDir) &&
      !hasCompleteCanaryTokenizer(asrDir)
    ) {
      await ensureCanaryTokenizerFiles(spec.id);
    }
  }

  const targetPyEngineId =
    spec.family === 'omniasr'
      ? OMNIASR_GPU_ENGINE_ID
      : spec.family === 'firered2'
        ? FIRERED2_GPU_ENGINE_ID
        : QWEN_GPU_ENGINE_ID;
  throwIfSignalCancelled(signal);
  const manager = getPythonRuntimeManager();
  let engineInfo;
  try {
    engineInfo = await manager.ensureStarted(targetPyEngineId);
  } catch (error) {
    throwIfSignalCancelled(signal);
    throw new Error(
      `GPU engine (${targetPyEngineId}) unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (spec.family === 'omniasr') {
    if (!engineInfo?.engines?.omniasr_gpu) {
      throw new Error(
        'omniasr_gpu is not available in the Transformers 5 GPU runtime',
      );
    }
  } else if (spec.family === 'firered2') {
    if (!engineInfo?.engines?.firered2_gpu) {
      throw new Error(
        'firered2_gpu is not available in the FireRedASR2 GPU runtime',
      );
    }
  } else if (spec.family === 'canary') {
    if (!engineInfo?.engines?.canary_gpu) {
      throw new Error(
        'canary_gpu is not available in the PyTorch CUDA python runtime',
      );
    }
  } else if (!engineInfo?.engines?.qwen_gpu) {
    throw new Error(
      'qwen_gpu is not available in the Qwen3-ASR GPU python runtime',
    );
  }

  const adv = buildQwenGpuAdvancedParams(formData);
  let params: Record<string, unknown>;

  if (spec.family === 'omniasr' || spec.family === 'canary' || spec.family === 'firered2') {
    const llmDecode = spec.supportsLlmDecoding
      ? {
          ...(spec.supportsSamplingParams && adv.temperature !== undefined
            ? { temperature: adv.temperature }
            : {}),
          ...(spec.supportsSamplingParams && adv.top_p !== undefined
            ? { top_p: adv.top_p }
            : {}),
          ...(adv.repetition_penalty !== undefined
            ? { repetition_penalty: adv.repetition_penalty }
            : {}),
          ...(adv.max_new_tokens !== undefined
            ? { max_new_tokens: adv.max_new_tokens }
            : {}),
        }
      : {};
    const pyEngineName =
      spec.family === 'omniasr'
        ? 'omniasr_gpu'
        : spec.family === 'canary'
          ? 'canary_gpu'
          : 'firered2_gpu';
    params = {
      engine: pyEngineName,
      arch: spec.arch,
      model_dir: getQwenGpuAsrModelDir(spec.id),
      ...(spec.family === 'canary'
        ? { tokenizer_dir: getQwenGpuTokenizerDir(spec.id) }
        : {}),
      vad_model: getVadModelPath(),
      language: getWhisperLanguage(sourceLanguage),
      device: (settings.qwenGpuDevice as string) || 'cuda',
      dtype: (settings.qwenGpuDtype as string) || 'bfloat16',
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
      vad_max_speech_duration_s: getNumericSetting(
        settings.vadMaxSpeechDuration,
        0,
      ),
      vad_speech_pad_ms: getNumericSetting(settings.vadSpeechPad, 200),
      ...(adv.batch_size !== undefined ? { batch_size: adv.batch_size } : {}),
      ...llmDecode,
    };
  } else {
    const manualContext =
      typeof adv.context === 'string' ? adv.context.trim() : '';

    params = {
      engine: 'qwen_gpu',
      audio_file: tempAudioFile,
      asr_model_dir: getQwenGpuAsrModelDir(spec.id),
      aligner_model_dir: getQwenGpuAlignerModelDir(spec.id),
      vad_model: getVadModelPath(),
      language: getWhisperLanguage(sourceLanguage),
      initial_prompt: prompt || '',
      device: (settings.qwenGpuDevice as string) || 'cuda',
      dtype: (settings.qwenGpuDtype as string) || 'bfloat16',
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
      vad_max_speech_duration_s: getNumericSetting(
        settings.vadMaxSpeechDuration,
        0,
      ),
      vad_speech_pad_ms: getNumericSetting(settings.vadSpeechPad, 200),
      ...adv,
      ...(manualContext ? { context: manualContext } : {}),
    };
  }

  // 确保两种架构都带有 audio_file
  params.audio_file = tempAudioFile;

  logMessage(`qwenGpuParams: ${JSON.stringify(params, null, 2)}`, 'info');
  ctx.onActivity?.({
    phase: 'preparing',
    units: [],
    processedSeconds: undefined,
  });
  event.sender.send('taskProgressChange', file, 'extractSubtitle', 0);

  throwIfSignalCancelled(signal);
  const { id, result } = manager.transcribe(params, {
    onSegment: (segment) => {
      if (!signal?.aborted && Number.isFinite(segment.end)) {
        ctx.onActivity?.({
          phase: 'recognizing',
          processedSeconds: segment.end,
          durationSeconds: (file as any).duration,
        });
      }
    },
    onProgress: (percent) => {
      if (signal?.aborted) return;
      ctx.onActivity?.({ phase: 'recognizing' });
      event.sender.send('taskProgressChange', file, 'extractSubtitle', percent);
    },
  });
  activeQwenGpuTranscribeIds.add(id);

  const onAbort = () => {
    if (activeQwenGpuTranscribeIds.has(id)) manager.cancel(id);
  };
  if (signal?.aborted) {
    manager.cancel(id);
  } else {
    signal?.addEventListener('abort', onAbort, { once: true });
  }

  let transcription;
  try {
    transcription = await result;
  } catch (error) {
    if (
      signal?.aborted ||
      (error as { code?: string })?.code === 'cancelled'
    ) {
      throw new TaskCancelledError();
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    activeQwenGpuTranscribeIds.delete(id);
  }

  if (signal?.aborted) {
    throw new TaskCancelledError();
  }

  ctx.onActivity?.({ phase: 'organizing', units: [] });
  const rawSegments = transcription?.segments || [];
  const segments = rawSegments
    .map((segment: any) => ({
      ...segment,
      text: sanitizeQwenAsrText(segment?.text || ''),
    }))
    .filter((segment: any) => Boolean(segment.text));

  ctx.onDiagnostics?.({
    vadAvailable: false,
    wordSegments: segments.flatMap((segment: any) =>
      (segment?.words || []).map((word: any) => ({
        startMs: Number(word.start) * 1000,
        endMs: Number(word.end) * 1000,
      })),
    ),
  });

  const cueOptions = getSubtitleCueOptions(formData as Record<string, unknown>);
  let subtitles: TokenTriple[];
  if (
    cueOptions &&
    (Number.isFinite(cueOptions.maxWidth) ||
      cueOptions.maxDurationSeconds !== undefined ||
      cueOptions.maxGapSeconds !== undefined ||
      formData.preserveSpeechPauses === true)
  ) {
    const config = formData as Record<string, unknown>;
    let pendingWords: TokenTriple[] = [];
    subtitles = [];
    const flushWords = () => {
      subtitles.push(...composeWordCues(pendingWords, config));
      pendingWords = [];
    };
    for (const segment of segments) {
      const triples = wordsToTriples(segment?.words);
      if (triples.length) {
        pendingWords.push(...triples);
      } else {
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

  const timelineWords = segments.flatMap(
    (segment: { words?: Array<TimedWord & { probability?: number }> }) =>
      segment?.words ?? [],
  );
  file.wordTimelineFile =
    timelineWords.length > 0
      ? writeWordTimelineSidecar(
          tempAudioFile,
          'qwenGpu',
          refineWordsFromTimedWords(timelineWords),
        )
      : undefined;

  event.sender.send('taskProgressChange', file, 'extractSubtitle', 100);
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'done' });
  logMessage(
    `generate subtitle done (qwen3-asr-gpu, language=${transcription?.language})`,
    'info',
  );
  return srtFile;
}

export const qwenGpuEngineAdapter: TranscriptionEngineAdapter = {
  id: 'qwenGpu',
  displayName: 'Qwen3-ASR GPU',
  requiresRuntime: true,
  pyEngineId: QWEN_GPU_ENGINE_ID,

  async isAvailable(): Promise<EngineStatus> {
    if (!isQwenGpuRuntimeInstalled()) {
      return {
        state: 'not_installed',
        message: 'PyTorch CUDA runtime not installed',
      };
    }
    if (getInstalledQwenGpuModels().length === 0) {
      return {
        state: 'not_installed',
        message: 'No PyTorch CUDA ASR model downloaded',
      };
    }
    const manifest = readQwenGpuRuntimeManifest();
    return {
      state: 'ready',
      version: manifest?.engineVersion || manifest?.version || '1.0.0',
    };
  },

  async transcribe(ctx: TranscribeContext): Promise<string> {
    return transcribeQwenGpu(ctx);
  },

  cancelActive(): void {
    cancelQwenGpuTranscription();
  },

  prewarm(formData: Record<string, unknown>): void {
    prewarmQwenGpu(formData);
  },
};
