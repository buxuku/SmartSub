import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { PythonRuntimeManager } from '../pythonRuntime/manager';

const MOCK_SIDECAR_SCRIPT = `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'ping') {
    process.stdout.write(JSON.stringify({ id, result: { version: '1.0.0', python: 'mock', frozen: false, engines: { qwen_gpu: true } } }) + '\\n');
    return;
  }
  if (method === 'slow') {
    const delayMs = Number(params?.delayMs ?? 250);
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ id, result: { ok: true, delayMs } }) + '\\n');
    }, delayMs);
    return;
  }
  if (method === 'shutdown') {
    if (id !== undefined) {
      process.stdout.write(JSON.stringify({ id, result: { ok: true } }) + '\\n');
    }
    setTimeout(() => process.exit(0), 10);
    return;
  }
  process.stdout.write(JSON.stringify({ id, result: { ok: true, method } }) + '\\n');
});
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('PythonRuntimeManager idle auto-unload', () => {
  let activeManager: PythonRuntimeManager | null = null;

  afterEach(async () => {
    if (activeManager) {
      await activeManager.stop();
      activeManager = null;
    }
  });

  function createManager(idleUnloadMs: number): PythonRuntimeManager {
    const mgr = new PythonRuntimeManager(
      () => ({
        command: process.execPath,
        args: ['-e', MOCK_SIDECAR_SCRIPT],
      }),
      () => {},
      idleUnloadMs,
    );
    activeManager = mgr;
    return mgr;
  }

  test('stops sidecar automatically after idle timeout', async () => {
    const mgr = createManager(160);
    const info = await mgr.ensureStarted('qwen3-asr-gpu');
    assert.equal(info.version, '1.0.0');
    assert.equal(mgr.isRunning, true);

    await sleep(380);
    assert.equal(mgr.isRunning, false);
  });

  test('resets idle timer on new requests and unloads afterwards', async () => {
    const mgr = createManager(180);
    await mgr.ensureStarted('qwen3-asr-gpu');

    for (let i = 0; i < 3; i++) {
      await sleep(100);
      assert.equal(mgr.isRunning, true);
      const res = await mgr.request<{ ok: boolean }>('echo', { i });
      assert.equal(res.ok, true);
    }
    assert.equal(mgr.isRunning, true);

    await sleep(380);
    assert.equal(mgr.isRunning, false);
  });

  test('does not unload while a long request is in flight', async () => {
    const mgr = createManager(150);
    await mgr.ensureStarted('firered2-gpu');

    const res = await mgr.request<{ ok: boolean; delayMs: number }>('slow', {
      delayMs: 320,
    });
    assert.deepEqual(res, { ok: true, delayMs: 320 });
    assert.equal(mgr.isRunning, true);

    await sleep(360);
    assert.equal(mgr.isRunning, false);
  });
});
