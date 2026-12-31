/// <reference path="./test-globals.d.ts" />
/**
 * 引擎纯逻辑单元测试（无 Electron / 无模型依赖）。
 *
 * 覆盖 Phase 4 重构中抽取/搬迁的共享逻辑（回归风险最高的部分）：
 *  - transcribeShared: 时间格式化 / 语言归一 / 数值兜底 / VAD 设置 / flash attention 后端判定
 *  - modelMap: ggml→CT2 显式映射（含 large-v3-turbo、量化后缀）
 *  - protocolSupport: 协议区间校验（安装/启动门禁）
 *
 * 运行：npm run test:engines
 * 注意：真实「whisper.cpp / faster-whisper 端到端转写」需模型+运行时，
 *       属手动冒烟（见 README 的 docs 说明 / 设计文档 §8），本脚本不覆盖。
 */
import {
  getNumericSetting,
  getWhisperLanguage,
  secondsToSrtTime,
  getVadSettings,
  shouldUseFlashAttn,
} from '../main/helpers/engines/transcribeShared';
import type { WhisperBackend } from '../types/addon';
import {
  buildFasterWhisperAdvancedParams,
  FASTER_WHISPER_ADVANCED_PARAM_SPECS,
  isValidFasterWhisperAdvancedParamValue,
  supportsFasterWhisperAdvancedParams,
} from '../types/transcriptionParams';
import { toFasterWhisperModel } from '../main/helpers/engines/modelMap';
import {
  isProtocolSupported,
  isRemoteProtocolInstallable,
  SUPPORTED_PROTOCOL_MAX,
} from '../main/helpers/pythonRuntime/protocolSupport';
import {
  getParkedSlotName,
  planPreviousRuntimeDisposal,
  canFastSwitchVariant,
} from '../main/helpers/pythonRuntime/parking';
import {
  normalizeStagingLayout,
  verifyRuntimeCompatibility,
  buildImportedManifest,
  detectBinaryArch,
  extractEmbeddedPythonVersion,
  readEngineManifestFromDir,
} from '../main/helpers/pythonRuntime/runtimeImporter';
import * as tar from 'tar';
import {
  getSourceFallbackOrder,
  DEFAULT_SOURCE_ORDER,
} from '../main/helpers/downloadSourceOrder';
import { resolveProxyEnv } from '../main/helpers/network/proxyEnv';
import { resolveReleaseBaseUrl } from '../main/helpers/download/sources';
import { compareDateVersion } from '../main/helpers/download/versionCompare';
import { MirrorDownloader } from '../main/helpers/download/mirrorDownloader';
import {
  canHaveEmbeddedSubtitle,
  parseSubtitleStreams,
  shouldInvalidateEmbeddedSubtitleResult,
  shouldUseEmbeddedSubtitles,
  srtHasCues,
} from '../main/helpers/embeddedSubtitleParser';
import { decideCloseIntent } from '../main/helpers/windowCloseDecision';
import {
  stderrTail,
  toFriendlyFfmpegError,
} from '../main/helpers/ffmpegErrorUtils';
import fs from 'fs';
import http from 'http';
import os from 'os';
import nodePath from 'path';
import {
  createFunasrInstallCheck,
  getFunasrAsrModelIds,
  resolveFunasrAsrSelection,
  FUNASR_MODELS,
} from '../main/helpers/funasrModelCatalog';
import {
  QWEN_MODELS,
  getQwenArchiveUrl,
  getQwenModelIds,
  getQwenSourceOrder,
  getQwenSupportedSources,
  getQwenRequiredFileExpectations,
  getQwenModelScopeFileUrl,
  getQwenModelScopeTreeUrl,
  resolveQwenSelection,
} from '../main/helpers/qwenModelCatalog';
import { FIRERED_MODELS } from '../main/helpers/fireRedModelCatalog';
import {
  PARAKEET_MODELS,
  getParakeetArchiveUrl,
  getParakeetSourceOrder,
} from '../main/helpers/parakeetModelCatalog';
import {
  PARAKEET_MODEL_IDS,
  resolveParakeetSelection,
  isParakeetLanguageMismatch,
} from '../types/parakeet';
import { canStartParakeetTask } from '../renderer/lib/parakeetTask';
import {
  CT2_REQUIRED_FILES,
  CT2_REQUIRED_CONFIG_ARRAYS,
  inspectCt2SnapshotRoot,
  validateModelLayout,
  validateModelLayoutWithSizes,
  validateCt2ModelSnapshot,
  resolveOverridePath,
  resolveBundledVadPath,
  SHERPA_VAD_SUBPATH,
} from '../main/helpers/modelImport';
import {
  assertFileSize,
  prepareDownloadTarget,
  validateDownloadResponse,
} from '../main/helpers/download/resumeIntegrity';
import {
  commitStagedDirectory,
  commitStagedFiles,
} from '../main/helpers/download/atomicDirectoryInstall';
import { DownloadSessionTracker } from '../main/helpers/download/downloadSession';
import {
  downloadFileSingle,
  SINGLE_DOWNLOAD_CANCELLED,
} from '../main/helpers/download/singleFileDownloader';
import { fetchJson } from '../main/helpers/download/fetchJson';
import {
  buildVadConfig,
  buildRecognizerConfig,
  buildQwenRecognizerConfig,
  buildFireRedRecognizerConfig,
  buildParakeetRecognizerConfig,
  buildParakeetCtcRecognizerConfig,
  segmentTiming,
  progressPercent,
} from '../main/helpers/sherpaOnnx/sherpaConfig';
import {
  buildQwenParams,
  clampQwenMaxSpeech,
  estimateQwenTokens,
  findQwenOverBudgetSegments,
  QWEN_DEFAULT_MAX_SPEECH_S,
  QWEN_HARD_MAX_SPEECH_S,
} from '../main/helpers/engines/qwenParams';
import { sanitizeQwenAsrText } from '../main/helpers/engines/qwenText';
import {
  buildFireRedParams,
  clampFireRedMaxSpeech,
  FIRERED_HARD_MAX_SPEECH_S,
  FIRERED_DEFAULT_MAX_SPEECH_S,
} from '../main/helpers/engines/fireRedParams';
import { buildParakeetParams } from '../main/helpers/engines/parakeetParams';
import {
  getSelectableModelsForEngine,
  getInstalledModelsForEngine,
  getEngineModelGroups,
  hasModelsForEngine,
  hasAnyModelAnyEngine,
  hasUnavailableParakeetModel,
  pickDefaultEngineModel,
} from '../renderer/lib/engineModels';
import {
  formatFunasrDownloadFailureToast,
  isFunasrDownloadCancelled,
} from '../renderer/lib/funasrDownloadError';
import {
  tokensToTriples,
  wordsToTriples,
  groupTokenCues,
  getSubtitleCueOptions,
  getMergeShortCueOptions,
  resplitSubtitleCues,
  composeWordCues,
  mergeShortCues,
  enforceMinDisplayDuration,
  clampTriplesToSpeechSegments,
  clampCuesToDominantSegments,
  dropCuesInDeepSilence,
  vadSegmentsToSpeech,
  type TokenTriple,
} from '../main/helpers/subtitleSegmentation';
import {
  resolveEffectiveSettings,
  inferSubtitleOutcome,
  inferDisplayOutcome,
  getSubtitleOutcome,
  isSherpaEngineId,
  outcomeSupportsContextKnobs,
} from '../main/helpers/engines/outcomePresets';
import {
  parseAsrModels,
  isAsrProviderConfigured,
  ASR_PROVIDER_TYPES,
  getAsrPresetsForType,
  buildInstanceFromPreset,
  getAsrProviderType,
  resolveAudioLimits,
  buildCloudViews,
  cloudViewId,
  cloudPresetViewId,
  cloudCustomViewId,
  cloudViewTypeId,
  resolveLegacyCloudView,
  nextInstanceName,
  matchAsrPreset,
  ASR_OPENAI_COMPATIBLE,
  ASR_ELEVENLABS,
  ASR_VOLCENGINE,
  ASR_TENCENT,
  ASR_ALIYUN,
  ASR_XFYUN,
  ASR_GLADIA,
} from '../types/asrProvider';
import {
  isEngineViewId,
  LOCAL_ENGINE_VIEWS,
} from '../renderer/lib/engineViews';
import { computeChunkBoundaries } from '../main/helpers/cloudAudioChunking';
import {
  planEvenChunkTargets,
  silenceThresholdDb,
  pickSilenceCut,
  boundariesFromCuts,
  offsetNativeTokens,
  offsetVadSegments,
  offsetSegmentCues,
  chunkedProgressPercent,
  BUILTIN_CHUNK_ACTIVATE_SECONDS,
} from '../main/helpers/builtinAudioChunking';
import { windowFrameDb } from '../main/helpers/wavWindowEnergy';
import {
  needsSpaceBefore,
  realignPunctuation,
  wordsToNativeTokens,
  wordCuesFromResult,
  segmentCuesFromSegments,
  singleCueFromText,
  offsetWords,
} from '../main/helpers/engines/cloudAsrShared';
import {
  normalizeBaseURL,
  normalizeLanguage,
  mapWords,
  isVerboseUnsupportedError,
} from '../main/service/asr/openaiCompatUtils';
import {
  normalizeElevenLabsBaseURL,
  buildSpeechToTextURL,
  mapElevenLabsWords,
  isRetriableStatus,
} from '../main/service/asr/elevenlabsUtils';
import {
  normalizeDeepgramBaseURL,
  buildListenURL,
  mapDeepgramWords,
  extractDeepgramResult,
} from '../main/service/asr/deepgramUtils';
import {
  normalizeVolcBaseURL,
  buildVolcHeaders,
  buildVolcRequestBody,
  buildSilentWavBase64,
  classifyVolcStatus,
  extractVolcResult,
} from '../main/service/asr/volcengineUtils';
import {
  TENCENT_ASR_HOST,
  TENCENT_FLASH_PATH,
  buildTencentParams,
  buildTencentQuery,
  resolveTencentEngineType,
  signTencentRequest,
  voiceFormatFromPath,
  extractTencentResult,
  classifyTencentCode,
} from '../main/service/asr/tencentUtils';
import {
  ALIYUN_NLS_GATEWAY_HOST,
  ALIYUN_FLASH_PATH,
  ALIYUN_META_HOST,
  percentEncodeRfc3986,
  buildCreateTokenQuery,
  signCreateToken,
  isTokenExpired,
  buildFlashQuery,
  extractAliyunResult,
  classifyAliyunStatus,
} from '../main/service/asr/aliyunUtils';
import {
  XFYUN_API_HOST,
  XFYUN_UPLOAD_PATH,
  XFYUN_GET_RESULT_PATH,
  normalizeXfyunTier,
  resolveXfyunLanguageSupport,
  buildXfyunDateTime,
  buildXfyunRandom,
  javaUrlEncode,
  buildXfyunQuery,
  signXfyunRequest,
  xfyunFileNameFromPath,
  classifyXfyunCode,
  isXfyunOrderGone,
  mapXfyunFailType,
  extractXfyunResult,
} from '../main/service/asr/xfyunUtils';
import {
  GLADIA_DEFAULT_BASE,
  GLADIA_UPLOAD_PATH,
  GLADIA_PRERECORDED_PATH,
  normalizeGladiaBaseURL,
  normalizeGladiaModel,
  resolveGladiaLanguage,
  buildGladiaInitBody,
  classifyGladiaStatus,
  isGladiaJobGone,
  extractGladiaResult,
} from '../main/service/asr/gladiaUtils';
import {
  parseNvidiaSmiGpuList,
  resolveSelectedCudaGpu,
  sanitizeSelectedCudaDevice,
  selectableNvidiaGpus,
} from '../types/gpuDevice';
import {
  applyCudaDeviceSelection,
  resolveStartupCudaDeviceSelection,
} from '../main/helpers/cudaDeviceSelection';
import { isPinnedTaskConfigSnapshot } from '../types/taskSnapshot';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
  } else {
    failed++;
    console.error(`✗ ${name}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

// --- CUDA multi-GPU selection ---
const parsedCudaGpus = parseNvidiaSmiGpuList(
  [
    '0, GPU-aaaa-1111, NVIDIA GeForce RTX 4090',
    '1, GPU-bbbb-2222, NVIDIA RTX 6000, Ada Generation',
    'invalid row',
  ].join('\n'),
);
eq(
  parsedCudaGpus,
  [
    {
      name: 'NVIDIA GeForce RTX 4090',
      vendor: 'nvidia',
      index: 0,
      uuid: 'GPU-aaaa-1111',
    },
    {
      name: 'NVIDIA RTX 6000, Ada Generation',
      vendor: 'nvidia',
      index: 1,
      uuid: 'GPU-bbbb-2222',
    },
  ],
  'cuda device: parse stable index/uuid/name list',
);
eq(
  sanitizeSelectedCudaDevice(' GPU-aaaa-1111 '),
  'GPU-aaaa-1111',
  'cuda device: sanitize valid UUID',
);
eq(
  sanitizeSelectedCudaDevice('0; remove-item'),
  '',
  'cuda device: reject non-UUID value',
);
eq(
  selectableNvidiaGpus([
    ...parsedCudaGpus,
    { name: 'Intel Arc', vendor: 'intel' },
    { name: 'NVIDIA without UUID', vendor: 'nvidia' },
  ]).length,
  2,
  'cuda device: expose only addressable NVIDIA GPUs',
);
eq(
  resolveSelectedCudaGpu(parsedCudaGpus, 'GPU-BBBB-2222')?.index,
  1,
  'cuda device: resolve UUID case-insensitively',
);
eq(
  resolveStartupCudaDeviceSelection('GPU-aaaa-1111', {
    status: 'success',
    gpus: [],
  }),
  { selectedDevice: '', clearPersistedSelection: true },
  'cuda device: successful zero-card enumeration clears stale selection',
);
eq(
  resolveStartupCudaDeviceSelection('GPU-aaaa-1111', {
    status: 'failed',
    gpus: [],
  }),
  {
    selectedDevice: 'GPU-aaaa-1111',
    clearPersistedSelection: false,
  },
  'cuda device: failed enumeration preserves selection',
);
{
  const inheritedEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    CUDA_VISIBLE_DEVICES: '2',
  };
  eq(
    applyCudaDeviceSelection('GPU-aaaa-1111', inheritedEnv),
    'GPU-aaaa-1111',
    'cuda device: apply selected UUID',
  );
  eq(
    inheritedEnv.CUDA_VISIBLE_DEVICES,
    'GPU-aaaa-1111',
    'cuda device: selected UUID reaches child environment',
  );
  applyCudaDeviceSelection('', inheritedEnv);
  eq(
    inheritedEnv.CUDA_VISIBLE_DEVICES,
    '2',
    'cuda device: auto restores inherited visibility',
  );
}
{
  const cleanEnv: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
  applyCudaDeviceSelection('GPU-bbbb-2222', cleanEnv);
  applyCudaDeviceSelection('', cleanEnv);
  eq(
    cleanEnv.CUDA_VISIBLE_DEVICES,
    undefined,
    'cuda device: auto removes SmartSub-only visibility',
  );
}
{
  const inheritedEmptyEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    CUDA_VISIBLE_DEVICES: '',
  };
  applyCudaDeviceSelection('GPU-aaaa-1111', inheritedEmptyEnv);
  const relaunchedEnv = { ...inheritedEmptyEnv };
  applyCudaDeviceSelection('', relaunchedEnv);
  eq(
    relaunchedEnv.CUDA_VISIBLE_DEVICES,
    '',
    'cuda device: auto restores inherited empty visibility across relaunch',
  );
}

// --- task config snapshot pinning ---
eq(
  isPinnedTaskConfigSnapshot({ speakerDiarization: true }),
  true,
  'task snapshot: enabled diarization pins an otherwise plain subtitle task',
);
eq(
  isPinnedTaskConfigSnapshot({
    speakerDiarization: true,
    speakerDiarizationCount: 4,
  }),
  true,
  'task snapshot: known speaker count remains part of a pinned snapshot',
);
eq(
  isPinnedTaskConfigSnapshot({ speakerDiarization: false }),
  false,
  'task snapshot: disabled diarization keeps a plain task editable',
);
eq(
  isPinnedTaskConfigSnapshot({ dub: { engine: 'local' } }),
  true,
  'task snapshot: existing dubbing pinning remains supported',
);
eq(
  isPinnedTaskConfigSnapshot({ useEmbeddedSubtitles: false }),
  true,
  'task snapshot: forcing ASR pins the task-level source choice',
);
eq(
  isPinnedTaskConfigSnapshot({ useEmbeddedSubtitles: true }),
  false,
  'task snapshot: default embedded-subtitle preference stays editable',
);

// --- secondsToSrtTime ---
eq(secondsToSrtTime(0), '00:00:00.000', 'srt: zero');
eq(secondsToSrtTime(1.5), '00:00:01.500', 'srt: 1.5s');
eq(secondsToSrtTime(3661.234), '01:01:01.234', 'srt: 1h1m1.234s');
eq(secondsToSrtTime(-5), '00:00:00.000', 'srt: negative clamps to 0');

// --- getWhisperLanguage ---
eq(getWhisperLanguage(undefined), 'auto', 'lang: undefined -> auto');
eq(getWhisperLanguage('auto'), 'auto', 'lang: auto');
eq(getWhisperLanguage('zh'), 'zh', 'lang: zh');
eq(getWhisperLanguage('zh-CN'), 'zh', 'lang: zh-CN -> zh');
eq(getWhisperLanguage('zh-TW'), 'zh', 'lang: zh-TW -> zh');
eq(getWhisperLanguage('EN'), 'en', 'lang: EN -> en');
eq(getWhisperLanguage('yue'), 'yue', 'lang: yue stays yue');

// --- getNumericSetting ---
eq(getNumericSetting(5, 1), 5, 'num: valid number');
eq(getNumericSetting(0, 1), 0, 'num: zero is valid');
eq(getNumericSetting(undefined, 1), 1, 'num: undefined -> default');
eq(getNumericSetting(NaN, 1), 1, 'num: NaN -> default');
eq(getNumericSetting('x', 1), 1, 'num: string -> default');

// --- getVadSettings ---
eq(
  getVadSettings({}),
  {
    useVAD: true,
    vadThreshold: 0.5,
    vadMinSpeechDuration: 250,
    vadMinSilenceDuration: 100,
    vadMaxSpeechDuration: 0,
    vadSpeechPad: 200,
    vadSamplesOverlap: 0.1,
  },
  'vad: defaults',
);
eq(getVadSettings({ useVAD: false }).useVAD, false, 'vad: useVAD false');
eq(
  getVadSettings({ vadThreshold: 0.8 }).vadThreshold,
  0.8,
  'vad: custom threshold passthrough',
);

// --- shouldUseFlashAttn ---
// Record<WhisperBackend, boolean>：新增后端时这里会编译失败，逼着作者为它明确做出 FA 开/关的决定。
const expectedFlashAttn: Record<WhisperBackend, boolean> = {
  metal: true,
  coreml: true,
  cuda: true,
  cpu: false,
  vulkan: false,
  custom: false,
};
for (const [backend, expected] of Object.entries(expectedFlashAttn)) {
  eq(
    shouldUseFlashAttn(backend as WhisperBackend),
    expected,
    `flash attn: ${backend} -> ${expected}`,
  );
}

// --- faster-whisper advanced transcription params ---
eq(
  buildFasterWhisperAdvancedParams({}),
  {},
  'faster advanced: unset preserves engine defaults',
);
eq(
  buildFasterWhisperAdvancedParams({
    fasterWhisperBeamSize: 6,
    fasterWhisperBestOf: 4,
    fasterWhisperTemperature: 0.4,
    fasterWhisperCompressionRatioThreshold: 2.8,
    fasterWhisperLogProbThreshold: -0.8,
    fasterWhisperNoSpeechThreshold: 0.7,
  }),
  {
    beam_size: 6,
    best_of: 4,
    temperature: 0.4,
    compression_ratio_threshold: 2.8,
    log_prob_threshold: -0.8,
    no_speech_threshold: 0.7,
  },
  'faster advanced: valid task values map to sidecar keys',
);
eq(
  buildFasterWhisperAdvancedParams({
    fasterWhisperBeamSize: 1,
    fasterWhisperBestOf: 20,
    fasterWhisperTemperature: 0,
    fasterWhisperCompressionRatioThreshold: 10,
    fasterWhisperLogProbThreshold: -5,
    fasterWhisperNoSpeechThreshold: 1,
  }),
  {
    beam_size: 1,
    best_of: 20,
    temperature: 0,
    compression_ratio_threshold: 10,
    log_prob_threshold: -5,
    no_speech_threshold: 1,
  },
  'faster advanced: inclusive range boundaries are accepted',
);
eq(
  buildFasterWhisperAdvancedParams({
    fasterWhisperBeamSize: 0,
    fasterWhisperBestOf: 21,
    fasterWhisperTemperature: 1.1,
    fasterWhisperCompressionRatioThreshold: -0.1,
    fasterWhisperLogProbThreshold: 0.1,
    fasterWhisperNoSpeechThreshold: NaN,
  }),
  {},
  'faster advanced: non-finite and out-of-range values are ignored',
);
eq(
  buildFasterWhisperAdvancedParams({
    fasterWhisperBeamSize: 1.5,
    fasterWhisperBestOf: 2.2,
    fasterWhisperTemperature: 0.5,
  }),
  { temperature: 0.5 },
  'faster advanced: fractional integer parameters are rejected',
);
eq(
  buildFasterWhisperAdvancedParams({
    fasterWhisperTemperature: '0.4',
    fasterWhisperCompressionRatioThreshold: null,
  }),
  {},
  'faster advanced: non-number values are ignored',
);
eq(
  FASTER_WHISPER_ADVANCED_PARAM_SPECS.map((spec) => spec.engineDefault),
  [5, 5, [0, 0.2, 0.4, 0.6, 0.8, 1], 2.4, -1, 0.6],
  'faster advanced: documented defaults match faster-whisper',
);
eq(
  isValidFasterWhisperAdvancedParamValue(
    5,
    FASTER_WHISPER_ADVANCED_PARAM_SPECS[0],
  ),
  true,
  'faster advanced: integer validator accepts whole numbers',
);
eq(
  isValidFasterWhisperAdvancedParamValue(
    5.5,
    FASTER_WHISPER_ADVANCED_PARAM_SPECS[0],
  ),
  false,
  'faster advanced: integer validator rejects fractions',
);
eq(
  supportsFasterWhisperAdvancedParams('fasterWhisper'),
  true,
  'faster advanced: faster-whisper capability enabled',
);
eq(
  [
    'builtin',
    'localCli',
    'funasr',
    'qwen',
    'fireRedAsr',
    'parakeet',
    'cloud',
    undefined,
  ].some(supportsFasterWhisperAdvancedParams),
  false,
  'faster advanced: unsupported engines do not expose controls',
);

// --- toFasterWhisperModel ---
eq(toFasterWhisperModel('large-v3-turbo'), 'large-v3-turbo', 'model: turbo');
eq(
  toFasterWhisperModel('large-v3-turbo-q5_0'),
  'large-v3-turbo',
  'model: turbo + quant suffix stripped',
);
eq(toFasterWhisperModel('base'), 'base', 'model: base');
eq(toFasterWhisperModel(undefined), 'base', 'model: undefined -> base');
eq(toFasterWhisperModel('LARGE-V3'), 'large-v3', 'model: uppercase normalized');
eq(toFasterWhisperModel('tiny.en'), 'tiny.en', 'model: tiny.en');
// 未命中映射回退原值（去后缀），fallback 会 console.warn，这里临时静音保持输出整洁
{
  const orig = console.warn;
  console.warn = () => {};
  eq(
    toFasterWhisperModel('unknown-model'),
    'unknown-model',
    'model: unknown falls back to itself',
  );
  console.warn = orig;
}

// --- protocolSupport ---
eq(SUPPORTED_PROTOCOL_MAX, 1, 'proto: SUPPORTED_PROTOCOL_MAX is 1');
eq(isProtocolSupported(1), true, 'proto: 1 supported');
eq(isProtocolSupported(0), false, 'proto: 0 unsupported');
eq(isProtocolSupported(2), false, 'proto: 2 above max unsupported');
eq(isProtocolSupported(undefined), false, 'proto: undefined unsupported');
eq(
  isRemoteProtocolInstallable(null),
  true,
  'proto: null remote installable (old release)',
);
eq(
  isRemoteProtocolInstallable({
    engineVersion: '0.1.0',
    protocolVersion: 1,
    builtAt: '',
    engines: ['faster_whisper'],
    runtime: { artifacts: {} },
  }),
  true,
  'proto: remote v1 installable',
);
eq(
  isRemoteProtocolInstallable({
    engineVersion: '9.9.9',
    protocolVersion: 99,
    builtAt: '',
    engines: ['faster_whisper'],
    runtime: { artifacts: {} },
  }),
  false,
  'proto: remote v99 blocked',
);

// --- pythonRuntime/parking：变体驻留与免下载切换判定 ---
eq(
  getParkedSlotName('faster-whisper', 'cpu'),
  'faster-whisper-cpu',
  'parking: cpu slot name',
);
eq(
  getParkedSlotName('faster-whisper', 'cuda'),
  'faster-whisper-cuda',
  'parking: cuda slot name',
);
eq(
  planPreviousRuntimeDisposal({
    previousVariant: 'cpu',
    installedVariant: 'cuda',
    previousIntact: true,
  }),
  'park',
  'parking: variant switch parks previous runtime',
);
eq(
  planPreviousRuntimeDisposal({
    previousVariant: 'cuda',
    installedVariant: 'cuda',
    previousIntact: true,
  }),
  'discard',
  'parking: same-variant upgrade discards backup',
);
eq(
  planPreviousRuntimeDisposal({
    previousVariant: 'cpu',
    installedVariant: 'cuda',
    previousIntact: false,
  }),
  'discard',
  'parking: broken previous runtime discarded even on switch',
);
eq(
  canFastSwitchVariant({
    targetVariant: 'cpu',
    installedVariant: 'cuda',
    parkedTargetIntact: true,
  }),
  true,
  'parking: parked target + different installed variant fast-switches',
);
eq(
  canFastSwitchVariant({
    targetVariant: 'cuda',
    installedVariant: 'cuda',
    parkedTargetIntact: true,
  }),
  false,
  'parking: same-variant request is repair/upgrade, no fast-switch',
);
eq(
  canFastSwitchVariant({
    targetVariant: 'cpu',
    installedVariant: 'cuda',
    parkedTargetIntact: false,
  }),
  false,
  'parking: missing/broken parked copy falls back to download',
);
eq(
  canFastSwitchVariant({
    targetVariant: 'cuda',
    installedVariant: null,
    parkedTargetIntact: true,
  }),
  true,
  'parking: broken current + intact parked target still fast-switches',
);

eq(
  getSourceFallbackOrder('gitcode').join(','),
  'gitcode,ghproxy,github',
  'order: gitcode selected keeps canonical order',
);
eq(
  getSourceFallbackOrder('github').join(','),
  'github,gitcode,ghproxy',
  'order: github first then canonical remainder',
);
eq(
  getSourceFallbackOrder('ghproxy').join(','),
  'ghproxy,gitcode,github',
  'order: ghproxy first then canonical remainder',
);
eq(
  getSourceFallbackOrder('github').length,
  DEFAULT_SOURCE_ORDER.length,
  'order: no duplicates, full coverage',
);

// --- resolveProxyEnv ---
eq(
  resolveProxyEnv({ proxyMode: 'none' }),
  { httpProxy: '', noProxy: '' },
  'proxy: none -> empty',
);
eq(
  resolveProxyEnv({}),
  { httpProxy: '', noProxy: '' },
  'proxy: undefined mode -> empty',
);
eq(
  resolveProxyEnv({
    proxyMode: 'custom',
    proxyUrl: '  http://127.0.0.1:7890  ',
  }),
  { httpProxy: 'http://127.0.0.1:7890', noProxy: 'localhost,127.0.0.1' },
  'proxy: custom trims url + default no_proxy',
);
eq(
  resolveProxyEnv({ proxyMode: 'custom', proxyUrl: '' }),
  { httpProxy: '', noProxy: '' },
  'proxy: custom without url -> empty (no proxy)',
);
eq(
  resolveProxyEnv({
    proxyMode: 'custom',
    proxyUrl: 'http://h:1',
    proxyNoProxy: 'localhost,example.com',
  }),
  { httpProxy: 'http://h:1', noProxy: 'localhost,example.com' },
  'proxy: custom passes through no_proxy',
);

// --- resolveReleaseBaseUrl (addon slugs: gitcode repo differs!) ---
const ADDON = { github: 'buxuku/whisper.cpp', gitcode: 'buxuku1/whisper.node' };
eq(
  resolveReleaseBaseUrl('github', ADDON, 'latest'),
  'https://github.com/buxuku/whisper.cpp/releases/download/latest',
  'url: addon github',
);
eq(
  resolveReleaseBaseUrl('ghproxy', ADDON, 'latest'),
  'https://gh-proxy.com/https://github.com/buxuku/whisper.cpp/releases/download/latest',
  'url: addon ghproxy',
);
eq(
  resolveReleaseBaseUrl('gitcode', ADDON, 'latest'),
  'https://gitcode.com/buxuku1/whisper.node/releases/download/latest',
  'url: addon gitcode (different repo slug)',
);
// --- resolveReleaseBaseUrl (py slugs) ---
const PY = {
  github: 'buxuku/smartsub-py-engine',
  gitcode: 'buxuku1/smartsub-py-engine',
};
eq(
  resolveReleaseBaseUrl('github', PY, 'latest'),
  'https://github.com/buxuku/smartsub-py-engine/releases/download/latest',
  'url: py github',
);
eq(
  resolveReleaseBaseUrl('ghproxy', PY, 'latest'),
  'https://gh-proxy.com/https://github.com/buxuku/smartsub-py-engine/releases/download/latest',
  'url: py ghproxy',
);
eq(
  resolveReleaseBaseUrl('gitcode', PY, 'latest'),
  'https://gitcode.com/buxuku1/smartsub-py-engine/releases/download/latest',
  'url: py gitcode',
);

// --- compareDateVersion (normalizes '-' and '.') ---
eq(compareDateVersion('2026.06.10', '2026-06-10'), 0, 'ver: dot vs dash equal');
eq(compareDateVersion('2026.06.11', '2026.06.10'), 1, 'ver: newer day');
eq(compareDateVersion('2026.06.10', '2026.06.11'), -1, 'ver: older day');
eq(compareDateVersion('2027.01.01', '2026.12.31'), 1, 'ver: cross year');
eq(compareDateVersion('2026.06.10', '2026.06.10'), 0, 'ver: equal');

// --- MirrorDownloader.updateProgress percent math ---
{
  const md = new MirrorDownloader(() => {});
  md.resetForDownload();
  md.updateProgress({ total: 200, downloaded: 50 });
  eq(md.getProgress().progress, 25, 'mirror: 50/200 -> 25%');
  md.updateProgress({ downloaded: 200 });
  eq(md.getProgress().progress, 100, 'mirror: 200/200 -> 100%');
  eq(md.getProgress().status, 'idle', 'mirror: status unchanged by bytes');
}

// --- embedded subtitle: parseSubtitleStreams ---
const MKV_MIXED = [
  "Input #0, matroska,webm, from 'movie.mkv':",
  '  Duration: 01:23:45.00, start: 0.000000, bitrate: 4500 kb/s',
  '    Stream #0:0(eng): Video: h264 (High), yuv420p, 1920x1080, 23.98 fps',
  '    Stream #0:1(eng): Audio: aac, 48000 Hz, stereo, fltp',
  '    Stream #0:2(eng): Subtitle: hdmv_pgs_subtitle (default)',
  '    Stream #0:3(chi): Subtitle: subrip',
  '    Stream #0:4(jpn): Subtitle: ass (forced)',
].join('\n');
eq(
  parseSubtitleStreams(MKV_MIXED),
  [
    {
      subIndex: 0,
      codec: 'hdmv_pgs_subtitle',
      language: 'eng',
      isText: false,
      isDefault: true,
      isForced: false,
    },
    {
      subIndex: 1,
      codec: 'subrip',
      language: 'chi',
      isText: true,
      isDefault: false,
      isForced: false,
    },
    {
      subIndex: 2,
      codec: 'ass',
      language: 'jpn',
      isText: true,
      isDefault: false,
      isForced: true,
    },
  ],
  'embed: mkv mixed image+text tracks',
);

const MP4_MOVTEXT = [
  "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':",
  '    Stream #0:0(und): Video: h264, yuv420p, 1280x720',
  '    Stream #0:1(und): Audio: aac, 44100 Hz, stereo',
  '    Stream #0:2(und): Subtitle: mov_text (default)',
].join('\n');
eq(
  parseSubtitleStreams(MP4_MOVTEXT),
  [
    {
      subIndex: 0,
      codec: 'mov_text',
      isText: true,
      isDefault: true,
      isForced: false,
    },
  ],
  'embed: mp4 mov_text, und language omitted',
);

eq(
  parseSubtitleStreams(
    '    Stream #0:2[0x21](eng): Subtitle: subrip (default)',
  ),
  [
    {
      subIndex: 0,
      codec: 'subrip',
      language: 'eng',
      isText: true,
      isDefault: true,
      isForced: false,
    },
  ],
  'embed: stream with hex id',
);

const AUDIO_ONLY = [
  "Input #0, mp3, from 'a.mp3':",
  '    Stream #0:0: Audio: mp3, 16000 Hz, mono, fltp, 64 kb/s',
].join('\n');
eq(
  parseSubtitleStreams(AUDIO_ONLY),
  [],
  'embed: audio only -> no subtitle streams',
);

// --- embedded subtitle: canHaveEmbeddedSubtitle ---
eq(canHaveEmbeddedSubtitle('.mkv'), true, 'embed: .mkv allowed');
eq(canHaveEmbeddedSubtitle('mkv'), true, 'embed: mkv allowed (no dot)');
eq(canHaveEmbeddedSubtitle('.MP4'), true, 'embed: .MP4 case-insensitive');
eq(canHaveEmbeddedSubtitle('.mp3'), false, 'embed: .mp3 audio skipped');
eq(canHaveEmbeddedSubtitle('.avi'), false, 'embed: .avi skipped');
eq(canHaveEmbeddedSubtitle(''), false, 'embed: empty ext skipped');

// --- embedded subtitle: task-level preference (issue #419) ---
eq(
  shouldUseEmbeddedSubtitles(undefined),
  true,
  'embed: legacy task without preference keeps extraction enabled',
);
eq(
  shouldUseEmbeddedSubtitles({ useEmbeddedSubtitles: true }),
  true,
  'embed: explicit preference enables extraction',
);
eq(
  shouldUseEmbeddedSubtitles({ useEmbeddedSubtitles: false }),
  false,
  'embed: disabled preference forces ASR',
);
eq(
  shouldInvalidateEmbeddedSubtitleResult(true, {
    useEmbeddedSubtitles: false,
  }),
  true,
  'embed: force ASR invalidates a prior embedded-subtitle result on retry',
);
eq(
  shouldInvalidateEmbeddedSubtitleResult(false, {
    useEmbeddedSubtitles: false,
  }),
  false,
  'embed: force ASR still allows reuse of an existing ASR result',
);

// --- embedded subtitle: srtHasCues ---
eq(
  srtHasCues('1\n00:00:01,000 --> 00:00:03,000\nHello\n'),
  true,
  'embed: srt with cue',
);
eq(srtHasCues(''), false, 'embed: empty srt no cue');
eq(srtHasCues('   \n  \n'), false, 'embed: whitespace srt no cue');

// --- ffmpegErrorUtils: stderr 截尾 + 常见失败映射（issue #370） ---
eq(stderrTail(undefined), '', 'ffmpegErr: undefined stderr -> empty');
eq(
  stderrTail('a\n\n  \nb\nc\n', 2),
  'b\nc',
  'ffmpegErr: tail skips blank lines and keeps last N',
);
{
  // ffmpeg 6+ 无音轨：致命行带 [out#0/wav] 前缀，fluent-ffmpeg 的 message 为空尾
  const noStreamStderr = [
    "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'videoplayback.mp4':",
    '  Stream #0:0(und): Video: h264 (High)',
    "Output #0, wav, to 'out.wav':",
    '[out#0/wav @ 0x155e09970] Output file does not contain any stream',
  ].join('\n');
  const mapped = toFriendlyFfmpegError(
    new Error('ffmpeg exited with code 1: '),
    noStreamStderr,
  );
  eq(
    /不包含音频轨道/.test(mapped.message),
    true,
    'ffmpegErr: no-audio-stream -> friendly message',
  );

  const corruptStderr = [
    '[mov,mp4,m4a,3gp,3g2,mj2 @ 0x7f8] moov atom not found',
    'videoplayback.mp4: Invalid data found when processing input',
  ].join('\n');
  const mappedCorrupt = toFriendlyFfmpegError(
    new Error('ffmpeg exited with code 1: '),
    corruptStderr,
  );
  eq(
    /损坏或下载不完整/.test(mappedCorrupt.message),
    true,
    'ffmpegErr: moov missing -> corrupt-file message',
  );

  // 未命中模式：把 stderr 最后一行拼进空尾 message，避免界面只剩 "code 1: "
  const otherErr = toFriendlyFfmpegError(
    new Error('ffmpeg exited with code 1: '),
    'something\nPermission denied',
  );
  eq(
    otherErr.message,
    'ffmpeg exited with code 1: Permission denied',
    'ffmpegErr: unmatched -> append last stderr line',
  );

  // message 已带原因（旧 ffmpeg / extractError 正常工作）时不重复拼接
  const intactErr = toFriendlyFfmpegError(
    new Error('ffmpeg exited with code 1: some reason'),
    'other line',
  );
  eq(
    intactErr.message,
    'ffmpeg exited with code 1: some reason',
    'ffmpegErr: message with reason kept as-is',
  );
}

// --- decideCloseIntent (关闭窗口行为矩阵) ---
eq(
  decideCloseIntent({ platform: 'darwin', closeAction: 'smart', busy: true }),
  'background',
  'close: mac smart busy -> background',
);
eq(
  decideCloseIntent({ platform: 'darwin', closeAction: 'smart', busy: false }),
  'quit',
  'close: mac smart idle -> quit',
);
eq(
  decideCloseIntent({
    platform: 'darwin',
    closeAction: 'background',
    busy: false,
  }),
  'background',
  'close: mac background idle -> background',
);
eq(
  decideCloseIntent({
    platform: 'darwin',
    closeAction: 'background',
    busy: true,
  }),
  'background',
  'close: mac background busy -> background',
);
eq(
  decideCloseIntent({ platform: 'darwin', closeAction: 'quit', busy: false }),
  'quit',
  'close: mac quit idle -> quit',
);
eq(
  decideCloseIntent({ platform: 'darwin', closeAction: 'quit', busy: true }),
  'confirm-quit',
  'close: mac quit busy -> confirm-quit',
);
eq(
  decideCloseIntent({ platform: 'win32', closeAction: 'smart', busy: true }),
  'confirm-quit',
  'close: win busy -> confirm-quit',
);
eq(
  decideCloseIntent({ platform: 'win32', closeAction: 'smart', busy: false }),
  'quit',
  'close: win idle -> quit',
);
eq(
  decideCloseIntent({
    platform: 'linux',
    closeAction: 'background',
    busy: true,
  }),
  'confirm-quit',
  'close: linux ignores background, busy -> confirm-quit',
);
eq(
  decideCloseIntent({
    platform: 'linux',
    closeAction: 'background',
    busy: false,
  }),
  'quit',
  'close: linux ignores background, idle -> quit',
);

// --- funasr catalog: ASR model ids (VAD excluded) ---
eq(
  getFunasrAsrModelIds().sort().join(','),
  'paraformer-zh,sensevoice-small',
  'funasr: asr ids exclude vad',
);

// --- funasr catalog: resolveFunasrAsrSelection ---
eq(
  resolveFunasrAsrSelection('paraformer-zh', [
    'sensevoice-small',
    'paraformer-zh',
  ]),
  { id: 'paraformer-zh', modelType: 'paraformer' },
  'funasr: requested paraformer resolves',
);
eq(
  resolveFunasrAsrSelection('sensevoice-small', ['sensevoice-small']),
  { id: 'sensevoice-small', modelType: 'sense_voice' },
  'funasr: requested sensevoice resolves',
);
eq(
  resolveFunasrAsrSelection('paraformer-zh', ['sensevoice-small']),
  { id: 'sensevoice-small', modelType: 'sense_voice' },
  'funasr: not-installed request falls back to first installed asr',
);
eq(
  resolveFunasrAsrSelection(undefined, ['paraformer-zh']),
  { id: 'paraformer-zh', modelType: 'paraformer' },
  'funasr: no request uses first installed asr',
);
eq(
  resolveFunasrAsrSelection('sensevoice-small', []),
  null,
  'funasr: no installed asr -> null',
);

// --- engineModels: funasr awareness ---
const funasrReady = {
  transcriptionEngine: 'funasr' as const,
  funasrVadInstalled: true,
  funasrAsrModelsInstalled: ['sensevoice-small', 'paraformer-zh'],
};
eq(
  getSelectableModelsForEngine(funasrReady),
  ['sensevoice-small', 'paraformer-zh'],
  'engineModels: funasr selectable = installed asr',
);
eq(
  getInstalledModelsForEngine(funasrReady),
  ['sensevoice-small', 'paraformer-zh'],
  'engineModels: funasr installed = installed asr',
);
eq(
  hasModelsForEngine(funasrReady),
  true,
  'engineModels: funasr ready w/ vad+asr',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'funasr',
    funasrVadInstalled: false,
    funasrAsrModelsInstalled: ['sensevoice-small'],
  }),
  false,
  'engineModels: funasr not ready without vad',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'funasr',
    funasrVadInstalled: true,
    funasrAsrModelsInstalled: [],
  }),
  false,
  'engineModels: funasr not ready without asr',
);
eq(
  getSelectableModelsForEngine({ transcriptionEngine: 'funasr' }),
  [],
  'engineModels: funasr selectable empty when undefined',
);

// --- engineModels: qwen awareness ---
const qwenReady = {
  transcriptionEngine: 'qwen' as const,
  qwenEngineInstalled: true,
  qwenVadInstalled: true,
  qwenModelsInstalled: ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'],
};
eq(
  getSelectableModelsForEngine(qwenReady),
  ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'],
  'engineModels: qwen selectable includes both installed model sizes',
);
eq(
  getInstalledModelsForEngine(qwenReady),
  ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'],
  'engineModels: qwen installed includes both installed model sizes',
);
eq(
  hasModelsForEngine(qwenReady),
  true,
  'engineModels: qwen ready w/ vad+model',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'qwen',
    qwenVadInstalled: false,
    qwenModelsInstalled: ['qwen3-asr-0.6b'],
  }),
  false,
  'engineModels: qwen not ready without vad',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'qwen',
    qwenVadInstalled: true,
    qwenModelsInstalled: [],
  }),
  false,
  'engineModels: qwen not ready without model',
);

// --- sherpaConfig: VAD/recognizer 映射 + 段时间/进度 ---
const SHERPA_P = {
  language: 'auto',
  use_itn: true,
  provider: 'cpu',
  num_threads: 2,
  vad_threshold: 0.5,
  vad_min_silence_duration_ms: 100,
  vad_min_speech_duration_ms: 250,
  vad_max_speech_duration_s: 0,
};
eq(
  buildVadConfig('/m/silero_vad.onnx', SHERPA_P).sileroVad,
  {
    model: '/m/silero_vad.onnx',
    threshold: 0.5,
    minSpeechDuration: 0.25,
    minSilenceDuration: 0.1,
    windowSize: 512,
    maxSpeechDuration: 100000,
  },
  'sherpa: vad config maps ms->s and 0->unlimited',
);
eq(
  buildRecognizerConfig(
    'sense_voice',
    '/m/model.int8.onnx',
    '/m/tokens.txt',
    SHERPA_P,
  ).modelConfig.senseVoice,
  { model: '/m/model.int8.onnx', language: '', useInverseTextNormalization: 1 },
  'sherpa: sensevoice config (auto->"", itn on)',
);
eq(
  buildRecognizerConfig(
    'paraformer',
    '/m/model.int8.onnx',
    '/m/tokens.txt',
    SHERPA_P,
  ).modelConfig.paraformer,
  { model: '/m/model.int8.onnx' },
  'sherpa: paraformer config',
);
eq(
  buildRecognizerConfig('paraformer', '/m/a.onnx', '/m/t.txt', SHERPA_P)
    .modelConfig.senseVoice,
  undefined,
  'sherpa: paraformer has no senseVoice block',
);
eq(
  segmentTiming(16000, 8000),
  { start: 1, end: 1.5 },
  'sherpa: segment timing sec',
);
eq(progressPercent(50, 200), 25, 'sherpa: progress 25%');
eq(progressPercent(5, 0), 100, 'sherpa: progress total 0 -> 100');

// --- sherpa: qwen3_asr recognizer config 映射 ---
const QWEN_RP = {
  num_threads: 2,
  provider: 'cpu',
  max_total_len: 512,
  max_new_tokens: 128,
  temperature: 1e-6,
  top_p: 0.8,
  seed: 42,
  vad_threshold: 0.5,
  vad_min_silence_duration_ms: 100,
  vad_min_speech_duration_ms: 250,
  vad_max_speech_duration_s: 0,
};
eq(
  buildQwenRecognizerConfig(
    {
      convFrontend: '/m/conv.onnx',
      encoder: '/m/enc.onnx',
      decoder: '/m/dec.onnx',
      tokenizer: '/m/tokenizer',
    },
    QWEN_RP,
  ).modelConfig.qwen3Asr,
  {
    convFrontend: '/m/conv.onnx',
    encoder: '/m/enc.onnx',
    decoder: '/m/dec.onnx',
    tokenizer: '/m/tokenizer',
    maxTotalLen: 512,
    maxNewTokens: 128,
    temperature: 1e-6,
    topP: 0.8,
    seed: 42,
  },
  'sherpa: qwen3_asr maps four files + all decode params (memset-safe)',
);
eq(
  buildQwenRecognizerConfig(
    { convFrontend: '', encoder: '', decoder: '', tokenizer: '' },
    QWEN_RP,
  ).modelConfig.tokens,
  '',
  'sherpa: qwen3_asr uses empty tokens (tokenizer dir instead)',
);
// VAD 配置在 funasr / qwen 间共享（结构兼容）
eq(
  buildVadConfig('/m/silero_vad.onnx', QWEN_RP).sileroVad.windowSize,
  512,
  'sherpa: qwen reuses shared VAD config builder',
);

// --- qwenParams: 默认值对齐 sherpa 上游 ---
eq(
  buildQwenParams({}),
  {
    provider: 'cpu',
    num_threads: 2,
    max_total_len: 512,
    max_new_tokens: 128,
    temperature: 1e-6,
    top_p: 0.8,
    seed: 42,
    vad_threshold: 0.5,
    vad_min_silence_duration_ms: 100,
    vad_min_speech_duration_ms: 250,
    // 不再沿用「0 = 不限制」：Qwen 的 token 预算装不下长段（design D2/D3）。
    vad_max_speech_duration_s: QWEN_DEFAULT_MAX_SPEECH_S,
  },
  'qwen: default params match sherpa upstream defaults (max speech capped)',
);
eq(
  buildQwenParams({ qwenProvider: 'cuda', qwenNumThreads: 4 }).provider,
  'cuda',
  'qwen: cuda provider passthrough',
);
eq(
  buildQwenParams({ qwenProvider: 'metal' as never }).provider,
  'cpu',
  'qwen: unknown provider falls back to cpu',
);
eq(
  buildQwenParams({ qwenMaxNewTokens: 256, qwenTemperature: 0.2 })
    .max_new_tokens,
  256,
  'qwen: custom max_new_tokens passthrough',
);

// --- qwenParams: 段长安全闸（design D2/D3）---
// 默认 15 秒、上限 20 秒；0 / 未设 / 非法 → 默认，绝不把「不限制」传给 VAD。
eq(QWEN_DEFAULT_MAX_SPEECH_S, 15, 'qwen: default max speech is 15s');
eq(QWEN_HARD_MAX_SPEECH_S, 20, 'qwen: hard max speech is 20s');
for (const [raw, label] of [
  [0, '0 (unlimited convention)'],
  [undefined, 'undefined'],
  [null, 'null'],
  [Number.NaN, 'NaN'],
  [Number.POSITIVE_INFINITY, 'Infinity'],
  [-5, 'negative'],
  ['abc', 'non-numeric string'],
] as Array<[unknown, string]>) {
  eq(
    clampQwenMaxSpeech(raw),
    QWEN_DEFAULT_MAX_SPEECH_S,
    `qwen: max speech ${label} -> 15s default (never unlimited)`,
  );
}
eq(clampQwenMaxSpeech(12), 12, 'qwen: in-range max speech passes through');
eq(
  clampQwenMaxSpeech(20),
  20,
  'qwen: max speech exactly at the 20s hard cap passes through',
);
eq(clampQwenMaxSpeech(0.5), 0.5, 'qwen: fractional max speech passes through');
eq(
  clampQwenMaxSpeech(25),
  QWEN_HARD_MAX_SPEECH_S,
  'qwen: max speech above the cap clamps to 20s',
);
eq(
  clampQwenMaxSpeech(60),
  QWEN_HARD_MAX_SPEECH_S,
  'qwen: slider maximum (60s) clamps to 20s',
);
eq(
  buildQwenParams({ vadMaxSpeechDuration: 0 }).vad_max_speech_duration_s,
  QWEN_DEFAULT_MAX_SPEECH_S,
  'qwen: buildQwenParams overrides 0=unlimited convention (auto 15s)',
);
eq(
  buildQwenParams({ vadMaxSpeechDuration: 12 }).vad_max_speech_duration_s,
  12,
  'qwen: buildQwenParams keeps a valid manual max speech',
);
eq(
  buildQwenParams({ vadMaxSpeechDuration: 60 }).vad_max_speech_duration_s,
  QWEN_HARD_MAX_SPEECH_S,
  'qwen: buildQwenParams clamps an oversized max speech to 20s',
);

// --- qwenParams: 解码预算估算（sherpa-onnx v1.13.2：提示词约 15 + 音频 13/秒 + 生成预留）---
eq(
  estimateQwenTokens(28, 128),
  507,
  'qwen: a 28s segment needs 507 tokens (fits the default 512)',
);
eq(
  estimateQwenTokens(30, 128),
  533,
  'qwen: a 30s segment needs 533 tokens (over the default 512)',
);
eq(
  estimateQwenTokens(28.3, 128),
  511,
  'qwen: 28.3s still fits the default 512 budget',
);
eq(
  estimateQwenTokens(28.4, 128),
  513,
  'qwen: 28.4s no longer fits the default 512 budget',
);
eq(
  estimateQwenTokens(45, 256),
  856,
  'qwen: token estimate follows the configured max_new_tokens',
);

// --- qwenParams: 超预算 VAD 段查找 ---
const QWEN_DEFAULT_BUDGET = { max_total_len: 512, max_new_tokens: 128 };
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, undefined),
  null,
  'qwen budget: no VAD info -> nothing to report',
);
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, []),
  null,
  'qwen budget: empty VAD list -> nothing to report',
);
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, [
    { start: 0, end: 12.5 },
    { start: 13, end: 41 },
  ]),
  null,
  'qwen budget: segments up to 28s fit (boundary included)',
);
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, [{ start: 0, end: 30 }]),
  {
    count: 1,
    total: 1,
    longest: { start: 0, end: 30, tokens: 533 },
    fitSeconds: 28.3,
  },
  'qwen budget: a single 30s segment is reported with its token need',
);
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, [
    { start: 0, end: 10 },
    { start: 10, end: 55 },
    { start: 60, end: 92 },
    { start: 100, end: 110 },
  ]),
  {
    count: 2,
    total: 4,
    longest: { start: 10, end: 55, tokens: 728 },
    fitSeconds: 28.3,
  },
  'qwen budget: mixed segments report count, total and the longest one',
);
eq(
  findQwenOverBudgetSegments({ max_total_len: 1024, max_new_tokens: 256 }, [
    { start: 0, end: 45 },
  ]),
  null,
  'qwen budget: a raised budget (1024/256) fits a 45s segment',
);
eq(
  findQwenOverBudgetSegments({ max_total_len: 1024, max_new_tokens: 256 }, [
    { start: 0, end: 60 },
  ])?.fitSeconds,
  57.9,
  'qwen budget: fitSeconds follows the configured budget',
);
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, [
    { start: 5, end: 5 },
    { start: Number.NaN, end: 3 },
    { start: 9, end: 2 },
  ]),
  null,
  'qwen budget: empty, NaN and reversed segments are ignored',
);

// --- qwenText: protocol cleanup without guessing which words are speech ---
const qwenTextCases: Array<[string | null | undefined, string]> = [
  [null, ''],
  [undefined, ''],
  ['', ''],
  [' \n\u200B\uFEFF ', ''],
  ['language English<asr_text>Now', 'Now'],
  ['language Chinese<asr_text>所以', '所以'],
  ['language None<asr_text>', ''],
  ['language None<asr_text>Now', 'Now'],
  ['language Cantonese<asr_text>唔係你。', '唔係你。'],
  ['language Arabic<asr_text>مرحبا', 'مرحبا'],
  ['language Macedonian<asr_text>Здраво', 'Здраво'],
  ['LANGUAGE: english < ASR_TEXT > Now', 'Now'],
  ['language\nChinese\n<asr_text>你好', '你好'],
  ['语言中文<asr_text>正态分布', '正态分布'],
  ['语言： 英文<asr_text>Hello', 'Hello'],
  ['语言粤语<asr_text>你好', '你好'],
  ['<asr_text>纯标签前缀', '纯标签前缀'],
  ['<asr_text></asr_text>', ''],
  ['language Chinese<asr_text>你好<asr_text>世界', '你好世界'],
  ['<asr_text>唔係你。<asr_text>我', '唔係你。我'],
  ['language Chinese<asr_text>你好</asr_text>', '你好'],
  ['hello < ASR_TEXT > world< / ASR_TEXT >', 'hello  world'],
  ['language Chinese<asr_text>language English<asr_text>Hello', 'Hello'],
  ['<asr_text>language English<asr_text>Hello', 'Hello'],
  ['language English<asr_text>language Chinese', 'language Chinese'],
  ['language English<asr_text>language Chinese</asr_text>', 'language Chinese'],
  ['language Chinese<asr_text>语言中文</asr_text>', '语言中文'],
  [
    'language English<asr_text>language Chinese< / ASR_TEXT >',
    'language Chinese',
  ],
  ['language Chinese</asr_text>', 'language Chinese'],
  ['language Chinese<asr_text>语言中文', '语言中文'],
  ['language English<asr_text>language learning', 'language learning'],
  ['\u200Blanguage English<asr_text>Now\uFEFF', 'Now'],
  [' \uFEFF\u200B Now\u200B \n', 'Now'],
  ['hello\u200Bworld', 'hello\u200Bworld'],
  ['**language Chinese<asr_text>开玩笑 **', '开玩笑'],
  ['*language English<asr_text>Hello*', 'Hello'],
  ['**language English<asr_text>Hello', 'Hello'],
  ['language English<asr_text>Hello**', 'Hello**'],
  ['**language English<asr_text>Hello*', 'Hello*'],
  ['**language English<asr_text>Hello***', 'Hello***'],
  ['language English<asr_text>**important**', '**important**'],
  ['**important**', '**important**'],
  ['language Chinese', ''],
  ['language chinese.', ''],
  ['language Chinese。', ''],
  ['language Chinese:', ''],
  ['language:English', ''],
  ['language French', ''],
  ['language None', ''],
  ['语言中文', ''],
  ['语言：粤语。', ''],
  ['**language Chinese**', ''],
  ['*language English.*', ''],
  ['"language Chinese"', ''],
  ["'language Chinese'", ''],
  ['“语言中文”', ''],
  ['‘language English’', ''],
  ['"language Chinese', '"language Chinese'],
  ['**language Chinese*', '**language Chinese*'],
  ['language Klingon', 'language Klingon'],
  ['language auto', 'language auto'],
  ['language Chinese-English', 'language Chinese-English'],
  ['language Chinese speakers', 'language Chinese speakers'],
  ['languages', 'languages'],
  ['languageChinese', 'languageChinese'],
  ['language model', 'language model'],
  ['language learning', 'language learning'],
  ['language is very important', 'language is very important'],
  ['语言学', '语言学'],
  ['语言表达能力', '语言表达能力'],
  ['语言中文叫汉语', '语言中文叫汉语'],
  ['language Klingon<asr_text>Qapla', 'language KlingonQapla'],
  ['正文 language Chinese<asr_text>你好', '正文 language Chinese你好'],
  ['<b>正文</b>', '<b>正文</b>'],
  ['Now', 'Now'],
  ['Stop', 'Stop'],
  ['Welcome', 'Welcome'],
  ['computer', 'computer'],
  ['English', 'English'],
  ['None', 'None'],
  ['你好 world', '你好 world'],
];
for (const [input, expected] of qwenTextCases) {
  eq(
    sanitizeQwenAsrText(input),
    expected,
    `qwen text: ${JSON.stringify(input)}`,
  );
}

// --- engineModels: fireRedAsr awareness ---
const fireRedReady = {
  transcriptionEngine: 'fireRedAsr' as const,
  fireRedEngineInstalled: true,
  fireRedVadInstalled: true,
  fireRedModelsInstalled: ['fire-red-asr-large-zh-en'],
};
eq(
  getSelectableModelsForEngine(fireRedReady),
  ['fire-red-asr-large-zh-en'],
  'engineModels: fireRed selectable = installed fireRed models',
);
eq(
  getInstalledModelsForEngine(fireRedReady),
  ['fire-red-asr-large-zh-en'],
  'engineModels: fireRed installed = installed fireRed models',
);
eq(
  hasModelsForEngine(fireRedReady),
  true,
  'engineModels: fireRed ready w/ vad+model',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'fireRedAsr',
    fireRedVadInstalled: false,
    fireRedModelsInstalled: ['fire-red-asr-large-zh-en'],
  }),
  false,
  'engineModels: fireRed not ready without vad',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'fireRedAsr',
    fireRedVadInstalled: true,
    fireRedModelsInstalled: [],
  }),
  false,
  'engineModels: fireRed not ready without model',
);

// --- sherpa: fire_red_asr recognizer config 映射 ---
const FIRERED_RP = { num_threads: 2, provider: 'cpu' };
eq(
  buildFireRedRecognizerConfig(
    { encoder: '/m/enc.int8.onnx', decoder: '/m/dec.int8.onnx' },
    '/m/tokens.txt',
    FIRERED_RP,
  ).modelConfig.fireRedAsr,
  { encoder: '/m/enc.int8.onnx', decoder: '/m/dec.int8.onnx' },
  'sherpa: fire_red_asr maps encoder+decoder',
);
eq(
  buildFireRedRecognizerConfig(
    { encoder: '/m/enc.int8.onnx', decoder: '/m/dec.int8.onnx' },
    '/m/tokens.txt',
    FIRERED_RP,
  ).modelConfig.tokens,
  '/m/tokens.txt',
  'sherpa: fire_red_asr uses top-level tokens (unlike qwen tokenizer dir)',
);
eq(
  buildFireRedRecognizerConfig(
    { encoder: '/m/e.onnx', decoder: '/m/d.onnx' },
    '/m/t.txt',
    FIRERED_RP,
  ).modelConfig.qwen3Asr,
  undefined,
  'sherpa: fire_red_asr has no qwen3Asr block',
);

// --- engineModels/catalog: NVIDIA Parakeet awareness ---
const parakeetReady = {
  transcriptionEngine: 'parakeet' as const,
  parakeetEngineInstalled: true,
  parakeetVadInstalled: true,
  parakeetModelsInstalled: ['parakeet-tdt-0.6b-v3'],
};
eq(
  getSelectableModelsForEngine(parakeetReady),
  ['parakeet-tdt-0.6b-v3'],
  'engineModels: parakeet selectable = installed models',
);
eq(
  getInstalledModelsForEngine(parakeetReady),
  ['parakeet-tdt-0.6b-v3'],
  'engineModels: parakeet installed = installed models',
);
eq(
  hasModelsForEngine(parakeetReady),
  true,
  'engineModels: parakeet ready w/ vad+model',
);
eq(
  getEngineModelGroups(parakeetReady),
  [
    {
      engine: 'parakeet',
      models: ['parakeet-tdt-0.6b-v3'],
    },
  ],
  'engineModels: parakeet appears in task model groups',
);
eq(
  hasAnyModelAnyEngine(parakeetReady),
  true,
  'engineModels: parakeet satisfies cross-engine readiness',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'parakeet',
    parakeetVadInstalled: false,
    parakeetModelsInstalled: ['parakeet-tdt-0.6b-v3'],
  }),
  false,
  'engineModels: parakeet not ready without vad',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'parakeet',
    parakeetVadInstalled: true,
    parakeetModelsInstalled: [],
  }),
  false,
  'engineModels: parakeet not ready without model',
);
eq(
  PARAKEET_MODELS['parakeet-tdt-0.6b-v3'].requiredFiles,
  ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'],
  'parakeet: catalog validates the complete int8 transducer layout',
);
eq(
  {
    upstreamModel: PARAKEET_MODELS['parakeet-tdt-0.6b-v3'].upstreamModel,
    license: PARAKEET_MODELS['parakeet-tdt-0.6b-v3'].license,
    languageCount: PARAKEET_MODELS['parakeet-tdt-0.6b-v3'].languageCount,
    supportsPunctuation:
      PARAKEET_MODELS['parakeet-tdt-0.6b-v3'].supportsPunctuation,
  },
  {
    upstreamModel: 'nvidia/parakeet-tdt-0.6b-v3',
    license: 'CC-BY-4.0',
    languageCount: 25,
    supportsPunctuation: true,
  },
  'parakeet: catalog exposes upstream capability and license metadata',
);

const PARAKEET_RP = { num_threads: 4, provider: 'cpu' };
const PARAKEET_V2 = 'parakeet-tdt-0.6b-v2';
const PARAKEET_V3 = 'parakeet-tdt-0.6b-v3';
const PARAKEET_JA = 'parakeet-tdt_ctc-0.6b-ja';
eq(
  PARAKEET_MODELS[PARAKEET_JA].requiredFiles,
  ['model.int8.onnx', 'tokens.txt'],
  'parakeet: CTC import requires single model and tokens',
);
eq(
  PARAKEET_MODELS[PARAKEET_V2].requiredFiles,
  PARAKEET_MODELS[PARAKEET_V3].requiredFiles,
  'parakeet: v2 reuses TDT layout',
);
for (const id of PARAKEET_MODEL_IDS) {
  const spec = PARAKEET_MODELS[id];
  eq(
    spec.languageCount,
    spec.languages.length,
    `parakeet: ${id} language metadata`,
  );
  eq(
    getParakeetArchiveUrl(spec, 'github'),
    `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${spec.archiveInnerDir}.tar.bz2`,
    `parakeet: ${id} archive`,
  );
  eq(
    resolveParakeetSelection(id, [...PARAKEET_MODEL_IDS]),
    { id },
    `parakeet: explicit ${id} preserved`,
  );
}
eq(
  getParakeetSourceOrder('github'),
  ['github', 'ghproxy'],
  'parakeet: requested source takes precedence',
);
eq(
  resolveParakeetSelection(PARAKEET_JA, [PARAKEET_V2, PARAKEET_V3]),
  null,
  'parakeet: missing Japanese model cannot fall back to English',
);
eq(
  resolveParakeetSelection('unknown', [...PARAKEET_MODEL_IDS]),
  null,
  'parakeet: unknown model rejected',
);
eq(
  resolveParakeetSelection(undefined, [PARAKEET_V2, PARAKEET_JA]),
  null,
  'parakeet: no implicit language model choice',
);
eq(
  resolveParakeetSelection(undefined, [...PARAKEET_MODEL_IDS]),
  { id: PARAKEET_V3 },
  'parakeet: legacy default remains v3',
);
eq(
  resolveParakeetSelection(PARAKEET_V2.toUpperCase(), [PARAKEET_V2]),
  { id: PARAKEET_V2 },
  'parakeet: normalize model id',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_V2, 'ja'),
  true,
  'parakeet: English model warns for Japanese',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_JA, 'en'),
  true,
  'parakeet: Japanese model warns for English',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_JA, 'ja-JP'),
  false,
  'parakeet: Japanese locale supported',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_V2, 'en_US'),
  false,
  'parakeet: English locale supported',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_V3, 'de-DE'),
  false,
  'parakeet: European languages retained',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_V3, 'zh'),
  true,
  'parakeet: v3 does not support Chinese',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_JA, 'auto'),
  false,
  'parakeet: auto has no mismatch warning',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_JA, undefined),
  false,
  'parakeet: absent language has no warning',
);
eq(
  hasUnavailableParakeetModel(parakeetReady, {
    transcriptionEngine: 'parakeet',
    model: PARAKEET_JA,
  }),
  true,
  'parakeet: selected missing model blocks',
);
eq(
  hasUnavailableParakeetModel(parakeetReady, {
    transcriptionEngine: 'parakeet',
    model: PARAKEET_V3,
  }),
  false,
  'parakeet: installed selection ready',
);
eq(
  hasUnavailableParakeetModel(parakeetReady, {
    transcriptionEngine: 'builtin',
    model: 'missing',
  }),
  false,
  'parakeet: guard does not change other engines',
);
eq(
  hasUnavailableParakeetModel(parakeetReady, {
    transcriptionEngine: 'parakeet',
  }),
  false,
  'parakeet: absent selection may use installed v3',
);
eq(
  hasUnavailableParakeetModel(
    { parakeetVadInstalled: true, parakeetModelsInstalled: [PARAKEET_JA] },
    { transcriptionEngine: 'parakeet' },
  ),
  true,
  'parakeet: absent selection cannot choose Japanese implicitly',
);
eq(
  pickDefaultEngineModel(getEngineModelGroups(parakeetReady), {
    engine: 'parakeet',
    model: PARAKEET_JA,
  }),
  { engine: 'parakeet', model: PARAKEET_JA },
  'parakeet: frontend preserves deleted selection',
);
eq(
  pickDefaultEngineModel([
    { engine: 'parakeet', models: [PARAKEET_V2, PARAKEET_JA] },
  ]),
  { engine: 'parakeet', model: '' },
  'parakeet: frontend requires explicit choice without v3',
);
eq(
  buildParakeetCtcRecognizerConfig(
    '/ja/model.int8.onnx',
    '/ja/tokens.txt',
    PARAKEET_RP,
  ),
  {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      nemoCtc: { model: '/ja/model.int8.onnx' },
      tokens: '/ja/tokens.txt',
      numThreads: 4,
      provider: 'cpu',
      debug: 0,
    },
  },
  'parakeet: CTC binding config',
);
const parakeetRecognizerConfig = buildParakeetRecognizerConfig(
  {
    encoder: '/m/encoder.int8.onnx',
    decoder: '/m/decoder.int8.onnx',
    joiner: '/m/joiner.int8.onnx',
  },
  '/m/tokens.txt',
  PARAKEET_RP,
);
eq(
  parakeetRecognizerConfig.modelConfig.transducer,
  {
    encoder: '/m/encoder.int8.onnx',
    decoder: '/m/decoder.int8.onnx',
    joiner: '/m/joiner.int8.onnx',
  },
  'sherpa: parakeet maps encoder+decoder+joiner',
);
eq(
  parakeetRecognizerConfig.modelConfig.tokens,
  '/m/tokens.txt',
  'sherpa: parakeet uses top-level tokens',
);
eq(
  parakeetRecognizerConfig.modelConfig.modelType,
  'nemo_transducer',
  'sherpa: parakeet explicitly selects nemo_transducer',
);
eq(
  buildParakeetParams({}),
  {
    provider: 'cpu',
    num_threads: 2,
    vad_threshold: 0.5,
    vad_min_silence_duration_ms: 100,
    vad_min_speech_duration_ms: 250,
    vad_max_speech_duration_s: 0,
  },
  'parakeet: default params reuse shared VAD defaults',
);
eq(
  buildParakeetParams({
    parakeetProvider: 'cuda',
    parakeetNumThreads: 8,
  }),
  {
    provider: 'cuda',
    num_threads: 8,
    vad_threshold: 0.5,
    vad_min_silence_duration_ms: 100,
    vad_min_speech_duration_ms: 250,
    vad_max_speech_duration_s: 0,
  },
  'parakeet: provider and threads passthrough',
);

// --- fireRedParams: 默认值 + 段长安全闸（design D8） ---
eq(
  buildFireRedParams({}),
  {
    provider: 'cpu',
    num_threads: 2,
    vad_threshold: 0.5,
    vad_min_silence_duration_ms: 100,
    vad_min_speech_duration_ms: 250,
    vad_max_speech_duration_s: FIRERED_DEFAULT_MAX_SPEECH_S,
  },
  'fireRed: default params (max speech clamped to 30s, not 0/unlimited)',
);
eq(
  buildFireRedParams({ fireRedProvider: 'cuda', fireRedNumThreads: 4 })
    .provider,
  'cuda',
  'fireRed: cuda provider passthrough',
);
eq(
  buildFireRedParams({ fireRedProvider: 'metal' as never }).provider,
  'cpu',
  'fireRed: unknown provider falls back to cpu',
);
// 段长安全闸：0/未设/超限 → 60s 硬上限或 30s 默认；合法值原样。
eq(
  clampFireRedMaxSpeech(0),
  FIRERED_HARD_MAX_SPEECH_S,
  'fireRed: 0 (unlimited) clamps to 60s hard cap',
);
eq(
  clampFireRedMaxSpeech(120),
  FIRERED_HARD_MAX_SPEECH_S,
  'fireRed: >60 clamps to 60s hard cap',
);
eq(clampFireRedMaxSpeech(45), 45, 'fireRed: in-range value passes through');
eq(
  clampFireRedMaxSpeech(undefined),
  FIRERED_DEFAULT_MAX_SPEECH_S,
  'fireRed: undefined -> 30s default',
);
eq(
  buildFireRedParams({ vadMaxSpeechDuration: 0 }).vad_max_speech_duration_s,
  FIRERED_HARD_MAX_SPEECH_S,
  'fireRed: buildFireRedParams overrides 0=unlimited convention (clamps to 60)',
);

// --- modelImport: validateModelLayout（含嵌套相对路径） ---
{
  const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'modelimport-'));
  fs.writeFileSync(nodePath.join(tmp, 'encoder.int8.onnx'), 'x');
  fs.writeFileSync(nodePath.join(tmp, 'decoder.int8.onnx'), 'x');
  fs.writeFileSync(nodePath.join(tmp, 'tokens.txt'), 'x');
  eq(
    validateModelLayout(tmp, [
      'encoder.int8.onnx',
      'decoder.int8.onnx',
      'tokens.txt',
    ]).ok,
    true,
    'import: complete fireRed layout -> ok',
  );
  eq(
    validateModelLayout(tmp, ['tokenizer/vocab.json']).missing,
    ['tokenizer/vocab.json'],
    'import: missing nested file -> reported in missing',
  );
  fs.mkdirSync(nodePath.join(tmp, 'tokenizer'), { recursive: true });
  fs.writeFileSync(nodePath.join(tmp, 'tokenizer', 'vocab.json'), 'x');
  eq(
    validateModelLayout(tmp, ['tokenizer/vocab.json']).ok,
    true,
    'import: present nested file -> ok',
  );
  const required = FUNASR_MODELS['sensevoice-small'].requiredFiles;
  const weights = nodePath.join(tmp, 'model.int8.onnx');
  fs.writeFileSync(weights, '');
  eq(
    validateModelLayout(tmp, required, { followSymlinks: true }).missing,
    ['model.int8.onnx'],
    'funasr: empty weights are not installed',
  );
  fs.writeFileSync(
    weights,
    'version https://git-lfs.github.com/spec/v1\n' +
      'oid sha256:' +
      'a'.repeat(64) +
      '\nsize 12345\n',
  );
  eq(
    validateModelLayout(tmp, required).missing,
    ['model.int8.onnx'],
    'funasr: reject unmaterialized Git LFS weights on folder import',
  );
  fs.writeFileSync(weights, 'small fixture');
  eq(
    validateModelLayout(tmp, required, { followSymlinks: true }).ok,
    true,
    'funasr: no fixed model size requirement',
  );
  fs.writeFileSync(nodePath.join(tmp, 'empty.onnx'), '');
  fs.mkdirSync(nodePath.join(tmp, 'directory.onnx'));
  eq(
    validateModelLayout(tmp, ['empty.onnx', 'directory.onnx']).missing,
    ['empty.onnx', 'directory.onnx'],
    'import: empty files and directories are rejected',
  );
  eq(
    validateModelLayoutWithSizes(tmp, [
      { path: 'encoder.int8.onnx', size: 1 },
      { path: 'decoder.int8.onnx', size: 2 },
    ]).missing,
    ['decoder.int8.onnx'],
    'import: exact-size validation reports wrong-sized files',
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- FunASR 安装：重复目标不能覆盖备份；时间戳变化不能代表安装完成 ---
for (const id of ['sensevoice-small', 'paraformer-zh'] as const) {
  const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'funasr-race-'));
  const stage = fs.mkdtempSync(nodePath.join(tmp, '.download-'));
  const names = FUNASR_MODELS[id].requiredFiles;
  const [weights, tokens] = names.map((name) => nodePath.join(tmp, name));
  const staged = nodePath.join(stage, names[0]);
  fs.writeFileSync(weights, 'x');
  fs.writeFileSync(tokens, 'symbols');
  fs.writeFileSync(staged, 'new weights');
  let rejected = false;
  try {
    commitStagedFiles(stage, tmp, [names[0], names[0]]);
  } catch {
    rejected = true;
  }
  eq(rejected, true, `${id}: reject duplicate destinations`);
  eq(fs.readFileSync(weights, 'utf8'), 'x', `${id}: preserve old weights`);
  eq(fs.existsSync(staged), true, `${id}: reject before the first rename`);

  const model = { path: names[0], size: 11 };
  const vocab = { path: names[1], size: 7 };
  for (const invalid of [
    [model, model, vocab],
    [model],
    [model, { ...vocab, size: 0 }],
  ]) {
    let invalidTree = false;
    try {
      createFunasrInstallCheck(tmp, names, invalid);
    } catch {
      invalidTree = true;
    }
    eq(invalidTree, true, `${id}: reject invalid manifest before downloading`);
  }

  const matches = createFunasrInstallCheck(tmp, names, [model, vocab]);
  fs.utimesSync(tokens, 42, 42);
  eq(matches(), false, `${id}: touching tokens cannot validate short weights`);
  fs.writeFileSync(weights, 'new weights');
  fs.writeFileSync(tokens, 'x');
  eq(matches(), false, `${id}: also require the full vocabulary`);
  fs.writeFileSync(tokens, 'symbols');
  eq(matches(), true, `${id}: accept a complete concurrent installation`);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- FunASR 安装：第二个文件提交失败后，归还原文件并保留其它数据 ---
{
  const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'funasr-install-'));
  const stage = fs.mkdtempSync(nodePath.join(tmp, '.download-'));
  const names = FUNASR_MODELS['sensevoice-small'].requiredFiles;
  const model = nodePath.join(tmp, names[0]);
  const tokens = nodePath.join(tmp, names[1]);
  fs.writeFileSync(model, 'old');
  fs.writeFileSync(tokens, 'old tokens');
  fs.writeFileSync(nodePath.join(tmp, 'notes'), 'mine');
  fs.writeFileSync(nodePath.join(stage, names[0]), 'new');
  let rejected = false;
  try {
    // 第二个文件在校验后丢失，模拟提交期间的 I/O 失败。
    commitStagedFiles(stage, tmp, names);
  } catch {
    rejected = true;
  }
  eq(rejected, true, 'funasr: failed second rename rejects installation');
  eq(fs.readFileSync(model, 'utf8'), 'old', 'funasr: restore previous weights');
  eq(
    fs.readFileSync(tokens, 'utf8'),
    'old tokens',
    'funasr: restore vocabulary',
  );
  eq(
    fs.readFileSync(nodePath.join(tmp, 'notes'), 'utf8'),
    'mine',
    'funasr: keep unrelated files',
  );
  fs.writeFileSync(nodePath.join(stage, names[0]), 'new');
  fs.writeFileSync(nodePath.join(stage, names[1]), 'symbols');
  commitStagedFiles(stage, tmp, names);
  eq(fs.readFileSync(model, 'utf8'), 'new', 'funasr: retry commits weights');
  eq(
    fs.readFileSync(tokens, 'utf8'),
    'symbols',
    'funasr: retry commits vocabulary',
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- downloadSession: stale finally 不能清掉新会话 ---
{
  const tracker = new DownloadSessionTracker();
  const oldSession = tracker.begin();
  const newSession = tracker.begin();
  eq(
    tracker.finish(oldSession),
    false,
    'download session: stale completion does not own active session',
  );
  eq(
    tracker.owns(newSession),
    true,
    'download session: new session survives stale completion',
  );
  eq(
    tracker.finish(newSession),
    true,
    'download session: active completion clears its own session',
  );
}

// --- modelImport: resolveOverridePath（覆盖优先/空值回退） ---
eq(
  resolveOverridePath('/custom/models', '/default/models'),
  '/custom/models',
  'path: override wins',
);
eq(
  resolveOverridePath(undefined, '/default/models'),
  '/default/models',
  'path: undefined -> fallback',
);
eq(
  resolveOverridePath('', '/default/models'),
  '/default/models',
  'path: empty -> fallback',
);
eq(
  resolveOverridePath('   ', '/default/models'),
  '/default/models',
  'path: whitespace -> fallback',
);

// CTranslate2 的 load_vocabulary 依次尝试 vocabulary.json、vocabulary.txt，两者都打不开
// 才抛 "Cannot load the vocabulary from the model directory"。
const CT2_VOCABULARY_MISSING =
  'vocabulary.json or vocabulary.txt is missing or empty';

// --- CT2 模型完整性：残缺快照不算已安装，完整快照优先 ---
{
  const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ct2-integrity-'));
  const snapshots = nodePath.join(tmp, 'snapshots');
  const incomplete = nodePath.join(snapshots, 'a-incomplete');
  const complete = nodePath.join(snapshots, 'b-complete');
  fs.mkdirSync(incomplete, { recursive: true });
  fs.mkdirSync(complete, { recursive: true });
  fs.writeFileSync(nodePath.join(incomplete, 'model.bin'), 'model');
  fs.writeFileSync(nodePath.join(complete, 'model.bin'), 'model');
  fs.writeFileSync(nodePath.join(complete, 'vocabulary.txt'), 'token\n');
  fs.writeFileSync(
    nodePath.join(complete, 'config.json'),
    JSON.stringify({
      lang_ids: [],
      suppress_ids: [],
      suppress_ids_begin: [],
    }),
  );

  eq(
    CT2_REQUIRED_FILES,
    ['model.bin', 'config.json'],
    'ct2 integrity: minimum required files stay centralized',
  );
  eq(
    CT2_REQUIRED_CONFIG_ARRAYS,
    ['lang_ids', 'suppress_ids', 'suppress_ids_begin'],
    'ct2 integrity: native config arrays stay centralized',
  );
  eq(
    validateCt2ModelSnapshot(incomplete).issues,
    ['config.json is missing', CT2_VOCABULARY_MISSING],
    'ct2 integrity: missing config and vocabulary are diagnosed together',
  );
  eq(
    inspectCt2SnapshotRoot(snapshots).snapshotDir,
    complete,
    'ct2 integrity: complete snapshot wins over earlier incomplete snapshot',
  );

  fs.writeFileSync(nodePath.join(complete, 'config.json'), 'null');
  eq(
    validateCt2ModelSnapshot(complete).issues,
    ['config.json is invalid'],
    'ct2 integrity: null config is rejected before native runtime',
  );
  fs.writeFileSync(nodePath.join(complete, 'config.json'), '{}');
  eq(
    validateCt2ModelSnapshot(complete).issues,
    [
      'config.json.lang_ids is missing or invalid',
      'config.json.suppress_ids is missing or invalid',
      'config.json.suppress_ids_begin is missing or invalid',
    ],
    'ct2 integrity: missing native config arrays are diagnosed',
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- CT2 词表：只有 model.bin + config.json 的快照不算已安装 ---
// 下载器按文件名字母序取文件（config.json → model.bin → … → tokenizer.json →
// vocabulary.*），model.bin 之后失败、取消或退出应用会留下这种半成品；手动导入或
// 拷贝不全的文件夹同样如此。校验若放行，界面显示已安装、转写才报 CTranslate2 的
// 词表错误，下载器也会因「已安装」直接返回而无法补文件。
{
  const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ct2-vocabulary-'));
  const config = JSON.stringify({
    lang_ids: [],
    suppress_ids: [],
    suppress_ids_begin: [],
  });
  const makeSnapshot = (
    parent: string,
    name: string,
    extra: Record<string, string> = {},
  ): string => {
    const dir = nodePath.join(parent, name);
    fs.mkdirSync(dir, { recursive: true });
    const files = { 'model.bin': 'model', 'config.json': config, ...extra };
    for (const [file, content] of Object.entries(files)) {
      fs.writeFileSync(nodePath.join(dir, file), content);
    }
    return dir;
  };
  const issuesOf = (dir: string) => validateCt2ModelSnapshot(dir).issues;

  eq(
    issuesOf(makeSnapshot(tmp, 'partial', { 'tokenizer.json': '{}' })),
    [CT2_VOCABULARY_MISSING],
    'ct2 vocabulary: model.bin + config.json + tokenizer.json is still incomplete',
  );
  eq(
    issuesOf(makeSnapshot(tmp, 'json', { 'vocabulary.json': '["a"]' })),
    [],
    'ct2 vocabulary: vocabulary.json is enough (large-v3, turbo, distil)',
  );
  eq(
    issuesOf(makeSnapshot(tmp, 'txt', { 'vocabulary.txt': 'a\n' })),
    [],
    'ct2 vocabulary: vocabulary.txt is enough (tiny, base, small, medium)',
  );
  eq(
    issuesOf(makeSnapshot(tmp, 'empty', { 'vocabulary.json': '' })),
    [CT2_VOCABULARY_MISSING],
    'ct2 vocabulary: an empty vocabulary file does not count',
  );
  eq(
    issuesOf(makeSnapshot(tmp, 'misnamed', { 'vocab.txt': 'a\n' })),
    [CT2_VOCABULARY_MISSING],
    'ct2 vocabulary: the name must be exactly vocabulary.json or vocabulary.txt',
  );

  // HuggingFace 缓存里的文件是指向 blobs/ 的软链接：指向真实 blob 的要认；
  // 缓存被拷走、blobs 丢了留下的悬空链接不能认。无权创建软链接的平台跳过。
  try {
    const blobs = nodePath.join(tmp, 'blobs');
    fs.mkdirSync(blobs, { recursive: true });
    fs.writeFileSync(nodePath.join(blobs, 'vocabulary-blob'), '["a"]');
    const linked = makeSnapshot(tmp, 'linked');
    fs.symlinkSync(
      nodePath.join(blobs, 'vocabulary-blob'),
      nodePath.join(linked, 'vocabulary.json'),
    );
    const dangling = makeSnapshot(tmp, 'dangling');
    fs.symlinkSync(
      nodePath.join(blobs, 'missing-blob'),
      nodePath.join(dangling, 'vocabulary.json'),
    );
    eq(
      issuesOf(linked),
      [],
      'ct2 vocabulary: a symlink to a real blob counts (HuggingFace cache layout)',
    );
    eq(
      issuesOf(dangling),
      [CT2_VOCABULARY_MISSING],
      'ct2 vocabulary: a dangling symlink does not count',
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }

  // 半成品快照不算已安装；补上缺的文件即修复。
  const snapshotRoot = nodePath.join(tmp, 'snapshots');
  const stopped = makeSnapshot(snapshotRoot, 'rev-1', {
    'tokenizer.json': '{}',
  });
  const stoppedInspection = inspectCt2SnapshotRoot(snapshotRoot);
  eq(
    [
      stoppedInspection.snapshotDir,
      stoppedInspection.incompleteSnapshotDir,
      stoppedInspection.issues,
    ],
    [null, stopped, [CT2_VOCABULARY_MISSING]],
    'ct2 vocabulary: a download that stopped after model.bin is incomplete, not installed',
  );
  fs.writeFileSync(nodePath.join(stopped, 'vocabulary.json'), '["a"]');
  eq(
    inspectCt2SnapshotRoot(snapshotRoot).snapshotDir,
    stopped,
    'ct2 vocabulary: fetching the missing file repairs the snapshot in place',
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- CT2 下载恢复：最终文件按大小校验，短文件续传，错误 Range 拒绝 ---
{
  const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ct2-resume-'));
  const dest = nodePath.join(tmp, 'model.bin');
  const partial = `${dest}.download`;

  fs.writeFileSync(dest, 'abc');
  eq(
    prepareDownloadTarget(dest, partial, 5),
    { complete: false, startByte: 3 },
    'ct2 resume: short final file becomes resumable temp file',
  );
  eq(
    [fs.existsSync(dest), fs.statSync(partial).size],
    [false, 3],
    'ct2 resume: incomplete final file is never skipped',
  );

  fs.writeFileSync(partial, 'abcdef');
  eq(
    prepareDownloadTarget(dest, partial, 5),
    { complete: false, startByte: 0 },
    'ct2 resume: oversized temp file is discarded',
  );

  fs.writeFileSync(dest, 'abcde');
  eq(
    prepareDownloadTarget(dest, partial, 5),
    { complete: true, startByte: 0 },
    'ct2 resume: exact-size final file may be skipped',
  );
  assertFileSize(dest, 5);

  fs.writeFileSync(dest, 'abc');
  let shortFileError = '';
  try {
    assertFileSize(dest, 5, 'model.bin');
  } catch (error) {
    shortFileError = error instanceof Error ? error.message : String(error);
  }
  eq(
    shortFileError.includes('size mismatch'),
    true,
    'ct2 resume: early EOF cannot pass final size check',
  );

  eq(
    validateDownloadResponse(200, undefined, 3, 5),
    'restart',
    'ct2 resume: ignored Range restarts from zero',
  );
  eq(
    validateDownloadResponse(206, 'bytes 3-4/5', 3, 5),
    'accept',
    'ct2 resume: matching Content-Range is accepted',
  );
  let rangeError = '';
  try {
    validateDownloadResponse(206, 'bytes 2-4/5', 3, 5);
  } catch (error) {
    rangeError = error instanceof Error ? error.message : String(error);
  }
  eq(
    rangeError.includes('Content-Range mismatch'),
    true,
    'ct2 resume: mismatched Content-Range is rejected',
  );

  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- modelImport: 内置共享 VAD 路径（随包内置，与引擎模型根解耦） ---
eq(
  SHERPA_VAD_SUBPATH,
  nodePath.join('sherpa', 'vad', 'silero_vad.onnx'),
  'vad: bundled subpath is sherpa/vad/silero_vad.onnx',
);
eq(
  resolveBundledVadPath('/opt/app/extraResources'),
  nodePath.join('/opt/app/extraResources', 'sherpa', 'vad', 'silero_vad.onnx'),
  'vad: resolveBundledVadPath joins extraResources root (engine-root independent)',
);

// --- catalog requiredFiles（导入消歧/嵌套校验集来源） ---
eq(
  FUNASR_MODELS['sensevoice-small'].requiredFiles,
  FUNASR_MODELS['paraformer-zh'].requiredFiles,
  'import: funasr two ASR models share requiredFiles (must disambiguate by id)',
);
eq(
  QWEN_MODELS['qwen3-asr-0.6b'].requiredFiles.includes('tokenizer/vocab.json'),
  true,
  'import: qwen requiredFiles include nested tokenizer file',
);
eq(
  QWEN_MODELS['qwen3-asr-1.7b'].requiredFiles,
  QWEN_MODELS['qwen3-asr-0.6b'].requiredFiles,
  'import: qwen model sizes share the same runtime layout',
);
eq(
  QWEN_MODELS['qwen3-asr-1.7b'].requiredFiles.includes(
    'tokenizer/tokenizer_config.json',
  ),
  true,
  'import: qwen runtime marker includes required tokenizer_config.json',
);
{
  const qwen06Sizes = Object.fromEntries(
    getQwenRequiredFileExpectations('qwen3-asr-0.6b').map((file) => [
      file.path,
      file.size,
    ]),
  );
  const qwen17Sizes = Object.fromEntries(
    getQwenRequiredFileExpectations('qwen3-asr-1.7b').map((file) => [
      file.path,
      file.size,
    ]),
  );
  eq(
    qwen06Sizes['decoder.int8.onnx'],
    755_914_231,
    'qwen catalog: 0.6B decoder has pinned official size',
  );
  eq(
    qwen17Sizes['decoder.int8.onnx'],
    2_037_458_645,
    'qwen catalog: 1.7B decoder has pinned official size',
  );
  eq(
    qwen17Sizes['decoder.int8.onnx'] === qwen06Sizes['decoder.int8.onnx'],
    false,
    'qwen import: 0.6B decoder cannot satisfy the 1.7B slot identity',
  );
  eq(
    qwen17Sizes['tokenizer/tokenizer_config.json'],
    12_487,
    'qwen catalog: tokenizer_config has pinned official size',
  );
}
eq(
  QWEN_MODELS['qwen3-asr-1.7b'].modelScopeFiles
    .map((file) => file.remote)
    .slice(0, 3),
  [
    'model_1.7B/conv_frontend.onnx',
    'model_1.7B/encoder.int8.onnx',
    'model_1.7B/decoder.int8.onnx',
  ],
  'qwen catalog: 1.7B points at the official int8 ModelScope layout',
);
eq(
  QWEN_MODELS['qwen3-asr-1.7b'].modelScopeFiles.reduce(
    (total, file) => total + file.size,
    0,
  ),
  2_404_230_105,
  'qwen catalog: 1.7B pinned files total 2.404 GB',
);
eq(
  getQwenModelScopeFileUrl(
    QWEN_MODELS['qwen3-asr-1.7b'],
    'model_1.7B/decoder.int8.onnx',
  ).includes('/resolve/master/'),
  false,
  'qwen catalog: file downloads use an immutable revision',
);
eq(
  getQwenModelScopeTreeUrl(QWEN_MODELS['qwen3-asr-1.7b']).includes(
    'Revision=master',
  ),
  false,
  'qwen catalog: tree metadata uses the same immutable revision',
);
eq(
  getQwenModelIds(),
  ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'],
  'qwen catalog: exposes both 0.6B and 1.7B',
);
eq(
  getQwenSupportedSources('qwen3-asr-0.6b'),
  ['modelscope', 'ghproxy', 'github'],
  'qwen catalog: 0.6B retains all download sources',
);
eq(
  getQwenSupportedSources('qwen3-asr-1.7b'),
  ['modelscope'],
  'qwen catalog: 1.7B only exposes its available ModelScope source',
);
eq(
  getQwenArchiveUrl(QWEN_MODELS['qwen3-asr-1.7b'], 'github'),
  null,
  'qwen catalog: 1.7B never fabricates a missing GitHub archive URL',
);
eq(
  getQwenSourceOrder('github', getQwenSupportedSources('qwen3-asr-1.7b')),
  ['modelscope'],
  'qwen catalog: unsupported 1.7B source safely falls back to ModelScope',
);
eq(
  resolveQwenSelection('qwen3-asr-1.7b', ['qwen3-asr-0.6b', 'qwen3-asr-1.7b']),
  { id: 'qwen3-asr-1.7b' },
  'qwen selection: requested installed 1.7B reaches the runtime',
);
eq(
  resolveQwenSelection('qwen3-asr-1.7b', ['qwen3-asr-0.6b']),
  { id: 'qwen3-asr-0.6b' },
  'qwen selection: missing 1.7B falls back to an installed model',
);
eq(
  FIRERED_MODELS['fire-red-asr-large-zh-en'].requiredFiles,
  ['encoder.int8.onnx', 'decoder.int8.onnx', 'tokens.txt'],
  'import: fireRed requiredFiles',
);

// --- funasr download failure: surface manual fallback next step ---
{
  const translations: Record<string, string> = {
    'engines.funasr.downloadFailed': 'FunASR model download failed',
    'engines.funasr.downloadFailedManualHint':
      'Manual import requires: {{files}}.',
  };
  const t = (key: string, values?: Record<string, string>) =>
    (translations[key] || key).replace(
      /\{\{(\w+)\}\}/g,
      (_match, name: string) => values?.[name] ?? '',
    );
  const toast = formatFunasrDownloadFailureToast(
    t,
    'sensevoice-small',
    'HTTP Error: 403',
  );
  eq(
    toast.title,
    'FunASR model download failed',
    'funasr download error: localized title',
  );
  eq(
    toast.description.includes('HTTP Error: 403'),
    true,
    'funasr download error: keeps raw failure detail',
  );
  eq(
    toast.description.includes('model.int8.onnx, tokens.txt'),
    true,
    'funasr download error: names required manual import files',
  );
  eq(
    isFunasrDownloadCancelled('Download cancelled'),
    true,
    'funasr download error: suppresses active user cancellation',
  );
  eq(
    isFunasrDownloadCancelled('Download canceled'),
    true,
    'funasr download error: suppresses alternate canceled spelling',
  );
  eq(
    isFunasrDownloadCancelled(
      new DOMException('The operation was aborted.', 'AbortError'),
    ),
    true,
    'funasr download error: suppresses abort errors',
  );
  eq(
    isFunasrDownloadCancelled('HTTP Error: 403'),
    false,
    'funasr download error: keeps real download failures visible',
  );
  eq(
    isFunasrDownloadCancelled('Error: aborted'),
    false,
    'funasr download error: keeps aborted network failures visible',
  );
}

// --- subtitleSegmentation: tokensToTriples（原生逐 token 毫秒 → 字幕三元组） ---
const T = (a: string, b: string, c: string): TokenTriple => [a, b, c];
{
  // 毫秒 t0/t1 → HH:MM:SS,mmm；段间停顿（gap）由原生 segment-aware 映射保留，原样转成 TokenTriple
  eq(
    tokensToTriples([
      { text: '你好', t0: 0, t1: 2000 },
      { text: '世界', t0: 12000, t1: 13000 },
    ]),
    [
      ['00:00:00,000', '00:00:02,000', '你好'],
      ['00:00:12,000', '00:00:13,000', '世界'],
    ],
    'tokensToTriples: ms token times -> SRT triples (native gap preserved)',
  );
  // 时间非法（NaN/缺失）→ 该端输出空串（groupTokenCues 会并入文本、不作为切分依据、不丢字）
  eq(
    tokensToTriples([{ text: 'x', t0: NaN as unknown as number, t1: 500 }]),
    [['', '00:00:00,500', 'x']],
    'tokensToTriples: non-finite start emits empty string (no split, no drop)',
  );
  // 空 / 非数组输入 → 空数组（优雅降级）
  eq(tokensToTriples([]), [], 'tokensToTriples: empty input -> empty output');
}

// --- subtitleSegmentation: vadSegmentsToSpeech + clampTriplesToSpeechSegments ---
{
  // 毫秒 VAD 段 → 秒、排序、丢弃非法段
  eq(
    vadSegmentsToSpeech([
      { t0: 25110, t1: 27140 },
      { t0: 19500, t1: 21510 },
      { t0: 5000, t1: 5000 }, // 非法（end<=start）丢弃
    ]),
    [
      { start: 19.5, end: 21.51 },
      { start: 25.11, end: 27.14 },
    ],
    'vadSegmentsToSpeech: ms->s, sorted, drops invalid',
  );

  const segs = [
    { start: 19.5, end: 21.51 },
    { start: 25.11, end: 27.14 },
  ];
  // token 落在语音段内 → 原样保留；落在段间静音且靠前段 → 收敛到前段末点。
  eq(
    clampTriplesToSpeechSegments(
      [
        T('00:00:20,000', '00:00:21,000', '攝氏'), // 段内
        T('00:00:22,000', '00:00:23,000', '度'), // 静音(21.51-25.11)，中点22.5→近段尾21.51
        T('00:00:26,000', '00:00:26,500', '請'), // 段内
      ],
      segs,
    ),
    [
      ['00:00:20,000', '00:00:21,000', '攝氏'],
      ['00:00:21,510', '00:00:21,510', '度'],
      ['00:00:26,000', '00:00:26,500', '請'],
    ],
    'clampTriplesToSpeechSegments: silence tail token snaps to previous boundary',
  );
  // 夹紧后 group：静音前后被自然间隔切成两条，字幕不糊穿静音
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:20,800', '00:00:21,000', '溫'),
          T('00:00:23,000', '00:00:24,000', '請'), // 静音中点≈23.5→近段首25.11? 中点距离: 到21.51=1.99,到25.11=1.61→近段首
          T('00:00:26,000', '00:00:26,500', '記'),
        ],
        segs,
      ),
    ).length >= 2,
    true,
    'clamp+group: silence yields a cue split (no spill across silence)',
  );
  // #372 真实公开视频片段：静音后首字「我」的 token 被 whisper 扩展为
  // [上一段末点, 下一段起点]，逐 token 中点就近会把「我」误吸回上一句。
  // 桥接完整静音的内容 token 应归到后段，恢复「通过」/「我这个」的句首归属。
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:06,130', '00:00:06,400', '通过'),
          T('00:00:06,400', '00:00:23,700', '我'),
          T('00:00:23,700', '00:00:24,030', '这个'),
        ],
        [
          { start: 4.7, end: 6.44 },
          { start: 23.7, end: 25.83 },
        ],
      ),
    ).map((cue) => cue[2]),
    ['通过', '我这个'],
    'clamp+group: full-gap bridge token belongs to following speech segment (#372)',
  );
  // #372 严格回归：同一句的连续 token 被线性摊进数秒静音时，必须按整个 run
  // 归到同一语音段，不能从静音中点劈成「上一句后半 + 下一句前半」。
  const issue372Speech = [
    { start: 0, end: 2 },
    { start: 7, end: 9 },
    { start: 15, end: 17 },
  ];
  const issue372Input = [
    T('00:00:00,200', '00:00:01,800', '语句1。'),
    T('00:00:02,100', '00:00:02,800', '语句2前'),
    T('00:00:04,200', '00:00:04,400', '中'),
    T('00:00:06,700', '00:00:06,950', '后'),
    T('00:00:07,600', '00:00:08,700', '收尾。'),
    T('00:00:09,100', '00:00:09,800', '语句3前'),
    T('00:00:12,200', '00:00:12,400', '中'),
    T('00:00:14,700', '00:00:14,950', '后'),
    T('00:00:15,600', '00:00:16,700', '收尾。'),
  ];
  const issue372Cues = groupTokenCues(
    clampTriplesToSpeechSegments(issue372Input, issue372Speech),
  );
  const issue372Seconds = (value: string) => {
    const parts = value.replace(',', '.').split(':').map(Number);
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  };
  eq(
    issue372Cues.map((cue) => cue[2]),
    ['语句1。', '语句2前中后收尾。', '语句3前中后收尾。'],
    'clamp+group: long-silence token runs keep complete sentences (#372)',
  );
  eq(
    issue372Cues.map((cue) => [cue[0], cue[1]]),
    [
      ['00:00:00,200', '00:00:01,800'],
      ['00:00:07,000', '00:00:08,700'],
      ['00:00:15,000', '00:00:16,700'],
    ],
    'clamp+group: long-silence cues stay inside their speech segments (#372)',
  );
  eq(
    issue372Cues.every(
      (cue) => issue372Seconds(cue[1]) > issue372Seconds(cue[0]),
    ),
    true,
    'clamp+group: long-silence fix emits no zero-duration cue (#372)',
  );
  eq(
    issue372Cues.map((cue) => cue[2]).join(''),
    issue372Input.map((token) => token[2]).join(''),
    'clamp+group: long-silence fix preserves every token exactly once (#372)',
  );
  // 反向护栏：靠近前段的句尾拖尾字应整体回填前段，不能因为统一前移而变成下一句开头。
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:49,850', '00:00:49,916', '广'),
          T('00:00:50,090', '00:00:50,400', '泛'),
          T('00:00:53,862', '00:00:54,200', '请'),
        ],
        [
          { start: 44.96, end: 49.916 },
          { start: 53.862, end: 56.76 },
        ],
      ),
    ).map((cue) => cue[2]),
    ['广泛', '请'],
    'clamp+group: trailing token run stays with previous speech segment',
  );
  // 同一静音区同时包含前句尾与后句首时，句末标点必须切断 floating run；
  // 否则整段按后句首的位置前移，会把「结尾。」从前句剥离成后段孤条。
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:01,000', '00:00:01,900', '前句'),
          T('00:00:02,100', '00:00:02,300', '结尾。'),
          T('00:00:06,800', '00:00:06,950', '后句开头'),
          T('00:00:07,200', '00:00:08,000', '后句'),
        ],
        [
          { start: 0, end: 2 },
          { start: 7, end: 9 },
        ],
      ),
    ).map((cue) => cue[2]),
    ['前句结尾。', '后句开头后句'],
    'clamp+group: sentence end separates opposite floating runs in one gap',
  );
  // 只有起点贴着前段末点的 token 才是原生 VAD 产生的桥接 token；
  // 从前段内部开始的长 token 应按实际最大重叠留在前段。
  eq(
    clampTriplesToSpeechSegments(
      [T('00:00:00,500', '00:00:07,010', '前句长词')],
      [
        { start: 0, end: 2 },
        { start: 7, end: 9 },
      ],
    ),
    [['00:00:00,500', '00:00:02,000', '前句长词']],
    'clamp: only an edge-aligned token can bridge a full VAD gap',
  );
  // 前向 run 必须在后续已锚定 token 之前收尾，不能占满目标语音段后再让时间倒退。
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:01,000', '00:00:01,900', '前。'),
          T('00:00:04,000', '00:00:05,000', '后句前'),
          T('00:00:06,800', '00:00:06,900', '结束。'),
          T('00:00:07,100', '00:00:07,500', '下一句'),
        ],
        [
          { start: 0, end: 2 },
          { start: 7, end: 9 },
        ],
      ),
    ),
    [
      ['00:00:01,000', '00:00:01,900', '前。'],
      ['00:00:07,000', '00:00:07,100', '后句前结束。'],
      ['00:00:07,100', '00:00:07,500', '下一句'],
    ],
    'clamp+group: forward run reserves time for following anchored token',
  );
  // 独立标点会打断两个 forward run；第二个 run 仍须承接第一个的末点，
  // 不能因为紧邻项是原样保留的标点就从目标段起点重新开始。
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:01,000', '00:00:01,900', '前。'),
          T('00:00:04,000', '00:00:05,000', '后句'),
          T('00:00:05,100', '00:00:05,200', '。'),
          T('00:00:06,800', '00:00:06,900', '下一句前'),
          T('00:00:07,500', '00:00:08,000', '下一句后'),
        ],
        [
          { start: 0, end: 2 },
          { start: 7, end: 9 },
        ],
      ),
    ),
    [
      ['00:00:01,000', '00:00:01,900', '前。'],
      ['00:00:07,000', '00:00:07,500', '后句。'],
      ['00:00:07,500', '00:00:08,000', '下一句前下一句后'],
    ],
    'clamp+group: punctuation-separated forward runs keep a monotonic cursor',
  );
  // 零时长内容 run 前移到后段起点后，应和后续真实 token 合成非零时长字幕。
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:36,000', '00:00:36,956', '号'),
          T('00:00:41,400', '00:00:41,400', '人'),
          T('00:00:41,400', '00:00:41,400', '工'),
          T('00:00:41,926', '00:00:43,400', '正在'),
        ],
        [
          { start: 30, end: 36.956 },
          { start: 41.926, end: 44.96 },
        ],
      ),
    ),
    [
      ['00:00:36,000', '00:00:36,956', '号'],
      ['00:00:41,926', '00:00:43,400', '人工正在'],
    ],
    'clamp+group: zero-duration run joins following speech without an orphan cue',
  );
  // 无段信息（VAD 关 / 旧加速包）→ 恒等变换
  eq(
    clampTriplesToSpeechSegments([T('00:00:01,000', '00:00:02,000', 'x')], []),
    [['00:00:01,000', '00:00:02,000', 'x']],
    'clampTriplesToSpeechSegments: no segments -> identity',
  );
}

// --- subtitleSegmentation: clampCuesToDominantSegments + dropCuesInDeepSilence（VAD 关路径）---
{
  const energy = [
    { start: 14.0, end: 17.0 }, // 句子真正所在段
    { start: 25.0, end: 30.0 },
  ];
  // cue 跨静音糊穿（11→15.5，含 10.9-13.9 静音）：主导段 14-17 覆盖率高 → 整条后移到 14，不碎词
  eq(
    clampCuesToDominantSegments(
      [T('00:00:11,000', '00:00:15,500', '今天是2026年6月25日')],
      energy,
    ),
    [['00:00:14,000', '00:00:15,500', '今天是2026年6月25日']],
    'clampCuesToDominantSegments: cue moves to dominant segment (no word split)',
  );
  // 弱重叠（只擦到段尾 0.2s）→ 不夹（避免夹成碎片），原样保留
  eq(
    clampCuesToDominantSegments(
      [T('00:00:21,000', '00:00:23,000', '请记录以下信息')],
      [
        { start: 19.5, end: 21.2 },
        { start: 25.0, end: 30.0 },
      ],
    ),
    [['00:00:21,000', '00:00:23,000', '请记录以下信息']],
    'clampCuesToDominantSegments: weak overlap left untouched',
  );
  // segments 为空 → 恒等
  eq(
    clampCuesToDominantSegments([T('00:00:01,000', '00:00:02,000', 'x')], []),
    [['00:00:01,000', '00:00:02,000', 'x']],
    'clampCuesToDominantSegments: no segments -> identity',
  );
  // 深静音悬空 cue（离最近段 >1.5s 且零重叠）→ 丢弃；贴边界真实尾字（<1.5s）→ 保留
  eq(
    dropCuesInDeepSilence(
      [
        T('00:00:14,000', '00:00:15,000', '真实'),
        T('00:00:22,000', '00:00:23,000', '幻觉'), // 距段(17/25)>1.5s 且零重叠 → 丢
        T('00:00:17,300', '00:00:17,600', '尾字'), // 距段尾17.0=0.3s → 保留
      ],
      [
        { start: 13.0, end: 17.0 },
        { start: 25.0, end: 30.0 },
      ],
    ),
    [
      ['00:00:14,000', '00:00:15,000', '真实'],
      ['00:00:17,300', '00:00:17,600', '尾字'],
    ],
    'dropCuesInDeepSilence: drops deep-silence hallucination, keeps boundary word',
  );
  // segments 为空 → 原样（优雅降级，绝不无依据删字幕）
  eq(
    dropCuesInDeepSilence([T('00:00:40,000', '00:00:41,000', 'x')], []),
    [['00:00:40,000', '00:00:41,000', 'x']],
    'dropCuesInDeepSilence: no segments -> identity',
  );
}

// --- subtitleSegmentation: groupTokenCues（停顿/句末标点/长度聚合） ---
// 停顿 > 0.5s → 切分成两条
eq(
  groupTokenCues([
    T('00:00:00,000', '00:00:00,300', '你'),
    T('00:00:00,300', '00:00:00,600', '好'),
    T('00:00:02,000', '00:00:02,300', '世'),
    T('00:00:02,300', '00:00:02,600', '界'),
  ]),
  [
    ['00:00:00,000', '00:00:00,600', '你好'],
    ['00:00:02,000', '00:00:02,600', '世界'],
  ],
  'group: gap > 0.5s splits into two cues',
);
// 句末标点 → 收尾当前 cue（标点保留在末尾）
eq(
  groupTokenCues([
    T('00:00:00,000', '00:00:00,300', '你'),
    T('00:00:00,300', '00:00:00,600', '好'),
    T('00:00:00,600', '00:00:00,900', '。'),
    T('00:00:00,900', '00:00:01,200', '下'),
    T('00:00:01,200', '00:00:01,500', '句'),
  ]),
  [
    ['00:00:00,000', '00:00:00,900', '你好。'],
    ['00:00:00,900', '00:00:01,500', '下句'],
  ],
  'group: sentence-end punctuation flushes the cue',
);
// 纯标点 token 不因宽度上限被单切（附在相邻 cue 末尾）
eq(
  groupTokenCues(
    [
      T('00:00:00,000', '00:00:00,300', '好'),
      T('00:00:00,300', '00:00:00,600', '。'),
    ],
    { maxWidth: 2 },
  ),
  [['00:00:00,000', '00:00:00,600', '好。']],
  'group: punct-only token is not split out by maxWidth',
);
// 对照：非标点字符在 maxWidth=2 下确实会被切（证明宽度闸生效、标点是豁免项）
eq(
  groupTokenCues(
    [
      T('00:00:00,000', '00:00:00,300', '好'),
      T('00:00:00,300', '00:00:00,600', '人'),
    ],
    { maxWidth: 2 },
  ),
  [
    ['00:00:00,000', '00:00:00,300', '好'],
    ['00:00:00,300', '00:00:00,600', '人'],
  ],
  'group: non-punct char splits at maxWidth (contrast)',
);
// 空输入 → 空输出
eq(groupTokenCues([]), [], 'group: empty input -> empty output');

// --- subtitleSegmentation: 任务级最大字数设置与重断句 ---
eq(
  getSubtitleCueOptions({ maxSubtitleChars: 0 }),
  undefined,
  'splitConfig: 0 keeps engine default',
);
eq(
  getSubtitleCueOptions({ maxSubtitleChars: 20 }),
  { maxWidth: 20, softMaxWidth: 12 },
  'splitConfig: positive maxSubtitleChars maps to cue width options',
);
eq(
  getSubtitleCueOptions({ maxSubtitleChars: 3 }),
  { maxWidth: 8, softMaxWidth: 6 },
  'splitConfig: user value is clamped to readable minimum',
);
// -1 =「不限制长度」：关闭宽度硬切（仅按停顿/标点/时长断句），合并上限同步放开，
// 段级兜底重拆不生效（原生断句本就不按宽度硬切）。
eq(
  getSubtitleCueOptions({ maxSubtitleChars: -1 }),
  { maxWidth: Number.POSITIVE_INFINITY },
  'splitConfig: -1 (unlimited) disables width hard cut',
);
eq(
  getMergeShortCueOptions({ maxSubtitleChars: -1 }),
  { maxWidth: Number.POSITIVE_INFINITY },
  'splitConfig: -1 (unlimited) lifts merge width cap',
);
eq(
  resplitSubtitleCues([T('0', '5', '一二三四五六七八九十')], {
    maxSubtitleChars: -1,
  }),
  [['0', '5', '一二三四五六七八九十']],
  'splitConfig: -1 (unlimited) keeps segment-level cues unsplit',
);
eq(
  groupTokenCues(
    wordsToTriples([
      { start: 0, end: 0.3, word: 'Hello ' },
      { start: 0.3, end: 0.6, word: 'world ' },
      { start: 0.6, end: 0.9, word: 'again ' },
      { start: 0.9, end: 1.2, word: 'today' },
    ]),
    { maxWidth: 12, softMaxWidth: 8 },
  ),
  [
    ['00:00:00,000', '00:00:00,600', 'Hello world'],
    ['00:00:00,600', '00:00:01,200', 'again today'],
  ],
  'splitConfig: word-level timestamps rebuild long English subtitles by width',
);
eq(
  resplitSubtitleCues([T('0', '5', '一二三四五六七八九十')], {
    maxSubtitleChars: 8,
  }),
  [
    ['00:00:00,000', '00:00:02,000', '一二三四'],
    ['00:00:02,000', '00:00:04,000', '五六七八'],
    ['00:00:04,000', '00:00:05,000', '九十'],
  ],
  'splitConfig: segment-level fallback splits long CJK cue proportionally',
);
// 文本级兜底与 token 级硬切回溯共享同一份可断标点（含顿号）：切在「、」后而非句中。
eq(
  resplitSubtitleCues([T('0', '8', '一二、三四五六七')], {
    maxSubtitleChars: 8,
  }),
  [
    ['00:00:00,000', '00:00:03,000', '一二、'],
    ['00:00:03,000', '00:00:07,000', '三四五六'],
    ['00:00:07,000', '00:00:08,000', '七'],
  ],
  'splitConfig: text fallback breaks after dunhao (shared punct set)',
);
// 文本级兜底第二级断点：无标点可断且直切会拆词（我们的人|工智能）→ 回退词边界
// （Intl.Segmenter：我们|的|人工|智能）→「我们的|人工智能」，时间按宽度比例插值。
eq(
  resplitSubtitleCues([T('0', '7', '我们的人工智能')], {
    maxSubtitleChars: 8,
  }),
  [
    ['00:00:00,000', '00:00:03,000', '我们的'],
    ['00:00:03,000', '00:00:07,000', '人工智能'],
  ],
  'splitConfig: text fallback backtracks to word boundary (no mid-word split)',
);
// composeWordCues 统一出口：词级三元组 + 任务级上限 → group(含硬切回溯)+merge+minDisplay。
eq(
  composeWordCues(
    wordsToTriples([
      { start: 0, end: 0.3, word: 'Hello ' },
      { start: 0.3, end: 0.6, word: 'world ' },
      { start: 0.6, end: 0.9, word: 'again ' },
      { start: 0.9, end: 1.2, word: 'today' },
    ]),
    { maxSubtitleChars: 12 },
  ),
  [
    ['00:00:00,000', '00:00:00,600', 'Hello world'],
    ['00:00:00,600', '00:00:01,200', 'again today'],
  ],
  'splitConfig: composeWordCues applies user width on word timestamps',
);
// 未设上限（0/缺省）→ 引擎默认断句（单条，不受用户宽度影响）。
eq(
  composeWordCues(
    wordsToTriples([
      { start: 0, end: 0.3, word: 'Hello ' },
      { start: 0.3, end: 0.6, word: 'world ' },
      { start: 0.6, end: 0.9, word: 'again ' },
      { start: 0.9, end: 1.2, word: 'today' },
    ]),
    { maxSubtitleChars: 0 },
  ),
  [['00:00:00,000', '00:00:01,200', 'Hello world again today']],
  'splitConfig: composeWordCues keeps engine defaults when limit unset',
);
// -1（不限制长度）对比默认档：同一段 25 汉字（宽度 50）无标点无停顿语流，
// 默认档被 40 宽度兜底切开，-1 保持单条（只按停顿/标点/时长断句）。
{
  const longTokens = [
    T('0', '0.5', '这是一段很'),
    T('0.5', '1', '长很长的没'),
    T('1', '1.5', '有任何标点'),
    T('1.5', '2', '的中文语音'),
    T('2', '2.5', '内容示例哦'),
  ];
  eq(
    composeWordCues(longTokens, { maxSubtitleChars: 0 }).length > 1,
    true,
    'splitConfig: default 40-width guard still splits punctless stream (contrast)',
  );
  eq(
    composeWordCues(longTokens, { maxSubtitleChars: -1 }),
    [
      [
        '00:00:00,000',
        '00:00:02,500',
        '这是一段很长很长的没有任何标点的中文语音内容示例哦',
      ],
    ],
    'splitConfig: -1 (unlimited) keeps punctless stream as one cue',
  );
}

// --- subtitleSegmentation: 硬切回溯到最近可断标点（避免孤立句尾词） ---
// 宽度超限时不在「当前词前」切，而是回溯到 cue 内最后一个可断标点后切；
// 余部（真实词级时间）作新 cue 开头。「甲乙，丙」+丁 超宽 → 「甲乙，」|「丙丁戊」。
eq(
  groupTokenCues(
    [
      T('0', '0.3', '甲'),
      T('0.3', '0.6', '乙'),
      T('0.6', '0.9', '，'),
      T('0.9', '1.2', '丙'),
      T('1.2', '1.5', '丁'),
      T('1.5', '1.8', '戊'),
    ],
    { maxWidth: 8 },
  ),
  [
    ['00:00:00,000', '00:00:00,900', '甲乙，'],
    ['00:00:00,900', '00:00:01,800', '丙丁戊'],
  ],
  'group: hard-cut backtracks to last breakable punct (comma)',
);
// 顿号不参与软切（枚举保护），但硬切被迫分割时参与回溯——切在顿号后优于切在词中。
eq(
  groupTokenCues(
    [
      T('0', '0.3', '甲'),
      T('0.3', '0.6', '乙'),
      T('0.6', '0.9', '、'),
      T('0.9', '1.2', '丙'),
      T('1.2', '1.5', '丁'),
      T('1.5', '1.8', '戊'),
    ],
    { maxWidth: 8 },
  ),
  [
    ['00:00:00,000', '00:00:00,900', '甲乙、'],
    ['00:00:00,900', '00:00:01,800', '丙丁戊'],
  ],
  'group: hard-cut backtracks at dunhao (excluded from soft cut only)',
);
// 句内无可断标点、直切处恰为词边界（甲乙丙丁|戊）→ 与回溯前行为一致（在当前词前切）。
eq(
  groupTokenCues(
    [
      T('0', '0.3', '甲'),
      T('0.3', '0.6', '乙'),
      T('0.6', '0.9', '丙'),
      T('0.9', '1.2', '丁'),
      T('1.2', '1.5', '戊'),
    ],
    { maxWidth: 8 },
  ),
  [
    ['00:00:00,000', '00:00:01,200', '甲乙丙丁'],
    ['00:00:01,200', '00:00:01,500', '戊'],
  ],
  'group: hard-cut without punct falls back to cut-before-token',
);
// 第二级回退：无标点且直切会把「不错」从 token 缝拆开（…很不|错）→ 回溯到
// 词边界对齐的 token 边界（Intl.Segmenter：今天|天气|很|不错）→「今天天气很|不错」。
eq(
  groupTokenCues(
    [
      T('0', '0.3', '今天'),
      T('0.3', '0.6', '天气'),
      T('0.6', '0.9', '很'),
      T('0.9', '1.2', '不'),
      T('1.2', '1.5', '错'),
    ],
    { maxWidth: 12 },
  ),
  [
    ['00:00:00,000', '00:00:00,900', '今天天气很'],
    ['00:00:00,900', '00:00:01,500', '不错'],
  ],
  'group: hard-cut backtracks to word boundary (no mid-word split)',
);
// 余部并入本 token 后仍超宽 → 余部单独成条（任何 cue 不超宽；单字余部交 mergeShortCues 回收）。
eq(
  groupTokenCues(
    [
      T('0', '0.3', '甲'),
      T('0.3', '0.6', '，'),
      T('0.6', '0.9', '乙'),
      T('0.9', '1.2', '丙丙丙丙'),
    ],
    { maxWidth: 8 },
  ),
  [
    ['00:00:00,000', '00:00:00,600', '甲，'],
    ['00:00:00,600', '00:00:00,900', '乙'],
    ['00:00:00,900', '00:00:01,200', '丙丙丙丙'],
  ],
  'group: rest still over limit -> rest flushed alone (never overflow)',
);
// 英文（拉丁词带前置空格）同样回溯：逗号后分割，余部起点取真实词时间。
eq(
  groupTokenCues(
    [
      T('0', '0.35', ' aaaa'),
      T('0.4', '0.75', ' bb,'),
      T('0.8', '1.15', ' cc'),
      T('1.2', '1.55', ' dddd'),
    ],
    { maxWidth: 12 },
  ),
  [
    ['00:00:00,000', '00:00:00,750', 'aaaa bb,'],
    ['00:00:00,800', '00:00:01,550', 'cc dddd'],
  ],
  'group: hard-cut backtracks at latin comma with real word times',
);
// 真实回归（ASR ZH Longgap 阿里云词级结果原样）：整句超 20 汉字且句内仅有顿号 →
// 回溯到顿号切，不再产出孤立的「广泛。」尾词条。
eq(
  groupTokenCues([
    T('44.701', '45.212', '语音'),
    T('45.212', '45.722', '识别、'),
    T('45.722', '46.743', '机器翻译'),
    T('46.743', '46.998', '和'),
    T('46.998', '48.018', '自然语言'),
    T('48.018', '48.529', '处理'),
    T('48.529', '49.039', '应用'),
    T('49.039', '49.549', '十分'),
    T('49.549', '50.060', '广泛。'),
  ]),
  [
    ['00:00:44,701', '00:00:45,722', '语音识别、'],
    ['00:00:45,722', '00:00:50,060', '机器翻译和自然语言处理应用十分广泛。'],
  ],
  'group: real aliyun longgap sentence splits at dunhao, no orphan tail word',
);

// --- subtitleSegmentation: §6.2 标点优先软切 + 前导标点归属 ---
// 软切：cue 达软宽度后，在停顿性标点（，）处断句（softMaxWidth 默认 10）。
// 「今天是晴天」=10 + 「，」 → 收尾；「心情好」另起一条。
eq(
  groupTokenCues([
    T('0', '0.3', '今'),
    T('0.3', '0.6', '天'),
    T('0.6', '0.9', '是'),
    T('0.9', '1.2', '晴'),
    T('1.2', '1.5', '天'),
    T('1.5', '1.8', '，'),
    T('1.8', '2.1', '心'),
    T('2.1', '2.4', '情'),
    T('2.4', '2.7', '好'),
  ]),
  [
    ['00:00:00,000', '00:00:01,800', '今天是晴天，'],
    ['00:00:01,800', '00:00:02,700', '心情好'],
  ],
  'group(§6.2): soft-split at comma once cue reaches soft width',
);
// 不过碎：未达软宽度的短逗号短语保持一条（「好，的」宽度 5 < 10，不软切）。
eq(
  groupTokenCues([
    T('0', '0.3', '好'),
    T('0.3', '0.6', '，'),
    T('0.6', '0.9', '的'),
  ]),
  [['00:00:00,000', '00:00:00,900', '好，的']],
  'group(§6.2): short comma phrase below soft width stays one cue',
);
// 顿号保护：「、」不参与软切，电话号/枚举不被切碎（宽度已 > softMaxWidth 仍不切）。
eq(
  groupTokenCues([
    T('0', '0.3', '壹'),
    T('0.3', '0.6', '贰'),
    T('0.6', '0.9', '叁'),
    T('0.9', '1.2', '肆'),
    T('1.2', '1.5', '伍'),
    T('1.5', '1.8', '、'),
    T('1.8', '2.1', '陆'),
    T('2.1', '2.4', '柒'),
  ]),
  [['00:00:00,000', '00:00:02,400', '壹贰叁肆伍、陆柒']],
  'group(§6.2): ideographic comma does NOT trigger soft-split (keeps numbers/lists intact)',
);
// 软切（时长闸）：宽度不够但时长达 softMaxDuration（2.5s）后遇逗号也切。
eq(
  groupTokenCues([
    T('0', '1.4', '啊'),
    T('1.4', '2.8', '，'),
    T('2.8', '3.2', '好'),
  ]),
  [
    ['00:00:00,000', '00:00:02,800', '啊，'],
    ['00:00:02,800', '00:00:03,200', '好'],
  ],
  'group(§6.2): soft-split by duration gate when width is small',
);
// 前导标点归属：gap 后以标点开头的 token → 贴回上一条末尾，不另起以「，」开头的条。
eq(
  groupTokenCues([
    T('0', '0.3', '甲'),
    T('0.3', '0.6', '乙'),
    T('2.0', '2.3', '，'),
    T('2.3', '2.6', '丙'),
    T('2.6', '2.9', '丁'),
  ]),
  [
    ['00:00:00,000', '00:00:00,600', '甲乙，'],
    ['00:00:02,300', '00:00:02,900', '丙丁'],
  ],
  'group(§6.2): leading punctuation after a gap attaches to previous cue',
);
// 软切不影响句末标点：句末标点仍立即切（与软宽度无关）。
eq(
  groupTokenCues([
    T('0', '0.3', '好'),
    T('0.3', '0.6', '。'),
    T('0.6', '0.9', '走'),
  ]),
  [
    ['00:00:00,000', '00:00:00,600', '好。'],
    ['00:00:00,600', '00:00:00,900', '走'],
  ],
  'group(§6.2): sentence-end still flushes immediately regardless of soft width',
);

// --- subtitleSegmentation: tokensToTriples + group 端到端（原生 segment-aware token 已带停顿） ---
{
  // 原生层已把段间静音映射成 token gap（前段止于 2.0s、后段起于 12.0s）→ group 在此 gap 切两条，
  // 停顿天然复现（取代旧 retime+group：不再需要外部语音段把 token 贴回有声区间）。
  const native = [
    { text: '前', t0: 0, t1: 1000 },
    { text: '段', t0: 1000, t1: 2000 },
    { text: '后', t0: 12000, t1: 12300 },
    { text: '段', t0: 12300, t1: 12600 },
  ];
  eq(
    groupTokenCues(tokensToTriples(native)),
    [
      ['00:00:00,000', '00:00:02,000', '前段'],
      ['00:00:12,000', '00:00:12,600', '后段'],
    ],
    'tokensToTriples+group: native segment-aware gap splits into two cues',
  );
}

// --- subtitleSegmentation: mergeShortCues（弱模型/VAD 误切的单字碎片并回相邻条，§6.2 D10） ---
{
  // 复现用户反馈：「廣」「泛」被亚秒级假停顿切成单字两条 → 并回一条「廣泛。」
  eq(
    mergeShortCues([
      T('00:00:49,000', '00:00:49,300', '廣'),
      T('00:00:49,900', '00:00:50,200', '泛。'),
    ]),
    [['00:00:49,000', '00:00:50,200', '廣泛。']],
    'merge: single-char fragments across sub-second false gap join into previous',
  );
  // 真实停顿（数秒）隔开的短 cue → 不并（不跨越真实停顿桥接）
  eq(
    mergeShortCues([
      T('00:00:10,000', '00:00:10,300', '好'),
      T('00:00:15,000', '00:00:15,300', '走'),
    ]),
    [
      ['00:00:10,000', '00:00:10,300', '好'],
      ['00:00:15,000', '00:00:15,300', '走'],
    ],
    'merge: short cues separated by a real (multi-second) pause are kept',
  );
  // 足够宽的正常 cue → 原样（仅碎片才并）
  eq(
    mergeShortCues([
      T('00:00:00,000', '00:00:01,000', '大家好'),
      T('00:00:01,000', '00:00:02,000', '歡迎使用'),
    ]),
    [
      ['00:00:00,000', '00:00:01,000', '大家好'],
      ['00:00:01,000', '00:00:02,000', '歡迎使用'],
    ],
    'merge: cues at/above minWidth are left untouched',
  );
  // 连续多个单字碎片 → 级联并入同一条
  eq(
    mergeShortCues([
      T('0', '0.3', '一'),
      T('0.5', '0.8', '二'),
      T('1.0', '1.3', '三'),
    ]),
    [['00:00:00,000', '00:00:01,300', '一二三']],
    'merge: consecutive single-char fragments cascade into one cue',
  );
  // 首条即碎片且无上一条 → 原样保留（无处可并）
  eq(
    mergeShortCues([T('0', '0.3', '甲')]),
    [['00:00:00,000', '00:00:00,300', '甲']],
    'merge: leading lone fragment with no previous cue kept as-is',
  );
  // 并入后会超 maxWidth → 不并，保留碎片（避免超长 cue）
  eq(
    mergeShortCues([T('0', '1.0', '滿'), T('1.1', '1.4', '字')], {
      minContentChars: 1,
      maxWidth: 2,
    }),
    [
      ['00:00:00,000', '00:00:01,000', '滿'],
      ['00:00:01,100', '00:00:01,400', '字'],
    ],
    'merge: skip when joined width would exceed maxWidth',
  );
  // 阿拉伯文等非 ASCII 字母也属于实义字符，完整词不能被误判成碎片并回上一条。
  eq(
    mergeShortCues([T('0', '1.0', 'عيون'), T('1.0', '1.4', 'ماما.')]),
    [
      ['00:00:00,000', '00:00:01,000', 'عيون'],
      ['00:00:01,000', '00:00:01,400', 'ماما.'],
    ],
    'merge: Arabic words are not misclassified as short fragments',
  );
}

// --- subtitleSegmentation: enforceMinDisplayDuration（最短可读显示时长护栏，D15） ---
{
  // 过短 cue（0.5s < 0.8 硬下限）→ 末点延进其后空隙到 0.8s；够长的下一条不动
  eq(
    enforceMinDisplayDuration([
      T('00:00:10,000', '00:00:10,500', '短'),
      T('00:00:13,000', '00:00:16,000', '這是一條足夠長的字幕'),
    ]),
    [
      ['00:00:10,000', '00:00:10,800', '短'],
      ['00:00:13,000', '00:00:16,000', '這是一條足夠長的字幕'],
    ],
    'minDisplay: too-short cue end extended into following gap (hard floor)',
  );
  // 文本长但时长短（JA 实测 19~22 字 0.5s）→ 按实义字符数缩放 desired=20×0.06=1.2s
  const longCjk = 'あ'.repeat(20);
  eq(
    enforceMinDisplayDuration([
      T('00:00:10,000', '00:00:10,400', longCjk),
      T('00:00:14,000', '00:00:17,000', '後文'),
    ]),
    [
      ['00:00:10,000', '00:00:11,200', longCjk],
      ['00:00:14,000', '00:00:17,000', '後文'],
    ],
    'minDisplay: long-text short-duration cue scaled by content char count',
  );
  // 延长封顶在「下一条起点 − guardGap(0.1)」（EN 实测下一条很近 → 只能部分改善）
  eq(
    enforceMinDisplayDuration([
      T('00:00:40,000', '00:00:40,280', '字幕'),
      T('00:00:40,600', '00:00:42,000', '後面一條較長字幕'),
    ]),
    [
      ['00:00:40,000', '00:00:40,500', '字幕'],
      ['00:00:40,600', '00:00:42,000', '後面一條較長字幕'],
    ],
    'minDisplay: extension capped at next-start minus guard gap',
  );
  // 下一条过近（无空隙可延）→ 原样，绝不与下一条重叠
  eq(
    enforceMinDisplayDuration([
      T('00:00:40,000', '00:00:40,500', '字幕'),
      T('00:00:40,550', '00:00:42,000', '緊鄰下一條'),
    ]),
    [
      ['00:00:40,000', '00:00:40,500', '字幕'],
      ['00:00:40,550', '00:00:42,000', '緊鄰下一條'],
    ],
    'minDisplay: next cue too close leaves cue unchanged (no overlap)',
  );
  // 末条（其后无可解析起点）→ 不延长（纯函数无音频总长，交给 trim 兜底）
  eq(
    enforceMinDisplayDuration([T('00:00:10,000', '00:00:10,300', '短')]),
    [['00:00:10,000', '00:00:10,300', '短']],
    'minDisplay: last cue not extended (pure fn has no audio length)',
  );
  // 空输入 → 空
  eq(
    enforceMinDisplayDuration([]),
    [],
    'minDisplay: empty input returns empty',
  );
  // 已足够长的 cue → 仅规范化时间，不延长
  eq(
    enforceMinDisplayDuration([T('5', '8.5', '足夠長')]),
    [['00:00:05,000', '00:00:08,500', '足夠長']],
    'minDisplay: already-long cue normalized but not extended',
  );
  // 时间不可解析 → 原样返回（不臆断）
  eq(
    enforceMinDisplayDuration([T('bad', 'x', 'y')]),
    [['bad', 'x', 'y']],
    'minDisplay: unparseable cue returned as-is',
  );
  // perCharSeconds=0 关闭按长度缩放 → 仅用硬下限 0.8s（20 字也只到 0.8s）
  eq(
    enforceMinDisplayDuration(
      [
        T('00:00:10,000', '00:00:10,400', longCjk),
        T('00:00:14,000', '00:00:17,000', '後文'),
      ],
      { perCharSeconds: 0 },
    ),
    [
      ['00:00:10,000', '00:00:10,800', longCjk],
      ['00:00:14,000', '00:00:17,000', '後文'],
    ],
    'minDisplay: perCharSeconds=0 uses only the hard floor',
  );
  // 可配置硬下限（minDurationSeconds=1.5）
  eq(
    enforceMinDisplayDuration(
      [
        T('00:00:10,000', '00:00:10,500', '短'),
        T('00:00:20,000', '00:00:23,000', '後'),
      ],
      { minDurationSeconds: 1.5 },
    ),
    [
      ['00:00:10,000', '00:00:11,500', '短'],
      ['00:00:20,000', '00:00:23,000', '後'],
    ],
    'minDisplay: configurable minDurationSeconds floor',
  );
}

// --- outcomePresets: 字幕效果档位 → 引擎差异化底层参数 ---
{
  const pick = (
    s: Record<string, unknown>,
    keys: string[],
  ): Record<string, unknown> =>
    keys.reduce((o, k) => ((o[k] = s[k]), o), {} as Record<string, unknown>);

  // builtin（whisper.cpp）：映射 useVAD / maxContext / reduceRepetition
  eq(
    pick(
      resolveEffectiveSettings(
        { transcriptionEngine: 'builtin', subtitleOutcome: 'accurate' },
        {},
      ),
      ['useVAD', 'maxContext', 'reduceRepetition'],
    ),
    { useVAD: false, maxContext: -1, reduceRepetition: false },
    'outcome/builtin: accurate → VAD off, ctx -1, repetition off',
  );
  eq(
    pick(
      resolveEffectiveSettings(
        { transcriptionEngine: 'builtin', subtitleOutcome: 'balanced' },
        {},
      ),
      ['useVAD', 'maxContext', 'reduceRepetition'],
    ),
    { useVAD: true, maxContext: -1, reduceRepetition: false },
    'outcome/builtin: balanced → VAD on, ctx -1, repetition off',
  );
  eq(
    pick(
      resolveEffectiveSettings(
        { transcriptionEngine: 'builtin', subtitleOutcome: 'clean' },
        {},
      ),
      ['useVAD', 'maxContext', 'reduceRepetition'],
    ),
    { useVAD: true, maxContext: 0, reduceRepetition: true },
    'outcome/builtin: clean → VAD on, ctx 0, repetition on',
  );

  // faster-whisper：accurate 仍开 VAD（与 builtin 不同），clean 开抗重复
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'fasterWhisper', subtitleOutcome: 'accurate' },
      {},
    ).useVAD,
    true,
    'outcome/fw: accurate keeps VAD on (≠ builtin)',
  );
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'fasterWhisper', subtitleOutcome: 'clean' },
      {},
    ).reduceRepetition,
    true,
    'outcome/fw: clean → reduceRepetition on',
  );

  // sherpa：只映射 VAD 灵敏度，绝不关 VAD / 设 ctx / 抗重复
  const sherpaAccurate = resolveEffectiveSettings(
    { transcriptionEngine: 'funasr', subtitleOutcome: 'accurate' },
    {},
  );
  eq(
    pick(sherpaAccurate, [
      'vadThreshold',
      'vadMinSpeechDuration',
      'vadMinSilenceDuration',
      'vadMaxSpeechDuration',
    ]),
    {
      vadThreshold: 0.35,
      vadMinSpeechDuration: 100,
      vadMinSilenceDuration: 100,
      vadMaxSpeechDuration: 0,
    },
    'outcome/sherpa: accurate → VAD sensitive (Quiet)',
  );
  eq(
    sherpaAccurate.maxContext,
    undefined,
    'outcome/sherpa: accurate does NOT set maxContext',
  );
  eq(
    sherpaAccurate.reduceRepetition,
    undefined,
    'outcome/sherpa: accurate does NOT set reduceRepetition',
  );
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'qwen', subtitleOutcome: 'clean' },
      {},
    ).vadThreshold,
    0.65,
    'outcome/sherpa(qwen): clean → VAD conservative (Noisy) threshold',
  );
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'fireRedAsr', subtitleOutcome: 'balanced' },
      {},
    ).vadThreshold,
    0.5,
    'outcome/sherpa(fireRed): balanced → VAD standard threshold',
  );
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'parakeet', subtitleOutcome: 'clean' },
      {},
    ).vadThreshold,
    0.65,
    'outcome/sherpa(parakeet): clean → VAD conservative threshold',
  );

  // custom 档：回读用户底层值（builtin 从 formData.maxContext 取）
  eq(
    resolveEffectiveSettings(
      {
        transcriptionEngine: 'builtin',
        subtitleOutcome: 'custom',
        maxContext: 7,
      },
      { useVAD: false, reduceRepetition: true },
    ),
    {
      useVAD: false,
      reduceRepetition: true,
      maxContext: 7,
    },
    'outcome/custom: passthrough user knobs + formData.maxContext',
  );

  // custom 档（B）：useVAD / reduceRepetition 改为任务级（formData）优先，覆盖全局，
  // 任务间互不污染；缺省时回落全局（老任务迁移行为不变）。
  eq(
    resolveEffectiveSettings(
      {
        transcriptionEngine: 'builtin',
        subtitleOutcome: 'custom',
        useVAD: false,
      },
      { useVAD: true },
    ).useVAD,
    false,
    'outcome/custom: task-level useVAD=false overrides global true',
  );
  eq(
    resolveEffectiveSettings(
      {
        transcriptionEngine: 'builtin',
        subtitleOutcome: 'custom',
        useVAD: true,
      },
      { useVAD: false },
    ).useVAD,
    true,
    'outcome/custom: task-level useVAD=true overrides global false',
  );
  eq(
    resolveEffectiveSettings(
      {
        transcriptionEngine: 'builtin',
        subtitleOutcome: 'custom',
        reduceRepetition: true,
      },
      { reduceRepetition: false },
    ).reduceRepetition,
    true,
    'outcome/custom: task-level reduceRepetition=true overrides global false',
  );
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'builtin', subtitleOutcome: 'custom' },
      { useVAD: false, reduceRepetition: true },
    ).useVAD,
    false,
    'outcome/custom: missing task-level useVAD → falls back to global',
  );

  // 不回写/不污染：resolver 不可变更入参对象
  {
    const settings = { useVAD: true, vadThreshold: 0.5 };
    const frozen = JSON.stringify(settings);
    resolveEffectiveSettings(
      { transcriptionEngine: 'funasr', subtitleOutcome: 'clean' },
      settings,
    );
    eq(
      JSON.stringify(settings),
      frozen,
      'outcome: resolver does not mutate input settings (no global pollution)',
    );
  }

  // inferSubtitleOutcome（迁移惰性反推，design D7）
  eq(inferSubtitleOutcome({}), 'balanced', 'infer: defaults → balanced');
  eq(
    inferSubtitleOutcome({
      useVAD: true,
      maxContext: -1,
      reduceRepetition: false,
    }),
    'balanced',
    'infer: explicit balanced shape',
  );
  eq(
    inferSubtitleOutcome({
      useVAD: true,
      maxContext: 0,
      reduceRepetition: true,
    }),
    'clean',
    'infer: clean shape',
  );
  eq(
    inferSubtitleOutcome({ useVAD: false }),
    'custom',
    'infer: VAD off → custom (no behavior change)',
  );
  eq(
    inferSubtitleOutcome({ maxContext: 5 }),
    'custom',
    'infer: nonstandard maxContext → custom',
  );

  // getSubtitleOutcome（运行时生效档）取值优先级：formData > 全局 > custom（绝不反推）
  eq(
    getSubtitleOutcome(
      { subtitleOutcome: 'clean' },
      { subtitleOutcome: 'accurate' },
    ),
    'clean',
    'getOutcome: task formData wins',
  );
  eq(
    getSubtitleOutcome({}, { subtitleOutcome: 'accurate' }),
    'accurate',
    'getOutcome: falls back to global default',
  );
  eq(
    getSubtitleOutcome(
      {},
      { useVAD: true, maxContext: 0, reduceRepetition: true },
    ),
    'custom',
    'getOutcome: no explicit → custom (migration-safe, never infers)',
  );
  eq(
    getSubtitleOutcome({}, {}),
    'custom',
    'getOutcome: fresh/absent → custom (= balanced-equivalent via defaults)',
  );

  // inferDisplayOutcome（UI 显示默认）：显式优先；否则叠加任务级 maxContext 反推
  eq(
    inferDisplayOutcome({}, {}),
    'balanced',
    'displayOutcome: fresh defaults → balanced',
  );
  eq(
    inferDisplayOutcome({ subtitleOutcome: 'accurate' }, {}),
    'accurate',
    'displayOutcome: explicit wins',
  );
  eq(
    inferDisplayOutcome(
      { maxContext: 0 },
      { useVAD: true, reduceRepetition: true },
    ),
    'clean',
    'displayOutcome: task maxContext=0 + global reduceRepetition → clean',
  );
  eq(
    inferDisplayOutcome(
      { maxContext: 0 },
      { useVAD: true, reduceRepetition: false },
    ),
    'custom',
    'displayOutcome: task maxContext=0 alone (no reduceRepetition) → custom (no false balanced)',
  );

  // 引擎归类断言
  eq(isSherpaEngineId('funasr'), true, 'isSherpa: funasr');
  eq(isSherpaEngineId('qwen'), true, 'isSherpa: qwen');
  eq(isSherpaEngineId('fireRedAsr'), true, 'isSherpa: fireRedAsr');
  eq(isSherpaEngineId('parakeet'), true, 'isSherpa: parakeet');
  eq(isSherpaEngineId('builtin'), false, 'isSherpa: builtin no');
  eq(isSherpaEngineId('fasterWhisper'), false, 'isSherpa: fasterWhisper no');
  eq(
    outcomeSupportsContextKnobs('builtin'),
    true,
    'ctxKnobs: builtin supports ctx/repetition',
  );
  eq(
    outcomeSupportsContextKnobs('funasr'),
    false,
    'ctxKnobs: sherpa hides ctx/repetition',
  );
}

// ===========================================================================
// 云端听写（Cloud ASR）：服务商解析 / 切片边界 / 词级映射与降级（纯逻辑）
// ===========================================================================

// --- asrProvider: parseAsrModels ---
eq(
  parseAsrModels({ models: 'whisper-1, gpt-4o-transcribe' }),
  ['whisper-1', 'gpt-4o-transcribe'],
  'asr: parseAsrModels splits comma list',
);
eq(
  parseAsrModels({ models: 'whisper-1\ngpt-4o-transcribe\nwhisper-1' }),
  ['whisper-1', 'gpt-4o-transcribe'],
  'asr: parseAsrModels newline + dedupe',
);
eq(
  parseAsrModels({ models: ['a', ' b ', 'a'] }),
  ['a', 'b'],
  'asr: parseAsrModels array trims + dedupe',
);
eq(parseAsrModels({ models: '' }), [], 'asr: parseAsrModels empty -> []');
eq(parseAsrModels(undefined), [], 'asr: parseAsrModels undefined -> []');
eq(
  parseAsrModels({ models: 'a，b、c；d;e' }),
  ['a', 'b', 'c', 'd', 'e'],
  'asr: parseAsrModels tolerates full-width comma/enum/semicolon separators',
);

// --- asrProvider: 品牌型模型清单为枚举 options（UI 勾选/只读，不做自由文本） ---
{
  const eleven = getAsrProviderType(ASR_ELEVENLABS)!;
  eq(
    eleven.fields.find((f) => f.key === 'models')?.options,
    ['scribe_v3', 'scribe_v2', 'scribe_v1'],
    'asr: ElevenLabs offers Scribe v3 alongside the existing file models',
  );
  const instance = buildInstanceFromPreset(eleven, undefined, () => 'eleven');
  eq(
    parseAsrModels(instance),
    ['scribe_v3'],
    'asr: a new ElevenLabs instance enables only Scribe v3 by default',
  );
  const saved = { ...instance, apiKey: 'test', models: 'scribe_v1, scribe_v2' };
  const groups = getEngineModelGroups(undefined, { asrProviders: [saved] });
  eq(
    groups[0]?.models,
    ['scribe_v1', 'scribe_v2'],
    'asr: the task picker preserves the saved ElevenLabs model list and order',
  );
  const last = {
    engine: 'cloud' as const,
    model: 'scribe_v2',
    asrProviderId: saved.id,
  };
  const selected = pickDefaultEngineModel(groups, last);
  eq(selected?.engine, last.engine, 'asr: restores the saved cloud engine');
  eq(
    selected?.asrProviderId,
    last.asrProviderId,
    'asr: restores the saved ElevenLabs provider instance',
  );
  eq(selected?.model, last.model, 'asr: restores the saved Scribe model');
}
eq(
  getAsrProviderType('deepgram')?.fields.find((f) => f.key === 'models')
    ?.options,
  ['nova-2', 'nova-3'],
  'asr: deepgram models are enumerable options',
);
eq(
  getAsrProviderType(ASR_VOLCENGINE)?.fields.find((f) => f.key === 'models')
    ?.options,
  ['bigmodel'],
  'asr: volcengine model fixed to single option (read-only in UI)',
);
eq(
  getAsrProviderType(ASR_OPENAI_COMPATIBLE)?.fields.find(
    (f) => f.key === 'models',
  )?.options,
  undefined,
  'asr: openaiCompatible models stay free-form (tag input)',
);
// tencent：models = 计费档位（standard/large），识别语言跟随任务原语言映射 engine_type。
{
  const tencentModels = getAsrProviderType(ASR_TENCENT)?.fields.find(
    (f) => f.key === 'models',
  );
  eq(
    tencentModels?.options,
    ['standard', 'large'],
    'asr: tencent models are billing tiers, not engine ids',
  );
  eq(
    tencentModels?.defaultValue,
    'standard',
    'asr: tencent default tier standard (cheaper, concurrency 20)',
  );
}
// aliyun：模型固定 flash（接口无模型参数，语种由 appkey 项目配置决定）。
{
  const aliyunModels = getAsrProviderType(ASR_ALIYUN)?.fields.find(
    (f) => f.key === 'models',
  );
  eq(
    aliyunModels?.options,
    ['flash'],
    'asr: aliyun model fixed to single option (read-only in UI)',
  );
  eq(aliyunModels?.defaultValue, 'flash', 'asr: aliyun default model flash');
  eq(
    getAsrProviderType(ASR_ALIYUN)?.fields.some((f) => f.key === 'apiUrl'),
    false,
    'asr: aliyun has no apiUrl field (fixed endpoints)',
  );
}
// xfyun：models = 语种档位（autodialect/autominor），识别语言免切自动。
{
  const xfyunModels = getAsrProviderType(ASR_XFYUN)?.fields.find(
    (f) => f.key === 'models',
  );
  eq(
    xfyunModels?.options,
    ['autodialect', 'autominor'],
    'asr: xfyun models are language tiers, not engine ids',
  );
  eq(
    xfyunModels?.defaultValue,
    'autodialect',
    'asr: xfyun default tier autodialect (autominor needs manual activation)',
  );
  eq(
    getAsrProviderType(ASR_XFYUN)?.fields.some((f) => f.key === 'apiUrl'),
    false,
    'asr: xfyun has no apiUrl field (fixed endpoint)',
  );
  eq(
    getAsrProviderType(ASR_XFYUN)?.fields.find(
      (f) => f.key === 'requestTimeoutSec',
    )?.defaultValue,
    300,
    'asr: xfyun request timeout defaults to 300s (async upload is slower)',
  );
}
// gladia：models = 模型档位（solaria-1 全语种默认 / solaria-3 欧语特化），apiUrl 可选（反代）。
{
  const gladiaModels = getAsrProviderType(ASR_GLADIA)?.fields.find(
    (f) => f.key === 'models',
  );
  eq(
    gladiaModels?.options,
    ['solaria-1', 'solaria-3'],
    'asr: gladia models are solaria tiers',
  );
  eq(
    gladiaModels?.defaultValue,
    'solaria-1',
    'asr: gladia default solaria-1 (100+ languages; solaria-3 is EU-specialized)',
  );
  eq(
    getAsrProviderType(ASR_GLADIA)?.fields.find((f) => f.key === 'apiUrl')
      ?.required,
    false,
    'asr: gladia apiUrl optional (official endpoint by default)',
  );
  eq(
    getAsrProviderType(ASR_GLADIA)?.fields.find(
      (f) => f.key === 'requestTimeoutSec',
    )?.defaultValue,
    300,
    'asr: gladia request timeout defaults to 300s (async upload is slower)',
  );
}

// --- asrProvider: isAsrProviderConfigured (required = apiUrl/apiKey/models) ---
eq(
  isAsrProviderConfigured({
    id: '1',
    name: 'x',
    type: 'openaiCompatible',
    apiUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-xxx',
    models: 'whisper-1',
  }),
  true,
  'asr: configured when all required present',
);
eq(
  isAsrProviderConfigured({
    id: '1',
    name: 'x',
    type: 'openaiCompatible',
    apiUrl: 'https://api.openai.com/v1',
    apiKey: '',
    models: 'whisper-1',
  }),
  false,
  'asr: not configured when apiKey empty',
);
eq(
  isAsrProviderConfigured({
    id: '1',
    name: 'x',
    type: 'openaiCompatible',
    apiUrl: 'https://api.openai.com/v1',
    apiKey: 'sk',
    models: '',
  }),
  false,
  'asr: not configured when models empty',
);
eq(
  isAsrProviderConfigured({
    id: '1',
    name: 'x',
    type: 'unknownType',
    apiKey: 'sk',
  }),
  false,
  'asr: unknown type -> not configured',
);
// volcengine：新版控制台单 API Key（标准 apiKey 字段）
eq(
  isAsrProviderConfigured({
    id: 'v1',
    name: 'volc',
    type: ASR_VOLCENGINE,
    apiKey: 'volc-api-key',
    models: 'bigmodel',
    apiUrl: 'https://openspeech.bytedance.com',
  }),
  true,
  'asr: volcengine ready with apiKey',
);
eq(
  isAsrProviderConfigured({
    id: 'v1',
    name: 'volc',
    type: ASR_VOLCENGINE,
    apiKey: '',
    models: 'bigmodel',
    apiUrl: 'https://openspeech.bytedance.com',
  }),
  false,
  'asr: volcengine not ready without apiKey',
);
// tencent：三字段凭据（appid/secretId/secretKey），任缺未就绪。
eq(
  isAsrProviderConfigured({
    id: 't1',
    name: 'tencent',
    type: ASR_TENCENT,
    appid: '1300000000',
    secretId: 'AKIDxxx',
    secretKey: 'sk',
    models: 'standard,large',
  }),
  true,
  'asr: tencent ready with appid + secretId + secretKey',
);
eq(
  isAsrProviderConfigured({
    id: 't1',
    name: 'tencent',
    type: ASR_TENCENT,
    appid: '1300000000',
    secretId: 'AKIDxxx',
    secretKey: '',
    models: 'standard',
  }),
  false,
  'asr: tencent not ready without secretKey',
);
eq(
  isAsrProviderConfigured({
    id: 't1',
    name: 'tencent',
    type: ASR_TENCENT,
    appid: '',
    secretId: 'AKIDxxx',
    secretKey: 'sk',
    models: 'standard',
  }),
  false,
  'asr: tencent not ready without appid',
);
// aliyun：三字段凭据（accessKeyId/accessKeySecret/appkey），任缺未就绪。
eq(
  isAsrProviderConfigured({
    id: 'a1',
    name: 'aliyun',
    type: ASR_ALIYUN,
    accessKeyId: 'LTAIxxx',
    accessKeySecret: 'secret',
    appkey: 'a3Hwxxxx',
    models: 'flash',
  }),
  true,
  'asr: aliyun ready with accessKeyId + accessKeySecret + appkey',
);
eq(
  isAsrProviderConfigured({
    id: 'a1',
    name: 'aliyun',
    type: ASR_ALIYUN,
    accessKeyId: 'LTAIxxx',
    accessKeySecret: 'secret',
    appkey: '',
    models: 'flash',
  }),
  false,
  'asr: aliyun not ready without appkey',
);
eq(
  isAsrProviderConfigured({
    id: 'a1',
    name: 'aliyun',
    type: ASR_ALIYUN,
    accessKeyId: '',
    accessKeySecret: 'secret',
    appkey: 'a3Hwxxxx',
    models: 'flash',
  }),
  false,
  'asr: aliyun not ready without accessKeyId',
);
// xfyun：三字段凭据（appid/apiKey/apiSecret），任缺未就绪。
eq(
  isAsrProviderConfigured({
    id: 'x1',
    name: 'xfyun',
    type: ASR_XFYUN,
    appid: '9f000000',
    apiKey: 'ak',
    apiSecret: 'as',
    models: 'autodialect',
  }),
  true,
  'asr: xfyun ready with appid + apiKey + apiSecret',
);
eq(
  isAsrProviderConfigured({
    id: 'x1',
    name: 'xfyun',
    type: ASR_XFYUN,
    appid: '9f000000',
    apiKey: 'ak',
    apiSecret: '',
    models: 'autodialect',
  }),
  false,
  'asr: xfyun not ready without apiSecret',
);
eq(
  isAsrProviderConfigured({
    id: 'x1',
    name: 'xfyun',
    type: ASR_XFYUN,
    appid: '',
    apiKey: 'ak',
    apiSecret: 'as',
    models: 'autodialect',
  }),
  false,
  'asr: xfyun not ready without appid',
);
// gladia：单字段凭据（apiKey），apiUrl 可选不影响就绪。
eq(
  isAsrProviderConfigured({
    id: 'g1',
    name: 'gladia',
    type: ASR_GLADIA,
    apiKey: 'gk',
    models: 'solaria-1',
  }),
  true,
  'asr: gladia ready with apiKey (apiUrl optional)',
);
eq(
  isAsrProviderConfigured({
    id: 'g1',
    name: 'gladia',
    type: ASR_GLADIA,
    apiKey: '',
    models: 'solaria-1',
  }),
  false,
  'asr: gladia not ready without apiKey',
);

// --- asrProvider: multiInstance flag (协议型 vs 品牌型) ---
// 品牌型的存在性断言基于 buildCloudViews 默认清单（详细行为见下方专组）。
const defaultCloudViews = buildCloudViews([]);
const hasEmptyBrandEntry = (typeId: string) =>
  defaultCloudViews.some(
    (v) =>
      v.viewId === cloudViewId(typeId) && v.kind === 'brand' && !v.configured,
  );
eq(
  !!getAsrProviderType(ASR_OPENAI_COMPATIBLE)?.multiInstance,
  true,
  'asr: openaiCompatible is multiInstance (protocol-type)',
);
eq(
  !!getAsrProviderType(ASR_ELEVENLABS)?.multiInstance,
  false,
  'asr: elevenlabs is singleton (brand-type)',
);
eq(
  !!getAsrProviderType(ASR_VOLCENGINE)?.multiInstance,
  false,
  'asr: volcengine is singleton (brand-type)',
);
eq(
  hasEmptyBrandEntry(ASR_VOLCENGINE),
  true,
  'asr: volcengine appears as unconfigured brand entry by default',
);
eq(
  !!getAsrProviderType(ASR_TENCENT)?.multiInstance,
  false,
  'asr: tencent is singleton (brand-type)',
);
eq(
  hasEmptyBrandEntry(ASR_TENCENT),
  true,
  'asr: tencent appears as unconfigured brand entry by default',
);
// aliyun：品牌型硬单例（语种绑定 NLS 项目，换语种在控制台改项目配置）。
eq(
  !!getAsrProviderType(ASR_ALIYUN)?.multiInstance,
  false,
  'asr: aliyun is singleton (brand-type; language configured on console project)',
);
eq(
  hasEmptyBrandEntry(ASR_ALIYUN),
  true,
  'asr: aliyun appears as unconfigured brand entry by default',
);
// xfyun：品牌型硬单例（固定官方端点，档位在 models 内选）。
eq(
  !!getAsrProviderType(ASR_XFYUN)?.multiInstance,
  false,
  'asr: xfyun is singleton (brand-type)',
);
eq(
  hasEmptyBrandEntry(ASR_XFYUN),
  true,
  'asr: xfyun appears as unconfigured brand entry by default',
);
eq(
  !!getAsrProviderType(ASR_GLADIA)?.multiInstance,
  false,
  'asr: gladia is singleton (brand-type)',
);
eq(
  hasEmptyBrandEntry(ASR_GLADIA),
  true,
  'asr: gladia appears as unconfigured brand entry by default',
);

// --- asrProvider: resolveAudioLimits (类型声明覆盖全局默认) ---
const LIMIT_DEFAULTS = {
  maxUploadBytes: 23 * 1024 * 1024,
  maxChunkSeconds: 600,
};
eq(
  resolveAudioLimits(getAsrProviderType(ASR_VOLCENGINE), LIMIT_DEFAULTS),
  { maxUploadBytes: 16 * 1024 * 1024, maxChunkSeconds: 480 },
  'asr: volcengine declares tighter audio limits',
);
eq(
  resolveAudioLimits(getAsrProviderType(ASR_TENCENT), LIMIT_DEFAULTS),
  { maxUploadBytes: 24 * 1024 * 1024, maxChunkSeconds: 600 },
  'asr: tencent declares 24MB byte cap, chunk seconds fall back to defaults',
);
eq(
  resolveAudioLimits(getAsrProviderType(ASR_ALIYUN), LIMIT_DEFAULTS),
  { maxUploadBytes: 24 * 1024 * 1024, maxChunkSeconds: 600 },
  'asr: aliyun declares 24MB byte cap (same 100MB/2h rationale as tencent)',
);
eq(
  resolveAudioLimits(getAsrProviderType(ASR_XFYUN), LIMIT_DEFAULTS),
  { maxUploadBytes: 48 * 1024 * 1024, maxChunkSeconds: 600 },
  'asr: xfyun declares 48MB byte cap (~3.3h mp3, clamps 5h duration limit)',
);
eq(
  resolveAudioLimits(getAsrProviderType(ASR_GLADIA), LIMIT_DEFAULTS),
  { maxUploadBytes: 28 * 1024 * 1024, maxChunkSeconds: 600 },
  'asr: gladia declares 28MB byte cap (~2h mp3, clamps 135min duration limit)',
);
eq(
  resolveAudioLimits(getAsrProviderType(ASR_OPENAI_COMPATIBLE), LIMIT_DEFAULTS),
  LIMIT_DEFAULTS,
  'asr: undeclared audioLimits -> global defaults',
);
eq(
  resolveAudioLimits(undefined, LIMIT_DEFAULTS),
  LIMIT_DEFAULTS,
  'asr: unknown type -> global defaults',
);

// --- asrProvider: getAsrPresetsForType (命名预设清单) ---
eq(
  getAsrPresetsForType(ASR_OPENAI_COMPATIBLE).map((p) => p.id),
  ['openai', 'groq', 'siliconflow'],
  'asr: openaiCompatible presets list',
);
eq(getAsrPresetsForType(ASR_ELEVENLABS), [], 'asr: brand type has no presets');
eq(getAsrPresetsForType('nope'), [], 'asr: unknown type -> no presets');
eq(getAsrPresetsForType(undefined), [], 'asr: undefined type -> no presets');

// --- asrProvider: buildInstanceFromPreset (预设覆盖类型默认) ---
const oaType = getAsrProviderType(ASR_OPENAI_COMPATIBLE)!;
const groqPreset = getAsrPresetsForType(ASR_OPENAI_COMPATIBLE).find(
  (p) => p.id === 'groq',
)!;
const groqInst = buildInstanceFromPreset(oaType, groqPreset, () => 'fixed1');
eq(
  {
    id: groqInst.id,
    name: groqInst.name,
    type: groqInst.type,
    apiUrl: groqInst.apiUrl,
    models: groqInst.models,
    requestTimeoutSec: groqInst.requestTimeoutSec,
    concurrency: groqInst.concurrency,
  },
  {
    id: 'fixed1',
    name: 'Groq',
    type: ASR_OPENAI_COMPATIBLE,
    apiUrl: 'https://api.groq.com/openai/v1',
    models: 'whisper-large-v3-turbo, whisper-large-v3',
    requestTimeoutSec: 120,
    concurrency: 4,
  },
  'asr: buildInstanceFromPreset applies preset over type defaults',
);
eq(
  isAsrProviderConfigured(groqInst),
  false,
  'asr: preset instance still needs apiKey (not ready until key set)',
);
const customInst = buildInstanceFromPreset(oaType, undefined, () => 'fixed2');
eq(
  {
    id: customInst.id,
    name: customInst.name,
    type: customInst.type,
    apiUrl: customInst.apiUrl,
    models: customInst.models,
  },
  {
    id: 'fixed2',
    name: 'OpenAI Compatible',
    type: ASR_OPENAI_COMPATIBLE,
    apiUrl: 'https://api.openai.com/v1',
    models: 'whisper-1',
  },
  'asr: buildInstanceFromPreset without preset = type defaults (custom)',
);

// --- asrProvider: cloudViewId 家族 (云视图 id 编解码) ---
eq(cloudViewId('a'), 'cloud:a', 'asr: cloudViewId prefixes typeId');
eq(
  cloudPresetViewId('a', 'openai'),
  'cloud:a:openai',
  'asr: cloudPresetViewId type+preset',
);
eq(
  cloudCustomViewId('a', 'i1'),
  'cloud:a:i:i1',
  'asr: cloudCustomViewId type+instance',
);
eq(cloudViewTypeId('cloud:a'), 'a', 'asr: cloudViewTypeId extracts typeId');
eq(
  cloudViewTypeId('cloud:a:openai'),
  'a',
  'asr: cloudViewTypeId multi-segment takes first segment',
);
eq(
  cloudViewTypeId('cloud:a:i:i1'),
  'a',
  'asr: cloudViewTypeId custom id takes first segment',
);
eq(cloudViewTypeId('cloud:'), null, 'asr: bare cloud prefix -> null');
eq(cloudViewTypeId('builtin'), null, 'asr: non-cloud view -> null');
eq(cloudViewTypeId(undefined), null, 'asr: undefined view -> null');

// --- asrProvider: buildCloudViews (左栏云组条目清单：一条目一表单) ---
// 品牌型 a（必填 apiKey）+ 品牌型 b（无字段）+ 协议型 p（两个预设 x/y）。
const CVT = [
  {
    id: 'a',
    name: 'A',
    shortName: 'A短',
    fields: [{ key: 'apiKey', label: 'k', type: 'password', required: true }],
  },
  { id: 'b', name: 'B', fields: [] },
  {
    id: 'p',
    name: 'P',
    multiInstance: true,
    fields: [
      { key: 'apiUrl', label: 'u', type: 'url', required: true },
      { key: 'apiKey', label: 'k', type: 'password', required: true },
    ],
  },
] as typeof ASR_PROVIDER_TYPES;
const CVP = {
  p: [
    { id: 'x', name: 'X', icon: '🅧', values: { apiUrl: 'https://x.example' } },
    { id: 'y', name: 'Y', values: { apiUrl: 'https://y.example' } },
  ],
};
const cvShape = (vs: ReturnType<typeof buildCloudViews>) =>
  vs.map((v) => ({
    viewId: v.viewId,
    kind: v.kind,
    label: v.label,
    inst: v.instance?.id ?? null,
    configured: v.configured,
  }));

eq(
  cvShape(buildCloudViews(undefined, CVT, CVP)),
  [
    {
      viewId: 'cloud:a',
      kind: 'brand',
      label: 'A短',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:b',
      kind: 'brand',
      label: 'B',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:p:x',
      kind: 'preset',
      label: 'X',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:p:y',
      kind: 'preset',
      label: 'Y',
      inst: null,
      configured: false,
    },
  ],
  'asr: buildCloudViews empty -> brand entries + preset slots, all unconfigured',
);

eq(
  cvShape(
    buildCloudViews(
      [
        { id: '1', name: 'a1', type: 'a', apiKey: 'k' },
        // presetId 显式认领 x 槽位（URL 已改仍不漂移）
        {
          id: '2',
          name: '改过名',
          type: 'p',
          presetId: 'x',
          apiUrl: 'https://other',
          apiKey: 'k',
        },
        // 历史实例：名称+URL 与预设 y 一致 -> 认领 y 槽位
        { id: '3', name: 'Y', type: 'p', apiUrl: 'https://y.example/' },
        // 未认领 -> 自定义条目
        {
          id: '4',
          name: '我的中转',
          type: 'p',
          apiUrl: 'https://mine.example',
          apiKey: 'k',
        },
        // 孤儿类型
        { id: '5', name: 'legacy', type: 'gone' },
      ],
      CVT,
      CVP,
    ),
  ),
  [
    {
      viewId: 'cloud:a',
      kind: 'brand',
      label: 'A短',
      inst: '1',
      configured: true,
    },
    {
      viewId: 'cloud:b',
      kind: 'brand',
      label: 'B',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:p:x',
      kind: 'preset',
      label: 'X',
      inst: '2',
      configured: true,
    },
    {
      viewId: 'cloud:p:y',
      kind: 'preset',
      label: 'Y',
      inst: '3',
      configured: false,
    },
    {
      viewId: 'cloud:p:i:4',
      kind: 'custom',
      label: '我的中转',
      inst: '4',
      configured: true,
    },
    {
      viewId: 'cloud:gone',
      kind: 'orphan',
      label: 'gone',
      inst: null,
      configured: false,
    },
  ],
  'asr: buildCloudViews claims slots (presetId > name+url), customs appended, orphan last',
);

// 改过名的历史实例不被槽位认领（保留用户身份），成为自定义条目
eq(
  cvShape(
    buildCloudViews(
      [{ id: '6', name: 'Y 生产', type: 'p', apiUrl: 'https://y.example' }],
      CVT,
      CVP,
    ),
  ).filter((v) => v.viewId.startsWith('cloud:p')),
  [
    {
      viewId: 'cloud:p:x',
      kind: 'preset',
      label: 'X',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:p:y',
      kind: 'preset',
      label: 'Y',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:p:i:6',
      kind: 'custom',
      label: 'Y 生产',
      inst: '6',
      configured: false,
    },
  ],
  'asr: renamed legacy instance stays custom (not claimed by slot)',
);

// 孤儿条目携带全部遗留实例
eq(
  buildCloudViews(
    [
      { id: '7', name: 'l1', type: 'gone' },
      { id: '8', name: 'l2', type: 'gone' },
    ],
    CVT,
    CVP,
  )
    .find((v) => v.kind === 'orphan')
    ?.orphanInstances?.map((p) => p.id),
  ['7', '8'],
  'asr: orphan entry carries all leftover instances',
);

// 品牌型无 shortName 回落 name；默认 presets 表 = ASR_PROVIDER_PRESETS
eq(
  buildCloudViews([]).map((v) => v.viewId),
  [
    ...getAsrPresetsForType(ASR_OPENAI_COMPATIBLE).map((p) =>
      cloudPresetViewId(ASR_OPENAI_COMPATIBLE, p.id),
    ),
    ...ASR_PROVIDER_TYPES.filter((t) => !t.multiInstance).map((t) =>
      cloudViewId(t.id),
    ),
  ],
  'asr: default buildCloudViews = openai preset slots then brand types in order',
);

// --- asrProvider: nextInstanceName (预设重复添加去重命名) ---
eq(nextInstanceName([], 'OpenAI'), 'OpenAI', 'asr: nextInstanceName free base');
eq(
  nextInstanceName(undefined, 'OpenAI'),
  'OpenAI',
  'asr: nextInstanceName undefined existing -> base',
);
eq(
  nextInstanceName([{ name: 'OpenAI' }], 'OpenAI'),
  'OpenAI 2',
  'asr: nextInstanceName collision -> suffix 2',
);
eq(
  nextInstanceName([{ name: 'OpenAI' }, { name: 'OpenAI 2' }], 'OpenAI'),
  'OpenAI 3',
  'asr: nextInstanceName consecutive suffixes',
);
eq(
  nextInstanceName([{ name: 'OpenAI' }, { name: 'OpenAI 3' }], 'OpenAI'),
  'OpenAI 2',
  'asr: nextInstanceName fills gap',
);
eq(
  nextInstanceName([{ name: 'Groq' }], 'OpenAI'),
  'OpenAI',
  'asr: nextInstanceName unrelated names ignored',
);

// --- asrProvider: matchAsrPreset (apiUrl 反查来源预设) ---
{
  const openaiPresets = getAsrPresetsForType(ASR_OPENAI_COMPATIBLE);
  eq(
    matchAsrPreset({
      id: '1',
      name: 'x',
      type: ASR_OPENAI_COMPATIBLE,
      apiUrl: 'https://api.groq.com/openai/v1',
    })?.id,
    'groq',
    'asr: matchAsrPreset exact url -> groq',
  );
  eq(
    matchAsrPreset({
      id: '1',
      name: 'x',
      type: ASR_OPENAI_COMPATIBLE,
      apiUrl: ' https://API.groq.com/openai/v1/ ',
    })?.id,
    'groq',
    'asr: matchAsrPreset tolerates case/space/trailing slash',
  );
  eq(
    matchAsrPreset({
      id: '1',
      name: 'x',
      type: ASR_OPENAI_COMPATIBLE,
      apiUrl: 'https://my-proxy.example.com/v1',
    }),
    undefined,
    'asr: matchAsrPreset custom url -> undefined',
  );
  eq(
    matchAsrPreset({ id: '1', name: 'x', type: ASR_OPENAI_COMPATIBLE }),
    undefined,
    'asr: matchAsrPreset missing url -> undefined',
  );
  eq(
    matchAsrPreset(
      {
        id: '1',
        name: 'x',
        type: ASR_OPENAI_COMPATIBLE,
        apiUrl: 'https://api.openai.com/v1',
      },
      openaiPresets,
    )?.id,
    'openai',
    'asr: matchAsrPreset explicit presets list',
  );
  eq(
    matchAsrPreset({
      id: '1',
      name: 'x',
      type: 'elevenlabs',
      apiUrl: 'https://api.groq.com/openai/v1',
    }),
    undefined,
    'asr: matchAsrPreset brand type has no presets -> undefined',
  );
}

// --- asrProvider: resolveLegacyCloudView (旧 'cloud' 选中态落点) ---
eq(
  resolveLegacyCloudView(
    [
      { id: '1', name: 'x', type: 'a' },
      { id: '2', name: 'y', type: 'b' },
    ],
    CVT,
  ),
  'cloud:b',
  'asr: legacy cloud -> first configured type (b has no required fields)',
);
eq(
  resolveLegacyCloudView([{ id: '1', name: 'x', type: 'a' }], CVT),
  'cloud:a',
  'asr: legacy cloud with a configured=false b empty -> falls to first type',
);
eq(
  resolveLegacyCloudView([], CVT),
  'cloud:a',
  'asr: legacy cloud no instances -> first known type',
);
eq(
  resolveLegacyCloudView(undefined),
  cloudPresetViewId(ASR_OPENAI_COMPATIBLE, 'openai'),
  'asr: legacy cloud default types -> first entry (OpenAI preset slot)',
);
eq(
  resolveLegacyCloudView([
    {
      id: '1',
      name: '我的中转',
      type: ASR_OPENAI_COMPATIBLE,
      apiUrl: 'https://mine.example/v1',
      apiKey: 'k',
      models: 'whisper-1',
    },
  ]),
  cloudCustomViewId(ASR_OPENAI_COMPATIBLE, '1'),
  'asr: legacy cloud -> configured custom entry wins over empty slots',
);

// --- engineViews: isEngineViewId (localStorage 选中态校验，宽进) ---
eq(
  (LOCAL_ENGINE_VIEWS as readonly string[]).every((v) => isEngineViewId(v)),
  true,
  'views: local engine views accepted',
);
eq(
  isEngineViewId('cloud'),
  true,
  'views: legacy cloud accepted (migrated later)',
);
eq(
  isEngineViewId('cloud:openaiCompatible'),
  true,
  'views: cloud:<type> accepted',
);
eq(
  isEngineViewId('cloud:unknownType'),
  true,
  'views: unknown cloud type accepted (lenient)',
);
eq(
  isEngineViewId('cloud:openaiCompatible:groq'),
  true,
  'views: preset slot view id accepted',
);
eq(
  isEngineViewId('cloud:openaiCompatible:i:asr_1'),
  true,
  'views: custom instance view id accepted',
);
eq(isEngineViewId('cloud:'), false, 'views: bare cloud prefix rejected');
eq(
  isEngineViewId('funasr'),
  false,
  'views: raw family id rejected (merged into sherpa)',
);
eq(isEngineViewId(42), false, 'views: non-string rejected');

// --- cloudAudioChunking: computeChunkBoundaries ---
eq(
  computeChunkBoundaries([], 120, 600),
  [{ start: 0, end: 120 }],
  'chunk: no segments + duration -> single chunk',
);
eq(
  computeChunkBoundaries([], 0, 600),
  [],
  'chunk: no segments no duration -> []',
);
eq(
  computeChunkBoundaries(
    [
      { start: 0, end: 10 },
      { start: 12, end: 20 },
    ],
    20,
    600,
  ),
  [{ start: 0, end: 20 }],
  'chunk: within limit -> single chunk',
);
eq(
  computeChunkBoundaries(
    [
      { start: 0, end: 4 },
      { start: 5, end: 9 },
      { start: 12, end: 16 },
      { start: 18, end: 22 },
    ],
    22,
    10,
  ),
  [
    { start: 0, end: 10.5 },
    { start: 10.5, end: 17 },
    { start: 17, end: 22 },
  ],
  'chunk: exceeding limit splits at silence midpoints',
);

// --- builtinAudioChunking: planEvenChunkTargets ---
eq(
  planEvenChunkTargets(3600),
  [],
  'builtin chunk: 1h below activate threshold -> no chunking',
);
eq(
  planEvenChunkTargets(10800),
  [],
  'builtin chunk: common long content (3h movie/podcast) keeps single pass',
);
eq(
  planEvenChunkTargets(BUILTIN_CHUNK_ACTIVATE_SECONDS),
  [],
  'builtin chunk: exactly at activate threshold -> no chunking',
);
eq(
  planEvenChunkTargets(43200),
  [3600, 7200, 10800, 14400, 18000, 21600, 25200, 28800, 32400, 36000, 39600],
  'builtin chunk: 12h -> 11 even cut targets (12 chunks of 1h)',
);
eq(
  planEvenChunkTargets(15000),
  [3000, 6000, 9000, 12000],
  'builtin chunk: just above threshold -> balanced chunks (no tiny tail)',
);
eq(
  planEvenChunkTargets(7000, { targetSeconds: 3600, activateSeconds: 5400 }),
  [3500],
  'builtin chunk: ceil-balanced targets keep chunks under target size',
);
eq(planEvenChunkTargets(NaN), [], 'builtin chunk: invalid duration -> []');

// --- builtinAudioChunking: silenceThresholdDb ---
eq(silenceThresholdDb([]), -55, 'builtin chunk: empty frames -> default');
eq(
  silenceThresholdDb(Array(100).fill(-70)),
  -61,
  'builtin chunk: quiet floor -> floor + 9dB',
);
eq(
  silenceThresholdDb(Array(100).fill(-20)),
  -38,
  'builtin chunk: loud continuous speech -> capped at -38dB',
);

// --- builtinAudioChunking: pickSilenceCut ---
{
  // 20ms 帧、窗口起点 100s：语音 -20dB，帧 400–500 为 -70dB 静音 run（108–110s，中点 109s）
  const frames = Array(1000).fill(-20);
  for (let i = 400; i < 500; i += 1) frames[i] = -70;
  eq(
    pickSilenceCut(frames, 0.02, 100, 105),
    109,
    'builtin chunk: cut lands at midpoint of longest silence run',
  );
  // 两个静音 run：更长者胜出（帧 100–150 中点 102.5s vs 帧 700–900 中点 116s）
  const twoRuns = Array(1000).fill(-20);
  for (let i = 100; i < 150; i += 1) twoRuns[i] = -70;
  for (let i = 700; i < 900; i += 1) twoRuns[i] = -70;
  eq(
    pickSilenceCut(twoRuns, 0.02, 100, 103),
    116,
    'builtin chunk: longer silence run wins over nearer short one',
  );
  // 全程语音（无合格静音 run）→ 退回目标位置
  eq(
    pickSilenceCut(Array(1000).fill(-20), 0.02, 100, 105),
    105,
    'builtin chunk: continuous speech window falls back to target cut',
  );
  // 短于 minRun 的间隙不算切点
  const shortGap = Array(1000).fill(-20);
  for (let i = 500; i < 510; i += 1) shortGap[i] = -70; // 0.2s < 0.3s
  eq(
    pickSilenceCut(shortGap, 0.02, 100, 105),
    105,
    'builtin chunk: sub-minimum silence gap is not a cut candidate',
  );
}

// --- builtinAudioChunking: boundariesFromCuts ---
eq(
  boundariesFromCuts(100, [30, 60]),
  [
    { start: 0, end: 30 },
    { start: 30, end: 60 },
    { start: 60, end: 100 },
  ],
  'builtin chunk: cuts -> contiguous boundaries',
);
eq(
  boundariesFromCuts(100, [60, 30, 60, NaN, -5, 200]),
  [
    { start: 0, end: 30 },
    { start: 30, end: 60 },
    { start: 60, end: 100 },
  ],
  'builtin chunk: boundaries dedupe/sort and drop invalid cuts',
);
eq(
  boundariesFromCuts(100, [0.5, 99.5]),
  [{ start: 0, end: 100 }],
  'builtin chunk: cuts creating <1s fragments are skipped',
);
eq(boundariesFromCuts(0, [10]), [], 'builtin chunk: no duration -> []');

// --- builtinAudioChunking: offset merge helpers ---
eq(
  offsetNativeTokens(
    [
      { text: ' Hello', t0: 100, t1: 500, p: 0.9 },
      { text: ' world', t0: NaN, t1: 800 },
    ],
    3600000,
  ),
  [
    { text: ' Hello', t0: 3600100, t1: 3600500, p: 0.9 },
    { text: ' world', t0: NaN, t1: 3600800 },
  ],
  'builtin chunk: token offset in ms, invalid times preserved',
);
eq(
  offsetVadSegments([{ t0: 0, t1: 1500 }], 7200000),
  [{ t0: 7200000, t1: 7201500 }],
  'builtin chunk: vad segment offset in ms',
);
eq(
  offsetSegmentCues(
    [
      ['00:00:01,000', '00:00:02,500', 'hi'],
      ['bogus', '00:00:03,000', 'kept'],
    ],
    3600,
  ),
  [
    ['01:00:01,000', '01:00:02,500', 'hi'],
    ['bogus', '00:00:03,000', 'kept'],
  ],
  'builtin chunk: segment cue offset in sec, unparseable kept as-is',
);

// --- builtinAudioChunking: chunkedProgressPercent ---
eq(
  chunkedProgressPercent(0, 12, 50),
  4,
  'builtin chunk: progress scales within first chunk',
);
eq(
  chunkedProgressPercent(6, 12, 0),
  50,
  'builtin chunk: chunk index maps to overall baseline',
);
eq(
  chunkedProgressPercent(11, 12, 100),
  99,
  'builtin chunk: final chunk caps at 99 until done',
);
eq(chunkedProgressPercent(0, 0, 50), 0, 'builtin chunk: zero chunks -> 0');

// --- wavWindowEnergy: windowFrameDb（合成 WAV：窗口读取 + 静音切点端到端） ---
{
  const writeTestWav = (
    file: string,
    samples: Int16Array,
    sampleRate: number,
  ) => {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + samples.length * 2, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(samples.length * 2, 40);
    fs.writeFileSync(
      file,
      Buffer.concat([
        header,
        Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength),
      ]),
    );
  };

  // 4s @16kHz 单声道：全程"语音"（幅值 6000），1.5s–2.5s 为纯静音
  const sampleRate = 16000;
  const samples = new Int16Array(4 * sampleRate).fill(6000);
  samples.fill(0, 1.5 * sampleRate, 2.5 * sampleRate);
  const wavPath = nodePath.join(os.tmpdir(), `smartsub-test-${Date.now()}.wav`);
  writeTestWav(wavPath, samples, sampleRate);
  const layout = {
    sampleRate,
    channels: 1,
    bitsPerSample: 16,
    dataOffset: 44,
    dataBytes: samples.length * 2,
  };

  const window = windowFrameDb(wavPath, layout, 1, 3);
  eq(window !== null, true, 'wav window: analyzable window returns frames');
  eq(
    window!.frameDb.length,
    100,
    'wav window: 2s window at 20ms frames -> 100 frames',
  );
  eq(
    Math.abs(window!.frameDurationSec - 0.02) < 1e-9,
    true,
    'wav window: frame duration is 20ms',
  );
  // 端到端：窗口能量 → 静音切点落在静音区正中（2.0s），而不是目标位置（1.8s）
  eq(
    pickSilenceCut(window!.frameDb, window!.frameDurationSec, 1, 1.8),
    2,
    'wav window: end-to-end cut lands at silence midpoint, not mid-sentence',
  );

  eq(
    windowFrameDb(wavPath, { ...layout, bitsPerSample: 32 }, 1, 3),
    null,
    'wav window: non-PCM16 layout rejected',
  );
  eq(
    windowFrameDb(wavPath, layout, 10, 12),
    null,
    'wav window: window beyond data -> null',
  );
  fs.unlinkSync(wavPath);
}

// --- cloudAsrShared: needsSpaceBefore ---
eq(needsSpaceBefore('Hello'), true, 'asr: latin word needs leading space');
eq(needsSpaceBefore('2026'), true, 'asr: digit word needs leading space');
eq(needsSpaceBefore('你'), false, 'asr: CJK word no leading space');
eq(needsSpaceBefore('，'), false, 'asr: punctuation no leading space');

// --- cloudAsrShared: wordsToNativeTokens (sec->ms, latin spacing) ---
eq(
  wordsToNativeTokens([
    { word: 'Hello', start: 0, end: 0.5 },
    { word: '你', start: 0.5, end: 0.8 },
  ]),
  [
    { text: ' Hello', t0: 0, t1: 500 },
    { text: '你', t0: 500, t1: 800 },
  ],
  'asr: wordsToNativeTokens maps ms + latin leading space',
);

// --- cloudAsrShared: realignPunctuation (best-effort punctuation reattach) ---
eq(
  realignPunctuation(
    [
      { word: '你', start: 0, end: 0.3 },
      { word: '好', start: 0.3, end: 0.6 },
      { word: '世', start: 0.6, end: 0.9 },
      { word: '界', start: 0.9, end: 1.2 },
    ],
    '你好，世界。',
  ).map((w) => w.word),
  ['你', '好，', '世', '界。'],
  'asr: realign reattaches mid + trailing CJK punctuation',
);
eq(
  realignPunctuation([{ word: 'x', start: 0, end: 1 }], '').map((w) => w.word),
  ['x'],
  'asr: realign with empty fullText is a no-op',
);
eq(
  realignPunctuation(
    [
      { word: 'これは。', start: 0, end: 1 },
      { word: '次', start: 1, end: 2 },
    ],
    'これは 。次',
  ).map((w) => w.word),
  ['これは。', '次'],
  'asr: realign ignores a gap containing transcript text',
);
eq(
  realignPunctuation(
    [
      { word: 'known', start: 0, end: 1 },
      { word: 'missing', start: 1, end: 2 },
    ],
    'known trailing text.',
  ).map((w) => w.word),
  ['known', 'missing'],
  'asr: realign ignores a tail containing transcript text',
);

// --- cloudAsrShared: offsetWords ---
eq(
  offsetWords([{ word: 'a', start: 1, end: 2 }], 10),
  [{ word: 'a', start: 11, end: 12 }],
  'asr: offsetWords shifts by seconds',
);

// --- cloudAsrShared: wordCuesFromResult (word-level -> reuse builtin segmentation) ---
// 中文字级 + 停顿 → 断成两条；标点回贴；最短显示时长护栏延长首条。
eq(
  wordCuesFromResult({
    words: [
      { word: '你', start: 0, end: 0.3 },
      { word: '好', start: 0.3, end: 0.6 },
      { word: '世', start: 2.0, end: 2.3 },
      { word: '界', start: 2.3, end: 2.6 },
    ],
    text: '你好世界。',
  }),
  [
    ['00:00:00,000', '00:00:00,800', '你好'],
    ['00:00:02,000', '00:00:02,600', '世界。'],
  ],
  'asr: wordCues splits Chinese by pause + reattaches trailing punct',
);
// 英文子词拼接不加错空格（word 间空格由 latin 规则生成，非硬拼）。
eq(
  wordCuesFromResult({
    words: [
      { word: 'Hello', start: 0, end: 0.5 },
      { word: 'world', start: 0.5, end: 1.0 },
    ],
    text: 'Hello world.',
  }),
  [['00:00:00,000', '00:00:01,000', 'Hello world.']],
  'asr: wordCues joins English words with single spaces',
);
// 云端词级路径接入任务级 maxSubtitleChars：与本地引擎同一统一出口（composeWordCues）。
eq(
  wordCuesFromResult(
    {
      words: [
        { word: 'Hello', start: 0, end: 0.3 },
        { word: 'world', start: 0.3, end: 0.6 },
        { word: 'again', start: 0.6, end: 0.9 },
        { word: 'today', start: 0.9, end: 1.2 },
      ],
      text: 'Hello world again today',
    },
    { maxSubtitleChars: 12 },
  ),
  [
    ['00:00:00,000', '00:00:00,600', 'Hello world'],
    ['00:00:00,600', '00:00:01,200', 'again today'],
  ],
  'asr: wordCues honors task-level maxSubtitleChars via shared exit',
);

// --- cloudAsrShared: segmentCuesFromSegments (degrade path, with offset) ---
eq(
  segmentCuesFromSegments(
    [
      { start: 0, end: 2, text: 'hi' },
      { start: 2, end: 2, text: 'empty-dur' },
      { start: 3, end: 5, text: '  spaced  ' },
    ],
    10,
  ),
  [
    ['00:00:10,000', '00:00:12,000', 'hi'],
    ['00:00:13,000', '00:00:15,000', 'spaced'],
  ],
  'asr: segmentCues applies offset + filters invalid/empty',
);

// --- cloudAsrShared: singleCueFromText ---
eq(
  singleCueFromText('全部文本', 0, 12),
  [['00:00:00,000', '00:00:12,000', '全部文本']],
  'asr: singleCueFromText spans whole range',
);
eq(
  singleCueFromText('x', 5, 5),
  [],
  'asr: singleCueFromText rejects non-positive span',
);

// --- openaiCompatUtils: normalizeBaseURL ---
eq(
  normalizeBaseURL('https://api.openai.com/v1'),
  'https://api.openai.com/v1',
  'asr: baseURL passthrough',
);
eq(
  normalizeBaseURL('https://api.openai.com/v1/'),
  'https://api.openai.com/v1',
  'asr: baseURL trailing slash stripped',
);
eq(
  normalizeBaseURL('https://api.openai.com/v1/audio/transcriptions'),
  'https://api.openai.com/v1',
  'asr: baseURL strips /audio/transcriptions suffix',
);
eq(
  (() => {
    try {
      normalizeBaseURL('ftp://x');
      return 'no-throw';
    } catch {
      return 'threw';
    }
  })(),
  'threw',
  'asr: baseURL rejects non-http(s)',
);

// --- openaiCompatUtils: normalizeLanguage ---
eq(normalizeLanguage('auto'), undefined, 'asr: language auto -> undefined');
eq(
  normalizeLanguage(undefined),
  undefined,
  'asr: language undefined -> undefined',
);
eq(normalizeLanguage('zh-CN'), 'zh', 'asr: language zh-CN -> zh');
eq(normalizeLanguage('EN'), 'en', 'asr: language EN -> en');

// --- openaiCompatUtils: mapWords (filters non-finite times) ---
eq(
  mapWords([
    { word: 'a', start: 0, end: 1 },
    { word: 'b', start: 'x', end: 2 },
  ]),
  [{ word: 'a', start: 0, end: 1 }],
  'asr: mapWords drops words with non-finite time',
);

// --- openaiCompatUtils: isVerboseUnsupportedError ---
eq(
  isVerboseUnsupportedError({ status: 400 }),
  true,
  'asr: 400 -> verbose unsupported',
);
eq(
  isVerboseUnsupportedError({ status: 422 }),
  true,
  'asr: 422 -> verbose unsupported',
);
eq(
  isVerboseUnsupportedError(new Error('timestamp_granularities not supported')),
  true,
  'asr: message match -> verbose unsupported',
);
eq(
  isVerboseUnsupportedError(new Error('network timeout')),
  false,
  'asr: unrelated error -> not verbose-unsupported',
);

// ===========================================================================
// ElevenLabs Scribe：Base URL 归一 / 端点拼接 / 词映射（折叠 spacing）/ 重试判定
// ===========================================================================

// --- elevenlabsUtils: normalizeElevenLabsBaseURL ---
eq(
  normalizeElevenLabsBaseURL(undefined),
  'https://api.elevenlabs.io/v1',
  'eleven: empty -> official default',
);
eq(
  normalizeElevenLabsBaseURL('   '),
  'https://api.elevenlabs.io/v1',
  'eleven: blank -> official default',
);
eq(
  normalizeElevenLabsBaseURL('ftp://bad'),
  'https://api.elevenlabs.io/v1',
  'eleven: non-http -> official default',
);
eq(
  normalizeElevenLabsBaseURL('https://proxy.example.com/v1/'),
  'https://proxy.example.com/v1',
  'eleven: strips trailing slash on proxy base',
);
eq(
  normalizeElevenLabsBaseURL('https://proxy.example.com/v1/speech-to-text'),
  'https://proxy.example.com/v1',
  'eleven: strips accidental /speech-to-text suffix',
);

// --- elevenlabsUtils: buildSpeechToTextURL ---
eq(
  buildSpeechToTextURL('https://api.elevenlabs.io/v1'),
  'https://api.elevenlabs.io/v1/speech-to-text',
  'eleven: builds speech-to-text endpoint',
);

// --- elevenlabsUtils: mapElevenLabsWords ---
eq(
  mapElevenLabsWords([
    { text: 'Hello', start: 0, end: 0.4, type: 'word' },
    { text: ' ', start: 0.4, end: 0.4, type: 'spacing' },
    { text: '\t', start: 0.4, end: 0.4, type: 'spacing' },
    { text: 'world', start: 0.4, end: 0.9, type: 'word' },
    { text: '[laughs]', start: 0.9, end: 1.2, type: 'audio_event' },
  ]),
  [
    { word: 'Hello', start: 0, end: 0.4 },
    { word: ' world', start: 0.4, end: 0.9 },
  ],
  'eleven: folds spacing into next word and drops audio_event',
);
eq(
  wordCuesFromResult({
    words: mapElevenLabsWords([
      { text: 'Hello', start: 0, end: 0.4, type: 'word' },
      { text: ' ', start: 0.4, end: 0.4, type: 'spacing' },
      { text: 'world.', start: 0.4, end: 0.9, type: 'word' },
    ]),
    text: 'Hello world.',
  }).map((cue) => cue[2]),
  ['Hello world.'],
  'eleven: explicit spacing does not duplicate Latin automatic spacing',
);
eq(
  mapElevenLabsWords([
    { text: '你好', start: 0, end: 0.5 },
    { text: '，', start: 0.5, end: 0.5 },
    { text: 'x', start: NaN, end: 1 },
  ]),
  [
    { word: '你好', start: 0, end: 0.5 },
    { word: '，', start: 0.5, end: 0.5 },
  ],
  'eleven: no-type kept; drops non-finite times',
);
eq(mapElevenLabsWords(null), [], 'eleven: non-array -> []');

const elevenArabicText = 'ماما أبي ألعب بالآيباد. طيب يا عيون ماما.';
const elevenArabicWords = mapElevenLabsWords([
  { text: 'ماما', start: 0, end: 0.4, type: 'word' },
  { text: ' ', start: 0.4, end: 0.4, type: 'spacing' },
  { text: 'أبي', start: 0.4, end: 0.7, type: 'word' },
  { text: ' ', start: 0.7, end: 0.7, type: 'spacing' },
  { text: 'ألعب', start: 0.7, end: 1, type: 'word' },
  { text: ' ', start: 1, end: 1, type: 'spacing' },
  { text: 'بالآيباد.', start: 1, end: 1.5, type: 'word' },
  { text: ' ', start: 1.5, end: 1.5, type: 'spacing' },
  { text: 'طيب', start: 1.5, end: 1.8, type: 'word' },
  { text: ' ', start: 1.8, end: 1.8, type: 'spacing' },
  { text: 'يا', start: 1.8, end: 2, type: 'word' },
  { text: ' ', start: 2, end: 2, type: 'spacing' },
  { text: 'عيون', start: 2, end: 2.3, type: 'word' },
  { text: ' ', start: 2.3, end: 2.3, type: 'spacing' },
  { text: 'ماما.', start: 2.3, end: 2.7, type: 'word' },
]);
eq(
  wordCuesFromResult({
    words: elevenArabicWords,
    text: elevenArabicText,
  })
    .map((cue) => cue[2])
    .join(' '),
  elevenArabicText,
  'eleven: issue #449 Arabic spacing survives through final subtitle cue',
);

// --- elevenlabsUtils: isRetriableStatus ---
eq(isRetriableStatus(429), true, 'eleven: 429 retriable');
eq(isRetriableStatus(503), true, 'eleven: 503 retriable');
eq(isRetriableStatus(400), false, 'eleven: 400 not retriable');
eq(isRetriableStatus(200), false, 'eleven: 200 not retriable');

// ===========================================================================
// Deepgram：Base URL 归一 / listen 查询拼接 / 词映射（punctuated_word 优先）/ 结果提取
// ===========================================================================

// --- deepgramUtils: normalizeDeepgramBaseURL ---
eq(
  normalizeDeepgramBaseURL(undefined),
  'https://api.deepgram.com/v1',
  'deepgram: empty -> official default',
);
eq(
  normalizeDeepgramBaseURL('https://proxy.example.com/v1/listen'),
  'https://proxy.example.com/v1',
  'deepgram: strips accidental /listen suffix',
);
eq(
  normalizeDeepgramBaseURL('ftp://bad'),
  'https://api.deepgram.com/v1',
  'deepgram: non-http -> official default',
);

// --- deepgramUtils: buildListenURL ---
eq(
  buildListenURL('https://api.deepgram.com/v1', {
    model: 'nova-2',
    language: 'en',
  }),
  'https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true&punctuate=true&language=en',
  'deepgram: builds listen url with language',
);
eq(
  buildListenURL('https://api.deepgram.com/v1', { model: 'nova-2' }),
  'https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true&punctuate=true&detect_language=true',
  'deepgram: no language -> detect_language=true',
);

// --- deepgramUtils: mapDeepgramWords (punctuated_word preferred) ---
eq(
  mapDeepgramWords([
    { word: 'hello', punctuated_word: 'Hello,', start: 0, end: 0.4 },
    { word: 'world', punctuated_word: 'world.', start: 0.4, end: 0.9 },
    { word: 'x', start: NaN, end: 1 },
  ]),
  [
    { word: 'Hello,', start: 0, end: 0.4 },
    { word: 'world.', start: 0.4, end: 0.9 },
  ],
  'deepgram: prefers punctuated_word, drops non-finite',
);
eq(
  mapDeepgramWords([{ word: 'plain', start: 1, end: 2 }]),
  [{ word: 'plain', start: 1, end: 2 }],
  'deepgram: falls back to word when no punctuated_word',
);
eq(
  mapDeepgramWords([
    { word: 'これは', punctuated_word: '「これは', start: 0, end: 1 },
    { word: '次', punctuated_word: '。」次', start: 1, end: 2 },
    { word: 'です', punctuated_word: 'です。', start: 2, end: 3 },
  ]),
  [
    { word: '「これは。」', start: 0, end: 1 },
    { word: '次', start: 1, end: 2 },
    { word: 'です。', start: 2, end: 3 },
  ],
  'deepgram: Japanese leading closing punctuation reattaches to previous word (#391)',
);
eq(
  mapDeepgramWords([
    { word: 'これは', punctuated_word: '「これは', start: 0, end: 1 },
    { word: '次', punctuated_word: '」。次', start: 1, end: 2 },
  ]),
  [
    { word: '「これは」。', start: 0, end: 1 },
    { word: '次', start: 1, end: 2 },
  ],
  'deepgram: Japanese closing quote then period both reattach to previous word',
);
eq(
  mapDeepgramWords([
    { word: '前', punctuated_word: '前。', start: 0, end: 1 },
    { word: '次', punctuated_word: '「次', start: 1, end: 2 },
  ]),
  [
    { word: '前。', start: 0, end: 1 },
    { word: '「次', start: 1, end: 2 },
  ],
  'deepgram: Japanese opening quote remains with the following word',
);
eq(
  mapDeepgramWords([
    { word: 'Use', punctuated_word: 'Use', start: 0, end: 1 },
    { word: '.NET', punctuated_word: '.NET', start: 1, end: 2 },
  ]),
  [
    { word: 'Use', start: 0, end: 1 },
    { word: '.NET', start: 1, end: 2 },
  ],
  'deepgram: lexical ASCII leading period is not reattached',
);
eq(
  wordCuesFromResult({
    words: mapDeepgramWords([
      { word: 'これは', punctuated_word: 'これは', start: 0, end: 1 },
      { word: '次', punctuated_word: '。次', start: 1, end: 2 },
      { word: 'です', punctuated_word: 'です。', start: 2, end: 3 },
    ]),
    // Deepgram 的真实 transcript 由 punctuated_word 以空格连接。
    text: 'これは 。次 です。',
  }),
  [
    ['00:00:00,000', '00:00:01,000', 'これは。'],
    ['00:00:01,000', '00:00:03,000', '次です。'],
  ],
  'deepgram: works with real space-joined transcript (#391)',
);

// --- deepgramUtils: extractDeepgramResult (nested structure) ---
eq(
  extractDeepgramResult({
    results: {
      channels: [
        {
          detected_language: 'en',
          alternatives: [
            {
              transcript: 'Hello world.',
              words: [
                { word: 'hello', punctuated_word: 'Hello', start: 0, end: 0.4 },
                {
                  word: 'world',
                  punctuated_word: 'world.',
                  start: 0.4,
                  end: 0.9,
                },
              ],
            },
          ],
        },
      ],
    },
  }),
  {
    text: 'Hello world.',
    words: [
      { word: 'Hello', start: 0, end: 0.4 },
      { word: 'world.', start: 0.4, end: 0.9 },
    ],
    language: 'en',
  },
  'deepgram: extracts transcript + words + detected language',
);
eq(
  extractDeepgramResult({}),
  { text: '', words: [], language: undefined },
  'deepgram: empty response -> safe defaults',
);

// ===========================================================================
// 火山引擎豆包：Base URL 归一 / 新旧凭据 header / 请求体 / 状态码分类 / 结果提取
// ===========================================================================

// --- volcengineUtils: normalizeVolcBaseURL ---
eq(
  normalizeVolcBaseURL(undefined),
  'https://openspeech.bytedance.com',
  'volc: empty -> official default',
);
eq(
  normalizeVolcBaseURL(
    'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash',
  ),
  'https://openspeech.bytedance.com',
  'volc: strips accidental flash path suffix',
);
eq(
  normalizeVolcBaseURL('https://proxy.example.com/volc/'),
  'https://proxy.example.com/volc',
  'volc: keeps custom prefix path, trims trailing slash',
);
eq(
  normalizeVolcBaseURL('ftp://bad'),
  'https://openspeech.bytedance.com',
  'volc: non-http -> official default',
);

// --- volcengineUtils: buildVolcHeaders（新版控制台单 API Key） ---
eq(
  buildVolcHeaders('single-key', 'req-1'),
  {
    'X-Api-Key': 'single-key',
    'X-Api-Resource-Id': 'volc.bigasr.auc_turbo',
    'X-Api-Request-Id': 'req-1',
    'X-Api-Sequence': '-1',
    'Content-Type': 'application/json',
  },
  'volc: single API key -> X-Api-Key headers',
);
eq(
  buildVolcHeaders('  padded  ', 'req-2')['X-Api-Key'],
  'padded',
  'volc: api key trimmed',
);

// --- volcengineUtils: buildVolcRequestBody ---
eq(
  buildVolcRequestBody('QUJD', 'bigmodel'),
  {
    user: { uid: 'video-subtitle-master' },
    audio: { data: 'QUJD' },
    request: {
      model_name: 'bigmodel',
      enable_punc: true,
      enable_itn: true,
      enable_ddc: false,
      show_utterances: true,
    },
  },
  'volc: request body base64 direct + utterances on, ddc off',
);
eq(
  (buildVolcRequestBody('', '') as { request: { model_name: string } }).request
    .model_name,
  'bigmodel',
  'volc: empty model -> bigmodel default',
);

// --- volcengineUtils: classifyVolcStatus（X-Api-Status-Code 优先于 HTTP） ---
eq(classifyVolcStatus(200, '20000000'), 'success', 'volc: 20000000 success');
eq(
  classifyVolcStatus(200, '20000003'),
  'empty',
  'volc: 20000003 silent audio -> empty',
);
eq(classifyVolcStatus(401, null), 'auth', 'volc: HTTP 401 -> auth');
eq(classifyVolcStatus(403, '40300001'), 'auth', 'volc: HTTP 403 -> auth');
eq(
  classifyVolcStatus(200, '55000031'),
  'retriable',
  'volc: 55000031 overload -> retriable',
);
eq(
  classifyVolcStatus(200, '55012345'),
  'retriable',
  'volc: 550xxxxx internal error -> retriable',
);
eq(
  classifyVolcStatus(503, null),
  'retriable',
  'volc: HTTP 5xx without api code -> retriable',
);
eq(classifyVolcStatus(429, ''), 'retriable', 'volc: HTTP 429 -> retriable');
eq(
  classifyVolcStatus(200, '45000001'),
  'fatal',
  'volc: 45xxxxxx param error -> fatal',
);
eq(classifyVolcStatus(200, null), 'fatal', 'volc: no api code -> fatal');

// --- volcengineUtils: buildSilentWavBase64（连接自测的最小合法音频） ---
{
  const wav = Buffer.from(buildSilentWavBase64(1, 16000), 'base64');
  eq(wav.length, 44 + 16000 * 2, 'volc: 1s/16k silent wav byte length');
  eq(wav.toString('ascii', 0, 4), 'RIFF', 'volc: wav RIFF magic');
  eq(wav.toString('ascii', 8, 12), 'WAVE', 'volc: wav WAVE magic');
  eq(wav.readUInt32LE(24), 16000, 'volc: wav sample rate 16k');
  eq(
    wav.subarray(44).every((b) => b === 0),
    true,
    'volc: wav data all zero (silence)',
  );
}

// --- volcengineUtils: extractVolcResult（毫秒→秒、words 拍平、utterance→segment） ---
eq(
  extractVolcResult({
    result: {
      text: '你好，世界。',
      utterances: [
        {
          text: '你好，世界。',
          start_time: 1000,
          end_time: 2500,
          words: [
            { text: '你好', start_time: 1000, end_time: 1600 },
            { text: '世界', start_time: 1800, end_time: 2500 },
            { text: '', start_time: 2500, end_time: 2500 },
            { text: 'x', start_time: 'oops', end_time: 2600 },
          ],
        },
      ],
    },
  }),
  {
    text: '你好，世界。',
    words: [
      { word: '你好', start: 1, end: 1.6 },
      { word: '世界', start: 1.8, end: 2.5 },
    ],
    segments: [{ start: 1, end: 2.5, text: '你好，世界。' }],
  },
  'volc: ms->s, flattens words, drops empty/non-finite, keeps utterance segment',
);
eq(
  extractVolcResult({
    result: {
      text: 'Hello world.',
      utterances: [{ text: 'Hello world.', start_time: 0, end_time: 900 }],
    },
  }),
  {
    text: 'Hello world.',
    words: [],
    segments: [{ start: 0, end: 0.9, text: 'Hello world.' }],
  },
  'volc: utterances without words -> segment-level fallback only',
);
eq(
  extractVolcResult({}),
  { text: '', words: [], segments: [] },
  'volc: empty response -> safe defaults',
);

// ===========================================================================
// 腾讯极速版：请求参数 / 字典序查询串 / 签名 v1 / voice_format / 结果提取 / code 分类
// ===========================================================================

// --- tencentUtils: 常量（签名原文绑定 Host，端点不开放自定义） ---
eq(TENCENT_ASR_HOST, 'asr.cloud.tencent.com', 'tencent: fixed host');
eq(
  TENCENT_FLASH_PATH,
  '/asr/flash/v1/',
  'tencent: flash path with trailing slash',
);

// --- tencentUtils: buildTencentParams（固定参数集，URL 安全值） ---
const tencentParams = buildTencentParams({
  secretId: 'AKIDtest',
  engineType: '16k_zh',
  voiceFormat: 'wav',
  timestamp: 1700000000,
});
eq(
  tencentParams,
  {
    secretid: 'AKIDtest',
    engine_type: '16k_zh',
    voice_format: 'wav',
    timestamp: '1700000000',
    word_info: '1',
    filter_punc: '0',
    convert_num_mode: '1',
    first_channel_only: '1',
    speaker_diarization: '0',
  },
  'tencent: fixed param set (word_info=1, punct kept, mono, no diarization)',
);
eq(
  Object.values(tencentParams).every((v) => /^[A-Za-z0-9_-]+$/.test(v)),
  true,
  'tencent: all param values URL-safe (no encoding ambiguity in signature)',
);

// --- tencentUtils: buildTencentQuery（key 字典序，排序串即最终 URL 查询串） ---
const tencentQuery = buildTencentQuery(tencentParams);
eq(
  tencentQuery,
  'convert_num_mode=1&engine_type=16k_zh&filter_punc=0&first_channel_only=1&secretid=AKIDtest&speaker_diarization=0&timestamp=1700000000&voice_format=wav&word_info=1',
  'tencent: query sorted lexicographically by key',
);
eq(
  buildTencentQuery({ b: '2', a: '1', c: '3' }),
  'a=1&b=2&c=3',
  'tencent: generic dict-order join',
);

// --- tencentUtils: signTencentRequest（HMAC-SHA1-base64 固定向量，独立预计算） ---
// 向量生成：POST + asr.cloud.tencent.com/asr/flash/v1/1300000000?{上面 query}，
// HMAC-SHA1(key='TestSecretKey') → base64（node:crypto 独立算出，防实现回归）。
eq(
  signTencentRequest('TestSecretKey', '1300000000', tencentQuery),
  'a38vmBf1ujfiJ+tNg9z2viHpnns=',
  'tencent: signature v1 matches precomputed HMAC-SHA1 vector',
);
eq(
  signTencentRequest('AnotherKey', '1300000000', tencentQuery) !==
    signTencentRequest('TestSecretKey', '1300000000', tencentQuery),
  true,
  'tencent: signature varies with secretKey',
);

// --- tencentUtils: resolveTencentEngineType（档位 + 原语言 → engine_type） ---
eq(
  resolveTencentEngineType('standard', 'zh'),
  '16k_zh',
  'tencent: standard + zh -> 16k_zh',
);
eq(
  resolveTencentEngineType('standard', 'en'),
  '16k_en',
  'tencent: standard + en -> 16k_en',
);
eq(
  resolveTencentEngineType('standard', 'ja'),
  '16k_ja',
  'tencent: standard + ja -> 16k_ja',
);
eq(
  resolveTencentEngineType('standard', 'yue'),
  '16k_yue',
  'tencent: standard + yue -> 16k_yue',
);
eq(
  resolveTencentEngineType('standard', 'zh-Hant'),
  '16k_zh',
  'tencent: zh-Hant treated as Mandarin speech',
);
eq(
  resolveTencentEngineType('large', 'zh'),
  '16k_zh_en',
  'tencent: large + zh -> 16k_zh_en (LLM tier)',
);
eq(
  resolveTencentEngineType('large', 'en'),
  '16k_zh_en',
  'tencent: large + en -> 16k_zh_en (covers zh/en/yue)',
);
eq(
  resolveTencentEngineType('large', 'ja'),
  '16k_multi_lang',
  'tencent: large + ja -> 16k_multi_lang (15 languages, no zh)',
);
eq(
  resolveTencentEngineType('standard', 'auto'),
  '16k_zh-PY',
  'tencent: standard + auto -> 16k_zh-PY mixed zh/en/yue',
);
eq(
  resolveTencentEngineType('standard', undefined),
  '16k_zh-PY',
  'tencent: missing language treated as auto',
);
eq(
  resolveTencentEngineType('large', 'auto'),
  '16k_zh_en',
  'tencent: large + auto -> 16k_zh_en',
);
eq(
  resolveTencentEngineType('', 'zh'),
  '16k_zh',
  'tencent: empty tier falls back to standard',
);
eq(
  resolveTencentEngineType('16k_yue', 'en'),
  '16k_yue',
  'tencent: raw engine_type passes through, language ignored (legacy)',
);
eq(
  resolveTencentEngineType('standard', 'ru'),
  null,
  'tencent: unsupported language -> null (caller errors before upload)',
);
eq(
  resolveTencentEngineType('large', 'it'),
  null,
  'tencent: unsupported language on large tier -> null',
);

// --- tencentUtils: voiceFormatFromPath（引擎产物仅 wav/mp3；其余透传/回落） ---
eq(voiceFormatFromPath('/tmp/a.wav'), 'wav', 'tencent: .wav -> wav');
eq(
  voiceFormatFromPath('/tmp/b.MP3'),
  'mp3',
  'tencent: .MP3 -> mp3 (case-insensitive)',
);
eq(voiceFormatFromPath('/tmp/c.ogg'), 'ogg-opus', 'tencent: .ogg -> ogg-opus');
eq(
  voiceFormatFromPath('/tmp/noext'),
  'wav',
  'tencent: no extension -> wav fallback',
);
eq(voiceFormatFromPath(''), 'wav', 'tencent: empty path -> wav fallback');

// --- tencentUtils: extractTencentResult（文档样例形态：毫秒→秒、words 拍平、text 带标点） ---
eq(
  extractTencentResult({
    code: 0,
    message: 'success',
    audio_duration: 2500,
    flash_result: [
      {
        text: '你好，世界。',
        sentence_list: [
          {
            text: '你好，世界。',
            start_time: 1000,
            end_time: 2500,
            word_list: [
              { word: '你好', start_time: 1000, end_time: 1600 },
              { word: '世界', start_time: 1800, end_time: 2500 },
              { word: '', start_time: 2500, end_time: 2500 },
              { word: 'x', start_time: 'oops', end_time: 2600 },
            ],
          },
        ],
      },
    ],
  }),
  {
    text: '你好，世界。',
    words: [
      { word: '你好', start: 1, end: 1.6 },
      { word: '世界', start: 1.8, end: 2.5 },
    ],
    segments: [{ start: 1, end: 2.5, text: '你好，世界。' }],
  },
  'tencent: ms->s, flattens word_list, drops empty/non-finite, keeps punctuated text',
);
eq(
  extractTencentResult({
    code: 0,
    flash_result: [
      {
        text: 'Hello world.',
        sentence_list: [{ text: 'Hello world.', start_time: 0, end_time: 900 }],
      },
    ],
  }),
  {
    text: 'Hello world.',
    words: [],
    segments: [{ start: 0, end: 0.9, text: 'Hello world.' }],
  },
  'tencent: sentence_list without word_list -> segment-level fallback only',
);
eq(
  extractTencentResult({ code: 0, flash_result: [] }),
  { text: '', words: [], segments: [] },
  'tencent: empty flash_result -> safe defaults',
);
eq(
  extractTencentResult({}),
  { text: '', words: [], segments: [] },
  'tencent: empty response -> safe defaults',
);

// --- tencentUtils: classifyTencentCode（code 优先于 HTTP；未知码不重试） ---
eq(classifyTencentCode(200, 0), 'success', 'tencent: code 0 success');
eq(classifyTencentCode(200, '0'), 'success', 'tencent: string code 0 success');
eq(classifyTencentCode(200, 4002), 'auth', 'tencent: 4002 auth failure');
eq(
  classifyTencentCode(200, 4003),
  'fatal',
  'tencent: 4003 service not activated -> fatal',
);
eq(classifyTencentCode(200, 4005), 'fatal', 'tencent: 4005 arrears -> fatal');
eq(
  classifyTencentCode(200, 4006),
  'retriable',
  'tencent: 4006 concurrency -> retriable',
);
eq(
  classifyTencentCode(200, 4008),
  'retriable',
  'tencent: 4008 queue timeout -> retriable',
);
eq(
  classifyTencentCode(200, 5001),
  'retriable',
  'tencent: 5001 server error -> retriable',
);
eq(
  classifyTencentCode(200, 5003),
  'retriable',
  'tencent: 5003 server error -> retriable',
);
eq(
  classifyTencentCode(200, 4001),
  'fatal',
  'tencent: 4001 param error -> fatal',
);
eq(
  classifyTencentCode(200, 4011),
  'fatal',
  'tencent: 4011 audio too large -> fatal',
);
eq(
  classifyTencentCode(200, 9999),
  'fatal',
  'tencent: unknown code -> fatal (no silent retry)',
);
eq(
  classifyTencentCode(503, null),
  'retriable',
  'tencent: HTTP 5xx without code -> retriable',
);
eq(
  classifyTencentCode(429, null),
  'retriable',
  'tencent: HTTP 429 without code -> retriable',
);
eq(
  classifyTencentCode(404, null),
  'fatal',
  'tencent: HTTP 404 without code -> fatal',
);
eq(
  classifyTencentCode(200, null),
  'fatal',
  'tencent: no code + HTTP 200 -> fatal (unparseable)',
);

// ===========================================================================
// 阿里云极速版：POP 签名 / RFC3986 编码 / Token 过期 / Flash 查询串 / 结果提取 / status 分类
// ===========================================================================

// --- aliyunUtils: 常量（识别与取号端点固定，不开放自定义） ---
eq(
  ALIYUN_NLS_GATEWAY_HOST,
  'nls-gateway-cn-shanghai.aliyuncs.com',
  'aliyun: fixed gateway host',
);
eq(ALIYUN_FLASH_PATH, '/stream/v1/FlashRecognizer', 'aliyun: flash path');
eq(
  ALIYUN_META_HOST,
  'nls-meta.cn-shanghai.aliyuncs.com',
  'aliyun: fixed meta (CreateToken) host',
);

// --- aliyunUtils: percentEncodeRfc3986（POP 签名编码口径，错一个字符即 401） ---
eq(percentEncodeRfc3986('a b'), 'a%20b', 'aliyun: space -> %20 (not +)');
eq(percentEncodeRfc3986('*'), '%2A', 'aliyun: * -> %2A');
eq(
  percentEncodeRfc3986('~'),
  '~',
  'aliyun: ~ stays unencoded (RFC3986 unreserved)',
);
eq(percentEncodeRfc3986("!'()"), '%21%27%28%29', "aliyun: !'() all encoded");
eq(percentEncodeRfc3986('-_.'), '-_.', 'aliyun: -_. stay unencoded');
eq(
  percentEncodeRfc3986('2026-07-02T00:00:00Z'),
  '2026-07-02T00%3A00%3A00Z',
  'aliyun: ISO8601 colon encoded',
);

// --- aliyunUtils: buildCreateTokenQuery（9 公共参数、key 字典序、逐 k/v 编码） ---
const aliyunTokenQuery = buildCreateTokenQuery(
  'LTAItest',
  'nonce-1234',
  '2026-07-02T00:00:00Z',
);
eq(
  aliyunTokenQuery,
  'AccessKeyId=LTAItest&Action=CreateToken&Format=JSON&RegionId=cn-shanghai&SignatureMethod=HMAC-SHA1&SignatureNonce=nonce-1234&SignatureVersion=1.0&Timestamp=2026-07-02T00%3A00%3A00Z&Version=2019-02-28',
  'aliyun: CreateToken query sorted + percent-encoded (9 params)',
);

// --- aliyunUtils: signCreateToken（HMAC-SHA1-base64 固定向量，独立预计算） ---
// 向量生成：原文 GET&%2F&percentEncode(上面 query)，HMAC-SHA1(key='TestSecret&') → base64
// （node:crypto 独立算出，防实现回归）。
eq(
  signCreateToken('TestSecret', aliyunTokenQuery),
  'epSSDRaAbN3SlUcKjiHPrS1ke6g=',
  'aliyun: POP signature matches precomputed HMAC-SHA1 vector',
);
eq(
  signCreateToken('OtherSecret', aliyunTokenQuery) !==
    signCreateToken('TestSecret', aliyunTokenQuery),
  true,
  'aliyun: signature varies with accessKeySecret',
);

// --- aliyunUtils: isTokenExpired（ExpireTime 秒级绝对时间戳，提前 5 分钟余量） ---
{
  const nowMs = 1_783_000_000_000; // 任意固定“当前时刻”
  const nowSec = nowMs / 1000;
  eq(
    isTokenExpired(nowSec + 3600, nowMs),
    false,
    'aliyun: token valid 1h before expiry',
  );
  eq(
    isTokenExpired(nowSec + 200, nowMs),
    true,
    'aliyun: token within 5min margin -> treated expired (proactive refresh)',
  );
  eq(isTokenExpired(nowSec - 1, nowMs), true, 'aliyun: token past expiry');
  eq(isTokenExpired(NaN, nowMs), true, 'aliyun: invalid expireTime -> expired');
  eq(isTokenExpired(0, nowMs), true, 'aliyun: zero expireTime -> expired');
  eq(
    isTokenExpired(nowSec + 200, nowMs, 0),
    false,
    'aliyun: margin 0 -> only actual expiry counts',
  );
}

// --- aliyunUtils: buildFlashQuery（固定参数集：词级开、ITN 关、首声道） ---
eq(
  buildFlashQuery({ appkey: 'a3Hwxxxx', token: 'tok123', format: 'mp3' }),
  'appkey=a3Hwxxxx&token=tok123&format=mp3&sample_rate=16000&enable_word_level_result=true&enable_inverse_text_normalization=false&first_channel_only=true',
  'aliyun: flash query fixed param set',
);

// --- aliyunUtils: extractAliyunResult（实测形态：words 字符串毫秒、punc 拼接、trim 尾空格） ---
// 中文样本实测形态（官方 nls-sample-16k.wav）：words 时间戳为字符串毫秒、punc 全角无空格。
eq(
  extractAliyunResult({
    task_id: 'x',
    status: 20000000,
    flash_result: {
      duration: 3101,
      sentences: [
        {
          text: '北京的天气。',
          begin_time: 880,
          end_time: 3080,
          channel_id: 0,
          words: [
            { text: '北京', begin_time: '880', end_time: '1760', punc: '' },
            { text: '的', begin_time: '1760', end_time: '2200', punc: '' },
            { text: '天气', begin_time: '2200', end_time: '3080', punc: '。' },
          ],
        },
      ],
    },
  }),
  {
    text: '北京的天气。',
    words: [
      { word: '北京', start: 0.88, end: 1.76 },
      { word: '的', start: 1.76, end: 2.2 },
      { word: '天气。', start: 2.2, end: 3.08 },
    ],
    segments: [{ start: 0.88, end: 3.08, text: '北京的天气。' }],
  },
  'aliyun: string-ms words -> sec, punc appended to word text',
);
// 英文样本实测形态：词 text 自带尾空格（"welcome "）、punc 亦带尾空格（". "）——必须 trim，
// 否则与下游拉丁词补前置空格逻辑叠出双空格；多句 text 以空格拼接（needsSpaceBefore）。
eq(
  extractAliyunResult({
    status: 20000000,
    flash_result: {
      sentences: [
        {
          text: 'hello, ',
          begin_time: 0,
          end_time: 425,
          words: [
            { text: 'hello', begin_time: '0', end_time: '425', punc: ', ' },
          ],
        },
        {
          text: 'welcome to master. ',
          begin_time: 1063,
          end_time: 3402,
          words: [
            {
              text: 'welcome ',
              begin_time: '1063',
              end_time: '1488',
              punc: '',
            },
            { text: 'to ', begin_time: '1488', end_time: '1701', punc: '' },
            {
              text: 'master',
              begin_time: '2977',
              end_time: '3402',
              punc: '. ',
            },
          ],
        },
      ],
    },
  }),
  {
    text: 'hello, welcome to master.',
    words: [
      { word: 'hello,', start: 0, end: 0.425 },
      { word: 'welcome', start: 1.063, end: 1.488 },
      { word: 'to', start: 1.488, end: 1.701 },
      { word: 'master.', start: 2.977, end: 3.402 },
    ],
    segments: [
      { start: 0, end: 0.425, text: 'hello,' },
      { start: 1.063, end: 3.402, text: 'welcome to master.' },
    ],
  },
  'aliyun: trailing spaces trimmed (text+punc), latin sentences joined with space',
);
eq(
  extractAliyunResult({
    status: 20000000,
    flash_result: {
      sentences: [{ text: '你好。', begin_time: 0, end_time: 900 }],
    },
  }),
  {
    text: '你好。',
    words: [],
    segments: [{ start: 0, end: 0.9, text: '你好。' }],
  },
  'aliyun: sentences without words -> segment-level fallback only',
);
eq(
  extractAliyunResult({}),
  { text: '', words: [], segments: [] },
  'aliyun: empty response -> safe defaults',
);

// --- aliyunUtils: classifyAliyunStatus（status 优先于 HTTP；40270002 单列 empty） ---
eq(classifyAliyunStatus(200, 20000000), 'success', 'aliyun: 20000000 success');
eq(
  classifyAliyunStatus(200, '20000000'),
  'success',
  'aliyun: string status success',
);
eq(
  classifyAliyunStatus(400, 40270002),
  'empty',
  'aliyun: 40270002 vad silent -> empty (probe passes, task returns empty)',
);
eq(
  classifyAliyunStatus(200, 40000001),
  'auth',
  'aliyun: 40000001 token expired -> auth (force refresh + retry once)',
);
eq(classifyAliyunStatus(403, null), 'auth', 'aliyun: HTTP 403 -> auth');
eq(classifyAliyunStatus(200, 403), 'auth', 'aliyun: status 403 -> auth');
eq(
  classifyAliyunStatus(200, 40000004),
  'retriable',
  'aliyun: 40000004 idle timeout -> retriable (official guidance)',
);
eq(
  classifyAliyunStatus(200, 40000005),
  'retriable',
  'aliyun: 40000005 concurrency -> retriable',
);
eq(
  classifyAliyunStatus(500, 50000000),
  'retriable',
  'aliyun: 50000000 -> retriable',
);
eq(
  classifyAliyunStatus(500, 52010001),
  'retriable',
  'aliyun: 52010001 -> retriable',
);
eq(
  classifyAliyunStatus(400, 40000010),
  'fatal',
  'aliyun: 40000010 trial expired / not activated -> fatal',
);
eq(
  classifyAliyunStatus(400, 40020105),
  'fatal',
  'aliyun: 40020105 appkey not exist -> fatal',
);
eq(
  classifyAliyunStatus(400, 40020106),
  'fatal',
  'aliyun: 40020106 appkey mismatch -> fatal',
);
eq(
  classifyAliyunStatus(400, 40270001),
  'fatal',
  'aliyun: unsupported format -> fatal',
);
eq(
  classifyAliyunStatus(200, 99999999),
  'fatal',
  'aliyun: unknown status -> fatal (no silent retry)',
);
eq(
  classifyAliyunStatus(503, null),
  'retriable',
  'aliyun: HTTP 5xx without status -> retriable',
);
eq(
  classifyAliyunStatus(429, null),
  'retriable',
  'aliyun: HTTP 429 without status -> retriable',
);
eq(
  classifyAliyunStatus(400, null),
  'fatal',
  'aliyun: HTTP 400 without status -> fatal',
);

// --- xfyunUtils: 常量（签名原文绑定 Host，端点不开放自定义） ---
eq(XFYUN_API_HOST, 'office-api-ist-dx.iflyaisol.com', 'xfyun: host constant');
eq(XFYUN_UPLOAD_PATH, '/v2/upload', 'xfyun: upload path');
eq(XFYUN_GET_RESULT_PATH, '/v2/getResult', 'xfyun: getResult path');

// --- xfyunUtils: normalizeXfyunTier（仅 autominor 识别为多语种档，其余回落默认） ---
eq(normalizeXfyunTier('autodialect'), 'autodialect', 'xfyun tier: autodialect');
eq(normalizeXfyunTier('autominor'), 'autominor', 'xfyun tier: autominor');
eq(
  normalizeXfyunTier(' AutoMinor '),
  'autominor',
  'xfyun tier: trims + case-insensitive',
);
eq(
  normalizeXfyunTier(undefined),
  'autodialect',
  'xfyun tier: undefined -> default',
);
eq(normalizeXfyunTier(''), 'autodialect', 'xfyun tier: empty -> default');
eq(
  normalizeXfyunTier('bogus'),
  'autodialect',
  'xfyun tier: unknown -> default',
);

// --- xfyunUtils: resolveXfyunLanguageSupport（档位 × 原语言上传前守卫） ---
eq(
  resolveXfyunLanguageSupport('autodialect', 'auto'),
  'ok',
  'xfyun guard: dialect + auto ok (tier itself is auto-detect)',
);
eq(
  resolveXfyunLanguageSupport('autodialect', undefined),
  'ok',
  'xfyun guard: dialect + missing language -> auto ok',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'zh'),
  'ok',
  'xfyun guard: dialect + zh ok',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'yue'),
  'ok',
  'xfyun guard: dialect + Cantonese ok (in 202 dialects)',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'en'),
  'ok',
  'xfyun guard: dialect + en ok',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'ja'),
  'switch-tier',
  'xfyun guard: dialect + ja -> suggest autominor',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'ko'),
  'switch-tier',
  'xfyun guard: dialect + ko -> suggest autominor',
);
eq(
  resolveXfyunLanguageSupport('autominor', 'ja'),
  'ok',
  'xfyun guard: minor + ja ok',
);
eq(
  resolveXfyunLanguageSupport('autominor', 'bo'),
  'ok',
  'xfyun guard: minor + Tibetan ok (37-language list)',
);
eq(
  resolveXfyunLanguageSupport('autominor', 'yue'),
  'switch-tier',
  'xfyun guard: minor + Cantonese -> suggest autodialect',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'am'),
  'unsupported',
  'xfyun guard: Amharic unsupported by both tiers',
);
eq(
  resolveXfyunLanguageSupport('autominor', 'am'),
  'unsupported',
  'xfyun guard: minor + Amharic unsupported',
);
eq(
  resolveXfyunLanguageSupport(undefined, 'ZH'),
  'ok',
  'xfyun guard: default tier + uppercase language normalized',
);

// --- xfyunUtils: buildXfyunDateTime（本地时区 yyyy-MM-ddTHH:mm:ss±HHmm） ---
eq(
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{4}$/.test(buildXfyunDateTime()),
  true,
  'xfyun dateTime: shape yyyy-MM-ddTHH:mm:ss±HHmm',
);
{
  const d = new Date(2026, 6, 2, 22, 30, 32); // 本地时区 2026-07-02 22:30:32
  const s = buildXfyunDateTime(d);
  eq(s.startsWith('2026-07-02T22:30:32'), true, 'xfyun dateTime: local fields');
  const tzMin = -d.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const abs = Math.abs(tzMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  eq(
    s.slice(19),
    `${sign}${hh}${mm}`,
    'xfyun dateTime: tz suffix matches host tz',
  );
}

// --- xfyunUtils: buildXfyunRandom（16 位字母数字，逐次不同） ---
eq(buildXfyunRandom().length, 16, 'xfyun random: default 16 chars');
eq(
  /^[A-Za-z0-9]{16}$/.test(buildXfyunRandom()),
  true,
  'xfyun random: alphanumeric only',
);
eq(
  buildXfyunRandom() === buildXfyunRandom(),
  false,
  'xfyun random: two draws differ',
);

// --- xfyunUtils: javaUrlEncode（Java URLEncoder 兼容：空格→+，!'()~ 转义） ---
eq(javaUrlEncode('abc123.-*_'), 'abc123.-*_', 'xfyun encode: safe chars kept');
eq(javaUrlEncode('a b'), 'a+b', 'xfyun encode: space -> +');
eq(
  javaUrlEncode("!'()~"),
  '%21%27%28%29%7E',
  'xfyun encode: java extras escaped',
);
eq(
  javaUrlEncode('2026-07-02T22:30:32+0800'),
  '2026-07-02T22%3A30%3A32%2B0800',
  'xfyun encode: dateTime colon/plus escaped',
);
eq(javaUrlEncode('音频'), '%E9%9F%B3%E9%A2%91', 'xfyun encode: utf-8 percent');

// --- xfyunUtils: buildXfyunQuery（过滤空值、按名 ASCII 排序、排序串即请求串） ---
eq(
  buildXfyunQuery({ b: '2', a: '1', c: undefined, d: '' }),
  'a=1&b=2',
  'xfyun query: sorts keys and drops empty values',
);
eq(
  buildXfyunQuery({
    signatureRandom: '0123456789abcdef',
    appId: 'abc',
    dateTime: '2026-07-02T10:00:00+0800',
  }),
  'appId=abc&dateTime=2026-07-02T10%3A00%3A00%2B0800&signatureRandom=0123456789abcdef',
  'xfyun query: values java-url-encoded, ASCII key order',
);

// --- xfyunUtils: signXfyunRequest（HMAC-SHA1-base64 固定向量，独立预计算） ---
eq(
  signXfyunRequest(
    'testsecret',
    'appId=abc&dateTime=2026-07-02T10%3A00%3A00%2B0800&signatureRandom=0123456789abcdef',
  ),
  'TB+lxwHUWgBejbtkyD3TE6qyzxI=',
  'xfyun sign: hmac-sha1 base64 fixed vector',
);

// --- xfyunUtils: xfyunFileNameFromPath（audio.<真实扩展名>，未知回落 wav） ---
eq(
  xfyunFileNameFromPath('/tmp/a b/视频.MP3'),
  'audio.mp3',
  'xfyun name: keeps ext, lowercased',
);
eq(xfyunFileNameFromPath('/tmp/x.wav'), 'audio.wav', 'xfyun name: wav');
eq(
  xfyunFileNameFromPath('/tmp/noext'),
  'audio.wav',
  'xfyun name: no ext -> wav',
);
eq(xfyunFileNameFromPath(''), 'audio.wav', 'xfyun name: empty -> wav');

// --- xfyunUtils: classifyXfyunCode（code 优先于 HTTP；鉴权码不重试） ---
eq(classifyXfyunCode(200, '000000'), 'success', 'xfyun code: 000000 success');
eq(
  classifyXfyunCode(200, '000002'),
  'auth',
  'xfyun code: 000002 bad APIKey -> auth',
);
eq(
  classifyXfyunCode(200, '100009'),
  'auth',
  'xfyun code: 100009 bad signature -> auth',
);
eq(
  classifyXfyunCode(200, '100008'),
  'auth',
  'xfyun code: 100008 clock skew -> auth',
);
eq(
  classifyXfyunCode(200, '100007'),
  'auth',
  'xfyun code: 100007 permission -> auth',
);
eq(
  classifyXfyunCode(200, '100012'),
  'retriable',
  'xfyun code: 100012 rate limit -> retriable',
);
eq(
  classifyXfyunCode(200, '999999'),
  'retriable',
  'xfyun code: 999999 unknown -> retriable',
);
eq(
  classifyXfyunCode(200, '100003'),
  'fatal',
  'xfyun code: param error -> fatal',
);
eq(
  classifyXfyunCode(429, null),
  'retriable',
  'xfyun code: HTTP 429 no code -> retriable',
);
eq(
  classifyXfyunCode(503, undefined),
  'retriable',
  'xfyun code: HTTP 5xx no code -> retriable',
);
eq(
  classifyXfyunCode(400, null),
  'fatal',
  'xfyun code: HTTP 400 no code -> fatal',
);

// --- xfyunUtils: isXfyunOrderGone（订单不存在/非法 → 续查回落新上传） ---
eq(isXfyunOrderGone('100037'), true, 'xfyun gone: 100037 orderId illegal');
eq(isXfyunOrderGone('100001'), true, 'xfyun gone: 100001');
eq(isXfyunOrderGone('100039'), true, 'xfyun gone: 100039');
eq(
  isXfyunOrderGone('100013'),
  false,
  'xfyun gone: 100013 in-progress is not gone',
);
eq(isXfyunOrderGone('000000'), false, 'xfyun gone: success is not gone');
eq(isXfyunOrderGone(undefined), false, 'xfyun gone: missing code');

// --- xfyunUtils: mapXfyunFailType（可行动文案；0/非数字无异常；6 静音由调用方处理） ---
eq(mapXfyunFailType(0), null, 'xfyun fail: 0 -> no error');
eq(mapXfyunFailType(undefined), null, 'xfyun fail: undefined -> no error');
eq(
  /5-hour/.test(String(mapXfyunFailType(4))),
  true,
  'xfyun fail: 4 -> duration limit message',
);
eq(
  /failType 99/.test(String(mapXfyunFailType(99))),
  true,
  'xfyun fail: unknown type keeps code in message',
);

// --- xfyunUtils: extractXfyunResult（实测形态：json_1best 为字符串，标点内联，wb/we 帧换算） ---
{
  const orderResult = JSON.stringify({
    lattice: [
      {
        json_1best: JSON.stringify({
          st: {
            bg: '1000',
            ed: '3500',
            rt: [
              {
                ws: [
                  { cw: [{ w: '大家', wp: 'n' }], wb: 10, we: 40 },
                  { cw: [{ w: '好', wp: 'n' }], wb: 41, we: 60 },
                  { cw: [{ w: '，', wp: 'p' }], wb: 0, we: 0 },
                  { cw: [{ w: '嗯', wp: 's' }], wb: 61, we: 70 },
                  { cw: [{ w: 'hello', wp: 'n' }], wb: 71, we: 100 },
                ],
              },
            ],
          },
        }),
      },
      {
        json_1best: JSON.stringify({
          st: {
            bg: '4000',
            ed: '5000',
            rt: [
              {
                ws: [
                  { cw: [{ w: 'world', wp: 'n' }], wb: 5, we: 30 },
                  { cw: [{ w: '。', wp: 'p' }], wb: 0, we: 0 },
                ],
              },
            ],
          },
        }),
      },
    ],
  });
  eq(
    extractXfyunResult(orderResult),
    {
      text: '大家好，hello world。',
      words: [
        { word: '大家', start: 1.1, end: 1.4 },
        { word: '好，', start: 1.41, end: 1.6 },
        { word: 'hello', start: 1.71, end: 2.0 },
        { word: 'world。', start: 4.05, end: 4.3 },
      ],
      segments: [
        { start: 1, end: 3.5, text: '大家好，hello' },
        { start: 4, end: 5, text: 'world。' },
      ],
    },
    'xfyun extract: punctuation inlined, smooth words dropped, frame math (bg+wb*10)/1000',
  );
}
{
  // 文档示例形态：json_1best 已是对象（非字符串）。
  const orderResult = {
    lattice: [
      {
        json_1best: {
          st: {
            bg: '0',
            ed: '2000',
            rt: [
              {
                ws: [{ cw: [{ w: 'Hi', wp: 'n' }], wb: 1, we: 20 }],
              },
            ],
          },
        },
      },
    ],
  };
  eq(
    extractXfyunResult(orderResult),
    {
      text: 'Hi',
      words: [{ word: 'Hi', start: 0.01, end: 0.2 }],
      segments: [{ start: 0, end: 2, text: 'Hi' }],
    },
    'xfyun extract: json_1best as object (doc sample shape)',
  );
}
eq(
  extractXfyunResult('not json'),
  { text: '', words: [], segments: [] },
  'xfyun extract: invalid json -> safe empty',
);
eq(
  extractXfyunResult(JSON.stringify({ lattice: [{ json_1best: 'broken' }] })),
  { text: '', words: [], segments: [] },
  'xfyun extract: broken element skipped -> empty',
);
eq(
  extractXfyunResult(undefined),
  { text: '', words: [], segments: [] },
  'xfyun extract: undefined -> safe empty',
);

// --- gladiaUtils: 常量（v2 端点路径） ---
eq(GLADIA_DEFAULT_BASE, 'https://api.gladia.io', 'gladia: default base');
eq(GLADIA_UPLOAD_PATH, '/v2/upload', 'gladia: upload path');
eq(GLADIA_PRERECORDED_PATH, '/v2/pre-recorded', 'gladia: pre-recorded path');

// --- gladiaUtils: normalizeGladiaBaseURL（空/非法回落官方，去误粘 /v2 后缀） ---
eq(
  normalizeGladiaBaseURL(undefined),
  'https://api.gladia.io',
  'gladia base: undefined -> default',
);
eq(
  normalizeGladiaBaseURL('  '),
  'https://api.gladia.io',
  'gladia base: blank -> default',
);
eq(
  normalizeGladiaBaseURL('not a url'),
  'https://api.gladia.io',
  'gladia base: invalid -> default',
);
eq(
  normalizeGladiaBaseURL('ftp://x.example.com'),
  'https://api.gladia.io',
  'gladia base: non-http protocol -> default',
);
eq(
  normalizeGladiaBaseURL('https://api.gladia.io/'),
  'https://api.gladia.io',
  'gladia base: trailing slash stripped',
);
eq(
  normalizeGladiaBaseURL('https://api.gladia.io/v2'),
  'https://api.gladia.io',
  'gladia base: /v2 suffix stripped',
);
eq(
  normalizeGladiaBaseURL('https://api.gladia.io/v2/pre-recorded'),
  'https://api.gladia.io',
  'gladia base: /v2/... suffix stripped',
);
eq(
  normalizeGladiaBaseURL('https://proxy.example.com/gladia'),
  'https://proxy.example.com/gladia',
  'gladia base: proxy sub-path kept',
);

// --- gladiaUtils: normalizeGladiaModel（已知保留，未知/缺省回落 solaria-1） ---
eq(normalizeGladiaModel('solaria-1'), 'solaria-1', 'gladia model: solaria-1');
eq(normalizeGladiaModel('solaria-3'), 'solaria-3', 'gladia model: solaria-3');
eq(
  normalizeGladiaModel(' Solaria-3 '),
  'solaria-3',
  'gladia model: trims + case-insensitive',
);
eq(
  normalizeGladiaModel(undefined),
  'solaria-1',
  'gladia model: undefined -> default',
);
eq(
  normalizeGladiaModel('whisper-1'),
  'solaria-1',
  'gladia model: unknown -> default',
);

// --- gladiaUtils: resolveGladiaLanguage（auto 透传检测；支持清单守卫；主标签归一） ---
eq(
  resolveGladiaLanguage('auto'),
  { kind: 'auto' },
  'gladia lang: auto -> server detection',
);
eq(
  resolveGladiaLanguage(undefined),
  { kind: 'auto' },
  'gladia lang: missing -> auto',
);
eq(resolveGladiaLanguage('zh'), { kind: 'ok', code: 'zh' }, 'gladia lang: zh');
eq(
  resolveGladiaLanguage('zh-CN'),
  { kind: 'ok', code: 'zh' },
  'gladia lang: zh-CN -> primary subtag zh',
);
eq(
  resolveGladiaLanguage(' EN '),
  { kind: 'ok', code: 'en' },
  'gladia lang: trims + lowercases',
);
eq(
  resolveGladiaLanguage('haw'),
  { kind: 'ok', code: 'haw' },
  'gladia lang: 3-letter haw supported',
);
eq(
  resolveGladiaLanguage('yue'),
  { kind: 'unsupported', code: 'yue' },
  'gladia lang: Cantonese unsupported -> actionable error upstream',
);

// --- gladiaUtils: buildGladiaInitBody（明确语言传 language_config，auto 整体省略） ---
eq(
  buildGladiaInitBody({
    audioUrl: 'https://api.gladia.io/file/abc',
    model: 'solaria-1',
    language: 'zh',
  }),
  {
    audio_url: 'https://api.gladia.io/file/abc',
    model: 'solaria-1',
    language_config: { languages: ['zh'] },
  },
  'gladia init body: with language hint',
);
eq(
  buildGladiaInitBody({
    audioUrl: 'https://api.gladia.io/file/abc',
    model: 'solaria-3',
  }),
  { audio_url: 'https://api.gladia.io/file/abc', model: 'solaria-3' },
  'gladia init body: auto omits language_config',
);

// --- gladiaUtils: classifyGladiaStatus / isGladiaJobGone ---
eq(classifyGladiaStatus(401), 'auth', 'gladia status: 401 auth');
eq(classifyGladiaStatus(403), 'auth', 'gladia status: 403 auth');
eq(classifyGladiaStatus(429), 'retriable', 'gladia status: 429 retriable');
eq(classifyGladiaStatus(408), 'retriable', 'gladia status: 408 retriable');
eq(classifyGladiaStatus(503), 'retriable', 'gladia status: 5xx retriable');
eq(classifyGladiaStatus(400), 'fatal', 'gladia status: 400 fatal');
eq(classifyGladiaStatus(404), 'fatal', 'gladia status: 404 fatal (job gone)');
eq(isGladiaJobGone(404), true, 'gladia gone: 404');
eq(isGladiaJobGone(400), false, 'gladia gone: 400 is not gone');

// --- gladiaUtils: extractGladiaResult（实测形态：拉丁词自带前导空格、标点内联） ---
{
  const pollBody = {
    id: '3aeb5b54-a9f3-4dc9-b988-cfd94fba207c',
    status: 'done',
    result: {
      metadata: { audio_duration: 10.624, billing_time: 10.624 },
      transcription: {
        full_transcript: 'Speech recognition, 应用广泛。',
        languages: ['en'],
        utterances: [
          {
            start: 0.07,
            end: 1.09,
            language: 'en',
            text: 'Speech recognition,',
            words: [
              { word: 'Speech', start: 0.068, end: 0.348, confidence: 0.85 },
              {
                word: ' recognition,',
                start: 0.429,
                end: 1.09,
                confidence: 0.97,
              },
            ],
          },
          {
            start: 1.41,
            end: 2.4,
            language: 'zh',
            text: '应用广泛。',
            words: [
              { word: '应用', start: 1.41, end: 1.9, confidence: 0.96 },
              { word: '广泛。', start: 1.95, end: 2.4, confidence: 0.98 },
            ],
          },
        ],
      },
    },
  };
  eq(
    extractGladiaResult(pollBody),
    {
      text: 'Speech recognition, 应用广泛。',
      words: [
        { word: 'Speech', start: 0.068, end: 0.348 },
        { word: 'recognition,', start: 0.429, end: 1.09 },
        { word: '应用', start: 1.41, end: 1.9 },
        { word: '广泛。', start: 1.95, end: 2.4 },
      ],
      segments: [
        { start: 0.07, end: 1.09, text: 'Speech recognition,' },
        { start: 1.41, end: 2.4, text: '应用广泛。' },
      ],
      language: 'en',
      duration: 10.624,
    },
    'gladia extract: words trimmed (leading space), utterances -> segments',
  );
}
eq(
  extractGladiaResult({ status: 'done', result: {} }),
  {
    text: '',
    words: [],
    segments: [],
    language: undefined,
    duration: undefined,
  },
  'gladia extract: missing transcription -> safe empty',
);
eq(
  extractGladiaResult(undefined),
  {
    text: '',
    words: [],
    segments: [],
    language: undefined,
    duration: undefined,
  },
  'gladia extract: undefined -> safe empty',
);
{
  // 词条时间缺失/空词被跳过；utterance 时间非法不产段级。
  const broken = {
    result: {
      transcription: {
        full_transcript: 'x',
        languages: [],
        utterances: [
          {
            start: Number.NaN,
            end: 2,
            text: 'x',
            words: [
              { word: '  ', start: 0, end: 1 },
              { word: 'ok', start: 'bad', end: 1 },
              { word: 'kept', start: 0.5, end: 1 },
            ],
          },
        ],
      },
    },
  };
  eq(
    extractGladiaResult(broken),
    {
      text: 'x',
      words: [{ word: 'kept', start: 0.5, end: 1 }],
      segments: [],
      language: undefined,
      duration: undefined,
    },
    'gladia extract: invalid words/utterance times skipped safely',
  );
}

// --- transcribeGate / cloudProviderGate（异步并发原语，须在同步用例后运行） ---
import { acquireTranscribeSlot } from '../main/helpers/engines/transcribeGate';
import { getCloudProviderGate } from '../main/helpers/engines/cloudProviderGate';
import { isTaskCancelledError } from '../main/helpers/taskContext';

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runAsyncConcurrencyTests(): Promise<void> {
  const previousWindow = (globalThis as any).window;
  try {
    let statusReads = 0;
    let installed = [PARAKEET_V3];
    let subtitleExists = true;
    (globalThis as any).window = {
      ipc: {
        invoke: async (channel: string, args?: { filePath: string }) => {
          if (channel === 'checkFileExists') {
            eq(
              args?.filePath,
              '/test.srt',
              'parakeet: verifies subtitle artifact',
            );
            return { exists: subtitleExists };
          }
          eq(
            channel,
            'getParakeetModelStatus',
            'parakeet: fresh model status IPC',
          );
          statusReads++;
          return {
            success: true,
            engineInstalled: true,
            vadInstalled: true,
            models: installed.map((id) => ({ id, installed: true })),
          };
        },
      },
    };
    const form = { transcriptionEngine: 'parakeet', model: PARAKEET_JA };
    eq(
      await canStartParakeetTask([{ filePath: '/test.wav' }], true, form),
      false,
      'parakeet: start/retry rejects deleted model',
    );
    installed = [PARAKEET_JA];
    eq(
      await canStartParakeetTask([{ filePath: '/test.wav' }], true, form),
      true,
      'parakeet: fresh status recognizes reinstalled model',
    );
    const beforeSkipped = statusReads;
    eq(
      await canStartParakeetTask([{ filePath: '/test.srt' }], false, form),
      true,
      'parakeet: translation only requires no model',
    );
    eq(
      await canStartParakeetTask(
        [{ filePath: '/test.mp4', providedSubtitlePath: '/test.srt' }],
        true,
        form,
      ),
      true,
      'parakeet: paired subtitles require no model',
    );
    eq(
      await canStartParakeetTask(
        [
          {
            filePath: '/test.mp4',
            extractSubtitle: 'done',
            srtFile: '/test.srt',
          },
        ],
        true,
        { ...form, model: '', dub: {} },
      ),
      true,
      'parakeet: downstream pipeline retry remains available',
    );
    eq(
      statusReads,
      beforeSkipped,
      'parakeet: skipped ASR does not query model status',
    );
    installed = [];
    subtitleExists = false;
    eq(
      await canStartParakeetTask(
        [{ filePath: '/test.mp4', providedSubtitlePath: '/test.srt' }],
        true,
        form,
      ),
      false,
      'parakeet: deleted paired subtitle requires installed model',
    );
    const completedAsr = {
      filePath: '/test.mp4',
      extractSubtitle: 'done',
      srtFile: '/test.srt',
    };
    eq(
      await canStartParakeetTask([completedAsr], true, {
        ...form,
        compose: {},
      }),
      false,
      'parakeet: deleted pipeline subtitle requires installed model',
    );
    subtitleExists = true;
    eq(
      await canStartParakeetTask(
        [{ ...completedAsr, embeddedSubtitle: true }],
        true,
        { ...form, compose: {}, useEmbeddedSubtitles: false },
      ),
      false,
      'parakeet: invalidated embedded subtitle requires installed model',
    );
    (globalThis as any).window.ipc.invoke = async () => {
      throw new Error('IPC unavailable');
    };
    eq(
      await canStartParakeetTask([{ filePath: '/test.wav' }], true, form),
      false,
      'parakeet: unavailable status cannot start',
    );
  } finally {
    if (previousWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = previousWindow;
  }
  // 可取消 JSON 请求：重定向后的慢文件树请求仍必须响应同一个 AbortSignal。
  {
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.statusCode = 302;
        res.setHeader('Location', '/slow-tree');
        res.end();
      }
      // /slow-tree 故意不结束响应；测试必须依赖 abort 退出。
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('test server did not expose a TCP port');
      }
      const abort = new AbortController();
      let fetchError: unknown = null;
      const pending = fetchJson(`http://127.0.0.1:${address.port}/redirect`, {
        signal: abort.signal,
        timeoutMs: 2_000,
        cancelMessage: 'Download cancelled',
      }).catch((error) => {
        fetchError = error;
        return null;
      });
      await sleepMs(20);
      abort.abort();
      await pending;
      eq(
        fetchError instanceof Error ? fetchError.message : String(fetchError),
        'Download cancelled',
        'qwen download: abort survives JSON redirect and cancels tree fetch',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  // 非受限引擎不排队：未释放前重复获取也立即放行
  {
    const r1 = await acquireTranscribeSlot('builtin');
    const r2 = await acquireTranscribeSlot('cloud');
    const r3 = await acquireTranscribeSlot('localCli');
    eq(typeof r1, 'function', 'gate: builtin passes through');
    r1();
    r2();
    r3();
  }

  // 同组互斥 + FIFO：funasr 持锁时 qwen 排队，释放后按序放行
  {
    const releaseA = await acquireTranscribeSlot('funasr');
    let bAcquired = false;
    let cAcquired = false;
    const pB = acquireTranscribeSlot('qwen').then((r) => {
      bAcquired = true;
      return r;
    });
    const pC = acquireTranscribeSlot('parakeet').then((r) => {
      cAcquired = true;
      return r;
    });
    await sleepMs(20);
    eq(
      [bAcquired, cAcquired],
      [false, false],
      'gate: sherpa group is mutually exclusive while held',
    );
    releaseA();
    const releaseB = await pB;
    await sleepMs(10);
    eq(cAcquired, false, 'gate: FIFO — third waiter still queued');
    releaseB();
    const releaseC = await pC;
    releaseC();
  }

  // 跨组并行：pySidecar 与 sherpaWorker 互不阻塞
  {
    const releaseFw = await acquireTranscribeSlot('fasterWhisper');
    let sherpaAcquired = false;
    const pSherpa = acquireTranscribeSlot('funasr').then((r) => {
      sherpaAcquired = true;
      return r;
    });
    await sleepMs(10);
    eq(sherpaAcquired, true, 'gate: different executor groups run in parallel');
    releaseFw();
    (await pSherpa)();
  }

  // 排队等待可被取消：中断后抛取消错误且不再占队列
  {
    const releaseA = await acquireTranscribeSlot('fasterWhisper');
    const abort = new AbortController();
    let bError: unknown = null;
    const pB = acquireTranscribeSlot('fasterWhisper', abort.signal).catch(
      (e) => {
        bError = e;
        return null;
      },
    );
    let cAcquired = false;
    const pC = acquireTranscribeSlot('fasterWhisper').then((r) => {
      cAcquired = true;
      return r;
    });
    abort.abort();
    await pB;
    eq(
      isTaskCancelledError(bError),
      true,
      'gate: queued waiter aborts with TaskCancelledError',
    );
    eq(cAcquired, false, 'gate: later waiter unaffected by aborted one');
    releaseA();
    (await pC)();
    // 已中止的 signal 直接拒绝
    let immediateError: unknown = null;
    await acquireTranscribeSlot('fasterWhisper', abort.signal).catch((e) => {
      immediateError = e;
    });
    eq(
      isTaskCancelledError(immediateError),
      true,
      'gate: pre-aborted signal rejects immediately',
    );
  }

  // 模型目录事务提交：提交失败恢复旧目录，成功后替换旧目录。
  {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'model-atomic-'));
    const dest = nodePath.join(tmp, 'model');
    const missingStaged = nodePath.join(tmp, 'missing-stage');
    const rollbackBackup = nodePath.join(tmp, 'rollback-backup');
    fs.mkdirSync(dest);
    fs.writeFileSync(nodePath.join(dest, 'marker.txt'), 'old');
    let rollbackError: unknown = null;
    await commitStagedDirectory({
      stagedDir: missingStaged,
      destDir: dest,
      backupDir: rollbackBackup,
    }).catch((error) => {
      rollbackError = error;
    });
    eq(
      rollbackError instanceof Error,
      true,
      'atomic install: missing staging fails the commit',
    );
    eq(
      fs.readFileSync(nodePath.join(dest, 'marker.txt'), 'utf8'),
      'old',
      'atomic install: failed commit restores the existing model',
    );

    const staged = nodePath.join(tmp, 'valid-stage');
    const successBackup = nodePath.join(tmp, 'success-backup');
    fs.mkdirSync(staged);
    fs.writeFileSync(nodePath.join(staged, 'marker.txt'), 'new');
    await commitStagedDirectory({
      stagedDir: staged,
      destDir: dest,
      backupDir: successBackup,
    });
    eq(
      fs.readFileSync(nodePath.join(dest, 'marker.txt'), 'utf8'),
      'new',
      'atomic install: valid staging replaces the existing model',
    );
    eq(
      fs.existsSync(successBackup),
      false,
      'atomic install: successful commit removes the backup',
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 单连接下载：完整响应成功；截断、停滞和取消都必须可靠拒绝。
  {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'single-download-'));
    const server = http.createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'Content-Length': '5' });
        res.end('hello');
        return;
      }
      if (req.url === '/truncated') {
        res.writeHead(200, { 'Content-Length': '10' });
        res.end('short');
        return;
      }
      if (req.url === '/stall') {
        res.writeHead(200, { 'Content-Length': '5' });
        res.flushHeaders();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('test server did not expose a TCP port'));
          return;
        }
        resolve(address.port);
      });
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      const okPath = nodePath.join(tmp, 'ok.bin');
      await downloadFileSingle({
        url: `${base}/ok`,
        destPath: okPath,
        timeoutMs: 100,
      });
      eq(
        fs.readFileSync(okPath, 'utf8'),
        'hello',
        'single download: complete response closes successfully',
      );

      let truncatedError: unknown = null;
      await downloadFileSingle({
        url: `${base}/truncated`,
        destPath: nodePath.join(tmp, 'truncated.bin'),
        timeoutMs: 100,
      }).catch((error) => {
        truncatedError = error;
      });
      eq(
        truncatedError instanceof Error,
        true,
        'single download: truncated content-length is rejected',
      );

      let timeoutError: unknown = null;
      await downloadFileSingle({
        url: `${base}/stall`,
        destPath: nodePath.join(tmp, 'timeout.bin'),
        timeoutMs: 40,
      }).catch((error) => {
        timeoutError = error;
      });
      eq(
        String(timeoutError).includes('timed out'),
        true,
        'single download: stalled response hits the inactivity timeout',
      );

      const abort = new AbortController();
      let cancelError: unknown = null;
      const pending = downloadFileSingle({
        url: `${base}/stall`,
        destPath: nodePath.join(tmp, 'cancel.bin'),
        signal: abort.signal,
        timeoutMs: 1000,
      }).catch((error) => {
        cancelError = error;
      });
      setTimeout(() => abort.abort(), 20);
      await pending;
      eq(
        cancelError instanceof Error &&
          cancelError.message === SINGLE_DOWNLOAD_CANCELLED,
        true,
        'single download: abort rejects with the shared cancellation marker',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 云端服务商闸：并发上限跨调用共享
  {
    const gate = getCloudProviderGate('test-provider-a');
    gate.setLimits(2, 0);
    const r1 = await gate.acquire();
    const r2 = await gate.acquire();
    let thirdAcquired = false;
    const p3 = gate.acquire().then((r) => {
      thirdAcquired = true;
      return r;
    });
    await sleepMs(20);
    eq(thirdAcquired, false, 'cloud gate: concurrency cap holds third request');
    r1();
    const r3 = await p3;
    eq(thirdAcquired, true, 'cloud gate: slot handoff after release');
    r2();
    r3();
  }

  // 云端服务商闸：请求起始间隔 ≥ interval（跨调用生效）
  {
    const gate = getCloudProviderGate('test-provider-b');
    gate.setLimits(4, 100);
    const t0 = Date.now();
    (await gate.acquire())();
    (await gate.acquire())();
    const elapsed = Date.now() - t0;
    eq(
      elapsed >= 90,
      true,
      `cloud gate: rate interval enforced (elapsed=${elapsed}ms)`,
    );
  }

  // 云端服务商闸：等待槽位时可取消；release 幂等
  {
    const gate = getCloudProviderGate('test-provider-c');
    gate.setLimits(1, 0);
    const r1 = await gate.acquire();
    const abort = new AbortController();
    let err: unknown = null;
    const p2 = gate.acquire(abort.signal).catch((e) => {
      err = e;
      return null;
    });
    abort.abort();
    await p2;
    eq(
      isTaskCancelledError(err),
      true,
      'cloud gate: waiting acquire aborts with TaskCancelledError',
    );
    r1();
    r1(); // 幂等：重复 release 不应放大计数
    const r3 = await gate.acquire();
    let fourthAcquired = false;
    const p4 = gate.acquire().then((r) => {
      fourthAcquired = true;
      return r;
    });
    await sleepMs(20);
    eq(fourthAcquired, false, 'cloud gate: double release does not leak slots');
    r3();
    (await p4)();
  }

  // 云端服务商闸：上调并发上限立即放行等待者
  {
    const gate = getCloudProviderGate('test-provider-d');
    gate.setLimits(1, 0);
    const r1 = await gate.acquire();
    let secondAcquired = false;
    const p2 = gate.acquire().then((r) => {
      secondAcquired = true;
      return r;
    });
    await sleepMs(10);
    eq(secondAcquired, false, 'cloud gate: waiter queued at limit 1');
    gate.setLimits(2, 0);
    const r2 = await p2;
    eq(secondAcquired, true, 'cloud gate: raising limit drains waiters');
    r1();
    r2();
  }
}

function runRuntimeImportTests() {
  const tmpRoot = fs.mkdtempSync(
    nodePath.join(os.tmpdir(), 'smartsub-test-import-'),
  );

  try {
    // 1. normalizeStagingLayout: 展平单层嵌套目录
    {
      const dir = nodePath.join(tmpRoot, 'nested-layout');
      const inner = nodePath.join(dir, 'bundle');
      fs.mkdirSync(nodePath.join(inner, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(inner, 'main.py'), '# main');
      fs.writeFileSync(nodePath.join(inner, 'manifest.json'), '{}');

      normalizeStagingLayout(dir);
      eq(
        fs.existsSync(nodePath.join(dir, 'main.py')),
        true,
        'import layout: unwraps single nested dir into staging root',
      );
      eq(
        fs.existsSync(nodePath.join(dir, 'site-packages')),
        true,
        'import layout: unwrapped site-packages exists at staging root',
      );
      eq(
        fs.existsSync(inner),
        false,
        'import layout: inner wrapper dir removed after unwrap',
      );
    }

    // 2. verifyRuntimeCompatibility: 正常匹配 Windows CPU
    {
      const dir = nodePath.join(tmpRoot, 'win-cpu');
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');
      fs.writeFileSync(
        nodePath.join(dir, 'manifest.json'),
        JSON.stringify({
          platform: 'windows-x64',
          variant: 'cpu',
          engineVersion: '0.4.0',
          protocolVersion: 1,
        }),
      );

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(res.ok, true, 'verify import: windows cpu on windows passes');
      eq(res.variant, 'cpu', 'verify import: correctly identifies cpu variant');
      eq(
        res.pkgManifest?.engineVersion,
        '0.4.0',
        'verify import: reads manifest',
      );
    }

    // 3. verifyRuntimeCompatibility: 正常匹配 Windows CUDA
    {
      const dir = nodePath.join(tmpRoot, 'win-cuda');
      fs.mkdirSync(nodePath.join(dir, 'site-packages', 'nvidia'), {
        recursive: true,
      });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');
      fs.writeFileSync(
        nodePath.join(dir, 'manifest.json'),
        JSON.stringify({
          platform: 'windows-x64',
          variant: 'cuda',
          engineVersion: '0.4.0',
          protocolVersion: 1,
        }),
      );

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(res.ok, true, 'verify import: windows cuda on windows passes');
      eq(
        res.variant,
        'cuda',
        'verify import: correctly identifies cuda variant',
      );
    }

    // 4. verifyRuntimeCompatibility: 无 manifest 时由 site-packages/nvidia 推断 cuda
    {
      const dir = nodePath.join(tmpRoot, 'infer-cuda');
      fs.mkdirSync(nodePath.join(dir, 'site-packages', 'nvidia'), {
        recursive: true,
      });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(res.ok, true, 'verify import: infer cuda when nvidia dir present');
      eq(res.variant, 'cuda', 'verify import: variant inferred as cuda');
    }

    // 5. verifyRuntimeCompatibility: 平台不匹配拦截（macOS 误选 Windows 包）
    {
      const dir = nodePath.join(tmpRoot, 'platform-mismatch');
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');
      fs.writeFileSync(
        nodePath.join(dir, 'manifest.json'),
        JSON.stringify({
          platform: 'windows-x64',
          variant: 'cpu',
        }),
      );

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'macos-arm64',
        currentOs: 'darwin',
      });
      eq(res.ok, false, 'verify import: rejects platform mismatch');
      eq(
        res.error?.includes('不匹配'),
        true,
        'verify import: friendly error message on platform mismatch',
      );
    }

    // 6. verifyRuntimeCompatibility: 解释器二进制类型防呆（Windows 下仅有 bin/python3）
    {
      const dir = nodePath.join(tmpRoot, 'exe-mismatch');
      fs.mkdirSync(nodePath.join(dir, 'bin'), { recursive: true });
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'bin', 'python3'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(res.ok, false, 'verify import: rejects unix binary on windows');
      eq(
        res.error?.includes('macOS/Linux'),
        true,
        'verify import: friendly error on wrong os binary',
      );
    }

    // 7. verifyRuntimeCompatibility: macOS 不支持 CUDA
    {
      const dir = nodePath.join(tmpRoot, 'macos-cuda');
      fs.mkdirSync(nodePath.join(dir, 'bin'), { recursive: true });
      fs.mkdirSync(nodePath.join(dir, 'site-packages', 'nvidia'), {
        recursive: true,
      });
      fs.writeFileSync(nodePath.join(dir, 'bin', 'python3'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'macos-arm64',
        currentOs: 'darwin',
      });
      eq(res.ok, false, 'verify import: rejects cuda on macos');
      eq(
        res.error?.includes('不支持 CUDA'),
        true,
        'verify import: friendly error for cuda on macos',
      );
    }

    // 8. verifyRuntimeCompatibility: 协议超前不兼容拦截
    {
      const dir = nodePath.join(tmpRoot, 'protocol-mismatch');
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');
      fs.writeFileSync(
        nodePath.join(dir, 'manifest.json'),
        JSON.stringify({
          platform: 'windows-x64',
          variant: 'cpu',
          protocolVersion: 999,
        }),
      );

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(res.ok, false, 'verify import: rejects future unsupported protocol');
      eq(
        res.error?.includes('协议版本'),
        true,
        'verify import: mentions protocol version in error',
      );
    }

    // 9. buildImportedManifest 属性保留与填充
    {
      const manifest = buildImportedManifest({
        pkgManifest: {
          version: 'latest',
          platform: 'windows-x64',
          sha256: '',
          installedAt: '',
          engineVersion: '0.4.0',
          protocolVersion: 1,
          gitSha: 'abcdef1',
          builtAt: '2026-09-15T00:00:00Z',
          variant: 'cuda',
        },
        currentPlatform: 'windows-x64',
        variant: 'cuda',
        sha256: 'computed-sha256-hash',
      });
      eq(manifest.platform, 'windows-x64', 'manifest: platform set');
      eq(manifest.variant, 'cuda', 'manifest: variant set to cuda');
      eq(manifest.engineVersion, '0.4.0', 'manifest: engineVersion retained');
      eq(manifest.sha256, 'computed-sha256-hash', 'manifest: sha256 assigned');
      eq(manifest.protocolVersion, 1, 'manifest: protocolVersion retained');
      eq(manifest.gitSha, 'abcdef1', 'manifest: gitSha retained');
      eq(manifest.engineId, 'faster-whisper', 'manifest: engineId default');
    }

    // 10. 真实 .tar.gz 归档的打包、解压与校验（验证包内 manifest.json 读取）
    {
      const packDir = nodePath.join(tmpRoot, 'source-to-pack');
      fs.mkdirSync(nodePath.join(packDir, 'site-packages', 'nvidia'), {
        recursive: true,
      });
      fs.writeFileSync(nodePath.join(packDir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(packDir, 'main.py'), '# python main');
      fs.writeFileSync(
        nodePath.join(packDir, 'manifest.json'),
        JSON.stringify({
          version: 'latest',
          engineVersion: '0.4.0',
          protocolVersion: 1,
          pythonAbi: 'cp312',
          platform: 'windows-x64',
          variant: 'cuda',
        }),
      );

      const tarPath = nodePath.join(tmpRoot, 'archive.tar.gz');
      tar.create(
        {
          gzip: true,
          file: tarPath,
          sync: true,
          cwd: packDir,
        },
        ['.'],
      );

      const unpackDir = nodePath.join(tmpRoot, 'unpacked-staging');
      fs.mkdirSync(unpackDir, { recursive: true });
      tar.extract({
        file: tarPath,
        cwd: unpackDir,
        sync: true,
      });

      normalizeStagingLayout(unpackDir);
      const res = verifyRuntimeCompatibility({
        stagingDir: unpackDir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });

      eq(res.ok, true, 'tar.gz import: archive extracted and verified');
      eq(res.variant, 'cuda', 'tar.gz import: bundles cuda variant correctly');
      eq(
        res.pkgManifest?.engineVersion,
        '0.4.0',
        'tar.gz import: manifest unpacked',
      );
    }

    // 11. detectBinaryArch: 识别 Mach-O, ELF, PE 头部架构
    {
      const binDir = nodePath.join(tmpRoot, 'binary-arch-tests');
      fs.mkdirSync(binDir, { recursive: true });

      // Mach-O x64
      const machOX64 = nodePath.join(binDir, 'macho-x64');
      const b1 = Buffer.alloc(32);
      b1[0] = 0xcf;
      b1[1] = 0xfa;
      b1[2] = 0xed;
      b1[3] = 0xfe;
      b1.writeUInt32LE(0x01000007, 4);
      fs.writeFileSync(machOX64, b1);
      eq(detectBinaryArch(machOX64), 'x64', 'detectBinaryArch: mach-o x64');

      // Mach-O arm64
      const machOArm64 = nodePath.join(binDir, 'macho-arm64');
      const b2 = Buffer.alloc(32);
      b2[0] = 0xcf;
      b2[1] = 0xfa;
      b2[2] = 0xed;
      b2[3] = 0xfe;
      b2.writeUInt32LE(0x0100000c, 4);
      fs.writeFileSync(machOArm64, b2);
      eq(
        detectBinaryArch(machOArm64),
        'arm64',
        'detectBinaryArch: mach-o arm64',
      );

      // Mach-O Universal
      const machOFat = nodePath.join(binDir, 'macho-fat');
      const b3 = Buffer.alloc(32);
      b3[0] = 0xca;
      b3[1] = 0xfe;
      b3[2] = 0xba;
      b3[3] = 0xbe;
      fs.writeFileSync(machOFat, b3);
      eq(
        detectBinaryArch(machOFat),
        'universal',
        'detectBinaryArch: mach-o universal',
      );

      // ELF x64
      const elfX64 = nodePath.join(binDir, 'elf-x64');
      const b4 = Buffer.alloc(32);
      b4[0] = 0x7f;
      b4[1] = 0x45;
      b4[2] = 0x4c;
      b4[3] = 0x46;
      b4.writeUInt16LE(0x3e, 18);
      fs.writeFileSync(elfX64, b4);
      eq(detectBinaryArch(elfX64), 'x64', 'detectBinaryArch: elf x64');

      // ELF arm64
      const elfArm64 = nodePath.join(binDir, 'elf-arm64');
      const b5 = Buffer.alloc(32);
      b5[0] = 0x7f;
      b5[1] = 0x45;
      b5[2] = 0x4c;
      b5[3] = 0x46;
      b5.writeUInt16LE(0xb7, 18);
      fs.writeFileSync(elfArm64, b5);
      eq(detectBinaryArch(elfArm64), 'arm64', 'detectBinaryArch: elf arm64');

      // PE x64
      const peX64 = nodePath.join(binDir, 'pe-x64.exe');
      const b6 = Buffer.alloc(128);
      b6[0] = 0x4d;
      b6[1] = 0x5a;
      b6.writeUInt32LE(0x40, 0x3c);
      b6[0x40] = 0x50;
      b6[0x41] = 0x45;
      b6[0x42] = 0;
      b6[0x43] = 0;
      b6.writeUInt16LE(0x8664, 0x44);
      fs.writeFileSync(peX64, b6);
      eq(detectBinaryArch(peX64), 'x64', 'detectBinaryArch: pe x64');
    }

    // 12. verifyRuntimeCompatibility: 跨架构拦截（macOS arm64 拦截 x64 解释器）
    {
      const dir = nodePath.join(tmpRoot, 'arch-mismatch');
      fs.mkdirSync(nodePath.join(dir, 'bin'), { recursive: true });
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');

      const x64Bin = nodePath.join(dir, 'bin', 'python3');
      const buf = Buffer.alloc(32);
      buf[0] = 0xcf;
      buf[1] = 0xfa;
      buf[2] = 0xed;
      buf[3] = 0xfe;
      buf.writeUInt32LE(0x01000007, 4); // x86_64
      fs.writeFileSync(x64Bin, buf);

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'macos-arm64',
        currentOs: 'darwin',
        currentArch: 'arm64',
      });
      eq(res.ok, false, 'verify import: rejects arch mismatch on unix');
      eq(
        res.error?.includes('架构'),
        true,
        'verify import: error message mentions architecture',
      );
    }

    // 13. extractEmbeddedPythonVersion & 动态兜底
    {
      const dir = nodePath.join(tmpRoot, 'version-extract');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        nodePath.join(dir, '_version.py'),
        'ENGINE_VERSION = "0.9.8"\nPROTOCOL_VERSION = 1\n',
      );

      const parsed = extractEmbeddedPythonVersion(dir);
      eq(parsed.engineVersion, '0.9.8', 'version extract: engineVersion');
      eq(parsed.protocolVersion, 1, 'version extract: protocolVersion');

      const manifest = buildImportedManifest({
        pkgManifest: null,
        currentPlatform: 'windows-x64',
        variant: 'cpu',
        stagingDir: dir,
      });
      eq(
        manifest.engineVersion,
        '0.9.8',
        'buildImportedManifest: uses embedded version dynamically',
      );
    }

    // 14. 即使无 manifest.json，_version.py 协议超前也会被拦截
    {
      const dir = nodePath.join(tmpRoot, 'embedded-proto-reject');
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');
      fs.writeFileSync(
        nodePath.join(dir, '_version.py'),
        'ENGINE_VERSION = "2.0.0"\nPROTOCOL_VERSION = 99\n',
      );

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(
        res.ok,
        false,
        'verify import: rejects future protocol in _version.py',
      );
      eq(
        res.error?.includes('协议版本'),
        true,
        'verify import: mentions protocol error from _version.py',
      );
    }

    // 15. readEngineManifestFromDir
    {
      const dir = nodePath.join(tmpRoot, 'read-manifest-test');
      fs.mkdirSync(dir, { recursive: true });
      eq(
        readEngineManifestFromDir(dir),
        null,
        'readEngineManifestFromDir: null when missing',
      );

      fs.writeFileSync(
        nodePath.join(dir, 'manifest.json'),
        JSON.stringify({ engineVersion: '1.2.3', variant: 'cuda' }),
      );
      const m = readEngineManifestFromDir(dir);
      eq(m?.engineVersion, '1.2.3', 'readEngineManifestFromDir: reads version');
      eq(m?.variant, 'cuda', 'readEngineManifestFromDir: reads variant');
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Windows 非 ASCII 路径：sherpa-onnx 的 C++ 层用窄字符 API 打开文件，
// 系统代码页不是 UTF-8 时中文路径会"不存在"（`vad is nullptr` 的根因）。
// 随包的小模型（silero VAD / gtcrn）改为复制到纯 ASCII 目录后再交给原生库。
// ---------------------------------------------------------------------------
import {
  ensureNativeSafeModelPath,
  hasNonAscii,
  needsNativeSafe,
  resetNativeSafePathCacheForTest,
  stageBundledModel,
  stagingBaseDirs,
} from '../main/helpers/sherpaOnnx/nativeSafePath';

function runNativeSafePathTests(): void {
  // 1. hasNonAscii：只认真正的非 ASCII，空格 / 标点 / DEL 都不算
  eq(hasNonAscii(''), false, 'hasNonAscii: empty string');
  eq(
    hasNonAscii('C:\\Users\\bob smith\\AppData\\Roaming\\SmartSub'),
    false,
    'hasNonAscii: ASCII path with space',
  );
  eq(hasNonAscii('C:\\Users\\张三\\x.wav'), true, 'hasNonAscii: CJK');
  eq(hasNonAscii('C:\\Users\\José\\x.wav'), true, 'hasNonAscii: Latin-1');
  eq(hasNonAscii('/tmp/😀/x.wav'), true, 'hasNonAscii: astral emoji');
  eq(hasNonAscii('\u007f'), false, 'hasNonAscii: DEL is still ASCII');
  eq(hasNonAscii('\u0080'), true, 'hasNonAscii: first non-ASCII code point');

  // 2. needsNativeSafe：只在 Windows 且路径含非 ASCII 时介入
  eq(
    needsNativeSafe('C:\\Users\\张三\\m.onnx', 'win32'),
    true,
    'needsNativeSafe: win32 + CJK',
  );
  eq(
    needsNativeSafe('C:\\Users\\bob\\m.onnx', 'win32'),
    false,
    'needsNativeSafe: win32 + ASCII',
  );
  eq(
    needsNativeSafe('/Users/张三/m.onnx', 'darwin'),
    false,
    'needsNativeSafe: darwin + CJK is untouched',
  );
  eq(
    needsNativeSafe('/home/张三/m.onnx', 'linux'),
    false,
    'needsNativeSafe: linux + CJK is untouched',
  );

  // 3. stagingBaseDirs：候选顺序固定，自身含非 ASCII 的候选被剔除
  const winEnv = {
    ProgramData: 'C:\\ProgramData',
    PUBLIC: 'C:\\Users\\Public',
    SystemDrive: 'C:',
  };
  const asciiUserData = 'C:\\Users\\bob\\AppData\\Roaming\\SmartSub';
  const expectedAll = [
    nodePath.join(asciiUserData, 'native-models'),
    nodePath.join('C:\\ProgramData', 'SmartSub', 'native-models'),
    nodePath.join('C:\\Users\\Public', 'SmartSub', 'native-models'),
    nodePath.join('C:', 'SmartSub', 'native-models'),
  ];
  eq(
    stagingBaseDirs({
      platform: 'win32',
      userDataDir: asciiUserData,
      env: winEnv,
    }),
    expectedAll,
    'stagingBaseDirs: userData first, then ProgramData / Public / SystemDrive',
  );
  eq(
    stagingBaseDirs({
      platform: 'win32',
      userDataDir: 'C:\\Users\\张三\\AppData\\Roaming\\SmartSub',
      env: winEnv,
    }),
    expectedAll.slice(1),
    'stagingBaseDirs: a CJK userData directory is dropped',
  );
  eq(
    stagingBaseDirs({
      platform: 'win32',
      userDataDir: asciiUserData,
      env: { ...winEnv, ProgramData: 'D:\\数据' },
    }),
    [expectedAll[0], expectedAll[2], expectedAll[3]],
    'stagingBaseDirs: a CJK ProgramData is dropped',
  );
  eq(
    stagingBaseDirs({ platform: 'win32', env: { SystemDrive: 'C:' } }),
    [expectedAll[3]],
    'stagingBaseDirs: missing env vars / userData are skipped',
  );
  eq(
    stagingBaseDirs({
      platform: 'win32',
      userDataDir: nodePath.join('C:\\ProgramData', 'SmartSub'),
      env: { ProgramData: 'C:\\ProgramData' },
    }),
    [nodePath.join('C:\\ProgramData', 'SmartSub', 'native-models')],
    'stagingBaseDirs: duplicate candidates are collapsed',
  );
  eq(
    stagingBaseDirs({
      platform: 'darwin',
      userDataDir: asciiUserData,
      env: winEnv,
    }),
    [],
    'stagingBaseDirs: nothing to stage to on non-Windows',
  );

  // 4. stageBundledModel：真实文件系统（用 JS fs 建中文目录，所有平台都能建）
  const tmpRoot = fs.mkdtempSync(
    nodePath.join(os.tmpdir(), 'smartsub-native-safe-'),
  );
  try {
    const cjkDir = nodePath.join(tmpRoot, '中文用户-测试');
    fs.mkdirSync(cjkDir, { recursive: true });
    const model = nodePath.join(cjkDir, 'silero_vad.onnx');
    const modelBytes = Buffer.from(
      Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) & 0xff),
    );
    fs.writeFileSync(model, modelBytes);

    const baseA = nodePath.join(tmpRoot, 'stage-a');
    const baseB = nodePath.join(tmpRoot, 'stage-b');
    const logs: Array<{ message: string; level: string }> = [];
    const log = (message: string, level: string) =>
      logs.push({ message, level });
    const opts = { platform: 'win32' as const, baseDirs: [baseA, baseB], log };

    // 4a. ASCII 源路径与非 Windows 平台：原样返回，不创建任何目录
    const asciiModel = nodePath.join(tmpRoot, 'plain.onnx');
    fs.writeFileSync(asciiModel, modelBytes);
    eq(
      ensureNativeSafeModelPath(asciiModel, opts),
      asciiModel,
      'ensureNativeSafeModelPath: ASCII path is returned untouched',
    );
    eq(
      ensureNativeSafeModelPath(model, { ...opts, platform: 'darwin' }),
      model,
      'ensureNativeSafeModelPath: non-Windows is returned untouched',
    );
    eq(
      ensureNativeSafeModelPath('', opts),
      '',
      'ensureNativeSafeModelPath: empty path is returned untouched',
    );
    eq(
      fs.existsSync(baseA),
      false,
      'ensureNativeSafeModelPath: nothing is staged when not needed',
    );

    // 4b. 首次暂存：复制到 <base>/<hash16>/<name>，内容一致，没有残留 tmp
    resetNativeSafePathCacheForTest();
    const staged = ensureNativeSafeModelPath(model, opts);
    eq(
      nodePath.dirname(nodePath.dirname(staged)),
      baseA,
      'stageBundledModel: lands under the first base directory',
    );
    eq(
      /^[0-9a-f]{16}$/.test(nodePath.basename(nodePath.dirname(staged))),
      true,
      'stageBundledModel: content-addressed directory name',
    );
    eq(
      nodePath.basename(staged),
      'silero_vad.onnx',
      'stageBundledModel: keeps the ASCII file name',
    );
    eq(
      fs.readFileSync(staged).equals(modelBytes),
      true,
      'stageBundledModel: staged copy has identical content',
    );
    eq(
      fs.readdirSync(nodePath.dirname(staged)),
      ['silero_vad.onnx'],
      'stageBundledModel: no temporary files are left behind',
    );
    eq(
      logs.filter((l) => l.level === 'info').length,
      1,
      'stageBundledModel: logs the staging once',
    );

    // 4c. 同一进程内再次调用：走缓存，不再记日志
    eq(
      ensureNativeSafeModelPath(model, opts),
      staged,
      'stageBundledModel: cached within the process',
    );
    eq(
      logs.filter((l) => l.level === 'info').length,
      1,
      'stageBundledModel: cached call does not log again',
    );

    // 4d. 新进程（清缓存）：副本完好则不重写
    fs.utimesSync(staged, 1000, 1000);
    const mtimeBefore = fs.statSync(staged).mtimeMs;
    resetNativeSafePathCacheForTest();
    eq(
      ensureNativeSafeModelPath(model, opts),
      staged,
      'stageBundledModel: idempotent across processes (same path)',
    );
    eq(
      fs.statSync(staged).mtimeMs,
      mtimeBefore,
      'stageBundledModel: an intact copy is not rewritten',
    );

    // 4e. 副本被篡改（同尺寸）/ 被截断 / 被删除：重建为正确内容
    fs.writeFileSync(staged, Buffer.alloc(modelBytes.length, 0x41));
    resetNativeSafePathCacheForTest();
    eq(
      ensureNativeSafeModelPath(model, opts),
      staged,
      'stageBundledModel: tampered copy -> same path',
    );
    eq(
      fs.readFileSync(staged).equals(modelBytes),
      true,
      'stageBundledModel: tampered copy is rebuilt',
    );
    fs.writeFileSync(staged, modelBytes.subarray(0, 100));
    resetNativeSafePathCacheForTest();
    ensureNativeSafeModelPath(model, opts);
    eq(
      fs.readFileSync(staged).equals(modelBytes),
      true,
      'stageBundledModel: truncated copy is rebuilt',
    );
    fs.rmSync(staged);
    eq(
      ensureNativeSafeModelPath(model, opts),
      staged,
      'stageBundledModel: deleted copy is re-staged even when cached',
    );
    eq(
      fs.readFileSync(staged).equals(modelBytes),
      true,
      'stageBundledModel: deleted copy is restored',
    );

    // 4f. 不同内容、同文件名：落在不同目录（内容寻址，更新随包模型时不会拿到旧副本）
    const model2Dir = nodePath.join(tmpRoot, '另一个目录');
    fs.mkdirSync(model2Dir, { recursive: true });
    const model2 = nodePath.join(model2Dir, 'silero_vad.onnx');
    fs.writeFileSync(model2, Buffer.concat([modelBytes, Buffer.from('v2')]));
    const staged2 = ensureNativeSafeModelPath(model2, opts);
    eq(
      staged2 === staged,
      false,
      'stageBundledModel: different content maps to a different directory',
    );

    // 4g. 首选目录不可用（路径上有个普通文件挡着）：回退到下一个候选
    resetNativeSafePathCacheForTest();
    const blocker = nodePath.join(tmpRoot, 'blocked-base');
    fs.writeFileSync(blocker, 'not a directory');
    const fallback = ensureNativeSafeModelPath(model, {
      ...opts,
      baseDirs: [blocker, baseB],
    });
    eq(
      nodePath.dirname(nodePath.dirname(fallback)),
      baseB,
      'stageBundledModel: falls back to the next base directory',
    );
    eq(
      fs.readFileSync(fallback).equals(modelBytes),
      true,
      'stageBundledModel: fallback copy has identical content',
    );

    // 4h. 所有候选都失败：返回原路径并给出 warning（行为不比修复前更差）
    resetNativeSafePathCacheForTest();
    logs.length = 0;
    eq(
      ensureNativeSafeModelPath(model, { ...opts, baseDirs: [blocker] }),
      model,
      'stageBundledModel: every base failed -> original path',
    );
    eq(
      logs.some((l) => l.level === 'warning' && l.message.includes(model)),
      true,
      'stageBundledModel: every base failed -> warning mentions the model',
    );
    resetNativeSafePathCacheForTest();
    eq(
      ensureNativeSafeModelPath(model, { ...opts, baseDirs: [] }),
      model,
      'stageBundledModel: no candidate directory -> original path',
    );

    // 4i. 源文件不存在 / 过大：不抛错，原路径交给原生库自己报错
    resetNativeSafePathCacheForTest();
    const missing = nodePath.join(cjkDir, 'missing.onnx');
    eq(
      ensureNativeSafeModelPath(missing, opts),
      missing,
      'stageBundledModel: missing source -> original path',
    );
    eq(
      ensureNativeSafeModelPath(model, { ...opts, maxBytes: 16 }),
      model,
      'stageBundledModel: oversized source is never staged',
    );

    // 4j. 非 ASCII 文件名被换成 ASCII，扩展名保留
    const cjkNamed = nodePath.join(cjkDir, '模型.onnx');
    fs.writeFileSync(cjkNamed, modelBytes);
    resetNativeSafePathCacheForTest();
    const stagedNamed = stageBundledModel(cjkNamed, opts);
    eq(
      hasNonAscii(nodePath.basename(stagedNamed)),
      false,
      'stageBundledModel: file name is made ASCII',
    );
    eq(
      nodePath.extname(stagedNamed),
      '.onnx',
      'stageBundledModel: extension is preserved',
    );
    eq(
      fs.readFileSync(stagedNamed).equals(modelBytes),
      true,
      'stageBundledModel: renamed copy has identical content',
    );
  } finally {
    resetNativeSafePathCacheForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runNativeSafePathTests();

// ---------------------------------------------------------------------------
// 内置 whisper.cpp 在 Windows 上的非 ASCII 音频路径：
// addon 用 miniaudio 的窄字符 API 解码文件，路径打不开时只打印
// `failed to read audio file` 然后以 0 段结果「成功」返回（静默失败）。
// 这种路径改由 JS 解码，以 pcmf32（Float32Array）喂给 addon。
// ---------------------------------------------------------------------------
import {
  PCM_INPUT_CHUNK_PLAN,
  adaptWhisperAudioInput,
  needsPcmInput,
  readPcm16Wav,
} from '../main/helpers/engines/whisperAudioInput';

function runWhisperAudioInputTests(): void {
  const wavBytes = (
    samples: number[],
    opts: {
      sampleRate?: number;
      channels?: number;
      format?: number;
      bits?: number;
      listChunk?: boolean;
      declaredDataBytes?: number;
    } = {},
  ): Buffer => {
    const {
      sampleRate = 16000,
      channels = 1,
      format = 1,
      bits = 16,
      listChunk = false,
      declaredDataBytes,
    } = opts;
    const data = Buffer.alloc(samples.length * (bits / 8));
    samples.forEach((value, i) => {
      if (bits === 16) data.writeInt16LE(value, i * 2);
      else if (bits === 8) data.writeUInt8(value, i);
      else data.writeFloatLE(value, i * 4);
    });
    const blockAlign = (channels * bits) / 8;
    const fmt = Buffer.alloc(24);
    fmt.write('fmt ', 0, 'ascii');
    fmt.writeUInt32LE(16, 4);
    fmt.writeUInt16LE(format, 8);
    fmt.writeUInt16LE(channels, 10);
    fmt.writeUInt32LE(sampleRate, 12);
    fmt.writeUInt32LE(sampleRate * blockAlign, 16);
    fmt.writeUInt16LE(blockAlign, 20);
    fmt.writeUInt16LE(bits, 22);
    // 奇数长度的 LIST 块（7 字节 + 1 字节补位），用来验证块对齐
    const list = listChunk
      ? Buffer.concat([
          Buffer.from('LIST', 'ascii'),
          Buffer.from([7, 0, 0, 0]),
          Buffer.from('INFOabc', 'ascii'),
          Buffer.alloc(1),
        ])
      : Buffer.alloc(0);
    const dataHead = Buffer.alloc(8);
    dataHead.write('data', 0, 'ascii');
    dataHead.writeUInt32LE(declaredDataBytes ?? data.length, 4);
    const body = Buffer.concat([
      Buffer.from('WAVE', 'ascii'),
      fmt,
      list,
      dataHead,
      data,
    ]);
    const riffHead = Buffer.alloc(8);
    riffHead.write('RIFF', 0, 'ascii');
    riffHead.writeUInt32LE(body.length, 4);
    return Buffer.concat([riffHead, body]);
  };

  // 1. needsPcmInput：与原生库打不开的路径同一判据
  eq(
    needsPcmInput('C:\\Users\\张三\\t.wav', 'win32'),
    true,
    'needsPcmInput: win32 + CJK',
  );
  eq(
    needsPcmInput('C:\\Users\\bob\\t.wav', 'win32'),
    false,
    'needsPcmInput: win32 + ASCII',
  );
  eq(
    needsPcmInput('/Users/张三/t.wav', 'darwin'),
    false,
    'needsPcmInput: darwin + CJK',
  );
  eq(needsPcmInput('', 'win32'), false, 'needsPcmInput: empty path');
  for (const [length, expected] of [
    [259, false],
    [260, true],
    [262, true],
    [320, true],
  ] as const) {
    const file = 'C:\\' + 'a'.repeat(length - 7) + '.wav';
    eq(
      needsPcmInput(file, 'win32'),
      expected,
      `needsPcmInput: Windows ASCII path of ${length} characters`,
    );
    eq(
      needsPcmInput(file, 'darwin'),
      false,
      `needsPcmInput: macOS path of ${length} characters`,
    );
    eq(
      needsPcmInput(file, 'linux'),
      false,
      `needsPcmInput: Linux path of ${length} characters`,
    );
  }
  eq(
    needsPcmInput(undefined as unknown as string, 'win32'),
    false,
    'needsPcmInput: missing path',
  );

  // 2. 分片计划：兜底路径把单次转写的上限从 4 小时降到 1 小时
  eq(
    planEvenChunkTargets(3600, PCM_INPUT_CHUNK_PLAN).length,
    0,
    'PCM chunk plan: 1h stays single pass',
  );
  eq(
    planEvenChunkTargets(3601, PCM_INPUT_CHUNK_PLAN).length,
    2,
    'PCM chunk plan: just over 1h -> 3 chunks of <= 30 min',
  );
  eq(
    planEvenChunkTargets(7200, PCM_INPUT_CHUNK_PLAN).length,
    3,
    'PCM chunk plan: 2h -> 4 chunks',
  );
  eq(
    planEvenChunkTargets(7200).length,
    0,
    'default chunk plan is untouched (2h is still a single pass)',
  );

  const tmpRoot = fs.mkdtempSync(
    nodePath.join(os.tmpdir(), 'smartsub-whisper-pcm-'),
  );
  try {
    const cjkDir = nodePath.join(tmpRoot, '中文用户-测试');
    fs.mkdirSync(cjkDir, { recursive: true });

    // 3. readPcm16Wav：与 sherpa wav-io 同口径（/32768、取第一声道）
    const mono = nodePath.join(cjkDir, 'mono.wav');
    fs.writeFileSync(mono, wavBytes([0, 16384, -16384, 32767, -32768]));
    const monoPcm = readPcm16Wav(mono);
    eq(monoPcm?.sampleRate, 16000, 'readPcm16Wav: sample rate');
    eq(
      monoPcm?.samples instanceof Float32Array,
      true,
      'readPcm16Wav: returns a Float32Array',
    );
    eq(
      Array.from(monoPcm?.samples ?? []),
      [0, 0.5, -0.5, 32767 / 32768, -1],
      'readPcm16Wav: 16-bit PCM is normalised by 32768',
    );

    const stereo = nodePath.join(cjkDir, 'stereo.wav');
    fs.writeFileSync(
      stereo,
      wavBytes([16384, -16384, 8192, -8192], { channels: 2 }),
    );
    eq(
      Array.from(readPcm16Wav(stereo)?.samples ?? []),
      [0.5, 0.25],
      'readPcm16Wav: keeps the first channel only',
    );

    const withList = nodePath.join(cjkDir, 'list.wav');
    fs.writeFileSync(withList, wavBytes([16384, -16384], { listChunk: true }));
    eq(
      Array.from(readPcm16Wav(withList)?.samples ?? []),
      [0.5, -0.5],
      'readPcm16Wav: skips an odd-sized LIST chunk',
    );

    const streamed = nodePath.join(cjkDir, 'streamed.wav');
    fs.writeFileSync(
      streamed,
      wavBytes([100, 200, 300], { declaredDataBytes: 0xffffffff }),
    );
    eq(
      readPcm16Wav(streamed)?.samples.length,
      3,
      'readPcm16Wav: an over-declared data size falls back to the file size',
    );

    const rate44k = nodePath.join(cjkDir, '44k.wav');
    fs.writeFileSync(rate44k, wavBytes([1, 2, 3], { sampleRate: 44100 }));
    eq(
      readPcm16Wav(rate44k)?.sampleRate,
      44100,
      'readPcm16Wav: reports the real sample rate',
    );

    const float = nodePath.join(cjkDir, 'float.wav');
    fs.writeFileSync(float, wavBytes([0.25], { format: 3, bits: 32 }));
    eq(readPcm16Wav(float), null, 'readPcm16Wav: float wav -> null');
    const eightBit = nodePath.join(cjkDir, '8bit.wav');
    fs.writeFileSync(eightBit, wavBytes([128], { bits: 8 }));
    eq(readPcm16Wav(eightBit), null, 'readPcm16Wav: 8-bit wav -> null');
    const garbage = nodePath.join(cjkDir, 'garbage.wav');
    fs.writeFileSync(garbage, 'definitely not a wav file');
    eq(readPcm16Wav(garbage), null, 'readPcm16Wav: not a RIFF file -> null');
    eq(
      readPcm16Wav(nodePath.join(cjkDir, 'missing.wav')),
      null,
      'readPcm16Wav: unreadable file -> null',
    );

    // 4. adaptWhisperAudioInput：只改 fname_inp / pcmf32，其余参数原样保留
    const abort = new AbortController();
    const baseParams = {
      language: 'en',
      model: 'ggml-tiny.bin',
      fname_inp: mono,
      use_gpu: false,
      signal: abort.signal,
      progress_callback: () => undefined,
    };
    const logs: Array<{ message: string; level: string }> = [];
    const log = (message: string, level: string) =>
      logs.push({ message, level });

    const adapted = adaptWhisperAudioInput(baseParams, {
      platform: 'win32',
      log,
    }) as typeof baseParams & { pcmf32?: Float32Array };
    eq(adapted.fname_inp, '', 'adapt: fname_inp becomes an empty string');
    eq(
      Array.from(adapted.pcmf32 ?? []),
      [0, 0.5, -0.5, 32767 / 32768, -1],
      'adapt: pcmf32 carries the decoded audio',
    );
    eq(
      adapted.signal === abort.signal &&
        adapted.progress_callback === baseParams.progress_callback &&
        adapted.language === 'en' &&
        adapted.model === 'ggml-tiny.bin' &&
        adapted.use_gpu === false,
      true,
      'adapt: every other parameter is preserved',
    );
    eq(baseParams.fname_inp, mono, 'adapt: the input object is not mutated');
    const longDirectory = nodePath.join(
      tmpRoot,
      'a'.repeat(80),
      'b'.repeat(80),
      'c'.repeat(80),
    );
    fs.mkdirSync(longDirectory, { recursive: true });
    const longFile = nodePath.join(longDirectory, 'tempAudioFile.wav');
    fs.writeFileSync(longFile, wavBytes([0, 16384, -16384]));
    const longParams = { ...baseParams, fname_inp: longFile };
    const longAdapted = adaptWhisperAudioInput(longParams, {
      platform: 'win32',
    });
    eq(longAdapted.fname_inp, '', 'adapt: long ASCII path uses PCM input');
    eq(
      Array.from((longAdapted.pcmf32 as Float32Array) ?? []),
      [0, 0.5, -0.5],
      'adapt: long path preserves audio samples',
    );
    eq(
      longParams.fname_inp,
      longFile,
      'adapt: long path input object is not mutated',
    );
    eq(
      logs.filter((l) => l.level === 'info').length,
      1,
      'adapt: logs once that the PCM buffer is used',
    );

    // 不需要 / 不适用：原样返回同一个对象
    const asciiParams = {
      ...baseParams,
      fname_inp: nodePath.join(tmpRoot, 'a.wav'),
    };
    fs.writeFileSync(asciiParams.fname_inp, wavBytes([1, 2, 3]));
    eq(
      adaptWhisperAudioInput(asciiParams, { platform: 'win32', log }) ===
        asciiParams,
      true,
      'adapt: ASCII path -> untouched',
    );
    eq(
      adaptWhisperAudioInput(baseParams, { platform: 'darwin', log }) ===
        baseParams,
      true,
      'adapt: non-Windows -> untouched',
    );
    const alreadyBuffer = { ...baseParams, pcmf32: new Float32Array(4) };
    eq(
      adaptWhisperAudioInput(alreadyBuffer, { platform: 'win32', log }) ===
        alreadyBuffer,
      true,
      'adapt: caller-supplied pcmf32 -> untouched',
    );
    const noInput = { language: 'en' };
    eq(
      adaptWhisperAudioInput(noInput, { platform: 'win32', log }) === noInput,
      true,
      'adapt: no fname_inp -> untouched',
    );

    // 解不了（缺文件 / 不是 16 kHz / 空音频 / 非 PCM16）：保持原参数，给 warning，不比修复前更差
    logs.length = 0;
    for (const [name, file] of [
      ['missing file', nodePath.join(cjkDir, 'missing.wav')],
      ['44.1 kHz audio', rate44k],
      ['float wav', float],
      ['not a wav', garbage],
    ] as const) {
      const params = { ...baseParams, fname_inp: file };
      eq(
        adaptWhisperAudioInput(params, { platform: 'win32', log }) === params,
        true,
        `adapt: ${name} -> untouched`,
      );
    }
    eq(
      logs.filter((l) => l.level === 'warning').length,
      4,
      'adapt: every undecodable input is reported as a warning',
    );
    const emptyWav = nodePath.join(cjkDir, 'empty.wav');
    fs.writeFileSync(emptyWav, wavBytes([]));
    const emptyParams = { ...baseParams, fname_inp: emptyWav };
    eq(
      adaptWhisperAudioInput(emptyParams, { platform: 'win32', log }) ===
        emptyParams,
      true,
      'adapt: zero-length audio -> untouched',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runWhisperAudioInputTests();

// ---------------------------------------------------------------------------
// sherpa 原生库的"静默失败"：VAD 构造函数配置校验失败时不抛错，只往 stderr 写原因，
// 之后每次使用都打印 `vad is nullptr` 并得到零个语音段。把它转成带原因的明确错误，
// 路径含非 ASCII 时再给出处理建议。
// ---------------------------------------------------------------------------
import {
  NativeStderrWatch,
  collectNativePaths,
  describeNullVad,
  withNonAsciiPathHint,
} from '../main/helpers/sherpaOnnx/nativeFailure';

function runNativeFailureTests(): void {
  // 真实 Windows 现场（GitHub Actions windows-latest，ACP 1252，路径含中文）逐字摘录
  const WIN_REASON =
    "D:\\a\\sherpa-onnx\\sherpa-onnx\\sherpa-onnx\\csrc\\silero-vad-model-config.cc:Validate:60 Silero vad model file 'D:\\a\\_temp\\smartsub\\中文用户-测试\\silero_vad.onnx' does not exist";
  const WIN_GENERIC =
    'D:\\a\\sherpa-onnx\\sherpa-onnx\\sherpa-onnx\\c-api\\c-api.cc:SherpaOnnxCreateVoiceActivityDetector:1330 Errors in config';
  const REASON_TEXT =
    "Silero vad model file 'D:\\a\\_temp\\smartsub\\中文用户-测试\\silero_vad.onnx' does not exist";

  // 1. NativeStderrWatch：计数 + 原因快照
  {
    const watch = new NativeStderrWatch();
    watch.push(WIN_REASON);
    watch.push(WIN_GENERIC);
    for (let i = 0; i < 643; i++) watch.push('vad is nullptr');
    eq(
      watch.nullVadCount,
      643,
      'native failure: counts every `vad is nullptr` line',
    );
    eq(
      Array.from(watch.nullVadReasons),
      [REASON_TEXT],
      'native failure: reason = the specific line without the source location, generic "Errors in config" dropped',
    );
  }
  {
    const watch = new NativeStderrWatch();
    watch.push(WIN_GENERIC);
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ['Errors in config'],
      'native failure: the generic line is kept when it is the only explanation',
    );
  }
  {
    const watch = new NativeStderrWatch();
    watch.push(
      "/home/runner/work/sherpa-onnx/sherpa-onnx/sherpa-onnx/csrc/silero-vad-model-config.cc:Validate:60 Silero vad model file '/m/silero_vad.onnx' does not exist",
    );
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ["Silero vad model file '/m/silero_vad.onnx' does not exist"],
      'native failure: POSIX style source location is stripped too',
    );
  }
  {
    const watch = new NativeStderrWatch();
    watch.push('plain failure text without a source location: failed to open');
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ['plain failure text without a source location: failed to open'],
      'native failure: a line without source location is kept verbatim',
    );
  }
  {
    const watch = new NativeStderrWatch();
    watch.push('onnxruntime: initialising provider cpu');
    watch.push('   ');
    watch.push('');
    watch.push('VAD IS NULLPTR');
    eq(
      watch.nullVadCount,
      1,
      'native failure: match is case-insensitive and blank lines are ignored',
    );
    eq(
      Array.from(watch.nullVadReasons),
      [],
      'native failure: unrelated lines are not reported as the reason',
    );
  }
  {
    const watch = new NativeStderrWatch();
    watch.push('first.cc:Validate:1 first thing does not exist');
    watch.push('second.cc:Validate:2 second thing does not exist');
    watch.push('third.cc:Validate:3 third thing does not exist');
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ['second thing does not exist', 'third thing does not exist'],
      'native failure: at most two reasons, the most recent ones, in order',
    );
    watch.push('later.cc:Validate:9 later thing does not exist');
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ['second thing does not exist', 'third thing does not exist'],
      'native failure: the reason snapshot belongs to the first failure and is not overwritten',
    );
    eq(
      watch.nullVadCount,
      2,
      'native failure: counting continues after the snapshot',
    );
  }
  {
    const watch = new NativeStderrWatch();
    for (let i = 0; i < 500; i++) watch.push(`noise line ${i}`);
    watch.push("x.cc:Validate:1 model 'a' does not exist");
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ["model 'a' does not exist"],
      'native failure: a long stretch of unrelated stderr does not hide the reason',
    );
    watch.reset();
    eq(
      [watch.nullVadCount, Array.from(watch.nullVadReasons)],
      [0, []],
      'native failure: reset clears the count and the reasons',
    );
    watch.push('vad is nullptr');
    eq(
      [watch.nullVadCount, Array.from(watch.nullVadReasons)],
      [1, []],
      'native failure: nothing from before the reset leaks into the next failure',
    );
  }

  // 2. describeNullVad：错误文案
  const cjkVad = 'C:\\Users\\张三\\AppData\\Local\\SmartSub\\silero_vad.onnx';
  const zhWin = describeNullVad({
    reasons: [REASON_TEXT],
    paths: [cjkVad],
    language: 'zh',
    platform: 'win32',
  });
  eq(
    zhWin.startsWith('本地语音活动检测（VAD）模型加载失败'),
    true,
    'native failure: zh message names the VAD model',
  );
  eq(
    zhWin.includes(REASON_TEXT),
    true,
    'native failure: zh message carries the native reason',
  );
  eq(
    zhWin.includes('统一存储目录'),
    true,
    'native failure: zh message points at the unified storage directory when the path is non-ASCII on Windows',
  );
  const enWin = describeNullVad({
    reasons: [REASON_TEXT],
    paths: [cjkVad],
    language: 'en',
    platform: 'win32',
  });
  eq(
    enWin.startsWith(
      'The local voice activity detection (VAD) model failed to load',
    ),
    true,
    'native failure: en message names the VAD model',
  );
  eq(
    enWin.includes('Unified Storage Directory'),
    true,
    'native failure: en message carries the hint',
  );
  const asciiOnly = describeNullVad({
    reasons: [REASON_TEXT],
    paths: ['C:\\SmartSub\\silero_vad.onnx'],
    language: 'en',
    platform: 'win32',
  });
  eq(
    asciiOnly.includes('Unified Storage Directory'),
    false,
    'native failure: no path hint when every path is ASCII',
  );
  const macCjk = describeNullVad({
    reasons: [],
    paths: ['/Users/张三/silero_vad.onnx'],
    language: 'en',
    platform: 'darwin',
  });
  eq(
    macCjk,
    'The local voice activity detection (VAD) model failed to load, so no speech could be detected.',
    'native failure: no reason and no hint -> a clean sentence, and no hint off Windows',
  );
  eq(
    describeNullVad({
      reasons: [],
      paths: [],
      language: 'zh',
      platform: 'linux',
    }),
    '本地语音活动检测（VAD）模型加载失败，无法检测语音。',
    'native failure: zh sentence without reason',
  );

  // 3. withNonAsciiPathHint：只在"原生库打不开文件"类失败 + Windows + 非 ASCII 路径时追加
  const cjkModel = 'D:\\模型\\sense-voice\\model.onnx';
  const hinted = withNonAsciiPathHint('Please check your config!', [cjkModel], {
    language: 'en',
    platform: 'win32',
  });
  eq(
    hinted.startsWith('Please check your config! ') &&
      hinted.includes('Unified Storage Directory'),
    true,
    'native failure: "Please check your config!" gets the hint appended',
  );
  eq(
    withNonAsciiPathHint('Please check your config!', [cjkModel], {
      language: 'zh',
      platform: 'win32',
    }).includes('统一存储目录'),
    true,
    'native failure: zh hint',
  );
  eq(
    withNonAsciiPathHint(
      "TypeError: Failed to read 'D:\\音频\\a.wav'",
      ['D:\\音频\\a.wav'],
      {
        language: 'en',
        platform: 'win32',
      },
    ).includes('Unified Storage Directory'),
    true,
    'native failure: a "Failed to read" error gets the hint',
  );
  eq(
    withNonAsciiPathHint('Please check your config!', ['D:\\models\\m.onnx'], {
      language: 'en',
      platform: 'win32',
    }),
    'Please check your config!',
    'native failure: ASCII paths -> message unchanged',
  );
  eq(
    withNonAsciiPathHint('Please check your config!', [cjkModel], {
      language: 'en',
      platform: 'darwin',
    }),
    'Please check your config!',
    'native failure: non-Windows -> message unchanged',
  );
  eq(
    withNonAsciiPathHint('Please check your config!', [], {
      language: 'en',
      platform: 'win32',
    }),
    'Please check your config!',
    'native failure: no paths -> message unchanged',
  );
  for (const message of [
    'cancelled',
    'ASR worker is busy',
    'denoise produced empty audio',
  ]) {
    eq(
      withNonAsciiPathHint(message, [cjkModel], {
        language: 'en',
        platform: 'win32',
      }),
      message,
      `native failure: unrelated error "${message}" is left alone`,
    );
  }
  eq(
    withNonAsciiPathHint(hinted, [cjkModel], {
      language: 'en',
      platform: 'win32',
    }),
    hinted,
    'native failure: the hint is never appended twice',
  );

  // 4. collectNativePaths：递归收集请求里的字符串
  eq(
    collectNativePaths('a', undefined, null, { x: 'b', y: { z: 'c' }, n: 3 }, [
      'd',
      1,
      ['e'],
    ]),
    ['a', 'b', 'c', 'd', 'e'],
    'native failure: collects nested string values only',
  );
  {
    const cyclic: Record<string, unknown> = { path: 'p' };
    cyclic.self = cyclic;
    eq(
      collectNativePaths(cyclic).includes('p'),
      true,
      'native failure: a cyclic structure does not hang the collector',
    );
  }
}

runNativeFailureTests();

runRuntimeImportTests();

runAsyncConcurrencyTests()
  .catch((error) => {
    failed++;
    console.error(`✗ async concurrency tests crashed: ${error}`);
  })
  .finally(() => {
    console.log(`\nengine unit tests: ${passed} passed, ${failed} failed`);
    if (failed > 0) {
      process.exit(1);
    }
  });
