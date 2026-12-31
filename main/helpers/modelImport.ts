import fs from 'fs';
import path from 'path';

/**
 * 模型路径与本地导入的纯逻辑（仅依赖 fs/path，无 Electron），便于 test:engines 在 node 下单测。
 * 路径覆盖解析 / 文件夹布局校验 / CT2 导入常量集中于此。
 */

/**
 * 解析模型根目录：用户覆盖值（非空字符串）优先，否则回退默认路径。
 * 空串 / 仅空白 / undefined 视为未设置。
 */
export function resolveOverridePath(
  override: string | undefined | null,
  fallback: string,
): string {
  const trimmed = typeof override === 'string' ? override.trim() : '';
  return trimmed.length > 0 ? trimmed : fallback;
}

export interface LayoutCheckResult {
  ok: boolean;
  missing: string[];
}

export interface ModelFileSizeExpectation {
  path: string;
  size: number;
}

/**
 * 校验源目录是否含某模型的全部必需文件。
 * requiredFiles 支持嵌套相对路径（如 `tokenizer/vocab.json`）。每项必须是
 * 非空普通文件，且不能是未拉取的 Git LFS 指针。导入时仍不接受符号链接。
 */
export function validateModelLayout(
  srcDir: string,
  requiredFiles: readonly string[],
  {
    followSymlinks = false,
    expectedSizes,
  }: {
    followSymlinks?: boolean;
    expectedSizes?: ReadonlyMap<string, number>;
  } = {},
): LayoutCheckResult {
  const missing = requiredFiles.filter((rel) => {
    try {
      const file = path.join(srcDir, rel);
      const stat = followSymlinks ? fs.statSync(file) : fs.lstatSync(file);
      if (!stat.isFile() || stat.size === 0) return true;
      if (expectedSizes && expectedSizes.get(rel) !== stat.size) return true;
      // 只读取可能是 LFS 指针的小文件，不按固定大小判断不同版本的权重。
      return (
        stat.size <= 1024 &&
        /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/.test(
          fs.readFileSync(file, 'utf8'),
        )
      );
    } catch {
      return true;
    }
  });
  return { ok: missing.length === 0, missing };
}

/**
 * 在通用非空文件校验之上要求精确字节数。
 * 适用于同名布局对应多个模型规格的场景，防止较小模型被导入到较大模型槽位。
 */
export function validateModelLayoutWithSizes(
  srcDir: string,
  expectedFiles: readonly ModelFileSizeExpectation[],
): LayoutCheckResult {
  const missing = expectedFiles
    .filter(({ path: rel, size }) => {
      try {
        const stat = fs.lstatSync(path.join(srcDir, rel));
        return !stat.isFile() || stat.size !== size;
      } catch {
        return true;
      }
    })
    .map(({ path: rel }) => rel);
  return { ok: missing.length === 0, missing };
}

/**
 * sherpa 系共享 VAD（silero）随应用内置的相对子路径（相对 extraResources 根）。
 * 所有本地 sherpa ASR 引擎共用这一份；与各引擎可自定义的模型根目录解耦。
 */
export const SHERPA_VAD_SUBPATH = path.join('sherpa', 'vad', 'silero_vad.onnx');

/** 由 extraResources 根拼出内置 silero VAD 的绝对路径（纯函数，便于单测）。 */
export function resolveBundledVadPath(extraResourcesRoot: string): string {
  return path.join(extraResourcesRoot, SHERPA_VAD_SUBPATH);
}

/** 随包 gtcrn 降噪模型（克隆参考音频的本地降噪可选项）。 */
export const SHERPA_DENOISE_SUBPATH = path.join(
  'sherpa',
  'denoise',
  'gtcrn_simple.onnx',
);

export function resolveBundledDenoisePath(extraResourcesRoot: string): string {
  return path.join(extraResourcesRoot, SHERPA_DENOISE_SUBPATH);
}

/**
 * CT2(faster-whisper) 模型导入的最小必需文件集（模型权重 + 配置）。
 * 词表是二选一的，见 CT2_VOCABULARY_FILES，不在这份清单里。
 */
export const CT2_REQUIRED_FILES: string[] = ['model.bin', 'config.json'];

/**
 * CTranslate2 加载 Whisper 词表时依次尝试 vocabulary.json、vocabulary.txt，任何一个能
 * 打开即可，两个都打不开才抛 "Cannot load the vocabulary from the model directory"。
 * 内置模型两种都有（tiny/base/small/medium 用 .txt，其余用 .json），所以只要求其一。
 */
export const CT2_VOCABULARY_FILES: string[] = [
  'vocabulary.json',
  'vocabulary.txt',
];

/** CTranslate2 Whisper 转写阶段会直接迭代的配置数组。 */
export const CT2_REQUIRED_CONFIG_ARRAYS: string[] = [
  'lang_ids',
  'suppress_ids',
  'suppress_ids_begin',
];

/** 导入的 CT2 模型落地的合成快照 revision 名，供 resolveCt2ModelSnapshotDir 命中。 */
export const CT2_IMPORT_SNAPSHOT_REV = 'imported';

export interface Ct2SnapshotValidation {
  ok: boolean;
  issues: string[];
}

export interface Ct2SnapshotInspection extends Ct2SnapshotValidation {
  snapshotDir: string | null;
  incompleteSnapshotDir: string | null;
}

/**
 * 校验 faster-whisper/CT2 快照的最小可加载条件。
 * 除必需文件存在外，文件必须非空，config.json 必须是 JSON 对象，并且至少有一个非空的
 * 词表文件（CT2_VOCABULARY_FILES），避免把 CTranslate2 的底层异常（JSON 解析失败、
 * "Cannot load the vocabulary from the model directory"）暴露到转写阶段。
 * 文件按 statSync 判断，会跟随软链接：HuggingFace 缓存里指向 blobs/ 的有效链接算数，
 * 悬空链接不算。
 */
export function validateCt2ModelSnapshot(
  snapshotDir: string,
): Ct2SnapshotValidation {
  const issues: string[] = [];

  for (const rel of CT2_REQUIRED_FILES) {
    const filePath = path.join(snapshotDir, rel);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size <= 0) issues.push(`${rel} is empty`);
    } catch {
      issues.push(`${rel} is missing`);
    }
  }

  const hasVocabulary = CT2_VOCABULARY_FILES.some((rel) => {
    try {
      const stat = fs.statSync(path.join(snapshotDir, rel));
      return stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  });
  if (!hasVocabulary) {
    issues.push(`${CT2_VOCABULARY_FILES.join(' or ')} is missing or empty`);
  }

  const configPath = path.join(snapshotDir, 'config.json');
  if (!issues.some((issue) => issue.startsWith('config.json'))) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        issues.push('config.json is invalid');
      } else {
        for (const key of CT2_REQUIRED_CONFIG_ARRAYS) {
          if (!Array.isArray((config as Record<string, unknown>)[key])) {
            issues.push(`config.json.${key} is missing or invalid`);
          }
        }
      }
    } catch {
      issues.push('config.json is invalid');
    }
  }

  return { ok: issues.length === 0, issues };
}

/** 在一个 snapshots 目录中优先返回完整快照，同时保留首个残缺快照的诊断。 */
export function inspectCt2SnapshotRoot(
  snapshotRoot: string,
): Ct2SnapshotInspection {
  if (!fs.existsSync(snapshotRoot)) {
    return {
      ok: false,
      snapshotDir: null,
      incompleteSnapshotDir: null,
      issues: [],
    };
  }

  let firstIncomplete: Ct2SnapshotInspection | null = null;
  const revisions = fs
    .readdirSync(snapshotRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const revision of revisions) {
    const snapshotDir = path.join(snapshotRoot, revision.name);
    const validation = validateCt2ModelSnapshot(snapshotDir);
    if (validation.ok) {
      return {
        ...validation,
        snapshotDir,
        incompleteSnapshotDir: null,
      };
    }
    if (!firstIncomplete) {
      firstIncomplete = {
        ...validation,
        snapshotDir: null,
        incompleteSnapshotDir: snapshotDir,
      };
    }
  }

  return (
    firstIncomplete || {
      ok: false,
      snapshotDir: null,
      incompleteSnapshotDir: null,
      issues: [],
    }
  );
}
