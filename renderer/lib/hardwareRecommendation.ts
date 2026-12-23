import type { GpuEnvironment, GpuInfo, GpuVendor } from '../../types/addon';

export interface HardwareProfile {
  gpuName: string | null;
  gpuVendor: GpuVendor | null;
  vramMB: number | null;
  vramGB: number | null;
  ramGB: number;
  appleSilicon: boolean;
  hasNvidiaCuda: boolean;
  hasGpuAccel: boolean;
  isUnifiedMemory: boolean;
}

export type RecommendedLocalEngineViewId =
  | 'qwenGpu'
  | 'fasterWhisper'
  | 'builtin'
  | 'sherpa';

export type EngineRecommendationReasonKey =
  | 'nvidiaHighVram'
  | 'nvidiaMidVram'
  | 'appleSilicon'
  | 'genericGpu'
  | 'cpuOnly';

export interface EngineRecommendation {
  viewId: RecommendedLocalEngineViewId;
  reasonKey: EngineRecommendationReasonKey;
}

export type BuiltinCategoryId =
  | 'large'
  | 'largeTurbo'
  | 'medium'
  | 'small'
  | 'base'
  | 'tiny';

export type FasterWhisperModelId =
  | 'large-v3'
  | 'large-v3-turbo'
  | 'medium'
  | 'small'
  | 'base'
  | 'tiny';

export interface QwenGpuRecommendation {
  primaryId: string;
  qwen3Id: string;
  canaryId: string | null;
  firered2Id: string;
  omniasrId: string;
  warning?: 'noNvidia' | 'lowVram';
}

export interface SherpaRecommendation {
  primaryFamily: 'funasr' | 'qwen' | 'fireRedAsr' | 'parakeet';
  primaryModelId: string;
  byFamily: {
    funasr: string;
    qwen: string;
    fireRedAsr: string | null;
    parakeet: string;
  };
  preferGpuHint: boolean;
}

const VIRTUAL_GPU_KEYWORDS = [
  'virtual',
  'remote',
  'oray',
  'mumu',
  'gameviewer',
  'parsec',
  'spacedesk',
  'idd',
  'microsoft basic',
  'mirror driver',
  'todesk',
  'sunlogin',
];

export function isVirtualGpuName(name?: string | null): boolean {
  if (!name) return true;
  const lower = name.trim().toLowerCase();
  if (!lower) return true;
  return VIRTUAL_GPU_KEYWORDS.some((kw) => lower.includes(kw));
}

/**
 * 将显存 MiB 转换为展示与分档用的标称 GB。
 * 例如 16303 MiB -> 16, 32607 MiB -> 32, 12288 MiB -> 12, 8192 MiB -> 8。
 */
export function nominalVramGB(vramMB?: number | null): number | null {
  if (typeof vramMB !== 'number' || !Number.isFinite(vramMB) || vramMB <= 0) {
    return null;
  }
  const raw = vramMB / 1024;
  const rounded = Math.round(raw);
  if (rounded >= 1 && Math.abs(raw - rounded) <= 0.3) {
    return rounded;
  }
  return Math.round(raw * 10) / 10;
}

function pickPrimaryGpu(gpus: readonly GpuInfo[]): GpuInfo | null {
  const realGpus = gpus.filter((g) => g && !isVirtualGpuName(g.name));
  if (realGpus.length === 0) return null;

  const nvidiaGpus = realGpus
    .filter((g) => g.vendor === 'nvidia')
    .sort((a, b) => (b.vramMB ?? 0) - (a.vramMB ?? 0));
  if (nvidiaGpus.length > 0) return nvidiaGpus[0];

  const nonUnknown = realGpus
    .filter((g) => g.vendor !== 'unknown')
    .sort((a, b) => (b.vramMB ?? 0) - (a.vramMB ?? 0));
  if (nonUnknown.length > 0) return nonUnknown[0];

  return [...realGpus].sort((a, b) => (b.vramMB ?? 0) - (a.vramMB ?? 0))[0];
}

export function buildHardwareProfile(
  totalMemoryGB?: number,
  gpuEnv?: GpuEnvironment | null,
): HardwareProfile {
  const ramGB =
    typeof totalMemoryGB === 'number' &&
    Number.isFinite(totalMemoryGB) &&
    totalMemoryGB > 0
      ? Math.round(totalMemoryGB)
      : 8;

  const appleSilicon = Boolean(gpuEnv?.appleSilicon);
  const primary = pickPrimaryGpu(gpuEnv?.gpus ?? []);
  const cudaSupported = Boolean(gpuEnv?.nvidia?.gpuSupport?.supported);
  const hasNvidiaCuda = primary?.vendor === 'nvidia' || cudaSupported;

  const gpuName =
    primary?.name || gpuEnv?.nvidia?.gpuSupport?.gpuName || null;
  const gpuVendor: GpuVendor | null =
    primary?.vendor ?? (cudaSupported ? 'nvidia' : appleSilicon ? 'apple' : null);

  const isUnifiedMemory = appleSilicon && !hasNvidiaCuda;
  let vramMB: number | null =
    primary?.vramMB && primary.vramMB > 0 ? Math.round(primary.vramMB) : null;
  if (isUnifiedMemory && vramMB == null) {
    vramMB = ramGB * 1024;
  }
  const vramGB = isUnifiedMemory ? ramGB : nominalVramGB(vramMB);

  const hasGpuAccel =
    hasNvidiaCuda ||
    appleSilicon ||
    (primary !== null &&
      (Boolean(gpuEnv?.vulkanRuntime) ||
        Boolean(gpuEnv?.builtinVulkanAvailable) ||
        (vramGB ?? 0) >= 2));

  return {
    gpuName,
    gpuVendor,
    vramMB,
    vramGB,
    ramGB,
    appleSilicon,
    hasNvidiaCuda,
    hasGpuAccel,
    isUnifiedMemory,
  };
}

export function recommendLocalEngine(
  profile: HardwareProfile,
): EngineRecommendation {
  const { hasNvidiaCuda, vramGB, ramGB, appleSilicon, hasGpuAccel } = profile;

  if (hasNvidiaCuda && (vramGB ?? 0) >= 8 && ramGB >= 16) {
    return { viewId: 'qwenGpu', reasonKey: 'nvidiaHighVram' };
  }
  if (hasNvidiaCuda && (vramGB == null || vramGB >= 4)) {
    return { viewId: 'fasterWhisper', reasonKey: 'nvidiaMidVram' };
  }
  if (appleSilicon) {
    return { viewId: 'builtin', reasonKey: 'appleSilicon' };
  }
  if (hasGpuAccel && (vramGB ?? 0) >= 4) {
    return { viewId: 'builtin', reasonKey: 'genericGpu' };
  }
  return { viewId: 'sherpa', reasonKey: 'cpuOnly' };
}

export function recommendBuiltinModelCategory(
  profile: HardwareProfile,
): BuiltinCategoryId {
  const { appleSilicon, hasGpuAccel, vramGB, ramGB } = profile;

  if (appleSilicon) {
    if (ramGB >= 24) return 'large';
    if (ramGB >= 16) return 'largeTurbo';
    if (ramGB >= 8) return 'medium';
    return 'small';
  }

  if (hasGpuAccel) {
    if (vramGB != null) {
      if (vramGB >= 10 && ramGB >= 16) return 'large';
      if (vramGB >= 6 && ramGB >= 12) return 'largeTurbo';
      if (vramGB >= 4 && ramGB >= 8) return 'medium';
      if (ramGB >= 6) return 'small';
      if (ramGB >= 4) return 'base';
      return 'tiny';
    }
    if (ramGB >= 16) return 'largeTurbo';
    if (ramGB >= 8) return 'medium';
    return 'small';
  }

  if (ramGB >= 24) return 'medium';
  if (ramGB >= 12) return 'small';
  if (ramGB >= 6) return 'base';
  return 'tiny';
}

export function recommendFasterWhisperModelId(
  profile: HardwareProfile,
): FasterWhisperModelId {
  const { hasNvidiaCuda, vramGB, ramGB } = profile;

  if (hasNvidiaCuda) {
    if (vramGB != null) {
      if (vramGB >= 10 && ramGB >= 16) return 'large-v3';
      if (vramGB >= 6 && ramGB >= 12) return 'large-v3-turbo';
      if (vramGB >= 4 && ramGB >= 8) return 'medium';
      if (ramGB >= 6) return 'small';
      if (ramGB >= 4) return 'base';
      return 'tiny';
    }
    if (ramGB >= 16) return 'large-v3-turbo';
    if (ramGB >= 8) return 'medium';
    return 'small';
  }

  if (ramGB >= 24) return 'medium';
  if (ramGB >= 12) return 'small';
  if (ramGB >= 6) return 'base';
  return 'tiny';
}

export function recommendQwenGpuModels(
  profile: HardwareProfile,
): QwenGpuRecommendation {
  const { hasNvidiaCuda, vramGB, ramGB } = profile;

  const qwen3Id =
    hasNvidiaCuda && (vramGB ?? 0) >= 10 && ramGB >= 16
      ? 'qwen3-asr-1.7b-aligned'
      : 'qwen3-asr-0.6b-aligned';

  let omniasrId: string;
  if (hasNvidiaCuda && (vramGB ?? 0) >= 32 && ramGB >= 48) {
    omniasrId = 'omniasr-llm-7b-v2';
  } else if (hasNvidiaCuda && (vramGB ?? 0) >= 20 && ramGB >= 32) {
    omniasrId = 'omniasr-llm-3b-v2';
  } else if (hasNvidiaCuda && (vramGB ?? 0) >= 12 && ramGB >= 16) {
    omniasrId = 'omniasr-llm-1b-v2';
  } else if (hasNvidiaCuda && (vramGB ?? 0) >= 8 && ramGB >= 16) {
    omniasrId = 'omniasr-llm-300m-v2';
  } else if (hasNvidiaCuda && (vramGB ?? 0) >= 6) {
    omniasrId = 'omniasr-ctc-1b-v2';
  } else {
    omniasrId = 'omniasr-ctc-300m-v2';
  }

  const canaryId =
    hasNvidiaCuda && (vramGB ?? 0) >= 8 && ramGB >= 16
      ? 'canary-qwen-2.5b'
      : null;

  const firered2Id =
    hasNvidiaCuda && (vramGB ?? 0) >= 24 && ramGB >= 32
      ? 'fireredasr2-llm'
      : 'fireredasr2-aed';

  const warning: QwenGpuRecommendation['warning'] = !hasNvidiaCuda
    ? 'noNvidia'
    : vramGB != null && vramGB < 6
      ? 'lowVram'
      : undefined;

  return {
    primaryId: qwen3Id,
    qwen3Id,
    canaryId,
    firered2Id,
    omniasrId,
    warning,
  };
}

export function recommendSherpaModels(
  profile: HardwareProfile,
): SherpaRecommendation {
  const { ramGB, hasNvidiaCuda, vramGB } = profile;
  return {
    primaryFamily: 'funasr',
    primaryModelId: 'sensevoice-small',
    byFamily: {
      funasr: 'sensevoice-small',
      qwen: ramGB >= 16 ? 'qwen3-asr-1.7b' : 'qwen3-asr-0.6b',
      fireRedAsr: ramGB >= 16 ? 'fire-red-asr-large-zh-en' : null,
      parakeet: 'parakeet-tdt-0.6b-v3',
    },
    preferGpuHint: hasNvidiaCuda && (vramGB ?? 0) >= 8,
  };
}

const CATEGORY_TO_WHISPER_MODEL: Record<
  BuiltinCategoryId,
  FasterWhisperModelId
> = {
  large: 'large-v3',
  largeTurbo: 'large-v3-turbo',
  medium: 'medium',
  small: 'small',
  base: 'base',
  tiny: 'tiny',
};

export function recommendLocalCliModel(
  profile: HardwareProfile,
): FasterWhisperModelId {
  return CATEGORY_TO_WHISPER_MODEL[recommendBuiltinModelCategory(profile)];
}

export function formatHardwareBasisText(
  profile: HardwareProfile,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (profile.isUnifiedMemory) {
    return t('recommendedBasisApple', {
      gpu: profile.gpuName || 'Apple Silicon',
      memory: profile.ramGB,
    });
  }
  if (profile.gpuName && profile.vramGB != null) {
    return t('recommendedBasisFull', {
      gpu: profile.gpuName,
      vram: profile.vramGB,
      memory: profile.ramGB,
    });
  }
  if (profile.gpuName) {
    return t('recommendedBasisGpuNoVram', {
      gpu: profile.gpuName,
      memory: profile.ramGB,
    });
  }
  return t('recommendedBasisCpu', {
    memory: profile.ramGB,
  });
}
