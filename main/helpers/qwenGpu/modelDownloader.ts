import fs from 'fs';
import path from 'path';
import http from 'http';
import https from 'https';
import { BrowserWindow } from 'electron';
import type {
  QwenGpuModelDownloadProgress,
  QwenGpuModelSource,
} from '../../../types/engine';
import { getPythonRuntimeManager } from '../pythonRuntime';
import { logMessage } from '../storeManager';
import {
  DEFAULT_QWEN_GPU_MODEL_ID,
  getGpuModelSpec,
} from '../../../types/qwenGpuModels';
import {
  FIRERED2_GPU_ENGINE_ID,
  OMNIASR_GPU_ENGINE_ID,
  QWEN_GPU_ENGINE_ID,
  findReusableLocalAlignerDir,
  getQwenGpuAlignerModelDir,
  getQwenGpuAsrModelDir,
  getQwenGpuBundleDir,
  getQwenGpuTokenizerDir,
  isQwenGpuFireRed2Installed,
  isQwenGpuHf5Installed,
  isQwenGpuModelInstalled,
  isQwenGpuRuntimeInstalled,
} from './paths';
import { getQwenGpuRuntimeInstaller } from './runtimeInstaller';

interface RepoFileEntry {
  relPath: string;
  size: number;
  url: string;
  destPath: string;
}

const SKIP_FILES = new Set(['.gitattributes', 'README.md']);
const CANARY_TOKENIZER_FILES = new Set([
  'config.json',
  'generation_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'vocab.json',
  'merges.txt',
]);

export async function ensureCanaryTokenizerFiles(
  modelId: string,
  source: QwenGpuModelSource = 'hf-mirror',
  signal?: AbortSignal,
): Promise<void> {
  const spec = getGpuModelSpec(modelId);
  if (!spec.tokenizerRepo) return;
  const tokDir = getQwenGpuTokenizerDir(spec.id);
  if (
    fs.existsSync(path.join(tokDir, 'config.json')) &&
    fs.existsSync(path.join(tokDir, 'tokenizer.json'))
  ) {
    return;
  }
  const ctrl = signal ? null : new AbortController();
  const sig = signal ?? ctrl!.signal;
  const all = await listRepoFiles(spec.tokenizerRepo, tokDir, source, sig);
  const picked = all.filter((f) => CANARY_TOKENIZER_FILES.has(f.relPath));
  for (const item of picked) {
    if (
      fs.existsSync(item.destPath) &&
      item.size > 0 &&
      fs.statSync(item.destPath).size === item.size
    ) {
      continue;
    }
    await downloadFileWithProgress(item.url, item.destPath, item.size, () => {}, sig);
  }
}

function requestJson(
  url: string,
  signal: AbortSignal,
): Promise<any> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Download cancelled'));
      return;
    }
    const client = url.startsWith('https') ? https : http;
    const req = client.get(
      url,
      {
        headers: {
          'User-Agent': 'SmartSub-QwenGpuDownloader/1.0',
          Accept: 'application/json',
        },
        timeout: 30_000,
      },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          requestJson(next, signal).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} fetching ${url}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    const onAbort = () => {
      req.destroy();
      reject(new Error('Download cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => signal.removeEventListener('abort', onAbort));
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Timeout fetching ${url}`));
    });
  });
}

function downloadFileWithProgress(
  url: string,
  destPath: string,
  expectedSize: number,
  onDelta: (bytes: number) => void,
  signal: AbortSignal,
  redirects = 0,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Download cancelled'));
      return;
    }
    if (redirects > 8) {
      reject(new Error(`Too many redirects for ${url}`));
      return;
    }
    const client = url.startsWith('https') ? https : http;
    const req = client.get(
      url,
      {
        headers: { 'User-Agent': 'SmartSub-QwenGpuDownloader/1.0' },
        timeout: 60_000,
      },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          downloadFileWithProgress(
            next,
            destPath,
            expectedSize,
            onDelta,
            signal,
            redirects + 1,
          ).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
          return;
        }

        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        const tmpPath = `${destPath}.tmp`;
        const out = fs.createWriteStream(tmpPath);
        let settled = false;
        let received = 0;

        const cleanup = () => {
          signal.removeEventListener('abort', onAbort);
        };
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          out.destroy();
          try {
            if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
          } catch {
            // ignore
          }
          reject(err);
        };
        const onAbort = () => {
          req.destroy();
          fail(new Error('Download cancelled'));
        };
        signal.addEventListener('abort', onAbort, { once: true });

        res.on('data', (chunk: Buffer) => {
          received += chunk.length;
          onDelta(chunk.length);
        });
        res.on('error', fail);
        res.pipe(out);
        out.on('error', fail);
        out.on('finish', () => {
          if (settled) return;
          out.close(() => {
            try {
              if (expectedSize > 0 && received !== expectedSize) {
                throw new Error(
                  `Incomplete download for ${path.basename(destPath)}: ${received}/${expectedSize}`,
                );
              }
              if (fs.existsSync(destPath)) fs.rmSync(destPath, { force: true });
              fs.renameSync(tmpPath, destPath);
              settled = true;
              cleanup();
              resolve();
            } catch (err) {
              fail(err instanceof Error ? err : new Error(String(err)));
            }
          });
        });
      },
    );
    req.on('error', (err) => {
      if (!signal.aborted) reject(err);
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Timeout downloading ${path.basename(destPath)}`));
    });
  });
}

async function listRepoFiles(
  repo: string,
  destDir: string,
  source: QwenGpuModelSource,
  signal: AbortSignal,
): Promise<RepoFileEntry[]> {
  if (source === 'modelscope') {
    const apiUrl = `https://www.modelscope.cn/api/v1/models/${repo}/repo/files?Revision=master&Recursive=True`;
    const json = await requestJson(apiUrl, signal);
    const files: any[] = json?.Data?.Files || [];
    return files
      .filter((f) => f?.Type === 'blob' && f?.Path && !SKIP_FILES.has(f.Path))
      .map((f) => {
        const relPath = String(f.Path);
        const encoded = relPath
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/');
        return {
          relPath,
          size: Number(f.Size) || 0,
          url: `https://www.modelscope.cn/models/${repo}/resolve/master/${encoded}`,
          destPath: path.join(destDir, ...relPath.split('/')),
        };
      });
  }

  const host = source === 'hf-mirror' ? 'hf-mirror.com' : 'huggingface.co';
  const apiUrl = `https://${host}/api/models/${repo}/tree/main?recursive=1`;
  const tree: any[] = await requestJson(apiUrl, signal);
  return (Array.isArray(tree) ? tree : [])
    .filter((f) => f?.type === 'file' && f?.path && !SKIP_FILES.has(f.path))
    .map((f) => {
      const relPath = String(f.path);
      const encoded = relPath
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      return {
        relPath,
        size: Number(f.size ?? f.lfs?.size) || 0,
        url: `https://${host}/${repo}/resolve/main/${encoded}`,
        destPath: path.join(destDir, ...relPath.split('/')),
      };
    });
}

export class QwenGpuModelDownloader {
  private window: BrowserWindow | null = null;
  private busy = false;
  private abortController: AbortController | null = null;
  private progress: QwenGpuModelDownloadProgress = {
    status: 'idle',
    modelId: DEFAULT_QWEN_GPU_MODEL_ID,
    progress: 0,
    downloaded: 0,
    total: 0,
    speed: 0,
    eta: 0,
  };

  setWindow(window: BrowserWindow | null) {
    this.window = window;
  }

  isBusy(): boolean {
    return this.busy;
  }

  getProgress(): QwenGpuModelDownloadProgress {
    return this.progress;
  }

  private emitProgress(next: QwenGpuModelDownloadProgress) {
    this.progress = next;
    if (this.window && !this.window.isDestroyed()) {
      this.window.webContents.send('qwen-gpu:model-progress', next);
    }
  }

  cancel(): void {
    this.abortController?.abort();
    getQwenGpuRuntimeInstaller(this.window).cancel();
  }

  async download(opts?: {
    modelId?: string;
    source?: QwenGpuModelSource;
    autoInstallRuntime?: boolean;
  }): Promise<{ success: boolean; error?: string }> {
    if (this.busy) {
      return { success: false, error: 'operation_in_progress' };
    }
    const spec = getGpuModelSpec(opts?.modelId || DEFAULT_QWEN_GPU_MODEL_ID);
    const modelId = spec.id;
    const requestedSource: QwenGpuModelSource = opts?.source || 'hf-mirror';
    const source: QwenGpuModelSource = spec.sources.includes(requestedSource)
      ? requestedSource
      : spec.sources[0];
    const autoInstallRuntime = opts?.autoInstallRuntime !== false;

    this.busy = true;
    const controller = new AbortController();
    this.abortController = controller;

    try {
      if (autoInstallRuntime && !isQwenGpuRuntimeInstalled()) {
        this.emitProgress({
          status: 'installing_runtime',
          modelId,
          progress: 0,
          downloaded: 0,
          total: 0,
          speed: 0,
          eta: 0,
          stageLabel: 'Installing PyTorch CUDA runtime',
        });
        const runtimeResult = await getQwenGpuRuntimeInstaller(
          this.window,
        ).install();
        if (!runtimeResult.success) {
          throw new Error(runtimeResult.error || 'Runtime installation failed');
        }
      } else if (
        autoInstallRuntime &&
        spec.family === 'omniasr' &&
        !isQwenGpuHf5Installed()
      ) {
        this.emitProgress({
          status: 'installing_runtime',
          modelId,
          progress: 50,
          downloaded: 0,
          total: 0,
          speed: 0,
          eta: 0,
          stageLabel: 'Installing Transformers 5.27.0 overlay for OmniASR',
        });
        const hf5Result = await getQwenGpuRuntimeInstaller(
          this.window,
        ).ensureHf5Overlay();
        if (!hf5Result.success) {
          throw new Error(hf5Result.error || 'OmniASR overlay install failed');
        }
      } else if (
        autoInstallRuntime &&
        spec.family === 'firered2' &&
        !isQwenGpuFireRed2Installed()
      ) {
        this.emitProgress({
          status: 'installing_runtime',
          modelId,
          progress: 50,
          downloaded: 0,
          total: 0,
          speed: 0,
          eta: 0,
          stageLabel: 'Installing FireRedASR2 runtime dependencies',
        });
        const fr2Result = await getQwenGpuRuntimeInstaller(
          this.window,
        ).ensureFireRed2Overlay();
        if (!fr2Result.success) {
          throw new Error(fr2Result.error || 'FireRedASR2 overlay install failed');
        }
      }

      if (controller.signal.aborted) {
        throw new Error('Download cancelled');
      }

      this.emitProgress({
        status: 'downloading',
        modelId,
        progress: 0,
        downloaded: 0,
        total: 0,
        speed: 0,
        eta: 0,
        stageLabel: 'Fetching file list',
      });

      const asrDir = getQwenGpuAsrModelDir(modelId);
      const asrFiles = await listRepoFiles(
        spec.asrRepo,
        asrDir,
        source,
        controller.signal,
      );

      let alignerFiles: RepoFileEntry[] = [];
      if (spec.supportsForcedAligner && spec.alignerRepo) {
        const alignerDir = getQwenGpuAlignerModelDir(modelId);
        const reusableAligner = findReusableLocalAlignerDir(modelId);
        if (reusableAligner && !fs.existsSync(path.join(alignerDir, 'config.json'))) {
          fs.mkdirSync(path.dirname(alignerDir), { recursive: true });
          fs.cpSync(reusableAligner, alignerDir, { recursive: true });
          logMessage(
            `Reused local ForcedAligner weights from ${reusableAligner} to ${alignerDir}`,
            'info',
          );
        }
        alignerFiles = await listRepoFiles(
          spec.alignerRepo,
          alignerDir,
          source,
          controller.signal,
        );
      }

      let tokenizerFiles: RepoFileEntry[] = [];
      if (spec.tokenizerRepo) {
        const tokDir = getQwenGpuTokenizerDir(modelId);
        const tokRepoFiles = await listRepoFiles(
          spec.tokenizerRepo,
          tokDir,
          source,
          controller.signal,
        );
        tokenizerFiles = tokRepoFiles.filter((f) =>
          CANARY_TOKENIZER_FILES.has(f.relPath),
        );
      }

      const allFiles = [
        ...asrFiles.map((f) => ({ ...f, group: spec.asrDirName })),
        ...alignerFiles.map((f) => ({
          ...f,
          group: spec.alignerDirName || 'Qwen3-ForcedAligner-0.6B',
        })),
        ...tokenizerFiles.map((f) => ({
          ...f,
          group: spec.tokenizerDirName || 'qwen3-tokenizer',
        })),
      ];
      if (!allFiles.length) {
        throw new Error(`No model files found from source: ${source}`);
      }

      const totalBytes = allFiles.reduce((acc, f) => acc + f.size, 0);
      let downloadedBytes = 0;

      // 跳过已完整落盘的同大小文件
      const pendingFiles: typeof allFiles = [];
      for (const item of allFiles) {
        if (
          fs.existsSync(item.destPath) &&
          item.size > 0 &&
          fs.statSync(item.destPath).size === item.size
        ) {
          downloadedBytes += item.size;
        } else {
          pendingFiles.push(item);
        }
      }

      const startTime = Date.now();
      let newlyDownloaded = 0;
      let lastEmitAt = 0;

      const pushProgress = (stageLabel: string, force = false) => {
        const now = Date.now();
        if (!force && now - lastEmitAt < 250) return;
        lastEmitAt = now;
        const elapsedSec = Math.max(0.1, (now - startTime) / 1000);
        const speed = newlyDownloaded / elapsedSec;
        const remaining = Math.max(0, totalBytes - downloadedBytes);
        const eta = speed > 0 ? Math.round(remaining / speed) : 0;
        const pct =
          totalBytes > 0
            ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
            : 0;
        this.emitProgress({
          status: 'downloading',
          modelId,
          progress: pct,
          downloaded: downloadedBytes,
          total: totalBytes,
          speed,
          eta,
          stageLabel,
        });
      };

      pushProgress('Starting download', true);

      for (const item of pendingFiles) {
        if (controller.signal.aborted) {
          throw new Error('Download cancelled');
        }
        const label = `${item.group}: ${item.relPath}`;
        pushProgress(label, true);
        await downloadFileWithProgress(
          item.url,
          item.destPath,
          item.size,
          (delta) => {
            downloadedBytes += delta;
            newlyDownloaded += delta;
            pushProgress(label);
          },
          controller.signal,
        );
      }

      this.emitProgress({
        status: 'verifying',
        modelId,
        progress: 99,
        downloaded: downloadedBytes,
        total: totalBytes,
        speed: 0,
        eta: 0,
        stageLabel: 'Verifying model files',
      });

      if (!isQwenGpuModelInstalled(modelId)) {
        throw new Error('Model verification failed: missing weight files');
      }

      this.emitProgress({
        status: 'completed',
        modelId,
        progress: 100,
        downloaded: totalBytes,
        total: totalBytes,
        speed: 0,
        eta: 0,
        stageLabel: 'Completed',
      });
      logMessage(
        `Qwen3-ASR GPU bundle downloaded (${modelId}, source=${source})`,
        'info',
      );
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logMessage(`Qwen3-ASR GPU model download failed: ${message}`, 'error');
      this.emitProgress({
        status: 'error',
        modelId,
        progress: 0,
        downloaded: 0,
        total: 0,
        speed: 0,
        eta: 0,
        error: message,
      });
      return { success: false, error: message };
    } finally {
      this.busy = false;
      this.abortController = null;
    }
  }

  async deleteModel(
    modelId: string = DEFAULT_QWEN_GPU_MODEL_ID,
  ): Promise<{ success: boolean; error?: string }> {
    if (this.busy) {
      return { success: false, error: 'operation_in_progress' };
    }
    const manager = getPythonRuntimeManager();
    if (
      (manager.activeEngineId === QWEN_GPU_ENGINE_ID ||
        manager.activeEngineId === OMNIASR_GPU_ENGINE_ID ||
        manager.activeEngineId === FIRERED2_GPU_ENGINE_ID) &&
      manager.isRunning
    ) {
      await manager.stop();
      await new Promise((r) => setTimeout(r, 300));
    }
    const bundleDir = getQwenGpuBundleDir(modelId);
    if (fs.existsSync(bundleDir)) {
      fs.rmSync(bundleDir, { recursive: true, force: true });
    }
    this.emitProgress({
      status: 'idle',
      modelId,
      progress: 0,
      downloaded: 0,
      total: 0,
      speed: 0,
      eta: 0,
    });
    return { success: true };
  }
}

let downloaderSingleton: QwenGpuModelDownloader | null = null;
export function getQwenGpuModelDownloader(
  window?: BrowserWindow | null,
): QwenGpuModelDownloader {
  if (!downloaderSingleton) downloaderSingleton = new QwenGpuModelDownloader();
  if (window !== undefined) downloaderSingleton.setWindow(window);
  return downloaderSingleton;
}
