import fs from 'fs';
import path from 'path';
import { app } from 'electron';
import { isVerifiedFireRedOverlay } from './fireRed2Integrity';
import {
  DEFAULT_QWEN_GPU_MODEL_ID,
  QWEN_GPU_MODEL_CATALOG,
  getGpuModelSpec,
} from '../../../types/qwenGpuModels';
import { store } from '../storeManager';
import { resolveModelRoot } from '../storagePaths';
import { getExtraResourcesPath } from '../utils';
import {
  getEngineDir,
  isRuntimeInstalled,
  readEngineManifest,
} from '../pythonRuntime/paths';
import {
  FIRERED2_GPU_ENGINE_ID,
  OMNIASR_GPU_ENGINE_ID,
  QWEN_GPU_ALIGNER_DIR_NAME,
  QWEN_GPU_ENGINE_ID,
  QWEN_GPU_ENGINE_SCRIPTS,
  assertScriptsComplete,
  getSharedAlignerDirForRoot,
  hasCompleteCanaryTokenizer,
  hasCompleteFireRed2Weights,
  hasCompleteHfWeights,
  isQwenGpuRuntimeDirReady,
  resolveSafeModelBundleDir,
  resolveSafeRepoFileDest,
  validateQwenGpuModelDir,
  verifyScriptsInDir,
} from './validation';

export {
  FIRERED2_GPU_ENGINE_ID,
  OMNIASR_GPU_ENGINE_ID,
  QWEN_GPU_ALIGNER_DIR_NAME,
  QWEN_GPU_ENGINE_ID,
  QWEN_GPU_ENGINE_SCRIPTS,
  assertScriptsComplete,
  getSharedAlignerDirForRoot,
  hasCompleteCanaryTokenizer,
  hasCompleteFireRed2Weights,
  hasCompleteHfWeights,
  isQwenGpuRuntimeDirReady,
  resolveSafeModelBundleDir,
  resolveSafeRepoFileDest,
  validateQwenGpuModelDir,
  verifyScriptsInDir,
};

export const QWEN_GPU_MODEL_ID = DEFAULT_QWEN_GPU_MODEL_ID;
export const QWEN_GPU_ASR_REPO = 'Qwen/Qwen3-ASR-1.7B';
export const QWEN_GPU_ALIGNER_REPO = 'Qwen/Qwen3-ForcedAligner-0.6B';
export const QWEN_GPU_ASR_DIR_NAME = 'Qwen3-ASR-1.7B';

export function getBundledQwenGpuScriptsDir(): string {
  return path.join(getExtraResourcesPath(), 'qwen-gpu-engine');
}

export function verifyBundledQwenGpuScripts(
  bundledDir: string = getBundledQwenGpuScriptsDir(),
): void {
  assertScriptsComplete(bundledDir, 'bundled extraResources/qwen-gpu-engine');
}

export function verifyRuntimeEngineScripts(
  runtimeDir: string = getQwenGpuRuntimeDir(),
): void {
  assertScriptsComplete(runtimeDir, 'runtime');
}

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
  return isVerifiedFireRedOverlay(getQwenGpuFireRed2SitePackages());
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

export function getQwenGpuSharedAlignerDir(
  modelsRoot: string = getQwenGpuModelsPath(),
): string {
  return getSharedAlignerDirForRoot(modelsRoot);
}

/**
 * 解析 ForcedAligner 目录：
 * 1) 优先共享目录 `<modelsRoot>/Qwen3-ForcedAligner-0.6B`；
 * 2) 兼容老用户已下载的 bundle 内嵌副本 `<bundleDir>/Qwen3-ForcedAligner-0.6B`；
 * 3) 默认返回共享目录（避免多规格重复复制 ~1.71 GiB）。
 */
export function getQwenGpuAlignerModelDir(
  modelId: string = QWEN_GPU_MODEL_ID,
  modelsRoot: string = getQwenGpuModelsPath(),
): string {
  const spec = getGpuModelSpec(modelId);
  const sharedDir = getSharedAlignerDirForRoot(modelsRoot);
  if (hasCompleteHfWeights(sharedDir, 'qwen3-base')) {
    return sharedDir;
  }
  const legacyDir = path.join(
    modelsRoot,
    spec.id,
    spec.alignerDirName || QWEN_GPU_ALIGNER_DIR_NAME,
  );
  if (hasCompleteHfWeights(legacyDir, 'qwen3-base')) {
    return legacyDir;
  }
  return sharedDir;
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

export function isQwenGpuAsrModelInstalled(
  modelId: string = QWEN_GPU_MODEL_ID,
): boolean {
  const spec = getGpuModelSpec(modelId);
  const dir = getQwenGpuAsrModelDir(spec.id);
  return spec.family === 'qwen3'
    ? hasCompleteHfWeights(dir)
    : validateQwenGpuModelDir(spec, dir).ok;
}

export function isQwenGpuAlignerModelInstalled(
  modelId: string = QWEN_GPU_MODEL_ID,
): boolean {
  const spec = getGpuModelSpec(modelId);
  if (!spec.supportsForcedAligner) return false;
  return hasCompleteHfWeights(getQwenGpuAlignerModelDir(spec.id), 'qwen3-base');
}

export function isQwenGpuModelInstalled(
  modelId: string = QWEN_GPU_MODEL_ID,
): boolean {
  const spec = getGpuModelSpec(modelId);
  if (
    spec.family === 'omniasr' ||
    spec.family === 'firered2' ||
    spec.family === 'canary'
  ) {
    return validateQwenGpuModelDir(spec, getQwenGpuAsrModelDir(spec.id)).ok;
  }
  return (
    hasCompleteHfWeights(getQwenGpuAsrModelDir(spec.id)) &&
    hasCompleteHfWeights(getQwenGpuAlignerModelDir(spec.id), 'qwen3-base')
  );
}

export function getInstalledQwenGpuModels(): string[] {
  return QWEN_GPU_MODEL_CATALOG.filter((m) =>
    isQwenGpuModelInstalled(m.id),
  ).map((m) => m.id);
}

/**
 * 扫描本地已完整的 Qwen3-ForcedAligner-0.6B 目录（优先共享目录，兼容老内嵌目录）。
 */
export function findReusableLocalAlignerDir(
  excludeModelId?: string,
  modelsRoot: string = getQwenGpuModelsPath(),
): string | null {
  const sharedDir = getSharedAlignerDirForRoot(modelsRoot);
  if (hasCompleteHfWeights(sharedDir, 'qwen3-base')) {
    return sharedDir;
  }
  for (const spec of QWEN_GPU_MODEL_CATALOG) {
    if (spec.family !== 'qwen3' || spec.id === excludeModelId) continue;
    const legacyDir = path.join(
      modelsRoot,
      spec.id,
      spec.alignerDirName || QWEN_GPU_ALIGNER_DIR_NAME,
    );
    if (hasCompleteHfWeights(legacyDir, 'qwen3-base')) {
      return legacyDir;
    }
  }
  return null;
}

/**
 * 删除某 Qwen3 模型后，仅在无任何其他已安装 Qwen3 模型依赖共享 ForcedAligner 时清理共享目录。
 */
export function cleanupUnusedSharedAligner(
  modelsRoot: string = getQwenGpuModelsPath(),
): boolean {
  const stillNeeded = QWEN_GPU_MODEL_CATALOG.some((spec) => {
    if (!spec.supportsForcedAligner) return false;
    // ASR 缺模板可修复，不能因此删除共享对齐器。
    return hasCompleteHfWeights(
      path.join(modelsRoot, spec.id, spec.asrDirName),
      'qwen3-base',
    );
  });
  if (stillNeeded) return false;
  const sharedDir = getSharedAlignerDirForRoot(modelsRoot);
  if (fs.existsSync(sharedDir)) {
    const lst = fs.lstatSync(sharedDir);
    if (!lst.isSymbolicLink() && lst.isDirectory()) {
      fs.rmSync(sharedDir, { recursive: true, force: true });
      return true;
    }
  }
  return false;
}
