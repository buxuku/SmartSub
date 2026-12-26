import {
  buildHardwareProfile,
  nominalVramGB,
  recommendBuiltinModelCategory,
  recommendFasterWhisperModelId,
  recommendLocalCliModel,
  recommendLocalEngine,
  recommendSherpaModels,
} from '../hardwareRecommendation';
import type { GpuEnvironment } from '../../../types/addon';

function makeEnv(partial: Partial<GpuEnvironment>): GpuEnvironment {
  return {
    platform: 'win32',
    appleSilicon: false,
    gpus: [],
    vulkanRuntime: true,
    builtinVulkanAvailable: true,
    nvidia: null,
    ...partial,
  };
}

test('nominalVramGB normalizes slightly smaller OS/driver MiB figures to nominal GB', () => {
  expect(nominalVramGB(16303)).toBe(16);
  expect(nominalVramGB(32607)).toBe(32);
  expect(nominalVramGB(12282)).toBe(12);
  expect(nominalVramGB(8192)).toBe(8);
  expect(nominalVramGB(6144)).toBe(6);
  expect(nominalVramGB(4096)).toBe(4);
  expect(nominalVramGB(0)).toBeNull();
  expect(nominalVramGB(undefined)).toBeNull();
});

test('filters virtual/remote display adapters and selects real RTX 5070 Ti with 16GB VRAM + 32GB RAM', () => {
  const profile = buildHardwareProfile(
    32,
    makeEnv({
      platform: 'win32',
      gpus: [
        { name: 'GameViewer Virtual Display Adapter', vendor: 'unknown' },
        { name: 'OrayIddDriver Device', vendor: 'unknown' },
        { name: 'MuMu Virtual Display Adapter', vendor: 'unknown' },
        {
          name: 'NVIDIA GeForce RTX 5070 Ti',
          vendor: 'nvidia',
          index: 0,
          uuid: 'GPU-f687dddf-f448-3201-0eba-b81cafddf2c4',
          computeCapability: 12,
          vramMB: 16303,
        },
        {
          name: 'AMD Radeon(TM) Graphics',
          vendor: 'amd',
          vramMB: 4096,
        },
      ],
    }),
  );

  expect(profile.platform).toBe('win32');
  expect(profile.gpuName).toBe('NVIDIA GeForce RTX 5070 Ti');
  expect(profile.vramGB).toBe(16);
  expect(profile.ramGB).toBe(32);
  expect(profile.hasNvidiaCuda).toBe(true);
  expect(recommendLocalEngine(profile)).toEqual({
    viewId: 'fasterWhisper',
    reasonKey: 'nvidiaHighVram',
  });
  expect(recommendBuiltinModelCategory(profile)).toBe('large');
  expect(recommendFasterWhisperModelId(profile)).toBe('large-v3');
  expect(recommendLocalCliModel(profile)).toBe('large-v3');
  expect(recommendSherpaModels(profile)).toEqual({
    primaryFamily: 'funasr',
    primaryModelId: 'sensevoice-small',
    byFamily: {
      funasr: 'sensevoice-small',
      qwen: 'qwen3-asr-1.7b',
      fireRedAsr: 'fire-red-asr-large-zh-en',
      parakeet: 'parakeet-tdt-0.6b-v3',
    },
    preferGpuHint: true,
  });
});

test('RTX 4060 (8GB VRAM, 16GB RAM) on Windows and Linux recommends faster-whisper consistently', () => {
  for (const platform of ['win32', 'linux'] as const) {
    const profile = buildHardwareProfile(
      16,
      makeEnv({
        platform,
        gpus: [
          { name: 'NVIDIA GeForce RTX 4060', vendor: 'nvidia', vramMB: 8188 },
        ],
      }),
    );

    expect(profile.platform).toBe(platform);
    expect(recommendLocalEngine(profile)).toEqual({
      viewId: 'fasterWhisper',
      reasonKey: 'nvidiaHighVram',
    });
    expect(recommendBuiltinModelCategory(profile)).toBe('largeTurbo');
    expect(recommendFasterWhisperModelId(profile)).toBe('large-v3-turbo');
  }
});

test('RTX 3050 (4GB VRAM, 16GB RAM) steers to faster-whisper medium', () => {
  const profile = buildHardwareProfile(
    16,
    makeEnv({
      gpus: [
        { name: 'NVIDIA GeForce RTX 3050', vendor: 'nvidia', vramMB: 4096 },
      ],
    }),
  );

  expect(recommendLocalEngine(profile)).toEqual({
    viewId: 'fasterWhisper',
    reasonKey: 'nvidiaMidVram',
  });
  expect(recommendFasterWhisperModelId(profile)).toBe('medium');
  expect(recommendBuiltinModelCategory(profile)).toBe('medium');
});

test('Apple Silicon uses unified memory and recommends builtin engine', () => {
  const m16 = buildHardwareProfile(
    16,
    makeEnv({
      platform: 'darwin',
      appleSilicon: true,
      gpus: [{ name: 'Apple M2 Pro', vendor: 'apple' }],
    }),
  );
  expect(m16.platform).toBe('darwin');
  expect(m16.isUnifiedMemory).toBe(true);
  expect(m16.vramGB).toBe(16);
  expect(recommendLocalEngine(m16).viewId).toBe('builtin');
  expect(recommendBuiltinModelCategory(m16)).toBe('largeTurbo');

  const m32 = buildHardwareProfile(
    32,
    makeEnv({
      platform: 'darwin',
      appleSilicon: true,
      gpus: [{ name: 'Apple M3 Max', vendor: 'apple' }],
    }),
  );
  expect(recommendBuiltinModelCategory(m32)).toBe('large');
});

test('generic Vulkan GPU recommends builtin engine', () => {
  const amd = buildHardwareProfile(
    16,
    makeEnv({
      platform: 'linux',
      gpus: [{ name: 'AMD Radeon RX 7800 XT', vendor: 'amd', vramMB: 16384 }],
    }),
  );
  expect(recommendLocalEngine(amd)).toEqual({
    viewId: 'builtin',
    reasonKey: 'genericGpu',
  });
  expect(recommendBuiltinModelCategory(amd)).toBe('large');
});

test('CPU-only machine recommends sherpa engine and scales model sizes safely by RAM', () => {
  const cpu8 = buildHardwareProfile(
    8,
    makeEnv({
      gpus: [{ name: 'Microsoft Remote Display Adapter', vendor: 'unknown' }],
      vulkanRuntime: false,
      builtinVulkanAvailable: false,
    }),
  );
  expect(cpu8.gpuName).toBeNull();
  expect(cpu8.hasGpuAccel).toBe(false);
  expect(recommendLocalEngine(cpu8).viewId).toBe('sherpa');
  expect(recommendBuiltinModelCategory(cpu8)).toBe('base');
  expect(recommendFasterWhisperModelId(cpu8)).toBe('base');
  expect(recommendSherpaModels(cpu8).byFamily.qwen).toBe('qwen3-asr-0.6b');

  const cpu32 = buildHardwareProfile(
    32,
    makeEnv({ vulkanRuntime: false, builtinVulkanAvailable: false }),
  );
  expect(recommendBuiltinModelCategory(cpu32)).toBe('medium');
  expect(recommendFasterWhisperModelId(cpu32)).toBe('medium');
  expect(recommendSherpaModels(cpu32).byFamily.qwen).toBe('qwen3-asr-1.7b');
});
