import fs from 'fs';
import path from 'path';
import { logMessage } from '../storeManager';
import { getFasterWhisperModelsPath } from '../modelCatalog';
import { PythonRuntimeManager, type EngineCommand } from './manager';
import {
  getRuntimePythonPath,
  getEngineDir,
  getEngineMainPy,
  getEngineSitePackages,
  isRuntimeInstalled,
} from './paths';
import type { PyEngineId } from '../../../types/engine';
import { getExtraResourcesPath } from '../utils';

export * from './protocol';
export { PythonRuntimeManager, PythonEngineError } from './manager';

const NOT_READY_MSG =
  'Python engine not ready. Download the faster-whisper runtime (Resource Hub > Engines), or set PYTHON_ENGINE_CMD for local development.';

function resolveEngineEnv(engineId: PyEngineId): Record<string, string> {
  if (
    engineId === 'qwen3-asr-gpu' ||
    engineId === 'omniasr-gpu' ||
    engineId === 'firered2-gpu'
  ) {
    const vadPath = path.join(
      getExtraResourcesPath(),
      'sherpa',
      'vad',
      'silero_vad.onnx',
    );
    const mode =
      engineId === 'omniasr-gpu'
        ? 'omniasr'
        : engineId === 'firered2-gpu'
          ? 'firered2'
          : 'qwen';
    return {
      QWEN_GPU_VAD_MODEL: vadPath,
      GPU_SIDECAR_MODE: mode,
      HF_HUB_DISABLE_TELEMETRY: '1',
      TOKENIZERS_PARALLELISM: 'false',
    };
  }
  const modelsPath = getFasterWhisperModelsPath();
  return {
    HF_HOME: modelsPath,
    HF_HUB_CACHE: path.join(modelsPath, 'hub'),
  };
}

function resolveEngineCommand(engineId: PyEngineId): EngineCommand {
  if (engineId === 'faster-whisper') {
    const override = process.env.PYTHON_ENGINE_CMD;
    if (override) {
      const parts = override.split(' ').filter(Boolean);
      return { command: parts[0], args: parts.slice(1) };
    }
  }

  if (!isRuntimeInstalled(engineId)) {
    throw new Error(NOT_READY_MSG);
  }

  const runtimeDir = getEngineDir(engineId);
  if (
    engineId === 'qwen3-asr-gpu' ||
    engineId === 'omniasr-gpu' ||
    engineId === 'firered2-gpu'
  ) {
    const bundledEngineDir = path.join(
      getExtraResourcesPath(),
      'qwen-gpu-engine',
    );
    const mainPy = fs.existsSync(getEngineMainPy(engineId))
      ? getEngineMainPy(engineId)
      : path.join(bundledEngineDir, 'main.py');
    const pythonPaths = [
      ...(engineId === 'omniasr-gpu'
        ? [path.join(runtimeDir, 'site-packages-hf5')]
        : engineId === 'firered2-gpu'
          ? [path.join(runtimeDir, 'site-packages-firered2')]
          : []),
      getEngineSitePackages(engineId),
      runtimeDir,
      bundledEngineDir,
    ];
    return {
      command: getRuntimePythonPath(runtimeDir),
      args: [mainPy],
      cwd: runtimeDir,
      pythonHome: runtimeDir,
      pythonPath: pythonPaths.join(path.delimiter),
      env: resolveEngineEnv(engineId),
    };
  }

  // 自包含运行时：内嵌解释器跑同目录 main.py，PYTHONHOME=运行时根、PYTHONPATH=其 site-packages。
  return {
    command: getRuntimePythonPath(runtimeDir),
    args: [
      path.join(getExtraResourcesPath(), 'python-review', 'bootstrap.py'),
      getEngineMainPy(engineId),
    ],
    cwd: runtimeDir,
    pythonHome: runtimeDir,
    pythonPath: getEngineSitePackages(engineId),
    env: resolveEngineEnv(engineId),
  };
}

let manager: PythonRuntimeManager | null = null;

export function getPythonRuntimeManager(): PythonRuntimeManager {
  if (!manager) {
    manager = new PythonRuntimeManager(resolveEngineCommand, (msg, level) =>
      logMessage(msg, level),
    );
  }
  return manager;
}

export async function shutdownPythonRuntime(): Promise<void> {
  if (manager) {
    await manager.stop();
    manager = null;
  }
}
