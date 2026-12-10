import {
  buildHardwareProfile,
  nominalVramGB,
  recommendBuiltinModelCategory,
  recommendFasterWhisperModelId,
  recommendLocalCliModel,
  recommendLocalEngine,
  recommendQwenGpuModels,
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

  expect(profile.gpuName).toBe('NVIDIA GeForce RTX 5070 Ti');
  expect(profile.vramGB).toBe(16);
  expect(profile.ramGB).toBe(32);
  expect(profile.hasNvidiaCuda).toBe(true);
  expect(recommendLocalEngine(profile).viewId).toBe('qwenGpu');
  expect(recommendBuiltinModelCategory(profile)).toBe('large');
  expect(recommendFasterWhisperModelId(profile)).toBe('large-v3');
  expect(recommendLocalCliModel(profile)).toBe('large-v3');
  expect(recommendQwenGpuModels(profile)).toEqual({
    primaryId: 'qwen3-asr-1.7b-aligned',
    qwen3Id: 'qwen3-asr-1.7b-aligned',
    canaryId: 'canary-qwen-2.5b',
    firered2Id: 'fireredasr2-aed',
    omniasrId: 'omniasr-llm-1b-v2',
    warning: undefined,
  });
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

test('RTX 4060 (8GB VRAM, 16GB RAM) selects balanced GPU models', () => {
  const profile = buildHardwareProfile(
    16,
    makeEnv({
      gpus: [
        { name: 'NVIDIA GeForce RTX 4060', vendor: 'nvidia', vramMB: 8188 },
      ],
    }),
  );

  expect(recommendLocalEngine(profile).viewId).toBe('qwenGpu');
  expect(recommendBuiltinModelCategory(profile)).toBe('largeTurbo');
  expect(recommendFasterWhisperModelId(profile)).toBe('large-v3-turbo');
  expect(recommendQwenGpuModels(profile)).toEqual({
    primaryId: 'qwen3-asr-0.6b-aligned',
    qwen3Id: 'qwen3-asr-0.6b-aligned',
    canaryId: 'canary-qwen-2.5b',
    firered2Id: 'fireredasr2-aed',
    omniasrId: 'omniasr-llm-300m-v2',
    warning: undefined,
  });
});

test('RTX 3050 (4GB VRAM, 16GB RAM) steers to faster-whisper medium and warns on qwenGpu', () => {
  const profile = buildHardwareProfile(
    16,
    makeEnv({
      gpus: [
        { name: 'NVIDIA GeForce RTX 3050', vendor: 'nvidia', vramMB: 4096 },
      ],
    }),
  );

  expect(recommendLocalEngine(profile).viewId).toBe('fasterWhisper');
  expect(recommendFasterWhisperModelId(profile)).toBe('medium');
  expect(recommendBuiltinModelCategory(profile)).toBe('medium');
  expect(recommendQwenGpuModels(profile).warning).toBe('lowVram');
});

test('RTX 4090 (24GB VRAM, 64GB RAM) and RTX 5090 (32GB VRAM, 64GB RAM) unlock 3B and 7B OmniASR LLM', () => {
  const rtx4090 = buildHardwareProfile(
    64,
    makeEnv({
      gpus: [
        { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', vramMB: 24576 },
      ],
    }),
  );
  expect(recommendQwenGpuModels(rtx4090).omniasrId).toBe('omniasr-llm-3b-v2');
  expect(recommendQwenGpuModels(rtx4090).firered2Id).toBe('fireredasr2-llm');
  expect(recommendQwenGpuModels(rtx4090).canaryId).toBe('canary-qwen-2.5b');

  const rtx5090 = buildHardwareProfile(
    64,
    makeEnv({
      gpus: [
        { name: 'NVIDIA GeForce RTX 5090', vendor: 'nvidia', vramMB: 32607 },
      ],
    }),
  );
  expect(recommendQwenGpuModels(rtx5090).omniasrId).toBe('omniasr-llm-7b-v2');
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
  expect(recommendQwenGpuModels(cpu8).warning).toBe('noNvidia');
  expect(recommendQwenGpuModels(cpu8).canaryId).toBeNull();
  expect(recommendSherpaModels(cpu8).byFamily.qwen).toBe('qwen3-asr-0.6b');

  const cpu32 = buildHardwareProfile(
    32,
    makeEnv({ vulkanRuntime: false, builtinVulkanAvailable: false }),
  );
  expect(recommendBuiltinModelCategory(cpu32)).toBe('medium');
  expect(recommendFasterWhisperModelId(cpu32)).toBe('medium');
  expect(recommendSherpaModels(cpu32).byFamily.qwen).toBe('qwen3-asr-1.7b');
});
