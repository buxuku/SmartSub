import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { acquireTranscribeSlot } from '../../main/helpers/engines/transcribeGate';
import { getGpuModelSpec } from '../../types/qwenGpuModels';

// node --test isolates this file. Keep the real paths, installer, router and
// downloader; replace Electron, network, model bytes and Python processes.
function stub(id: string, exports: object) {
  const key = require.resolve(id);
  require.cache[key] = Object.assign(new Module(key), {
    exports,
    loaded: true,
  });
}

let root: string;
const runtime = () => path.join(root, 'runtime');
const digests = new Map<string, string>();
const manager = {
  activeEngineId: 'firered2-gpu',
  get isRunning() {
    return false;
  },
  async stop() {},
  ensureStarted: async () => ({ engines: { firered2_gpu: true } }),
  transcribe: () => ({ id: 'test', result: Promise.resolve({ segments: [] }) }),
  cancel() {},
};
stub('electron', { app: { getPath: () => root } });
stub('../../main/helpers/storeManager', {
  store: { get: () => ({}) },
  logMessage() {},
});
stub('../../main/helpers/utils', {
  getExtraResourcesPath: () => path.resolve('extraResources'),
});
stub('../../main/helpers/pythonRuntime', {
  getPythonRuntimeManager: () => manager,
});
stub('../../main/helpers/pythonRuntime/paths', {
  getEngineDir: runtime,
  getPyEnginesRoot: () => root,
  getRuntimePythonPath: () => process.execPath,
  isRuntimeInstalled: () => true,
  readEngineManifest: () => ({}),
});
stub('../../main/helpers/qwenGpu/resumableDownload', {
  computeFileSha256: async (file: string) => digests.get(file),
  downloadFileResumable: async ({ destPath }: { destPath: string }) => {
    assert.ok(destPath.endsWith('.zip'));
    fs.writeFileSync(destPath, 'archive');
  },
});
stub('../../main/helpers/fileUtils', { formatSrtContent: () => '' });
stub('../../main/helpers/wordTimelineSidecar', {});
stub('../../main/helpers/subtitleRefine', {});
stub('../../main/helpers/subtitleTiming', {
  subtitleCueFromSegment: String,
  trimSubtitleTrailingSilence: () => [],
});
stub('../../main/helpers/missedSpeechStage', {
  runMissedSpeechCheck: async () => {},
});
stub('../../main/helpers/engines/registry', {
  getEngineAdapterForTask: () =>
    require('../../main/helpers/engines/qwenGpuEngine').qwenGpuEngineAdapter,
});

const paths =
  require('../../main/helpers/qwenGpu/paths') as typeof import('../../main/helpers/qwenGpu/paths');
const pins =
  require('../../main/helpers/qwenGpu/fireRed2Integrity') as typeof import('../../main/helpers/qwenGpu/fireRed2Integrity');
const {
  QwenGpuModelDownloader,
} = require('../../main/helpers/qwenGpu/modelDownloader');
const { getQwenGpuRuntimeInstaller } =
  require('../../main/helpers/qwenGpu/runtimeInstaller') as typeof import('../../main/helpers/qwenGpu/runtimeInstaller');
const {
  routeTranscription,
} = require('../../main/helpers/transcriptionRouter');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-gpu-'));
});
afterEach(() => {
  digests.clear();
  fs.rmSync(root, { recursive: true, force: true });
});

function seedFireRed(t: TestContext, id: string) {
  const dir = paths.getQwenGpuAsrModelDir(id);
  const { files } = pins.fireRedManifest(getGpuModelSpec(id).arch);
  const sizes = new Map<string, number>();
  const stat = fs.statSync;
  t.mock.method(
    fs,
    'statSync',
    (file: fs.PathLike, opts?: fs.StatSyncOptions) => {
      const st = stat(file, opts);
      if (typeof file === 'string' && sizes.has(file))
        st.size = sizes.get(file)!;
      return st;
    },
  );
  const weight_map: Record<string, string> = {};
  for (const [name, size, digest] of files) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (name.endsWith('.safetensors')) weight_map[name] = path.basename(file);
    fs.writeFileSync(
      file,
      name.endsWith('.index.json') ? JSON.stringify({ weight_map }) : 'x',
    );
    sizes.set(file, size);
    digests.set(file, digest);
  }
  assert.ok(paths.isQwenGpuModelInstalled(id));
  return dir;
}

test('FireRed LLM retries tolerate unrelated legacy .tmp files but report conflicting files', async (t) => {
  const modelId = 'fireredasr2-llm';
  const dir = seedFireRed(t, modelId);
  const llm = path.join(dir, 'Qwen2-7B-Instruct');
  const downloader = new QwenGpuModelDownloader();
  const retry = () =>
    downloader.download({ modelId, autoInstallRuntime: false });
  const old = path.join(dir, 'train_bpe1000.model.tmp');
  fs.writeFileSync(old, 'unrelated');
  fs.writeFileSync(path.join(llm, 'README.md.tmp'), 'unrelated');
  assert.deepEqual(await retry(), { success: true });
  assert.deepEqual(await retry(), { success: true });
  assert.equal(fs.readFileSync(old, 'utf8'), 'unrelated');
  for (const file of [
    path.join(dir, 'model.pth.tar.tmp'),
    path.join(llm, 'model-00001-of-00004.safetensors.tmp'),
    path.join(llm, 'model.safetensors'),
    path.join(llm, 'pytorch_model.bin'),
    path.join(llm, 'adapter_config.json'),
  ]) {
    fs.writeFileSync(file, 'conflict');
    const result = await retry();
    assert.equal(result.success, false);
    assert.ok(result.error.includes(path.basename(file)), result.error);
    fs.unlinkSync(file);
  }
  assert.deepEqual(await retry(), { success: true });
});

test('FireRed AED still requires train_bpe1000.model and rejects its .tmp', (t) => {
  const id = 'fireredasr2-aed';
  const dir = seedFireRed(t, id);
  fs.writeFileSync(path.join(dir, 'train_bpe1000.model.tmp'), 'incomplete');
  assert.equal(paths.isQwenGpuModelInstalled(id), false);
});

function mockOverlay(t: TestContext) {
  seedFireRed(t, 'fireredasr2-aed');
  const dir = paths.getQwenGpuFireRed2SitePackages();
  fs.mkdirSync(dir, { recursive: true });
  const legacy = path.join(dir, 'old');
  fs.writeFileSync(legacy, 'old');
  const installer = getQwenGpuRuntimeInstaller();
  const transcribe = t.mock.method(manager, 'transcribe');
  const start = t.mock.method(manager, 'ensureStarted');
  const kill = t.mock.fn();
  let finishPip: () => void;
  t.mock.method(childProcess, 'spawn', (_exe: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      exitCode: null,
      kill() {
        kill();
        setImmediate(() => child.emit('close', 1));
      },
    });
    if (args[0] === '-c') {
      setImmediate(() => child.emit('close', 0));
    } else {
      assert.ok(args.includes('--require-hashes'));
      const stage = args[args.indexOf('--target') + 1];
      for (const name of pins.FIRERED2_OVERLAY_FILES) {
        const dest = path.join(stage, name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, 'stub');
      }
      finishPip = () => child.emit('close', 0);
    }
    return child;
  });
  const run = (signal: AbortSignal) =>
    routeTranscription({
      signal,
      file: { tempAudioFile: 'mock', srtFile: path.join(root, 'out.srt') },
      event: { sender: { send() {} } },
      formData: { model: 'fireredasr2-aed', transcriptionEngine: 'qwenGpu' },
    });
  return {
    installer,
    run,
    legacy,
    kill,
    transcribe,
    start,
    finish: () => finishPip(),
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test('cancelling transcription interrupts its own pip and releases the slot without swapping', async (t) => {
  const { installer, run, legacy, kill, transcribe, start, finish } =
    mockOverlay(t);
  const controller = new AbortController();
  const task = assert.rejects(run(controller.signal), /TASK_CANCELLED/);
  await tick();
  assert.ok(installer.isBusy());
  const next = acquireTranscribeSlot(
    'fasterWhisper',
    AbortSignal.timeout(2000),
  );
  controller.abort();
  if (!kill.mock.callCount()) finish(); // let a broken cancellation settle too
  await task;
  const release = await next;
  release();
  assert.equal(kill.mock.callCount(), 1);
  assert.equal(installer.isBusy(), false);
  assert.equal(start.mock.callCount(), 0);
  assert.equal(transcribe.mock.callCount(), 0);
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'old');
  assert.ok(
    !fs.readdirSync(runtime()).some((name) => name.includes('.staging-')),
  );
  assert.ok(!fs.readdirSync(root).some((name) => name.endsWith('.zip')));
});

test('abort while stopping the old sidecar preserves the legacy overlay', async (t) => {
  const { run, legacy, finish, transcribe } = mockOverlay(t);
  const controller = new AbortController();
  t.mock.getter(manager, 'isRunning', () => true);
  t.mock.method(manager, 'stop', async () => controller.abort());
  const task = assert.rejects(run(controller.signal), /TASK_CANCELLED/);
  await tick();
  finish();
  await task;
  assert.ok(fs.existsSync(legacy));
  assert.equal(transcribe.mock.callCount(), 0);
});

test('downloader cancellation only stops the overlay it started', async (t) => {
  const { installer, legacy, kill } = mockOverlay(t);
  const downloader = new QwenGpuModelDownloader();
  const other = new QwenGpuModelDownloader();
  const task = downloader.download({ modelId: 'fireredasr2-aed' });
  await tick();
  other.cancel();
  assert.equal(kill.mock.callCount(), 0);
  downloader.cancel();
  assert.equal((await task).success, false);
  assert.equal(kill.mock.callCount(), 1);
  assert.ok(fs.existsSync(legacy));
  assert.equal(installer.isBusy(), false);
});

test('a busy installer belongs to the other operation, not to the cancelled task', async (t) => {
  const { installer, run, kill, finish } = mockOverlay(t);
  const other = installer.ensureFireRed2Overlay();
  await tick();
  const controller = new AbortController();
  await assert.rejects(run(controller.signal), /operation_in_progress/);
  controller.abort();
  assert.equal(kill.mock.callCount(), 0);
  finish();
  assert.deepEqual(await other, { success: true });
});

test('transcription upgrades a legacy overlay in its existing slot', async (t) => {
  const { run, legacy, finish, transcribe } = mockOverlay(t);
  const task = run(new AbortController().signal);
  await tick();
  finish();
  await task;
  assert.equal(fs.existsSync(legacy), false);
  assert.ok(paths.isQwenGpuFireRed2Installed());
  assert.equal(transcribe.mock.callCount(), 1);
});

test('abort during startup prevents sending even a single transcribe', async (t) => {
  const { run, finish, start, transcribe } = mockOverlay(t);
  const controller = new AbortController();
  start.mock.mockImplementation(async () => {
    controller.abort();
    return { engines: { firered2_gpu: true } };
  });
  const task = assert.rejects(run(controller.signal), /TASK_CANCELLED/);
  await tick();
  finish();
  await task;
  assert.equal(transcribe.mock.callCount(), 0);
});

function seedQwen(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of [
    'config.json',
    'preprocessor_config.json',
    'tokenizer_config.json',
    'merges.txt',
    'vocab.json',
  ]) {
    fs.writeFileSync(path.join(dir, name), '{}');
  }
  fs.writeFileSync(path.join(dir, 'model.safetensors'), Buffer.alloc(2048));
}

for (const id of ['qwen3-asr-0.6b-aligned', 'qwen3-asr-1.7b-aligned']) {
  test(id + ' resolves the canonical template path on the host volume', () => {
    const dir = paths.getQwenGpuAsrModelDir(id);
    seedQwen(dir);
    fs.writeFileSync(
      path.join(dir, 'CHAT_TEMPLATE.JSON'),
      JSON.stringify({ chat_template: '{{ messages }}' }),
    );
    assert.equal(
      paths.isQwenGpuAsrModelInstalled(id),
      fs.existsSync(path.join(dir, 'chat_template.json')),
    );
  });

  test(id + ' falls back to processor config for a lone empty default', () => {
    const dir = paths.getQwenGpuAsrModelDir(id);
    seedQwen(dir);
    const extra = path.join(dir, 'additional_chat_templates');
    fs.mkdirSync(extra);
    fs.writeFileSync(path.join(extra, 'default.jinja'), '');
    assert.equal(paths.isQwenGpuAsrModelInstalled(id), false);
    fs.writeFileSync(
      path.join(dir, 'processor_config.json'),
      JSON.stringify({ chat_template: '{{ messages }}' }),
    );
    assert.equal(paths.isQwenGpuAsrModelInstalled(id), true);
    fs.writeFileSync(path.join(extra, 'other.jinja'), '{{ messages }}');
    assert.equal(paths.isQwenGpuAsrModelInstalled(id), false);
    fs.rmSync(extra, { recursive: true });
    for (const empty of [{}, []]) {
      fs.writeFileSync(
        path.join(dir, 'chat_template.json'),
        JSON.stringify({ chat_template: empty }),
      );
      assert.equal(paths.isQwenGpuAsrModelInstalled(id), true);
    }
  });

  test(id + ' rejects a legacy JSON template with a UTF-8 BOM', () => {
    const dir = paths.getQwenGpuAsrModelDir(id);
    seedQwen(dir);
    fs.writeFileSync(
      path.join(dir, 'chat_template.json'),
      '\ufeff' + JSON.stringify({ chat_template: '{{ messages }}' }),
    );
    assert.equal(paths.isQwenGpuAsrModelInstalled(id), false);
  });

  test(id + ' reads every named template even with a usable root Jinja', () => {
    const dir = paths.getQwenGpuAsrModelDir(id);
    seedQwen(dir);
    fs.writeFileSync(path.join(dir, 'chat_template.jinja'), '{{ messages }}');
    const extra = path.join(dir, 'additional_chat_templates');
    fs.mkdirSync(extra);
    fs.writeFileSync(path.join(extra, 'other.jinja'), Buffer.from([0xff]));
    assert.equal(paths.isQwenGpuAsrModelInstalled(id), false);
    fs.writeFileSync(path.join(extra, 'other.jinja'), '{{ messages }}');
    assert.equal(paths.isQwenGpuAsrModelInstalled(id), true);
    fs.rmSync(extra, { recursive: true });
    fs.writeFileSync(extra, 'not a directory');
    assert.equal(paths.isQwenGpuAsrModelInstalled(id), true);
  });

  test(
    id +
      ' requires a processor chat template, but the shared ForcedAligner does not',
    () => {
      const spec = getGpuModelSpec(id);
      const dir = paths.getQwenGpuAsrModelDir(id);
      const shared = paths.getQwenGpuSharedAlignerDir();
      seedQwen(dir);
      seedQwen(shared);
      assert.equal(paths.findReusableLocalAlignerDir(), shared);
      const check = (ready: boolean) => {
        assert.equal(paths.isQwenGpuAsrModelInstalled(id), ready);
        assert.equal(paths.isQwenGpuModelInstalled(id), ready);
        assert.equal(
          paths.validateQwenGpuModelDir(spec, paths.getQwenGpuBundleDir(id), {
            hasReusableAligner: true,
          }).ok,
          ready,
        );
        assert.equal(
          paths.validateQwenGpuModelDir(spec, dir, {
            hasReusableAligner: true,
            allowSingleAsr: true,
          }).ok,
          ready,
        );
        assert.equal(paths.isQwenGpuAlignerModelInstalled(id), true);
      };
      check(false);
      assert.equal(paths.cleanupUnusedSharedAligner(), false);
      const json = path.join(dir, 'chat_template.json');
      const jinja = path.join(dir, 'chat_template.jinja');
      const template = JSON.stringify({ chat_template: '{{ messages }}' });
      fs.writeFileSync(path.join(dir, 'tokenizer_config.json'), template);
      check(false); // ProcessorMixin does not fall back to the tokenizer
      for (const bad of [
        '{',
        '{}',
        '{"chat_template":" "}',
        '{"chat_template":{"other":"x"}}',
      ]) {
        fs.writeFileSync(json, bad);
        check(false);
      }
      fs.writeFileSync(json, template);
      check(true);
      fs.rmSync(json);
      fs.writeFileSync(jinja, Buffer.from([0xff]));
      check(false);
      fs.writeFileSync(jinja, '  ');
      check(false);
      fs.writeFileSync(jinja, '{{ messages }}');
      check(true);
      fs.writeFileSync(json, '{'); // malformed legacy JSON takes precedence
      check(false);
      fs.rmSync(json);
      fs.rmSync(jinja);
      const processor = path.join(dir, 'processor_config.json');
      fs.writeFileSync(processor, template);
      check(true);
      fs.writeFileSync(
        processor,
        JSON.stringify({ chat_template: { default: '{{ messages }}' } }),
      );
      check(true);
      fs.rmSync(processor);
      const extra = path.join(dir, 'additional_chat_templates');
      fs.mkdirSync(extra);
      fs.writeFileSync(path.join(extra, 'other.jinja'), '{{ messages }}');
      check(false);
      fs.writeFileSync(path.join(extra, 'default.jinja'), '{{ messages }}');
      check(true);
      fs.writeFileSync(json, template);
      check(false); // mixing legacy JSON with named templates raises
    },
  );
}
