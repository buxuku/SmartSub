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
  findGpuModelSpec,
  getGpuModelSpec,
  getQwenGpuPlatformSupport,
} from '../../../types/qwenGpuModels';
import {
  FIRERED2_GPU_ENGINE_ID,
  OMNIASR_GPU_ENGINE_ID,
  QWEN_GPU_ALIGNER_DIR_NAME,
  QWEN_GPU_ENGINE_ID,
  cleanupUnusedSharedAligner,
  getQwenGpuAlignerModelDir,
  getQwenGpuAsrModelDir,
  getQwenGpuModelsPath,
  getQwenGpuTokenizerDir,
  isQwenGpuFireRed2Installed,
  isQwenGpuHf5Installed,
  isQwenGpuModelInstalled,
  isQwenGpuRuntimeInstalled,
  resolveSafeModelBundleDir,
  resolveSafeRepoFileDest,
} from './paths';
import { downloadFileResumable, normalizeSha256 } from './resumableDownload';
import { fireRedDownloads, matchesFireRedDigest } from './fireRed2Integrity';
import { getQwenGpuRuntimeInstaller } from './runtimeInstaller';
import { getMissingFireRed2Files } from './validation';

interface RepoFileEntry {
  relPath: string;
  size: number;
  sha256?: string;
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
    await downloadFileResumable({
      url: item.url,
      destPath: item.destPath,
      expectedSize: item.size,
      expectedSha256: item.sha256,
      signal: sig,
    });
  }
}

function requestJson(url: string, signal: AbortSignal): Promise<any> {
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
        const destPath = resolveSafeRepoFileDest(destDir, relPath);
        const encoded = relPath
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/');
        return {
          relPath,
          size: Number(f.Size) || 0,
          sha256: normalizeSha256(f.Sha256),
          url: `https://www.modelscope.cn/models/${repo}/resolve/master/${encoded}`,
          destPath,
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
      const destPath = resolveSafeRepoFileDest(destDir, relPath);
      const encoded = relPath
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      return {
        relPath,
        size: Number(f.size ?? f.lfs?.size) || 0,
        sha256: normalizeSha256(f.lfs?.oid),
        url: `https://${host}/${repo}/resolve/main/${encoded}`,
        destPath,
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
  }

  async download(opts?: {
    modelId?: string;
    source?: QwenGpuModelSource;
    autoInstallRuntime?: boolean;
  }): Promise<{ success: boolean; error?: string }> {
    if (this.busy) {
      return { success: false, error: 'operation_in_progress' };
    }
    const requestedModelId = opts?.modelId || DEFAULT_QWEN_GPU_MODEL_ID;
    const spec = findGpuModelSpec(requestedModelId);
    if (!spec) {
      return { success: false, error: 'INVALID_MODEL_ID' };
    }
    const modelId = spec.id;
    const requestedSource: QwenGpuModelSource = opts?.source || 'hf-mirror';
    const source: QwenGpuModelSource = spec.sources.includes(requestedSource)
      ? requestedSource
      : spec.sources[0];
    const autoInstallRuntime = opts?.autoInstallRuntime !== false;

    if (autoInstallRuntime && !isQwenGpuRuntimeInstalled()) {
      const platformSupport = getQwenGpuPlatformSupport(
        process.platform,
        process.arch,
      );
      if (!platformSupport.supported) {
        return {
          success: false,
          error: platformSupport.reason || 'unsupported_platform',
        };
      }
    }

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
        ).install(controller.signal);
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
        ).ensureHf5Overlay(controller.signal);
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
        ).ensureFireRed2Overlay({ signal: controller.signal });
        if (!fr2Result.success) {
          throw new Error(
            fr2Result.error || 'FireRedASR2 overlay install failed',
          );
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
      // FireRed 使用内置的官方清单和摘要，不信任镜像提供的文件列表或哈希。
      const asrFiles =
        spec.family === 'firered2'
          ? fireRedDownloads(
              spec.arch,
              spec.asrRepo,
              asrDir,
              source === 'hf-mirror',
            )
          : await listRepoFiles(
              spec.asrRepo,
              asrDir,
              source,
              controller.signal,
            );

      // 共享 ForcedAligner 目录：不再用 fs.cpSync 在不同 Qwen3 规格间重复拷贝（节省 ~1.71 GiB）
      let alignerFiles: RepoFileEntry[] = [];
      if (spec.supportsForcedAligner && spec.alignerRepo) {
        const alignerDir = getQwenGpuAlignerModelDir(modelId);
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
          group: spec.alignerDirName || QWEN_GPU_ALIGNER_DIR_NAME,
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

      // FireRed 同大小缓存也必须匹配内置摘要，不能只按体积跳过。
      const pendingFiles: typeof allFiles = [];
      for (const item of allFiles) {
        if (controller.signal.aborted) throw new Error('Download cancelled');
        if (
          fs.existsSync(item.destPath) &&
          item.size > 0 &&
          fs.statSync(item.destPath).size === item.size &&
          (spec.family !== 'firered2' ||
            (await matchesFireRedDigest(item.destPath, item.sha256)))
        ) {
          downloadedBytes += item.size;
        } else {
          const tmpPath = `${item.destPath}.tmp`;
          if (fs.existsSync(tmpPath)) {
            const tmpSize = fs.statSync(tmpPath).size;
            if (tmpSize > 0 && (item.size === 0 || tmpSize <= item.size)) {
              downloadedBytes += tmpSize;
            }
          }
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
        await downloadFileResumable({
          url: item.url,
          destPath: item.destPath,
          expectedSize: item.size,
          expectedSha256: item.sha256,
          onDelta: (delta) => {
            downloadedBytes += delta;
            newlyDownloaded += delta;
            pushProgress(label);
          },
          onResetOffset: (discarded) => {
            downloadedBytes = Math.max(0, downloadedBytes - discarded);
            pushProgress(label, true);
          },
          signal: controller.signal,
        });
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
        const missing =
          spec.family === 'firered2'
            ? getMissingFireRed2Files(asrDir, spec.arch)
            : [];
        const reason = missing.length
          ? 'missing or conflicting files: ' + missing.join(', ')
          : 'missing weight files';
        throw new Error('Model verification failed: ' + reason);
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
        `PyTorch CUDA model downloaded (${modelId}, source=${source})`,
        'info',
      );
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logMessage(`PyTorch CUDA model download failed: ${message}`, 'error');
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
    modelId: string = '',
  ): Promise<{ success: boolean; error?: string }> {
    if (this.busy) {
      return { success: false, error: 'operation_in_progress' };
    }
    const spec = findGpuModelSpec(modelId);
    if (!spec) {
      return { success: false, error: 'INVALID_MODEL_ID' };
    }
    const modelsRoot = getQwenGpuModelsPath();
    let bundleDir: string;
    try {
      bundleDir = resolveSafeModelBundleDir(spec.id, modelsRoot);
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'INVALID_MODEL_ID',
      };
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

    if (fs.existsSync(bundleDir)) {
      fs.rmSync(bundleDir, { recursive: true, force: true });
    }
    if (spec.supportsForcedAligner) {
      cleanupUnusedSharedAligner(modelsRoot);
    }

    this.emitProgress({
      status: 'idle',
      modelId: spec.id,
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
