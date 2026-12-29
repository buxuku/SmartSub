import { BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { commitStagedFiles } from './download/atomicDirectoryInstall';
import { fetchJson } from './download/fetchJson';
import { logMessage } from './storeManager';
import type { ModelDownloadProgress } from './modelDownloader';
import {
  FUNASR_MODELS,
  FunasrModelId,
  getFunasrModelDir,
  getFunasrFileUrls,
  isFunasrModelInstalled,
} from './funasrModelCatalog';
import {
  downloadFileParallel,
  RangeNotSupportedError,
} from './download/parallelDownloader';
import { downloadFileSingle } from './download/singleFileDownloader';
import { assertFileSize } from './download/resumeIntegrity';
import { validateModelLayout } from './modelImport';
import { getHfHosts } from './config/downloadConfig';

interface HfTreeEntry {
  path: string;
  type: 'file' | 'directory';
  size?: number;
}

/** 进度 key：funasr:<modelId>，与 ct2:<id> 同构，渲染层按前缀路由。 */
export function getFunasrProgressKey(id: FunasrModelId): string {
  return `funasr:${id}`;
}

/** 镜像优先：hf-mirror.com（国内快）→ huggingface.co。base（含协议）取自可配置端点。 */
function getHosts(source?: string): string[] {
  return getHfHosts(source);
}

export class FunasrModelDownloader {
  private abortController: AbortController | null = null;
  private mainWindow: BrowserWindow | null = null;
  private currentKey: string | null = null;
  private progress: ModelDownloadProgress = {
    status: 'idle',
    progress: 0,
    downloaded: 0,
    total: 0,
    speed: 0,
    eta: 0,
  };

  constructor(mainWindow?: BrowserWindow) {
    this.mainWindow = mainWindow || null;
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  cancel(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.progress = { ...this.progress, status: 'idle' };
    this.currentKey = null;
  }

  private send(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed() && this.currentKey) {
      const ratio =
        this.progress.total > 0
          ? this.progress.downloaded / this.progress.total
          : 0;
      this.mainWindow.webContents.send(
        'downloadProgress',
        this.currentKey,
        Math.min(ratio, 0.99),
      );
      this.mainWindow.webContents.send(
        'modelDownloadDetail',
        this.currentKey,
        this.progress,
      );
    }
  }

  private update(p: Partial<ModelDownloadProgress>): void {
    this.progress = { ...this.progress, ...p };
    if (this.progress.total > 0) {
      this.progress.progress =
        (this.progress.downloaded / this.progress.total) * 100;
    }
    this.send();
  }

  async download(id: FunasrModelId, source?: string): Promise<boolean> {
    const spec = FUNASR_MODELS[id];
    const destDir = getFunasrModelDir(id);
    const installed = isFunasrModelInstalled(id);
    const linked = fs.lstatSync(destDir).isSymbolicLink();
    if (
      installed &&
      (spec.files ||
        linked ||
        spec.requiredFiles.some((f) =>
          fs.lstatSync(path.join(destDir, f)).isSymbolicLink(),
        ))
    )
      return true;
    if (linked) throw new Error('Cannot install into a linked model directory');

    // 手动重试可能要修复旧版遗留的非空短文件。仅在下载期间另一个实例
    // 已经完成安装时跳过替换，否则仍按远端清单逐项核对。
    const snapshot = () =>
      JSON.stringify(
        spec.requiredFiles.map((name) => {
          const file = fs.statSync(path.join(destDir, name), {
            throwIfNoEntry: false,
          });
          return file && [file.ino, file.size, file.mtimeMs, file.ctimeMs];
        }),
      );
    const initial = installed ? snapshot() : undefined;
    const installedElsewhere = () =>
      isFunasrModelInstalled(id) && (!initial || initial !== snapshot());

    const key = getFunasrProgressKey(id);
    this.currentKey = key;
    this.abortController = new AbortController();
    const { signal } = this.abortController;
    const headers = { 'User-Agent': 'SmartSub-Electron' };

    // files 模式（silero-vad）：按候选 URL 顺序下单个小文件。
    if (spec.files && spec.files.length > 0) {
      return this.downloadFilesMode(id, spec, destDir, key);
    }

    const complete = () => {
      this.progress = {
        ...this.progress,
        status: 'completed',
        progress: 100,
        downloaded: this.progress.total,
        error: undefined,
      };
      this.sendFinal(key, 1);
      this.currentKey = null;
      return true;
    };
    let lastError: unknown = null;
    for (const base of getHosts(source)) {
      let committing = false;
      try {
        if (installedElsewhere()) return complete();
        const info = await fetchJson<{ sha?: string }>(
          `${base}/api/models/${spec.repo}`,
          { signal, headers },
        );
        const revision = info.sha || 'main';
        const tree = await fetchJson<HfTreeEntry[]>(
          `${base}/api/models/${spec.repo}/tree/${revision}?recursive=true`,
          { signal, headers },
        );
        const files = tree.filter(
          (e) =>
            e.type === 'file' &&
            e.path &&
            !e.path.startsWith('.') &&
            (e.size ?? 0) > 0 &&
            (!spec.keepFiles || spec.keepFiles.includes(e.path)),
        );
        if (!spec.requiredFiles.every((p) => files.some((f) => f.path === p))) {
          throw new Error('incomplete model tree');
        }

        const total = files.reduce((s, f) => s + (f.size ?? 0), 0);
        let downloaded = 0;
        this.update({
          status: 'downloading',
          downloaded: 0,
          total,
          progress: 0,
          error: undefined,
        });

        // 先校验整批文件再替换，避免镜像的短响应或取消操作留下“已安装”的残缺模型。
        if (installedElsewhere()) return complete();
        if (!fs.lstatSync(destDir).isDirectory())
          throw new Error('Cannot install into a linked model directory');
        const pending: string[] = [];
        const staging = fs.mkdtempSync(path.join(destDir, '.download-'));
        try {
          for (const f of files) {
            const dest = path.join(destDir, f.path);
            if (
              !validateModelLayout(destDir, [f.path], { followSymlinks: true })
                .ok ||
              fs.statSync(dest).size !== f.size
            ) {
              const destPath = path.join(staging, f.path);
              const url = `${base}/${spec.repo}/resolve/${revision}/${f.path}`;
              const options = {
                url,
                destPath,
                signal,
                headers,
                onProgress: (bytes: number) =>
                  this.update({ downloaded: downloaded + bytes, total }),
              };
              try {
                await downloadFileParallel({
                  ...options,
                  log: (m, l) => logMessage(m, l),
                });
              } catch (error) {
                if (!(error instanceof RangeNotSupportedError)) throw error;
                await downloadFileSingle(options);
              }
              assertFileSize(destPath, f.size ?? 0, f.path);
              if (!validateModelLayout(staging, [f.path]).ok) {
                throw new Error(`invalid model file: ${f.path}`);
              }
              pending.push(f.path);
            }
            downloaded += f.size ?? 0;
            this.update({ downloaded });
          }
          if (signal.aborted) throw new Error('Download cancelled');
          if (installedElsewhere()) return complete();
          committing = true;
          commitStagedFiles(staging, destDir, pending);
        } finally {
          await fs.promises.rm(staging, {
            recursive: true,
            force: true,
            maxRetries: 3,
          });
        }

        // 全部下完后校验关键文件齐全。
        if (!isFunasrModelInstalled(id)) {
          throw new Error(
            `download finished but required files missing for ${id}: ${spec.requiredFiles.join(', ')}`,
          );
        }
        logMessage(`funasr model ${id} downloaded from ${base}`, 'info');
        return complete();
      } catch (error) {
        lastError = error;
        const msg = error instanceof Error ? error.message : String(error);
        if (msg === 'Download cancelled') {
          this.progress = { ...this.progress, status: 'idle' };
          this.sendFinal(key, 1);
          this.currentKey = null;
          throw error;
        }
        if (committing) break;
        if (installedElsewhere()) return complete();
        logMessage(`funasr model ${id} from ${base} failed: ${msg}`, 'warning');
      }
    }
    this.progress = {
      ...this.progress,
      status: 'error',
      error: lastError instanceof Error ? lastError.message : String(lastError),
    };
    this.sendFinal(key, 0);
    this.currentKey = null;
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** files 模式：逐文件按候选 URL 顺序回退下载（用于 silero_vad.onnx 这类单文件）。 */
  private async downloadFilesMode(
    id: FunasrModelId,
    spec: (typeof FUNASR_MODELS)[FunasrModelId],
    destDir: string,
    key: string,
  ): Promise<boolean> {
    this.update({
      status: 'downloading',
      downloaded: 0,
      total: 0,
      progress: 0,
      error: undefined,
    });
    for (const f of spec.files || []) {
      const dest = path.join(destDir, f.name);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) continue;
      // 候选 URL 运行时按可配置端点生成；为空时回退 spec 内静态兜底。
      const runtimeUrls = getFunasrFileUrls(id, f.name);
      const urls = runtimeUrls.length > 0 ? runtimeUrls : (f.urls ?? []);
      let ok = false;
      let lastError: unknown = null;
      for (const url of urls) {
        try {
          await downloadFileParallel({
            url,
            destPath: dest,
            signal: this.abortController?.signal,
            headers: { 'User-Agent': 'SmartSub-Electron' },
            onProgress: (thisFile, totalFile) =>
              this.update({ downloaded: thisFile, total: totalFile || 0 }),
            log: (m, l) => logMessage(m, l),
          });
          ok = true;
          break;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (msg === 'Download cancelled') {
            this.progress = { ...this.progress, status: 'idle' };
            this.sendFinal(key, 1);
            this.currentKey = null;
            throw error;
          }
          if (error instanceof RangeNotSupportedError) {
            try {
              await downloadFileSingle({
                url,
                destPath: dest,
                signal: this.abortController?.signal,
                headers: { 'User-Agent': 'SmartSub-Electron' },
              });
              ok = true;
              break;
            } catch (e2) {
              lastError = e2;
            }
          } else {
            lastError = error;
          }
          logMessage(
            `funasr ${id} file ${f.name} from ${url} failed: ${msg}`,
            'warning',
          );
        }
      }
      if (!ok) {
        this.progress = {
          ...this.progress,
          status: 'error',
          error:
            lastError instanceof Error ? lastError.message : String(lastError),
        };
        this.sendFinal(key, 0);
        this.currentKey = null;
        throw lastError instanceof Error
          ? lastError
          : new Error(String(lastError));
      }
    }
    if (!isFunasrModelInstalled(id)) {
      throw new Error(`download finished but required files missing for ${id}`);
    }
    this.progress = { ...this.progress, status: 'completed', progress: 100 };
    this.sendFinal(key, 1);
    this.currentKey = null;
    logMessage(`funasr model ${id} downloaded (files mode)`, 'info');
    return true;
  }

  private sendFinal(key: string, value: number): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('downloadProgress', key, value);
      this.mainWindow.webContents.send(
        'modelDownloadDetail',
        key,
        this.progress,
      );
    }
  }
}

let instance: FunasrModelDownloader | null = null;

export function getFunasrModelDownloader(
  mainWindow?: BrowserWindow,
): FunasrModelDownloader {
  if (!instance) instance = new FunasrModelDownloader(mainWindow);
  else if (mainWindow) instance.setMainWindow(mainWindow);
  return instance;
}
