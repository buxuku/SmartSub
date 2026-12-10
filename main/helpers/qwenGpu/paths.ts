import fs from 'fs';
import path from 'path';
import { app } from 'electron';
import {
  DEFAULT_QWEN_GPU_MODEL_ID,
  QWEN_GPU_MODEL_CATALOG,
  getGpuModelSpec,
} from '../../../types/qwenGpuModels';
import { store } from '../storeManager';
import { resolveModelRoot } from '../storagePaths';
import {
  getEngineDir,
  isRuntimeInstalled,
  readEngineManifest,
} from '../pythonRuntime/paths';

export const QWEN_GPU_ENGINE_ID = 'qwen3-asr-gpu' as const;
export const OMNIASR_GPU_ENGINE_ID = 'omniasr-gpu' as const;
export const FIRERED2_GPU_ENGINE_ID = 'firered2-gpu' as const;
export const QWEN_GPU_MODEL_ID = DEFAULT_QWEN_GPU_MODEL_ID;

export const QWEN_GPU_ASR_REPO = 'Qwen/Qwen3-ASR-1.7B';
export const QWEN_GPU_ALIGNER_REPO = 'Qwen/Qwen3-ForcedAligner-0.6B';

export const QWEN_GPU_ASR_DIR_NAME = 'Qwen3-ASR-1.7B';
export const QWEN_GPU_ALIGNER_DIR_NAME = 'Qwen3-ForcedAligner-0.6B';

export function getQwenGpuRuntimeDir(): string {
  return getEngineDir(QWEN_GPU_ENGINE_ID);
}

export function isQwenGpuRuntimeInstalled(): boolean {
  return isRuntimeInstalled(QWEN_GPU_ENGINE_ID);
}

export function getQwenGpuHf5SitePackages(): string {
  return path.join(getQwenGpuRuntimeDir(), 'site-packages-hf5');
}

export function isQwenGpuHf5Installed(): boolean {
  const pkgDir = getQwenGpuHf5SitePackages();
  return fs.existsSync(path.join(pkgDir, 'transformers', '__init__.py'));
}

export function getQwenGpuFireRed2SitePackages(): string {
  return path.join(getQwenGpuRuntimeDir(), 'site-packages-firered2');
}

export function isQwenGpuFireRed2Installed(): boolean {
  const pkgDir = getQwenGpuFireRed2SitePackages();
  return (
    fs.existsSync(
      path.join(pkgDir, 'fireredasr2s', 'fireredasr2', 'asr.py'),
    ) && fs.existsSync(path.join(pkgDir, 'kaldi_native_fbank'))
  );
}

export function readQwenGpuRuntimeManifest() {
  return readEngineManifest(QWEN_GPU_ENGINE_ID);
}

export function getQwenGpuModelsPath(): string {
  const resolved = resolveModelRoot(
    'qwenGpu',
    store.get('settings'),
    app.getPath('userData'),
  ).path;
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true });
  }
  return resolved;
}

export function getQwenGpuBundleDir(
  modelId: string = QWEN_GPU_MODEL_ID,
): string {
  return path.join(getQwenGpuModelsPath(), modelId);
}

export function getQwenGpuAsrModelDir(
  modelId: string = QWEN_GPU_MODEL_ID,
): string {
  const spec = getGpuModelSpec(modelId);
  return path.join(getQwenGpuBundleDir(spec.id), spec.asrDirName);
}

export function getQwenGpuAlignerModelDir(
  modelId: string = QWEN_GPU_MODEL_ID,
): string {
  const spec = getGpuModelSpec(modelId);
  return path.join(
    getQwenGpuBundleDir(spec.id),
    spec.alignerDirName || QWEN_GPU_ALIGNER_DIR_NAME,
  );
}

export function getQwenGpuTokenizerDir(
  modelId: string = QWEN_GPU_MODEL_ID,
): string {
  const spec = getGpuModelSpec(modelId);
  return path.join(
    getQwenGpuBundleDir(spec.id),
    spec.tokenizerDirName || 'qwen3-tokenizer',
  );
}

/** 校验 HuggingFace 模型目录已完整落盘（存在 config.json、非空 .safetensors/.bin 权重，且无未完成 .tmp）。 */
export function hasCompleteHfWeights(dir: string): boolean {
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
    const entries = fs.readdirSync(dir);
    if (!entries.includes('config.json')) return false;
    if (entries.some((name) => name.endsWith('.tmp'))) return false;

    const indexPath = path.join(dir, 'model.safetensors.index.json');
    if (fs.existsSync(indexPath)) {
      const indexJson = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
      const weightMap = indexJson?.weight_map;
      if (weightMap && typeof weightMap === 'object') {
        const shards = new Set(Object.values(weightMap) as string[]);
        for (const shard of shards) {
          const shardPath = path.join(dir, shard);
          if (!fs.existsSync(shardPath) || fs.statSync(shardPath).size <= 0) {
            return false;
          }
        }
        return shards.size > 0;
      }
    }

    return entries.some((name) => {
      if (!name.endsWith('.safetensors') && !name.endsWith('.bin')) return false;
      const st = fs.statSync(path.join(dir, name));
      return st.isFile() && st.size > 1024;
    });
  } catch {
    return false;
  }
}

export function hasCompleteCanaryTokenizer(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, 'config.json')) &&
    fs.existsSync(path.join(dir, 'tokenizer.json'))
  );
}

export function hasCompleteFireRed2Weights(dir: string, arch: string): boolean {
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
    const entries = fs.readdirSync(dir);
    if (entries.some((name) => name.endsWith('.tmp'))) return false;
    const modelPath = path.join(dir, 'model.pth.tar');
    if (
      !fs.existsSync(modelPath) ||
      fs.statSync(modelPath).size <= 1024 * 1024 ||
      !fs.existsSync(path.join(dir, 'cmvn.ark'))
    ) {
      return false;
    }
    if (arch === 'firered2-aed') {
      return (
        fs.existsSync(path.join(dir, 'dict.txt')) &&
        fs.existsSync(path.join(dir, 'train_bpe1000.model'))
      );
    }
    const llmDir = path.join(dir, 'Qwen2-7B-Instruct');
    return hasCompleteHfWeights(llmDir);
  } catch {
    return false;
  }
}

export function isQwenGpuAsrModelInstalled(
  modelId: string = QWEN_GPU_MODEL_ID,
): boolean {
  const spec = getGpuModelSpec(modelId);
  const dir = getQwenGpuAsrModelDir(spec.id);
  if (spec.family === 'firered2') {
    return hasCompleteFireRed2Weights(dir, spec.arch);
  }
  return hasCompleteHfWeights(dir);
}

export function isQwenGpuAlignerModelInstalled(
  modelId: string = QWEN_GPU_MODEL_ID,
): boolean {
  const spec = getGpuModelSpec(modelId);
  if (!spec.supportsForcedAligner) return false;
  return hasCompleteHfWeights(getQwenGpuAlignerModelDir(spec.id));
}

export function isQwenGpuModelInstalled(
  modelId: string = QWEN_GPU_MODEL_ID,
): boolean {
  const spec = getGpuModelSpec(modelId);
  if (spec.family === 'omniasr' || spec.family === 'firered2') {
    return isQwenGpuAsrModelInstalled(spec.id);
  }
  if (spec.family === 'canary') {
    return isQwenGpuAsrModelInstalled(spec.id);
  }
  return (
    isQwenGpuAsrModelInstalled(spec.id) &&
    isQwenGpuAlignerModelInstalled(spec.id)
  );
}

export function getInstalledQwenGpuModels(): string[] {
  return QWEN_GPU_MODEL_CATALOG.filter((m) =>
    isQwenGpuModelInstalled(m.id),
  ).map((m) => m.id);
}

/**
 * 扫描本地已完整的 Qwen3-ForcedAligner-0.6B 目录，供下载另一 Qwen3 规格时复用免网络下载。
 */
export function findReusableLocalAlignerDir(
  excludeModelId?: string,
): string | null {
  for (const spec of QWEN_GPU_MODEL_CATALOG) {
    if (spec.family !== 'qwen3' || spec.id === excludeModelId) continue;
    const alignerDir = getQwenGpuAlignerModelDir(spec.id);
    if (hasCompleteHfWeights(alignerDir)) {
      return alignerDir;
    }
  }
  return null;
}
