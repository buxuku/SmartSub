import * as fs from 'fs';
import * as path from 'path';

export interface AtomicDirectoryInstallOptions {
  stagedDir: string;
  destDir: string;
  backupDir: string;
  onCleanupWarning?: (message: string) => void;
}

/**
 * 将同一父目录下已校验的 staging 目录提交为最终模型目录。
 *
 * 已有目录先改名为 backup；新目录提交失败时恢复旧目录。提交成功后即使
 * backup 清理失败也保留新目录，并仅通过 warning 报告，避免把成功安装误报为失败。
 */
export async function commitStagedDirectory(
  options: AtomicDirectoryInstallOptions,
): Promise<void> {
  const { stagedDir, destDir, backupDir, onCleanupWarning } = options;
  if (path.dirname(stagedDir) !== path.dirname(destDir)) {
    throw new Error('staged and destination directories must share a parent');
  }
  if (path.dirname(backupDir) !== path.dirname(destDir)) {
    throw new Error('backup and destination directories must share a parent');
  }

  await fs.promises.rm(backupDir, { recursive: true, force: true });
  const hadExisting = fs.existsSync(destDir);
  if (hadExisting) {
    await fs.promises.rename(destDir, backupDir);
  }

  try {
    await fs.promises.rename(stagedDir, destDir);
  } catch (error) {
    if (hadExisting && fs.existsSync(backupDir)) {
      await fs.promises.rm(destDir, { recursive: true, force: true });
      await fs.promises.rename(backupDir, destDir);
    }
    throw error;
  }

  if (hadExisting) {
    try {
      await fs.promises.rm(backupDir, { recursive: true, force: true });
    } catch (error) {
      onCleanupWarning?.(
        `failed to remove model backup ${backupDir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

/**
 * 只提交本次下载的文件。不能整体替换用户目录，里面可能还放着其它模型。
 * 备份独立于下载临时目录，恢复失败时必须保留，以便手动找回。
 */
export function commitStagedFiles(
  stagedDir: string,
  destDir: string,
  names: readonly string[],
): void {
  if (!fs.lstatSync(destDir).isDirectory()) {
    throw new Error('Cannot install into a linked model directory');
  }
  // 同一目标不能备份两次，否则第二次会覆盖原文件，导致回滚丢失数据。
  const targets = new Set<string>();
  const plan = names.map((name) => {
    const dest = path.join(destDir, name);
    if (targets.has(dest)) throw new Error(`Duplicate model file: ${name}`);
    targets.add(dest);
    const old = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (old && !old.isFile() && !old.isSymbolicLink()) {
      throw new Error(`Not a model file: ${dest}`);
    }
    return { name, dest, old };
  });
  if (!plan.length) return;

  const backup = fs.mkdtempSync(path.join(destDir, '.backup-'));
  const undo: Array<() => void> = [];
  try {
    for (const { name, dest, old } of plan) {
      const src = path.join(stagedDir, name);
      if (old) {
        const saved = path.join(backup, name);
        fs.renameSync(dest, saved);
        undo.push(() => fs.renameSync(saved, dest));
      }
      fs.renameSync(src, dest);
      if (!old) undo.push(() => fs.renameSync(dest, src));
    }
  } catch (error) {
    let failed = false;
    for (const restore of undo.reverse()) {
      try {
        restore();
      } catch {
        failed = true;
      }
    }
    if (failed) throw new Error(`Model rollback failed. Backup: ${backup}`);
    fs.rmdirSync(backup);
    throw error;
  }
  fs.rmSync(backup, { recursive: true, force: true });
}
