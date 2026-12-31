import { resolveSelectedCudaGpu } from '../../types/gpuDevice';
import type { GpuEnvironment, GpuInfo, GpuVendor } from '../../types/addon';

export interface HardwareProfile {
  platform: GpuEnvironment['platform'] | null;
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

// 未指定单卡时不能假定会使用显存最大的卡；未知显存优先退回内存分档。
function conservativeGpu(gpus: GpuInfo[]): GpuInfo | null {
  return gpus.sort((a, b) => (a.vramMB ?? 0) - (b.vramMB ?? 0))[0] ?? null;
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

  const platform = gpuEnv?.platform ?? null;
  const appleSilicon = platform === 'darwin' && !!gpuEnv?.appleSilicon;
  const supportedPlatform =
    (platform === 'win32' || platform === 'linux') && gpuEnv?.arch === 'x64';
  const realGpus = (gpuEnv?.gpus ?? []).filter(
    (g) => !isVirtualGpuName(g.name),
  );
  const cudaGpu =
    gpuEnv?.cudaDeviceUuid === undefined
      ? conservativeGpu(realGpus.filter((g) => g.vendor === 'nvidia'))
      : resolveSelectedCudaGpu(realGpus, gpuEnv.cudaDeviceUuid);
  const support = gpuEnv?.nvidia?.gpuSupport;
  // Full GPU (CT2) 自带 CUDA 12 运行库，不以本地 Toolkit 或内置 addon 算力门槛判断。
  const hasNvidiaCuda =
    supportedPlatform &&
    !!cudaGpu &&
    !!support?.supported &&
    Number(support.maxCudaVersion?.split('.')[0]) >= 12;
  const primary = hasNvidiaCuda ? cudaGpu : conservativeGpu(realGpus);
  const gpuName = primary?.name ?? null;
  const gpuVendor = primary?.vendor ?? (appleSilicon ? 'apple' : null);

  const isUnifiedMemory = appleSilicon && !hasNvidiaCuda;
  let vramMB: number | null =
    primary?.vramMB && primary.vramMB > 0 ? Math.round(primary.vramMB) : null;
  if (isUnifiedMemory && vramMB == null) {
    vramMB = ramGB * 1024;
  }
  const vramGB = isUnifiedMemory ? ramGB : nominalVramGB(vramMB);

  const builtinCuda =
    hasNvidiaCuda &&
    gpuEnv?.nvidia?.recommendation?.canUseCuda &&
    !gpuEnv.builtinCudaIncompatible;
  const vulkan =
    supportedPlatform &&
    !!primary &&
    // CUDA 的选卡不约束 Vulkan；多卡不能把指定 CUDA 卡的显存借给 Vulkan。
    (!hasNvidiaCuda || realGpus.length === 1) &&
    !!gpuEnv?.vulkanRuntime &&
    !!gpuEnv.builtinVulkanAvailable;
  const hasGpuAccel = appleSilicon || !!builtinCuda || vulkan;

  return {
    platform,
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
    return { viewId: 'fasterWhisper', reasonKey: 'nvidiaHighVram' };
  }
  if (hasNvidiaCuda && (vramGB ?? 0) >= 4) {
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

  if (hasGpuAccel && vramGB != null) {
    if (vramGB >= 10 && ramGB >= 16) return 'large';
    if (vramGB >= 6 && ramGB >= 12) return 'largeTurbo';
    if (vramGB >= 4 && ramGB >= 8) return 'medium';
    if (vramGB >= 6) return 'small';
    if (vramGB >= 4) return 'base';
    return 'tiny';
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

  if (hasNvidiaCuda && vramGB != null) {
    if (vramGB >= 10 && ramGB >= 16) return 'large-v3';
    if (vramGB >= 6 && ramGB >= 12) return 'large-v3-turbo';
    if (vramGB >= 4 && ramGB >= 8) return 'medium';
    if (vramGB >= 6) return 'small';
    if (vramGB >= 4) return 'base';
    return 'tiny';
  }

  if (ramGB >= 24) return 'medium';
  if (ramGB >= 12) return 'small';
  if (ramGB >= 6) return 'base';
  return 'tiny';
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
  accelerated = profile.hasGpuAccel || profile.hasNvidiaCuda,
): string {
  if (!accelerated || profile.vramGB == null) {
    return t('recommendedBasisCpu', { memory: profile.ramGB });
  }
  if (profile.isUnifiedMemory) {
    return t('recommendedBasisApple', {
      gpu: profile.gpuName || 'Apple Silicon',
      memory: profile.ramGB,
    });
  }
  if (profile.gpuName) {
    return t('recommendedBasisFull', {
      gpu: profile.gpuName,
      vram: profile.vramGB,
      memory: profile.ramGB,
    });
  }
  return t('recommendedBasisCpu', {
    memory: profile.ramGB,
  });
}
