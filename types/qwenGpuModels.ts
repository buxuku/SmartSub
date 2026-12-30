import type { QwenGpuModelSource } from './engine';

export type GpuModelFamily = 'qwen3' | 'canary' | 'firered2' | 'omniasr';
export type GpuModelArchitecture =
  | 'qwen3-asr'
  | 'canary-qwen'
  | 'firered2-aed'
  | 'firered2-llm'
  | 'omniasr-ctc'
  | 'omniasr-llm';

export interface QwenGpuPlatformSupport {
  supported: boolean;
  reason?: 'unsupported_platform' | 'unsupported_arch';
}

/**
 * 统一平台支持判断（主进程安装/下载入口、status IPC 与渲染层共用）。
 * 首版运行时仅打包 Windows x64 Python 3.12 + CUDA wheel。
 */
export function getQwenGpuPlatformSupport(
  platform: string | null | undefined = typeof process !== 'undefined'
    ? process.platform
    : undefined,
  arch: string | null | undefined = typeof process !== 'undefined'
    ? process.arch
    : undefined,
): QwenGpuPlatformSupport {
  if (platform !== 'win32') {
    return { supported: false, reason: 'unsupported_platform' };
  }
  if (arch && arch !== 'x64') {
    return { supported: false, reason: 'unsupported_arch' };
  }
  return { supported: true };
}

/** 安装前分项体积估算（按 Windows x64 / Python 3.12 wheel 与模型清单实测估算）。 */
export const QWEN_GPU_RUNTIME_COST = {
  downloadLabel: '~2.9 GiB',
  extractedLabel: '~5.1 GiB',
} as const;

export const QWEN_GPU_DEFAULT_BUNDLE_COST = {
  downloadLabel: '~9.0 GiB',
  extractedLabel: '~11.2 GiB',
} as const;

export const QWEN_GPU_ALIGNER_SIZE_LABEL = '~1.71 GiB';

export interface GpuModelCatalogItem {
  id: string;
  family: GpuModelFamily;
  arch: GpuModelArchitecture;
  displayName: string;
  sizeLabel: string;
  sizeBytes: number;
  releasedAt: string;
  speed: 1 | 2 | 3 | 4 | 5;
  quality: 1 | 2 | 3 | 4 | 5;
  recommended?: boolean;
  badges: readonly string[];
  asrRepo: string;
  asrDirName: string;
  alignerRepo?: string;
  alignerDirName?: string;
  tokenizerRepo?: string;
  tokenizerDirName?: string;
  sources: readonly QwenGpuModelSource[];
  supportsForcedAligner: boolean;
  supportsContextBias: boolean;
  supportsLlmDecoding: boolean;
  /** 是否真实支持采样参数（temperature / top_p）。FireRedASR2-LLM 使用束搜索，不支持采样。 */
  supportsSamplingParams: boolean;
}

export const DEFAULT_QWEN_GPU_MODEL_ID = 'qwen3-asr-1.7b-aligned';

/**
 * 本地 GPU 大模型统一目录（PyTorch CUDA）：
 * 合并 Qwen3-ASR、NVIDIA Canary-Qwen-2.5B、FireRedASR2 与 Meta Omnilingual ASR 系列。
 * 各系列严格按体积从小到大排序。
 */
export const QWEN_GPU_MODEL_CATALOG: readonly GpuModelCatalogItem[] = [
  // ---- Qwen3-ASR 系列（从小到大）----
  {
    id: 'qwen3-asr-0.6b-aligned',
    family: 'qwen3',
    arch: 'qwen3-asr',
    displayName: 'Qwen3-ASR-0.6B + ForcedAligner-0.6B',
    sizeLabel: '~3.5 GB',
    sizeBytes: 3.46 * 1024 ** 3,
    releasedAt: '2026-01',
    speed: 5,
    quality: 4,
    badges: ['lightweight', 'forcedAligner'],
    asrRepo: 'Qwen/Qwen3-ASR-0.6B',
    asrDirName: 'Qwen3-ASR-0.6B',
    alignerRepo: 'Qwen/Qwen3-ForcedAligner-0.6B',
    alignerDirName: 'Qwen3-ForcedAligner-0.6B',
    sources: ['hf-mirror', 'huggingface', 'modelscope'],
    supportsForcedAligner: true,
    supportsContextBias: true,
    supportsLlmDecoding: true,
    supportsSamplingParams: true,
  },
  {
    id: 'qwen3-asr-1.7b-aligned',
    family: 'qwen3',
    arch: 'qwen3-asr',
    displayName: 'Qwen3-ASR-1.7B + ForcedAligner-0.6B',
    sizeLabel: '~6.1 GB',
    sizeBytes: 6.09 * 1024 ** 3,
    releasedAt: '2026-01',
    speed: 4,
    quality: 5,
    recommended: true,
    badges: ['forcedAligner'],
    asrRepo: 'Qwen/Qwen3-ASR-1.7B',
    asrDirName: 'Qwen3-ASR-1.7B',
    alignerRepo: 'Qwen/Qwen3-ForcedAligner-0.6B',
    alignerDirName: 'Qwen3-ForcedAligner-0.6B',
    sources: ['hf-mirror', 'huggingface', 'modelscope'],
    supportsForcedAligner: true,
    supportsContextBias: true,
    supportsLlmDecoding: true,
    supportsSamplingParams: true,
  },

  // ---- NVIDIA Canary-Qwen 系列 ----
  {
    id: 'canary-qwen-2.5b',
    family: 'canary',
    arch: 'canary-qwen',
    displayName: 'NVIDIA Canary-Qwen-2.5B',
    sizeLabel: '~4.8 GB',
    sizeBytes: 4.77 * 1024 ** 3,
    releasedAt: '2025-07',
    speed: 4,
    quality: 5,
    badges: ['englishOnly', 'llm'],
    asrRepo: 'nvidia/canary-qwen-2.5b',
    asrDirName: 'canary-qwen-2.5b',
    tokenizerRepo: 'Qwen/Qwen3-1.7B',
    tokenizerDirName: 'qwen3-tokenizer',
    sources: ['hf-mirror', 'huggingface'],
    supportsForcedAligner: false,
    supportsContextBias: false,
    supportsLlmDecoding: true,
    supportsSamplingParams: true,
  },

  // ---- FireRedASR2 系列（从小到大）----
  {
    id: 'fireredasr2-aed',
    family: 'firered2',
    arch: 'firered2-aed',
    displayName: 'FireRedASR2-AED',
    sizeLabel: '~4.4 GB',
    sizeBytes: 4.41 * 1024 ** 3,
    releasedAt: '2026-02',
    speed: 5,
    quality: 5,
    badges: ['aed', 'wordTimestamps'],
    asrRepo: 'FireRedTeam/FireRedASR2-AED',
    asrDirName: 'FireRedASR2-AED',
    sources: ['hf-mirror', 'huggingface'],
    supportsForcedAligner: false,
    supportsContextBias: false,
    supportsLlmDecoding: false,
    supportsSamplingParams: false,
  },
  {
    id: 'fireredasr2-llm',
    family: 'firered2',
    arch: 'firered2-llm',
    displayName: 'FireRedASR2-LLM',
    sizeLabel: '~17.6 GB',
    sizeBytes: 17.57 * 1024 ** 3,
    releasedAt: '2026-02',
    speed: 2,
    quality: 5,
    badges: ['llm', 'vram24g'],
    asrRepo: 'FireRedTeam/FireRedASR2-LLM',
    asrDirName: 'FireRedASR2-LLM',
    sources: ['hf-mirror', 'huggingface'],
    supportsForcedAligner: false,
    supportsContextBias: false,
    supportsLlmDecoding: true,
    supportsSamplingParams: false,
  },

  // ---- Meta Omnilingual ASR 系列（1,600+ 语种，从小到大）----
  {
    id: 'omniasr-ctc-300m-v2',
    family: 'omniasr',
    arch: 'omniasr-ctc',
    displayName: 'OmniASR-CTC-300M-v2',
    sizeLabel: '~1.2 GB',
    sizeBytes: 1.22 * 1024 ** 3,
    releasedAt: '2025-12',
    speed: 5,
    quality: 3,
    badges: ['ctc', 'multilingual1600'],
    asrRepo: 'hf-audio/omniasr-ctc-300m-v2',
    asrDirName: 'omniasr-ctc-300m-v2',
    sources: ['hf-mirror', 'huggingface'],
    supportsForcedAligner: false,
    supportsContextBias: false,
    supportsLlmDecoding: false,
    supportsSamplingParams: false,
  },
  {
    id: 'omniasr-ctc-1b-v2',
    family: 'omniasr',
    arch: 'omniasr-ctc',
    displayName: 'OmniASR-CTC-1B-v2',
    sizeLabel: '~3.6 GB',
    sizeBytes: 3.64 * 1024 ** 3,
    releasedAt: '2025-12',
    speed: 5,
    quality: 4,
    badges: ['ctc', 'multilingual1600'],
    asrRepo: 'hf-audio/omniasr-ctc-1b-v2',
    asrDirName: 'omniasr-ctc-1b-v2',
    sources: ['hf-mirror', 'huggingface'],
    supportsForcedAligner: false,
    supportsContextBias: false,
    supportsLlmDecoding: false,
    supportsSamplingParams: false,
  },
  {
    id: 'omniasr-llm-300m-v2',
    family: 'omniasr',
    arch: 'omniasr-llm',
    displayName: 'OmniASR-LLM-300M-v2',
    sizeLabel: '~6.1 GB',
    sizeBytes: 6.1 * 1024 ** 3,
    releasedAt: '2025-12',
    speed: 4,
    quality: 4,
    badges: ['llm', 'punctuated'],
    asrRepo: 'hf-audio/omniasr-llm-300m-v2',
    asrDirName: 'omniasr-llm-300m-v2',
    sources: ['hf-mirror', 'huggingface'],
    supportsForcedAligner: false,
    supportsContextBias: false,
    supportsLlmDecoding: true,
    supportsSamplingParams: true,
  },
  {
    id: 'omniasr-llm-1b-v2',
    family: 'omniasr',
    arch: 'omniasr-llm',
    displayName: 'OmniASR-LLM-1B-v2',
    sizeLabel: '~8.5 GB',
    sizeBytes: 8.52 * 1024 ** 3,
    releasedAt: '2025-12',
    speed: 3,
    quality: 4,
    recommended: true,
    badges: ['llm', 'punctuated'],
    asrRepo: 'hf-audio/omniasr-llm-1b-v2',
    asrDirName: 'omniasr-llm-1b-v2',
    sources: ['hf-mirror', 'huggingface'],
    supportsForcedAligner: false,
    supportsContextBias: false,
    supportsLlmDecoding: true,
    supportsSamplingParams: true,
  },
  {
    id: 'omniasr-ctc-3b-v2',
    family: 'omniasr',
    arch: 'omniasr-ctc',
    displayName: 'OmniASR-CTC-3B-v2',
    sizeLabel: '~11.5 GB',
    sizeBytes: 11.48 * 1024 ** 3,
    releasedAt: '2025-12',
    speed: 3,
    quality: 4,
    badges: ['ctc', 'vram16g'],
    asrRepo: 'hf-audio/omniasr-ctc-3b-v2',
    asrDirName: 'omniasr-ctc-3b-v2',
    sources: ['hf-mirror', 'huggingface'],
    supportsForcedAligner: false,
    supportsContextBias: false,
    supportsLlmDecoding: false,
    supportsSamplingParams: false,
  },
  {
    id: 'omniasr-llm-3b-v2',
    family: 'omniasr',
    arch: 'omniasr-llm',
    displayName: 'OmniASR-LLM-3B-v2',
    sizeLabel: '~16.4 GB',
    sizeBytes: 16.35 * 1024 ** 3,
    releasedAt: '2025-12',
    speed: 2,
    quality: 5,
    badges: ['llm', 'vram16g'],
    asrRepo: 'hf-audio/omniasr-llm-3b-v2',
    asrDirName: 'omniasr-llm-3b-v2',
    sources: ['hf-mirror', 'huggingface'],
    supportsForcedAligner: false,
    supportsContextBias: false,
    supportsLlmDecoding: true,
    supportsSamplingParams: true,
  },
  {
    id: 'omniasr-ctc-7b-v2',
    family: 'omniasr',
    arch: 'omniasr-ctc',
    displayName: 'OmniASR-CTC-7B-v2',
    sizeLabel: '~24.2 GB',
    sizeBytes: 24.24 * 1024 ** 3,
    releasedAt: '2025-12',
    speed: 2,
    quality: 5,
    badges: ['ctc', 'vram24g'],
    asrRepo: 'hf-audio/omniasr-ctc-7b-v2',
    asrDirName: 'omniasr-ctc-7b-v2',
    sources: ['hf-mirror', 'huggingface'],
    supportsForcedAligner: false,
    supportsContextBias: false,
    supportsLlmDecoding: false,
    supportsSamplingParams: false,
  },
  {
    id: 'omniasr-llm-7b-v2',
    family: 'omniasr',
    arch: 'omniasr-llm',
    displayName: 'OmniASR-LLM-7B-v2',
    sizeLabel: '~29.1 GB',
    sizeBytes: 29.1 * 1024 ** 3,
    releasedAt: '2025-12',
    speed: 1,
    quality: 5,
    badges: ['llm', 'vram32g'],
    asrRepo: 'hf-audio/omniasr-llm-7b-v2',
    asrDirName: 'omniasr-llm-7b-v2',
    sources: ['hf-mirror', 'huggingface'],
    supportsForcedAligner: false,
    supportsContextBias: false,
    supportsLlmDecoding: true,
    supportsSamplingParams: true,
  },
];

const MODEL_MAP = new Map(QWEN_GPU_MODEL_CATALOG.map((item) => [item.id, item]));

export function getGpuModelSpec(modelId?: string | null): GpuModelCatalogItem {
  if (modelId && MODEL_MAP.has(modelId)) {
    return MODEL_MAP.get(modelId)!;
  }
  return MODEL_MAP.get(DEFAULT_QWEN_GPU_MODEL_ID)!;
}

export function findGpuModelSpec(
  modelId?: string | null,
): GpuModelCatalogItem | undefined {
  return modelId ? MODEL_MAP.get(modelId) : undefined;
}

export function isOmniAsrModelId(modelId?: string | null): boolean {
  return getGpuModelSpec(modelId).family === 'omniasr';
}

export function getGpuModelFamily(modelId?: string | null): GpuModelFamily {
  return getGpuModelSpec(modelId).family;
}
