import { acquireTranscribeSlot } from '../engines/transcribeGate';
import type { PythonRuntimeManager } from '../pythonRuntime/manager';

/** GPU 和 faster-whisper 转写均持有同一把 pySidecar 锁。 */
export async function withPythonSidecarSlot<T>(
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const release = await acquireTranscribeSlot('qwenGpu', signal);
  try {
    return await run();
  } finally {
    release();
  }
}

/** 拷贝、校验不占槽；拿到锁后才取当前实例，停止空闲 GPU 并完成目录切换。 */
export function commitGpuModelImport(
  getManager: () => PythonRuntimeManager,
  commit: () => Promise<void>,
): Promise<void> {
  return withPythonSidecarSlot(async () => {
    const manager = getManager();
    if (manager.isRunning && manager.activeEngineId !== 'faster-whisper') {
      await manager.stop();
    }
    await commit();
  });
}
