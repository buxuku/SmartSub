import fs from 'fs';
import path from 'path';
import { fireRedManifest, isVerifiedFireRedOverlay } from './fireRed2Integrity';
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
      return isVerifiedFireRedOverlay(
        path.join(runtimeDir, 'site-packages-firered2'),
      );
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

/** Qwen ASR 除了与 ForcedAligner 共用的基础布局，还需能构造提示词。 */
export function hasCompleteHfWeights(
  dir: string,
  family: 'qwen3' | 'qwen3-base' = 'qwen3',
): boolean {
  return getMissingHfWeightFiles(dir, family).length === 0;
}

// qwen-asr 调用 processor.apply_chat_template，不能用 tokenizer_config
// 代替。按 Transformers 4.57 ProcessorMixin 的优先级取默认模板，不执行模板。
function hasQwenChatTemplate(dir: string): boolean {
  const exists = (name: string) => fs.existsSync(path.join(dir, name));
  const read = (name: string) => {
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    // 就绪扫描在主进程运行，避免误读权重等大文件。
    if (!stat.isFile() || stat.size > 1024 * 1024) {
      throw new Error('Invalid template file: ' + name);
    }
    // 和 Python open(encoding="utf-8") 一样保留 BOM，让 JSON.parse 拒绝它。
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      fs.readFileSync(file),
    );
  };
  try {
    const processor = exists('processor_config.json')
      ? JSON.parse(read('processor_config.json'))
      : {};
    if (!processor || typeof processor !== 'object' || Array.isArray(processor))
      return false;
    const extra = 'additional_chat_templates';
    const suffix = process.platform === 'win32' ? /\.jinja$/i : /\.jinja$/;
    const named = fs
      .statSync(path.join(dir, extra), { throwIfNoEntry: false })
      ?.isDirectory()
      ? fs
          .readdirSync(path.join(dir, extra))
          .filter((name) => suffix.test(name))
      : [];
    let template = processor.chat_template;
    if (exists('chat_template.json')) {
      // 旧版 JSON 和命名模板混用会在加载时抛错。
      if (named.length) return false;
      const legacy = JSON.parse(read('chat_template.json'));
      if (!('chat_template' in legacy)) return false;
      // Python 的空字典和空列表与空串一样，不覆盖处理器内嵌模板。
      const value = legacy.chat_template;
      if (value && (typeof value !== 'object' || Object.keys(value).length))
        template = value;
    } else {
      // ProcessorMixin 先读所有命名模板，再由根目录 Jinja 覆盖 default。
      let defaultTemplate: string | undefined;
      let hasOther = false;
      for (const name of named) {
        const content = read(path.join(extra, name));
        if (name.replace(suffix, '') === 'default') defaultTemplate = content;
        else hasOther = true;
      }
      if (exists('chat_template.jinja'))
        defaultTemplate = read('chat_template.jinja');
      // 只有单一的 default 会被展平成字符串，空串才回退到内嵌模板。
      if (hasOther || defaultTemplate) template = defaultTemplate;
    }
    if (typeof template === 'object') template = template?.default;
    return typeof template === 'string' && template.trim().length > 0;
  } catch {
    return false;
  }
}

function checkShardIndex(
  dir: string,
  index: string,
  expectedCount?: number,
): string[] {
  try {
    const { weight_map: map } = JSON.parse(
      fs.readFileSync(path.join(dir, index), 'utf8'),
    );
    if (!map || typeof map !== 'object' || Array.isArray(map)) return [index];
    const names = new Set(Object.values(map));
    if (
      !names.size ||
      (expectedCount !== undefined && names.size !== expectedCount)
    ) {
      return [index];
    }
    const missing: string[] = [];
    const total = String(names.size).padStart(5, '0');
    for (let i = 1; i <= names.size; i++) {
      const number = String(i).padStart(5, '0');
      const name = index.startsWith('model.')
        ? 'model-' + number + '-of-' + total + '.safetensors'
        : 'pytorch_model-' + number + '-of-' + total + '.bin';
      // 编号和声明的分片总数必须完整匹配；不直接加载索引里任意指定的路径。
      if (!names.has(name)) return [index];
      if (!isFileLargerThan(path.join(dir, name), 1024)) missing.push(name);
    }
    return missing;
  } catch {
    return [index];
  }
}

export function getMissingHfWeightFiles(
  dir: string,
  family: 'qwen3' | 'qwen3-base' | 'omniasr' | 'canary' = 'qwen3',
): string[] {
  try {
    const entries = fs.readdirSync(dir);
    const missing = entries.filter((name) => name.endsWith('.tmp'));
    const requireFile = (name: string, min = 0) => {
      if (!isFileLargerThan(path.join(dir, name), min)) missing.push(name);
    };
    requireFile('config.json');
    if (family === 'canary') {
      // 自定义加载器只读取这个固定文件名。
      requireFile('model.safetensors', 1024);
      return missing;
    }
    requireFile('tokenizer_config.json');
    if (family === 'omniasr') {
      requireFile('processor_config.json');
      requireFile('tokenizer.json');
    } else {
      requireFile('preprocessor_config.json');
      if (family === 'qwen3' && !hasQwenChatTemplate(dir)) {
        missing.push('chat_template.json');
      }
      if (!isFileLargerThan(path.join(dir, 'tokenizer.json'), 0)) {
        requireFile('merges.txt');
        requireFile('vocab.json');
      }
    }
    const index = [
      'model.safetensors.index.json',
      'pytorch_model.bin.index.json',
    ].find((name) => entries.includes(name));
    if (index) return missing.concat(checkShardIndex(dir, index));
    if (!isFileLargerThan(path.join(dir, 'pytorch_model.bin'), 1024)) {
      requireFile('model.safetensors', 1024);
    }
    return missing;
  } catch {
    return ['config.json', 'model.safetensors'];
  }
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

/** 就绪检查不在主线程同步读入大文件；下载和导入阶段异步校验摘要。 */
export function getMissingFireRed2Files(dir: string, arch: string): string[] {
  const missing: string[] = [];
  for (const [name, size] of fireRedManifest(arch).files) {
    // 旧版下载了清单以外的文件，其临时副本不参与当前架构的加载。
    const temp = path.normalize(name + '.tmp');
    if (fs.existsSync(path.join(dir, temp))) missing.push(temp);
    try {
      const st = fs.statSync(path.join(dir, name));
      if (st.isFile() && st.size === size) continue;
    } catch {
      // Missing or unreadable file.
    }
    missing.push(path.normalize(name));
  }
  if (missing.length) return missing;
  try {
    if (arch === 'firered2-llm') {
      const subdir = 'Qwen2-7B-Instruct';
      const llm = path.join(dir, subdir);
      // A competing single file or adapter could override the verified shards.
      const conflicts = fs
        .readdirSync(llm)
        .filter((name) =>
          /^(model\.safetensors|pytorch_model\.bin|adapter_config\.json)$/i.test(
            name,
          ),
        );
      const shards = checkShardIndex(llm, 'model.safetensors.index.json', 4);
      missing.push(
        ...conflicts.concat(shards).map((name) => path.join(subdir, name)),
      );
    }
    return missing;
  } catch {
    return ['model.pth.tar'];
  }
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

  if (spec.family === 'canary' || spec.family === 'omniasr') {
    const missing = getMissingHfWeightFiles(dir, spec.family);
    return {
      ok: missing.length === 0,
      missing,
      layout: 'single-asr',
    };
  }

  // qwen3 family (supports ForcedAligner)
  const alignerDirName = spec.alignerDirName || QWEN_GPU_ALIGNER_DIR_NAME;
  const asrMissing = getMissingHfWeightFiles(
    path.join(dir, spec.asrDirName),
  ).map((m) => path.join(spec.asrDirName, m));
  const alignerMissing = options?.hasReusableAligner
    ? []
    : getMissingHfWeightFiles(path.join(dir, alignerDirName), 'qwen3-base').map(
        (m) => path.join(alignerDirName, m),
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
