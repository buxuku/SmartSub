import fs from 'fs';
import path from 'path';
import type { PyEngineId } from '../../../types/engine';
import {
  findGpuModelSpec,
  type GpuModelCatalogItem,
} from '../../../types/qwenGpuModels';

export const QWEN_GPU_ENGINE_ID = 'qwen3-asr-gpu' as const;
export const OMNIASR_GPU_ENGINE_ID = 'omniasr-gpu' as const;
export const FIRERED2_GPU_ENGINE_ID = 'firered2-gpu' as const;
export const QWEN_GPU_ALIGNER_DIR_NAME = 'Qwen3-ForcedAligner-0.6B';

export const QWEN_GPU_ENGINE_SCRIPTS = [
  'main.py',
  'qwen_gpu_engine.py',
  'omniasr_gpu_engine.py',
  'canary_gpu_engine.py',
  'firered2_gpu_engine.py',
] as const;

export interface QwenGpuValidationResult {
  ok: boolean;
  missing: string[];
  layout?: 'bundle' | 'single-asr';
}

export function getPlatformPythonExecutable(
  runtimeDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === 'win32'
    ? path.join(runtimeDir, 'python.exe')
    : path.join(runtimeDir, 'bin', 'python3');
}

/** 校验某目录下 5 个生产 Python 脚本全部存在且非空。 */
export function verifyScriptsInDir(
  dir: string,
  label: string,
): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return { ok: false, missing: [...QWEN_GPU_ENGINE_SCRIPTS] };
  }
  for (const name of QWEN_GPU_ENGINE_SCRIPTS) {
    const target = path.join(dir, name);
    try {
      const st = fs.statSync(target);
      if (!st.isFile() || st.size <= 0) {
        missing.push(name);
      }
    } catch {
      missing.push(name);
    }
  }
  if (missing.length > 0 && label) {
    return { ok: false, missing };
  }
  return { ok: missing.length === 0, missing };
}

export function assertScriptsComplete(dir: string, label: string): void {
  const check = verifyScriptsInDir(dir, label);
  if (!check.ok) {
    throw new Error(
      `Missing or empty PyTorch CUDA engine scripts in ${label} (${dir}): ${check.missing.join(', ')}`,
    );
  }
}

/**
 * 运行时完整就绪判据（严禁仅靠 python.exe + main.py + 空目录就判定已安装）。
 */
export function isQwenGpuRuntimeDirReady(
  runtimeDir: string,
  engineId: PyEngineId = QWEN_GPU_ENGINE_ID,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    if (!runtimeDir || !fs.existsSync(runtimeDir)) return false;
    if (!fs.existsSync(getPlatformPythonExecutable(runtimeDir, platform))) {
      return false;
    }
    if (!verifyScriptsInDir(runtimeDir, 'runtime').ok) return false;

    const manifestPath = path.join(runtimeDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return false;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    if (!manifest || typeof manifest !== 'object') return false;
    if (manifest.engineId !== QWEN_GPU_ENGINE_ID) return false;
    if (manifest.status === 'installing' || manifest.status === 'failed') {
      return false;
    }

    const sitePackages = path.join(runtimeDir, 'site-packages');
    if (
      !fs.existsSync(path.join(sitePackages, 'torch', '__init__.py')) ||
      !fs.existsSync(path.join(sitePackages, 'qwen_asr', '__init__.py'))
    ) {
      return false;
    }

    if (engineId === OMNIASR_GPU_ENGINE_ID) {
      if (
        !fs.existsSync(
          path.join(
            runtimeDir,
            'site-packages-hf5',
            'transformers',
            '__init__.py',
          ),
        )
      ) {
        return false;
      }
    }
    if (engineId === FIRERED2_GPU_ENGINE_ID) {
      const fr2Dir = path.join(runtimeDir, 'site-packages-firered2');
      if (
        !fs.existsSync(
          path.join(fr2Dir, 'fireredasr2s', 'fireredasr2', 'asr.py'),
        ) ||
        !fs.existsSync(path.join(fr2Dir, 'kaldi_native_fbank'))
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 严格校验模型 ID 并解析安全的直接子目录，阻止未知 ID、路径穿越和符号链接误删。
 */
export function resolveSafeModelBundleDir(
  modelId: string,
  modelsRoot: string,
): string {
  const spec = findGpuModelSpec(modelId);
  if (!spec) {
    throw new Error(`INVALID_MODEL_ID: ${String(modelId)}`);
  }
  const resolvedRoot = path.resolve(modelsRoot);
  const candidate = path.resolve(resolvedRoot, spec.id);
  const rel = path.relative(resolvedRoot, candidate);
  if (
    !rel ||
    rel === '.' ||
    rel.startsWith('..') ||
    path.isAbsolute(rel) ||
    rel.includes(path.sep) ||
    rel.includes('/') ||
    rel.includes('\\')
  ) {
    throw new Error(`UNSAFE_MODEL_PATH: ${spec.id}`);
  }
  if (fs.existsSync(candidate)) {
    const lst = fs.lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`UNSAFE_MODEL_TARGET: ${candidate}`);
    }
  }
  return candidate;
}

/**
 * 严格校验远端仓库文件相对路径并解析到 destDir 内，阻止绝对路径、盘符、反斜杠与 .. 穿越。
 */
export function resolveSafeRepoFileDest(
  destDir: string,
  relPath: string,
): string {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0')) {
    throw new Error(`UNSAFE_REMOTE_PATH: ${String(relPath)}`);
  }
  if (
    relPath.startsWith('/') ||
    relPath.startsWith('\\') ||
    relPath.includes('\\') ||
    /^[a-zA-Z]:/.test(relPath)
  ) {
    throw new Error(`UNSAFE_REMOTE_PATH: ${relPath}`);
  }
  const segments = relPath.split('/');
  if (
    segments.some(
      (seg) => !seg || seg === '.' || seg === '..' || seg.includes(':'),
    )
  ) {
    throw new Error(`UNSAFE_REMOTE_PATH: ${relPath}`);
  }
  const resolvedRoot = path.resolve(destDir);
  const target = path.resolve(resolvedRoot, ...segments);
  const rel = path.relative(resolvedRoot, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`UNSAFE_REMOTE_PATH: ${relPath}`);
  }
  return target;
}

export function getSharedAlignerDirForRoot(modelsRoot: string): string {
  return path.join(path.resolve(modelsRoot), QWEN_GPU_ALIGNER_DIR_NAME);
}

/** 校验 HuggingFace 模型目录已完整落盘（存在 config.json、非空分片权重、无未完成 .tmp）。 */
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
      if (!weightMap || typeof weightMap !== 'object') return false;
      const shards = new Set(Object.values(weightMap) as string[]);
      if (shards.size === 0) return false;
      for (const shard of shards) {
        const shardPath = resolveSafeRepoFileDest(dir, shard);
        if (!fs.existsSync(shardPath) || fs.statSync(shardPath).size <= 0) {
          return false;
        }
      }
      return true;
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

export function getMissingHfWeightFiles(dir: string): string[] {
  const missing: string[] = [];
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return ['config.json', 'model.safetensors'];
  }
  const entries = fs.readdirSync(dir);
  if (!entries.includes('config.json')) missing.push('config.json');
  const tmpFiles = entries.filter((name) => name.endsWith('.tmp'));
  if (tmpFiles.length > 0) missing.push(...tmpFiles);

  const indexPath = path.join(dir, 'model.safetensors.index.json');
  if (fs.existsSync(indexPath)) {
    try {
      const indexJson = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
      const weightMap = indexJson?.weight_map;
      if (!weightMap || typeof weightMap !== 'object') {
        missing.push('model.safetensors.index.json');
        return missing;
      }
      const shards = new Set(Object.values(weightMap) as string[]);
      if (shards.size === 0) {
        missing.push('model.safetensors');
        return missing;
      }
      for (const shard of shards) {
        try {
          const shardPath = resolveSafeRepoFileDest(dir, shard);
          if (!fs.existsSync(shardPath) || fs.statSync(shardPath).size <= 0) {
            missing.push(shard);
          }
        } catch {
          missing.push(shard);
        }
      }
      return missing;
    } catch {
      missing.push('model.safetensors.index.json');
      return missing;
    }
  }

  const hasSingleShard = entries.some((name) => {
    if (!name.endsWith('.safetensors') && !name.endsWith('.bin')) return false;
    try {
      const st = fs.statSync(path.join(dir, name));
      return st.isFile() && st.size > 1024;
    } catch {
      return false;
    }
  });
  if (!hasSingleShard) missing.push('model.safetensors');
  return missing;
}

export function hasCompleteCanaryTokenizer(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, 'config.json')) &&
    fs.existsSync(path.join(dir, 'tokenizer.json'))
  );
}

function isFileLargerThan(filePath: string, minBytes: number): boolean {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > minBytes;
  } catch {
    return false;
  }
}

/**
 * 精确匹配 HuggingFace FireRedASR2 实际文件结构：
 * - firered2-aed: model.pth.tar (>1MB), cmvn.ark (>0), dict.txt (>0), train_bpe1000.model (>0)
 * - firered2-llm: model.pth.tar (>1KB, 约 79KB), asr_encoder.pth.tar (>1MB, 约 3.6GB),
 *                 cmvn.ark (>0), Qwen2-7B-Instruct (完整 HF 分片权重)
 */
export function getMissingFireRed2Files(dir: string, arch: string): string[] {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return arch === 'firered2-aed'
      ? ['model.pth.tar', 'cmvn.ark', 'dict.txt', 'train_bpe1000.model']
      : [
          'model.pth.tar',
          'asr_encoder.pth.tar',
          'cmvn.ark',
          path.join('Qwen2-7B-Instruct', 'config.json'),
          path.join('Qwen2-7B-Instruct', 'model.safetensors'),
        ];
  }
  const missing: string[] = [];
  const entries = fs.readdirSync(dir);
  for (const tmp of entries.filter((name) => name.endsWith('.tmp'))) {
    missing.push(tmp);
  }
  if (!isFileLargerThan(path.join(dir, 'cmvn.ark'), 0)) {
    missing.push('cmvn.ark');
  }
  if (arch === 'firered2-aed') {
    if (!isFileLargerThan(path.join(dir, 'model.pth.tar'), 1024 * 1024)) {
      missing.push('model.pth.tar');
    }
    if (!isFileLargerThan(path.join(dir, 'dict.txt'), 0)) {
      missing.push('dict.txt');
    }
    if (!isFileLargerThan(path.join(dir, 'train_bpe1000.model'), 0)) {
      missing.push('train_bpe1000.model');
    }
    return missing;
  }

  // firered2-llm
  if (!isFileLargerThan(path.join(dir, 'model.pth.tar'), 1024)) {
    missing.push('model.pth.tar');
  }
  if (!isFileLargerThan(path.join(dir, 'asr_encoder.pth.tar'), 1024 * 1024)) {
    missing.push('asr_encoder.pth.tar');
  }
  const llmDir = path.join(dir, 'Qwen2-7B-Instruct');
  for (const llmMissing of getMissingHfWeightFiles(llmDir)) {
    missing.push(path.join('Qwen2-7B-Instruct', llmMissing));
  }
  return missing;
}

export function hasCompleteFireRed2Weights(dir: string, arch: string): boolean {
  return getMissingFireRed2Files(dir, arch).length === 0;
}

/**
 * 模型目录统一严格校验（供导入与运行前就绪检查共用，绝不做弱 fallback）。
 */
export function validateQwenGpuModelDir(
  spec: GpuModelCatalogItem,
  dir: string,
  options?: {
    hasReusableAligner?: boolean;
    allowSingleAsr?: boolean;
  },
): QwenGpuValidationResult {
  if (spec.family === 'firered2') {
    const missing = getMissingFireRed2Files(dir, spec.arch);
    return {
      ok: missing.length === 0,
      missing,
      layout: 'single-asr',
    };
  }

  if (spec.family === 'canary') {
    const missing = getMissingHfWeightFiles(dir);
    return {
      ok: missing.length === 0,
      missing,
      layout: 'single-asr',
    };
  }

  if (spec.family === 'omniasr') {
    const missing = getMissingHfWeightFiles(dir);
    return {
      ok: missing.length === 0,
      missing,
      layout: 'single-asr',
    };
  }

  // qwen3 family (supports ForcedAligner)
  const alignerDirName = spec.alignerDirName || QWEN_GPU_ALIGNER_DIR_NAME;
  const asrMissing = getMissingHfWeightFiles(path.join(dir, spec.asrDirName)).map(
    (m) => path.join(spec.asrDirName, m),
  );
  const alignerMissing = options?.hasReusableAligner
    ? []
    : getMissingHfWeightFiles(path.join(dir, alignerDirName)).map((m) =>
        path.join(alignerDirName, m),
      );
  if (asrMissing.length === 0 && alignerMissing.length === 0) {
    return { ok: true, missing: [], layout: 'bundle' };
  }

  if (options?.allowSingleAsr && getMissingHfWeightFiles(dir).length === 0) {
    if (options.hasReusableAligner) {
      return { ok: true, missing: [], layout: 'single-asr' };
    }
    return {
      ok: false,
      missing: [path.join(alignerDirName, 'config.json')],
    };
  }

  return {
    ok: false,
    missing: [...asrMissing, ...alignerMissing],
  };
}
