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
  const legacy = path.join(dir, 'site-packages-firered2');
  const pkg = path.join(legacy, 'fireredasr2s', 'fireredasr2');
  fs.mkdirSync(pkg, { recursive: true });
  fs.mkdirSync(path.join(legacy, 'kaldi_native_fbank'));
  fs.writeFileSync(path.join(pkg, 'asr.py'), '# legacy');
  assert.equal(isQwenGpuRuntimeDirReady(dir, 'firered2-gpu'), false);
  assert.equal(isQwenGpuRuntimeDirReady(dir, 'qwen3-asr-gpu'), true);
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

test('FireRed official 1,472-byte encoder, four shards and tokenizer must all be present', (t) => {
  const dir = makeTempDir(t, 'smartsub-firered-llm-');
  const spec = getGpuModelSpec('fireredasr2-llm');
  const llm = path.join(dir, 'Qwen2-7B-Instruct');
  fs.mkdirSync(llm);
  // Fake only the large sizes; never allocate GB-sized fixtures (including on Windows).
  const largeFiles = new Map<string, number>();
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file, ...args) => {
    const st = stat(file, ...args);
    if (largeFiles.has(file)) st.size = largeFiles.get(file)!;
    return st;
  });
  function seed(file: string, size: number) {
    fs.writeFileSync(file, 'x');
    largeFiles.set(file, size);
  }
  seed(path.join(dir, 'model.pth.tar'), 3_627_720_250);
  seed(path.join(dir, 'cmvn.ark'), 1311);
  const encoder = path.join(dir, 'asr_encoder.pth.tar');
  seed(encoder, 1472);
  for (const [file, size] of Object.entries({
    'config.json': 663,
    'generation_config.json': 243,
    'tokenizer.json': 7028015,
    'tokenizer_config.json': 1288,
    'merges.txt': 1671839,
    'vocab.json': 2776833,
  })) {
    seed(path.join(llm, file), size);
  }
  const weight_map: Record<string, string> = {};
  [3945426872, 3864726352, 3864726408, 3556392240].forEach((size, i) => {
    const name = 'model-0000' + (i + 1) + '-of-00004.safetensors';
    weight_map['weight' + i] = name;
    seed(path.join(llm, name), size);
  });
  const index = path.join(llm, 'model.safetensors.index.json');
  fs.writeFileSync(index, JSON.stringify({ weight_map }).padEnd(27752));
  assert.deepEqual(validateQwenGpuModelDir(spec, dir).missing, []);
  assert.equal(hasCompleteFireRed2Weights(dir, spec.arch), true);
  for (const [file, size] of Array.from(largeFiles)) {
    largeFiles.set(file, size - 1);
    assert.equal(hasCompleteFireRed2Weights(dir, spec.arch), false, file);
    largeFiles.set(file, size);
  }
  const alias = 'model-00001-of-00001.safetensors';
  seed(path.join(llm, alias), 2048);
  fs.writeFileSync(
    index,
    JSON.stringify({ weight_map: { a: alias } }).padEnd(27752),
  );
  assert.equal(hasCompleteFireRed2Weights(dir, spec.arch), false);
  fs.rmSync(index);
  assert.equal(hasCompleteFireRed2Weights(dir, spec.arch), false);
});

test('Qwen: an interrupted download before the next request opens a .tmp is not installed', (t) => {
  const dir = makeTempDir(t, 'smartsub-shard-');
  const spec = getGpuModelSpec('qwen3-asr-1.7b-aligned');
  const ready = () =>
    validateQwenGpuModelDir(spec, dir, {
      allowSingleAsr: true,
      hasReusableAligner: true,
    }).ok;
  for (const file of [
    'config.json',
    'preprocessor_config.json',
    'tokenizer_config.json',
    'merges.txt',
    'vocab.json',
  ]) {
    fs.writeFileSync(path.join(dir, file), '{}');
  }
  fs.writeFileSync(path.join(dir, 'chat_template.jinja'), '{{ messages }}');
  const a = 'model-00001-of-00002.safetensors';
  const b = 'model-00002-of-00002.safetensors';
  const index = path.join(dir, 'model.safetensors.index.json');
  const seed = (file: string) =>
    fs.writeFileSync(path.join(dir, file), Buffer.alloc(2048, 1));
  seed(a);
  assert.equal(ready(), false);
  fs.writeFileSync(index, JSON.stringify({ weight_map: { a, b } }));
  assert.equal(ready(), false);
  seed(b);
  assert.equal(ready(), true);
  for (const weight_map of [
    { a },
    [a, b],
    { a, b: '../x' },
    { a, b: 'config.json' },
    {},
  ]) {
    fs.writeFileSync(index, JSON.stringify({ weight_map }));
    assert.equal(ready(), false);
  }
  fs.rmSync(index);
  assert.equal(ready(), false);
  seed('model.safetensors');
  assert.equal(ready(), true);
  fs.rmSync(path.join(dir, 'vocab.json'));
  assert.equal(ready(), false);
});

test('Canary loads only model.safetensors, not a .bin or sharded checkpoint', (t) => {
  const dir = makeTempDir(t, 'smartsub-canary-');
  const spec = getGpuModelSpec('canary-qwen-2.5b');
  assert.equal(spec.family, 'canary');
  fs.writeFileSync(path.join(dir, 'config.json'), '{}');
  fs.writeFileSync(path.join(dir, 'pytorch_model.bin'), Buffer.alloc(2048, 1));
  assert.equal(validateQwenGpuModelDir(spec, dir).ok, false);
  const shard = 'model-00001-of-00001.safetensors';
  fs.writeFileSync(path.join(dir, shard), Buffer.alloc(2048, 1));
  fs.writeFileSync(
    path.join(dir, 'model.safetensors.index.json'),
    JSON.stringify({ weight_map: { a: shard } }),
  );
  assert.equal(validateQwenGpuModelDir(spec, dir).ok, false);
  fs.writeFileSync(path.join(dir, 'model.safetensors'), Buffer.alloc(2048, 1));
  assert.equal(validateQwenGpuModelDir(spec, dir).ok, true);
});

test('OmniASR needs processor and tokenizer assets alongside complete weights', (t) => {
  const dir = makeTempDir(t, 'smartsub-omni-');
  const spec = getGpuModelSpec('omniasr-ctc-300m-v2');
  for (const name of [
    'config.json',
    'processor_config.json',
    'tokenizer_config.json',
    'tokenizer.json',
  ]) {
    fs.writeFileSync(path.join(dir, name), '{}');
  }
  fs.writeFileSync(path.join(dir, 'model.safetensors'), Buffer.alloc(2048));
  assert.equal(validateQwenGpuModelDir(spec, dir).ok, true);
  fs.rmSync(path.join(dir, 'processor_config.json'));
  assert.equal(validateQwenGpuModelDir(spec, dir).ok, false);
});
