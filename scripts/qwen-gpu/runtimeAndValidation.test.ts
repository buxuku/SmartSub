import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  QWEN_GPU_ENGINE_ID,
  QWEN_GPU_ENGINE_SCRIPTS,
  assertScriptsComplete,
  hasCompleteFireRed2Weights,
  isQwenGpuRuntimeDirReady,
  validateQwenGpuModelDir,
} from '../../main/helpers/qwenGpu/validation';
import {
  computeRuntimeManifestSha256,
  runAtomicRuntimeInstall,
} from '../../main/helpers/qwenGpu/atomicInstall';
import {
  getGpuModelSpec,
  getQwenGpuPlatformSupport,
} from '../../types/qwenGpuModels';

function makeTempDir(t: any, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedScripts(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of QWEN_GPU_ENGINE_SCRIPTS) {
    fs.writeFileSync(path.join(dir, name), `# ${name}\nprint("ok")\n`);
  }
}

function seedFakeRuntime(dir: string, manifestOverrides: Record<string, any> = {}): void {
  seedScripts(dir);
  const py =
    process.platform === 'win32'
      ? path.join(dir, 'python.exe')
      : path.join(dir, 'bin', 'python3');
  fs.mkdirSync(path.dirname(py), { recursive: true });
  fs.writeFileSync(py, 'fake-python');
  fs.mkdirSync(path.join(dir, 'site-packages', 'torch'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'site-packages', 'torch', '__init__.py'),
    '__version__ = "2.11.0+cu128"\n',
  );
  fs.mkdirSync(path.join(dir, 'site-packages', 'qwen_asr'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'site-packages', 'qwen_asr', '__init__.py'),
    '',
  );
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      engineId: QWEN_GPU_ENGINE_ID,
      status: 'ready',
      sha256: 'a'.repeat(64),
      ...manifestOverrides,
    }),
  );
}

test('getQwenGpuPlatformSupport allows only Windows x64', () => {
  assert.deepEqual(getQwenGpuPlatformSupport('win32', 'x64'), {
    supported: true,
  });
  assert.deepEqual(getQwenGpuPlatformSupport('linux', 'x64'), {
    supported: false,
    reason: 'unsupported_platform',
  });
  assert.deepEqual(getQwenGpuPlatformSupport('darwin', 'arm64'), {
    supported: false,
    reason: 'unsupported_platform',
  });
  assert.deepEqual(getQwenGpuPlatformSupport('win32', 'arm64'), {
    supported: false,
    reason: 'unsupported_arch',
  });
});

test('assertScriptsComplete fails immediately before downloading when any script is missing', (t) => {
  const dir = makeTempDir(t, 'smartsub-scripts-');
  seedScripts(dir);
  assert.doesNotThrow(() => assertScriptsComplete(dir, 'test'));
  fs.rmSync(path.join(dir, 'firered2_gpu_engine.py'));
  assert.throws(
    () => assertScriptsComplete(dir, 'test'),
    /firered2_gpu_engine\.py/,
  );
});

test('isQwenGpuRuntimeDirReady rejects partial directory before pip finishes or installing manifest', (t) => {
  const dir = makeTempDir(t, 'smartsub-partial-rt-');
  // Only python + scripts + empty site-packages (no manifest / no torch / no qwen_asr)
  seedScripts(dir);
  const py =
    process.platform === 'win32'
      ? path.join(dir, 'python.exe')
      : path.join(dir, 'bin', 'python3');
  fs.mkdirSync(path.dirname(py), { recursive: true });
  fs.writeFileSync(py, 'fake-python');
  fs.mkdirSync(path.join(dir, 'site-packages'), { recursive: true });
  assert.equal(isQwenGpuRuntimeDirReady(dir, 'qwen3-asr-gpu'), false);

  seedFakeRuntime(dir, { status: 'installing' });
  assert.equal(isQwenGpuRuntimeDirReady(dir, 'qwen3-asr-gpu'), false);

  seedFakeRuntime(dir, { status: 'ready' });
  assert.equal(isQwenGpuRuntimeDirReady(dir, 'qwen3-asr-gpu'), true);
  assert.equal(isQwenGpuRuntimeDirReady(dir, 'omniasr-gpu'), false);
});

test('runAtomicRuntimeInstall keeps existing runtime untouched on cancel/network/probe failures and swaps cleanly on retry', async (t) => {
  const root = makeTempDir(t, 'smartsub-atomic-');
  const targetDir = path.join(root, 'qwen3-asr-gpu');
  seedFakeRuntime(targetDir, { marker: 'v1' });

  // 1) Network/pip error
  await assert.rejects(
    () =>
      runAtomicRuntimeInstall({
        targetDir,
        stagingRoot: root,
        buildStaging: async (staging) => {
          fs.writeFileSync(path.join(staging, 'partial.txt'), 'boom');
          throw new Error('network failed');
        },
        probeStaging: async () => {},
      }),
    /network failed/,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(targetDir, 'manifest.json'), 'utf8'))
      .marker,
    'v1',
  );
  assert.deepEqual(fs.readdirSync(root), ['qwen3-asr-gpu']);

  // 2) Probe failure
  await assert.rejects(
    () =>
      runAtomicRuntimeInstall({
        targetDir,
        stagingRoot: root,
        buildStaging: async (staging) => {
          seedFakeRuntime(staging, { marker: 'v2-bad' });
        },
        probeStaging: async () => {
          throw new Error('probe ping failed');
        },
      }),
    /probe ping failed/,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(targetDir, 'manifest.json'), 'utf8'))
      .marker,
    'v1',
  );
  assert.deepEqual(fs.readdirSync(root), ['qwen3-asr-gpu']);

  // 3) Retry succeeds atomically with real 64-hex sha256
  await runAtomicRuntimeInstall({
    targetDir,
    stagingRoot: root,
    buildStaging: async (staging) => {
      seedFakeRuntime(staging, { marker: 'v2-good' });
      const hash = computeRuntimeManifestSha256({
        scriptsDir: staging,
        deps: ['torch==2.11.0+cu128', 'qwen-asr'],
        torchVersion: '2.11.0+cu128',
      });
      assert.match(hash, /^[a-f0-9]{64}$/);
      fs.writeFileSync(
        path.join(staging, 'manifest.json'),
        JSON.stringify({
          engineId: QWEN_GPU_ENGINE_ID,
          status: 'ready',
          marker: 'v2-good',
          sha256: hash,
        }),
      );
    },
    probeStaging: async () => {},
  });
  const finalManifest = JSON.parse(
    fs.readFileSync(path.join(targetDir, 'manifest.json'), 'utf8'),
  );
  assert.equal(finalManifest.marker, 'v2-good');
  assert.match(finalManifest.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(fs.readdirSync(root), ['qwen3-asr-gpu']);
});

test('FireRedASR2-LLM shared validation rejects incomplete Qwen2-7B-Instruct shards or missing asr_encoder.pth.tar', (t) => {
  const dir = makeTempDir(t, 'smartsub-firered-llm-');
  const spec = getGpuModelSpec('fireredasr2-llm');

  // Seed files matching real HF FireRedASR2-LLM layout
  fs.writeFileSync(path.join(dir, 'model.pth.tar'), Buffer.alloc(79_172, 1));
  fs.writeFileSync(path.join(dir, 'cmvn.ark'), Buffer.alloc(1024, 1));
  fs.mkdirSync(path.join(dir, 'Qwen2-7B-Instruct'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'Qwen2-7B-Instruct', 'config.json'),
    '{"model_type":"qwen2"}',
  );
  fs.writeFileSync(
    path.join(dir, 'Qwen2-7B-Instruct', 'model.safetensors.index.json'),
    JSON.stringify({
      weight_map: {
        'a.weight': 'model-00001-of-00002.safetensors',
        'b.weight': 'model-00002-of-00002.safetensors',
      },
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'Qwen2-7B-Instruct', 'model-00001-of-00002.safetensors'),
    Buffer.alloc(2048, 2),
  );

  // Missing asr_encoder.pth.tar AND shard 2
  const res1 = validateQwenGpuModelDir(spec, dir);
  assert.equal(res1.ok, false);
  assert.equal(hasCompleteFireRed2Weights(dir, 'firered2-llm'), false);
  assert.equal(res1.missing.includes('asr_encoder.pth.tar'), true);
  assert.equal(
    res1.missing.includes(
      path.join('Qwen2-7B-Instruct', 'model-00002-of-00002.safetensors'),
    ),
    true,
  );

  // Complete all required files -> passes
  fs.writeFileSync(
    path.join(dir, 'asr_encoder.pth.tar'),
    Buffer.alloc(1024 * 1024 + 16, 3),
  );
  fs.writeFileSync(
    path.join(dir, 'Qwen2-7B-Instruct', 'model-00002-of-00002.safetensors'),
    Buffer.alloc(2048, 4),
  );
  const res2 = validateQwenGpuModelDir(spec, dir);
  assert.equal(res2.ok, true);
  assert.equal(hasCompleteFireRed2Weights(dir, 'firered2-llm'), true);
});
