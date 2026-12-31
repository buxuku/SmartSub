import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acquireTranscribeSlot } from '../../main/helpers/engines/transcribeGate';
import { PythonRuntimeManager } from '../../main/helpers/pythonRuntime/manager';
import {
  commitGpuModelImport,
  withPythonSidecarSlot,
} from '../../main/helpers/qwenGpu/sidecar';

// Same JSON-lines lifecycle as the Python process, without runtime or model files.
const fakeEngine = `
  require('readline').createInterface({input: process.stdin}).on('line', line => {
    const {id, method} = JSON.parse(line);
    const reply = result => console.log(JSON.stringify({id, result}));
    if (method === 'ping') reply({version:'test', engines:{}});
    if (method === 'transcribe') setTimeout(() => reply('complete'), 60);
    if (method === 'shutdown') process.exit(0);
  });
`;

for (const engine of ['qwen3-asr-gpu', 'faster-whisper'] as const) {
  for (const op of ['import', 'ping'] as const) {
    test(`${op} during ${engine} transcription never interrupts the request`, async (t) => {
      const manager = new PythonRuntimeManager(
        () => ({ command: process.execPath, args: ['-e', fakeEngine] }),
        () => {},
      );
      t.after(() => manager.stop());
      // Simulate a transcription that started after staging began, before the import commits.
      const release = await acquireTranscribeSlot(
        engine === 'faster-whisper' ? 'fasterWhisper' : 'qwenGpu',
      );
      t.after(release);
      await manager.ensureStarted(engine);
      const result = manager.request('transcribe', {}).finally(release);
      const other =
        engine === 'faster-whisper' ? 'qwen3-asr-gpu' : 'faster-whisper';
      const operation =
        op === 'import'
          ? commitGpuModelImport(
              () => manager,
              async () => {
                assert.equal(manager.isRunning, engine === 'faster-whisper');
              },
            )
          : withPythonSidecarSlot(() => manager.ensureStarted(other));
      const [text] = await Promise.all([result, operation]);
      assert.equal(text, 'complete');
      if (op === 'ping') assert.equal(manager.activeEngineId, other);
    });
  }
}

test('stop, commit and ping failures always release the transcription slot', async (t) => {
  const manager = new PythonRuntimeManager(
    () => {
      throw new Error('unexpected start');
    },
    () => {},
  );
  await assert.rejects(
    commitGpuModelImport(
      () => manager,
      async () => {
        throw new Error('swap failed');
      },
    ),
    /swap failed/,
  );
  t.mock.getter(manager, 'isRunning', () => true);
  t.mock.getter(manager, 'activeEngineId', () => 'firered2-gpu');
  t.mock.method(manager, 'stop', async () => {
    throw new Error('stop failed');
  });
  await assert.rejects(
    commitGpuModelImport(
      () => manager,
      async () => {
        assert.fail('must not commit after stop failed');
      },
    ),
    /stop failed/,
  );
  await assert.rejects(
    withPythonSidecarSlot(async () => {
      throw new Error('ping failed');
    }),
    /ping failed/,
  );
  const release = await acquireTranscribeSlot(
    'fasterWhisper',
    AbortSignal.timeout(1000),
  );
  release();
});

test('cancelling a queued overlay refresh does not stop a live transcription or leak its slot', async (t) => {
  const release = await acquireTranscribeSlot('qwenGpu');
  t.after(release);
  const cancel = new AbortController();
  const refresh = withPythonSidecarSlot(async () => {
    assert.fail('cancelled refresh must not commit');
  }, cancel.signal);
  cancel.abort();
  await assert.rejects(refresh);
  release();
  await withPythonSidecarSlot(async () => {}, AbortSignal.timeout(1000));
});

test('a new transcription waits until the GPU import commit finishes', async () => {
  const manager = new PythonRuntimeManager(
    () => {
      throw new Error('unexpected start');
    },
    () => {},
  );
  const order: string[] = [];
  const commit = commitGpuModelImport(
    () => manager,
    async () => {
      order.push('swap');
      await new Promise<void>((resolve) => setImmediate(resolve));
      order.push('committed');
    },
  );
  const transcribe = acquireTranscribeSlot('fasterWhisper').then((release) => {
    order.push('transcribe');
    release();
  });
  await Promise.all([commit, transcribe]);
  assert.deepEqual(order, ['swap', 'committed', 'transcribe']);
});
