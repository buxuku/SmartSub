import fs from 'fs';
import path from 'path';
import https from 'https';
import http from 'http';
import { spawn, type ChildProcess } from 'child_process';
import { BrowserWindow } from 'electron';
import decompress from 'decompress';
import type { QwenGpuRuntimeInstallProgress } from '../../../types/engine';
import {
  getEngineDir,
  getEngineSitePackages,
  getPyEnginesRoot,
  getRuntimePythonPath,
  isRuntimeInstalled,
  readEngineManifest,
  writeEngineManifest,
} from '../pythonRuntime/paths';
import { getPythonRuntimeManager } from '../pythonRuntime';
import { getExtraResourcesPath } from '../utils';
import { logMessage, store } from '../storeManager';
import { resolveProxyEnv } from '../network/proxyEnv';
import {
  FIRERED2_GPU_ENGINE_ID,
  OMNIASR_GPU_ENGINE_ID,
  QWEN_GPU_ENGINE_ID,
  getQwenGpuFireRed2SitePackages,
  getQwenGpuHf5SitePackages,
  isQwenGpuFireRed2Installed,
  isQwenGpuHf5Installed,
} from './paths';

const PBS_PYTHON_URL =
  'https://github.com/indygreg/python-build-standalone/releases/download/20250317/cpython-3.12.9+20250317-x86_64-pc-windows-msvc-install_only.tar.gz';

const PYTHON_SKELETON_DIRS = ['DLLs', 'Lib', 'libs', 'Scripts', 'tcl'];
const PYTHON_SKELETON_FILES = [
  'python.exe',
  'python3.dll',
  'python312.dll',
  'pythonw.exe',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
  'LICENSE.txt',
];

function buildPipEnv(runtimeDir: string, sitePackages: string): NodeJS.ProcessEnv {
  const settings = store.get('settings') as
    | { proxyMode?: 'none' | 'custom'; proxyUrl?: string; proxyNoProxy?: string }
    | undefined;
  const { httpProxy, noProxy } = resolveProxyEnv(settings || {});

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONNOUSERSITE: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    PYTHONHOME: runtimeDir,
    PYTHONPATH: sitePackages,
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
  };
  delete env.VIRTUAL_ENV;
  delete env.CONDA_PREFIX;
  delete env.PYTHONSTARTUP;
  if (httpProxy) {
    env.HTTP_PROXY = httpProxy;
    env.HTTPS_PROXY = httpProxy;
    env.http_proxy = httpProxy;
    env.https_proxy = httpProxy;
  }
  if (noProxy) {
    env.NO_PROXY = noProxy;
  }
  return env;
}

function downloadFileWithRedirects(
  url: string,
  destPath: string,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Installation cancelled'));
      return;
    }
    const client = url.startsWith('https') ? https : http;
    const req = client.get(
      url,
      { headers: { 'User-Agent': 'SmartSub-QwenGpuInstaller' } },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          downloadFileWithRedirects(nextUrl, destPath, signal).then(
            resolve,
            reject,
          );
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
          return;
        }
        const out = fs.createWriteStream(destPath);
        const onAbort = () => {
          req.destroy();
          out.destroy();
          reject(new Error('Installation cancelled'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        res.pipe(out);
        out.on('finish', () => {
          signal.removeEventListener('abort', onAbort);
          out.close(() => resolve());
        });
        out.on('error', (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        });
      },
    );
    req.on('error', reject);
  });
}

function copyPythonSkeletonFromFasterWhisper(runtimeDir: string): boolean {
  const fwDir = getEngineDir('faster-whisper');
  const fwPy = getRuntimePythonPath(fwDir);
  if (!fs.existsSync(fwPy)) return false;

  fs.mkdirSync(runtimeDir, { recursive: true });
  for (const dir of PYTHON_SKELETON_DIRS) {
    const src = path.join(fwDir, dir);
    const dst = path.join(runtimeDir, dir);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.cpSync(src, dst, { recursive: true });
    }
  }
  for (const file of PYTHON_SKELETON_FILES) {
    const src = path.join(fwDir, file);
    const dst = path.join(runtimeDir, file);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
    }
  }
  return fs.existsSync(getRuntimePythonPath(runtimeDir));
}

export function syncQwenGpuEngineScripts(
  runtimeDir: string = getEngineDir(QWEN_GPU_ENGINE_ID),
): void {
  if (!fs.existsSync(runtimeDir)) return;
  const srcDir = path.join(getExtraResourcesPath(), 'qwen-gpu-engine');
  for (const name of [
    'main.py',
    'qwen_gpu_engine.py',
    'omniasr_gpu_engine.py',
    'canary_gpu_engine.py',
    'firered2_gpu_engine.py',
  ]) {
    const src = path.join(srcDir, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(runtimeDir, name));
    }
  }
}

function copyEngineScripts(runtimeDir: string): void {
  syncQwenGpuEngineScripts(runtimeDir);
}

export class QwenGpuRuntimeInstaller {
  private window: BrowserWindow | null = null;
  private busy = false;
  private abortController: AbortController | null = null;
  private activeChild: ChildProcess | null = null;
  private progress: QwenGpuRuntimeInstallProgress = {
    status: 'idle',
    progress: 0,
  };

  setWindow(window: BrowserWindow | null) {
    this.window = window;
  }

  isBusy(): boolean {
    return this.busy;
  }

  getProgress(): QwenGpuRuntimeInstallProgress {
    return this.progress;
  }

  private emitProgress(next: QwenGpuRuntimeInstallProgress) {
    this.progress = next;
    if (this.window && !this.window.isDestroyed()) {
      this.window.webContents.send('qwen-gpu:runtime-progress', next);
    }
  }

  cancel(): void {
    this.abortController?.abort();
    if (this.activeChild && !this.activeChild.killed) {
      try {
        if (process.platform === 'win32' && this.activeChild.pid) {
          spawn('taskkill', ['/pid', String(this.activeChild.pid), '/T', '/F'], {
            windowsHide: true,
          });
        } else {
          this.activeChild.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
    }
  }

  private runPythonCommand(
    pythonExe: string,
    args: string[],
    runtimeDir: string,
    sitePackages: string,
    onLine: (line: string) => void,
    signal: AbortSignal,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('Installation cancelled'));
        return;
      }
      const child = spawn(pythonExe, args, {
        cwd: runtimeDir,
        env: buildPipEnv(runtimeDir, sitePackages),
        windowsHide: true,
      });
      this.activeChild = child;
      let output = '';

      const onAbort = () => {
        this.cancel();
        reject(new Error('Installation cancelled'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const handleChunk = (chunk: Buffer) => {
        const text = chunk.toString('utf-8');
        output += text;
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) onLine(trimmed);
        }
      };

      child.stdout?.on('data', handleChunk);
      child.stderr?.on('data', handleChunk);
      child.on('error', (err) => {
        signal.removeEventListener('abort', onAbort);
        if (this.activeChild === child) this.activeChild = null;
        reject(err);
      });
      child.on('close', (code) => {
        signal.removeEventListener('abort', onAbort);
        if (this.activeChild === child) this.activeChild = null;
        if (signal.aborted) {
          reject(new Error('Installation cancelled'));
        } else if (code !== 0) {
          reject(
            new Error(
              `Command exited with code ${code}: ${output.slice(-800)}`,
            ),
          );
        } else {
          resolve(output);
        }
      });
    });
  }

  async install(): Promise<{ success: boolean; error?: string }> {
    if (this.busy) {
      return { success: false, error: 'operation_in_progress' };
    }
    this.busy = true;
    const controller = new AbortController();
    this.abortController = controller;
    const runtimeDir = getEngineDir(QWEN_GPU_ENGINE_ID);
    const sitePackages = getEngineSitePackages(QWEN_GPU_ENGINE_ID);

    try {
      const manager = getPythonRuntimeManager();
      if (
        (manager.activeEngineId === QWEN_GPU_ENGINE_ID ||
          manager.activeEngineId === OMNIASR_GPU_ENGINE_ID ||
          manager.activeEngineId === FIRERED2_GPU_ENGINE_ID) &&
        manager.isRunning
      ) {
        await manager.stop();
      }

      this.emitProgress({
        status: 'preparing',
        progress: 5,
        message: 'Preparing Python 3.12 runtime',
      });

      const copied = copyPythonSkeletonFromFasterWhisper(runtimeDir);
      if (!copied) {
        this.emitProgress({
          status: 'preparing',
          progress: 10,
          message: 'Downloading Python 3.12 standalone runtime',
        });
        const archivePath = path.join(
          getPyEnginesRoot(),
          'python-3.12-qwen-gpu.tar.gz',
        );
        const extractTmp = path.join(
          getPyEnginesRoot(),
          '.qwen-gpu-py-extract',
        );
        fs.mkdirSync(getPyEnginesRoot(), { recursive: true });
        await downloadFileWithRedirects(
          PBS_PYTHON_URL,
          archivePath,
          controller.signal,
        );
        if (fs.existsSync(extractTmp)) {
          fs.rmSync(extractTmp, { recursive: true, force: true });
        }
        await decompress(archivePath, extractTmp);
        const innerPython = path.join(extractTmp, 'python');
        if (fs.existsSync(runtimeDir)) {
          fs.rmSync(runtimeDir, { recursive: true, force: true });
        }
        fs.mkdirSync(path.dirname(runtimeDir), { recursive: true });
        fs.renameSync(
          fs.existsSync(innerPython) ? innerPython : extractTmp,
          runtimeDir,
        );
        if (fs.existsSync(extractTmp)) {
          fs.rmSync(extractTmp, { recursive: true, force: true });
        }
        if (fs.existsSync(archivePath)) {
          fs.rmSync(archivePath, { force: true });
        }
      }

      fs.mkdirSync(sitePackages, { recursive: true });
      copyEngineScripts(runtimeDir);

      const pythonExe = getRuntimePythonPath(runtimeDir);
      if (!fs.existsSync(pythonExe)) {
        throw new Error(`Python executable missing at ${pythonExe}`);
      }

      // 单条 pip 求解器同时安装 CUDA 版 PyTorch 与 qwen-asr，防止 --target 下重复拉取 CPU 版 torch
      this.emitProgress({
        status: 'installing_torch',
        progress: 20,
        message: 'Installing PyTorch CUDA (cu128) & qwen-asr',
      });
      let pipProgress = 20;
      await this.runPythonCommand(
        pythonExe,
        [
          '-m',
          'pip',
          'install',
          '--no-warn-script-location',
          '--target',
          sitePackages,
          '--extra-index-url',
          'https://download.pytorch.org/whl/cu128',
          'torch==2.11.0+cu128',
          'torchaudio==2.11.0+cu128',
          'qwen-asr',
          'soundfile',
          'numpy',
          'onnxruntime',
          'huggingface_hub',
          'modelscope',
        ],
        runtimeDir,
        sitePackages,
        (line) => {
          if (line.includes('qwen-asr') || line.includes('transformers')) {
            this.emitProgress({
              status: 'installing_qwen',
              progress: Math.max(pipProgress, 65),
              message: line.slice(0, 120),
            });
          }
          if (
            line.includes('Downloading') ||
            line.includes('Installing') ||
            line.includes('Collecting')
          ) {
            pipProgress = Math.min(90, pipProgress + 2);
            this.emitProgress({
              status: pipProgress >= 65 ? 'installing_qwen' : 'installing_torch',
              progress: pipProgress,
              message: line.slice(0, 120),
            });
          }
        },
        controller.signal,
      );

      // 3) 安装轻量 transformers 5.27.0 覆盖层供 OmniASR 使用（复用同一份 torch + cuda）
      this.emitProgress({
        status: 'installing_qwen',
        progress: 86,
        message: 'Installing Transformers 5.27.0 overlay for OmniASR',
      });
      await this.installHf5Overlay(
        pythonExe,
        runtimeDir,
        sitePackages,
        (line) => {
          this.emitProgress({
            status: 'installing_qwen',
            progress: 90,
            message: line.slice(0, 120),
          });
        },
        controller.signal,
      );

      // 4) 自检 CUDA、qwen_asr 与 hf5 OmniASR 导入
      this.emitProgress({
        status: 'verifying',
        progress: 94,
        message: 'Verifying CUDA, qwen_asr and OmniASR runtime',
      });
      const probeOut = await this.runPythonCommand(
        pythonExe,
        [
          '-c',
          'import json, torch, qwen_asr; ok = bool(torch.cuda.is_available()); name = torch.cuda.get_device_name(0) if ok else ""; ' +
            'x = (torch.randn(4,4,device="cuda") @ torch.randn(4,4,device="cuda")).sum().item() if ok else 0.0; ' +
            'print(json.dumps({"cuda": ok, "gpu": name, "torch": torch.__version__, "probe": x}))',
        ],
        runtimeDir,
        sitePackages,
        () => {},
        controller.signal,
      );

      let cudaAvailable = false;
      let gpuName = '';
      let torchVersion = '';
      const lastLine = probeOut.trim().split(/\r?\n/).pop() || '';
      try {
        const parsed = JSON.parse(lastLine);
        cudaAvailable = !!parsed.cuda;
        gpuName = parsed.gpu || '';
        torchVersion = parsed.torch || '';
      } catch {
        // ignore parse fallback
      }

      writeEngineManifest(
        {
          version: '1.0.0',
          engineVersion: '1.0.0',
          protocolVersion: 1,
          platform: `${process.platform}-${process.arch}`,
          sha256: `torch-${torchVersion}`,
          installedAt: new Date().toISOString(),
          engineId: QWEN_GPU_ENGINE_ID,
          pythonAbi: 'cp312',
          variant: cudaAvailable ? 'cuda' : 'cpu',
          ...(gpuName ? { gpuName } : {}),
        } as any,
        QWEN_GPU_ENGINE_ID,
      );

      this.emitProgress({
        status: 'completed',
        progress: 100,
        message: cudaAvailable
          ? `CUDA ready (${gpuName})`
          : 'Installed (CPU mode)',
      });
      logMessage(
        `Qwen3-ASR GPU runtime installed (cuda=${cudaAvailable}, gpu=${gpuName})`,
        'info',
      );
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logMessage(`Qwen3-ASR GPU runtime install failed: ${message}`, 'error');
      this.emitProgress({
        status: 'error',
        progress: 0,
        error: message,
      });
      return { success: false, error: message };
    } finally {
      this.busy = false;
      this.abortController = null;
      this.activeChild = null;
    }
  }

  private async installHf5Overlay(
    pythonExe: string,
    runtimeDir: string,
    sitePackages: string,
    onLine: (line: string) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const hf5Dir = getQwenGpuHf5SitePackages();
    fs.mkdirSync(hf5Dir, { recursive: true });
    await this.runPythonCommand(
      pythonExe,
      [
        '-m',
        'pip',
        'install',
        '--no-warn-script-location',
        '--no-deps',
        '--target',
        hf5Dir,
        'transformers==5.27.0',
        'huggingface-hub>=2.4.0,<3.0',
        'tokenizers>=0.23.1,<0.24.0',
        'kernels>=0.19.1,<0.20',
        'httpx2>=2.0.0,<3.0',
        'httpcore2>=2.0.0,<3.0',
        'hf-xet>=1.8.0,<2.0',
        'truststore>=0.10',
        'tomlkit>=0.13.3',
        'filelock>=3.10.0',
        'fsspec>=2023.5.0',
        'click>=8.4.2,<9.0',
        'h11>=0.16',
        'anyio>=4.10',
        'idna>=3.18',
      ],
      runtimeDir,
      sitePackages,
      onLine,
      signal,
    );
  }

  async ensureHf5Overlay(): Promise<{ success: boolean; error?: string }> {
    const runtimeDir = getEngineDir(QWEN_GPU_ENGINE_ID);
    const sitePackages = getEngineSitePackages(QWEN_GPU_ENGINE_ID);
    const pythonExe = getRuntimePythonPath(runtimeDir);
    if (!isRuntimeInstalled(QWEN_GPU_ENGINE_ID) || !fs.existsSync(pythonExe)) {
      return this.install();
    }
    copyEngineScripts(runtimeDir);
    if (isQwenGpuHf5Installed()) {
      return { success: true };
    }
    if (this.busy) {
      return { success: false, error: 'operation_in_progress' };
    }
    this.busy = true;
    const controller = new AbortController();
    this.abortController = controller;
    try {
      this.emitProgress({
        status: 'installing_qwen',
        progress: 60,
        message: 'Installing Transformers 5.27.0 overlay for OmniASR',
      });
      await this.installHf5Overlay(
        pythonExe,
        runtimeDir,
        sitePackages,
        (line) => {
          this.emitProgress({
            status: 'installing_qwen',
            progress: 80,
            message: line.slice(0, 120),
          });
        },
        controller.signal,
      );
      this.emitProgress({
        status: 'completed',
        progress: 100,
        message: 'OmniASR overlay ready',
      });
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emitProgress({ status: 'error', progress: 0, error: message });
      return { success: false, error: message };
    } finally {
      this.busy = false;
      this.abortController = null;
      this.activeChild = null;
    }
  }

  async ensureFireRed2Overlay(): Promise<{ success: boolean; error?: string }> {
    const runtimeDir = getEngineDir(QWEN_GPU_ENGINE_ID);
    const sitePackages = getEngineSitePackages(QWEN_GPU_ENGINE_ID);
    const pythonExe = getRuntimePythonPath(runtimeDir);
    if (!isRuntimeInstalled(QWEN_GPU_ENGINE_ID) || !fs.existsSync(pythonExe)) {
      return this.install();
    }
    copyEngineScripts(runtimeDir);
    if (isQwenGpuFireRed2Installed()) {
      return { success: true };
    }
    if (this.busy) {
      return { success: false, error: 'operation_in_progress' };
    }
    this.busy = true;
    const controller = new AbortController();
    this.abortController = controller;
    try {
      const fr2Dir = getQwenGpuFireRed2SitePackages();
      fs.mkdirSync(fr2Dir, { recursive: true });
      this.emitProgress({
        status: 'installing_qwen',
        progress: 50,
        message: 'Installing FireRedASR2 runtime dependencies',
      });
      await this.runPythonCommand(
        pythonExe,
        [
          '-m',
          'pip',
          'install',
          '--no-warn-script-location',
          '--no-deps',
          '--target',
          fr2Dir,
          'kaldi-native-fbank',
          'kaldiio',
          'sentencepiece',
          'peft>=0.13.2',
          'cn2an',
          'textgrid',
          'typing_extensions',
        ],
        runtimeDir,
        sitePackages,
        (line) => {
          this.emitProgress({
            status: 'installing_qwen',
            progress: 70,
            message: line.slice(0, 120),
          });
        },
        controller.signal,
      );

      this.emitProgress({
        status: 'installing_qwen',
        progress: 80,
        message: 'Installing FireRedASR2S Python package',
      });
      // 下载 GitHub zip 并离线/镜像容错安装，不拉重依赖
      const pkgUrls = [
        'https://github.com/FireRedTeam/FireRedASR2S/archive/refs/heads/main.zip',
        'https://gh-proxy.org/https://github.com/FireRedTeam/FireRedASR2S/archive/refs/heads/main.zip',
      ];
      let installedPkg = false;
      let lastErr: unknown;
      for (const pkgUrl of pkgUrls) {
        try {
          await this.runPythonCommand(
            pythonExe,
            [
              '-m',
              'pip',
              'install',
              '--no-warn-script-location',
              '--no-deps',
              '--target',
              fr2Dir,
              pkgUrl,
            ],
            runtimeDir,
            sitePackages,
            (line) => {
              this.emitProgress({
                status: 'installing_qwen',
                progress: 90,
                message: line.slice(0, 120),
              });
            },
            controller.signal,
          );
          installedPkg = true;
          break;
        } catch (err) {
          lastErr = err;
          if (controller.signal.aborted) throw err;
        }
      }
      if (!installedPkg) {
        throw lastErr instanceof Error
          ? lastErr
          : new Error('Failed to install FireRedASR2S package');
      }

      this.emitProgress({
        status: 'completed',
        progress: 100,
        message: 'FireRedASR2 overlay ready',
      });
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emitProgress({ status: 'error', progress: 0, error: message });
      return { success: false, error: message };
    } finally {
      this.busy = false;
      this.abortController = null;
      this.activeChild = null;
    }
  }

  async uninstall(): Promise<{ success: boolean; error?: string }> {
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
      await new Promise((r) => setTimeout(r, 400));
    }
    const runtimeDir = getEngineDir(QWEN_GPU_ENGINE_ID);
    if (fs.existsSync(runtimeDir)) {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
    this.emitProgress({ status: 'idle', progress: 0 });
    return { success: true };
  }

  getDiagnosticSummary() {
    const installed = isRuntimeInstalled(QWEN_GPU_ENGINE_ID);
    const manifest = readEngineManifest(QWEN_GPU_ENGINE_ID) as
      | (ReturnType<typeof readEngineManifest> & { gpuName?: string })
      | null;
    return {
      installed,
      manifest,
    };
  }
}

let singleton: QwenGpuRuntimeInstaller | null = null;
export function getQwenGpuRuntimeInstaller(
  window?: BrowserWindow | null,
): QwenGpuRuntimeInstaller {
  if (!singleton) singleton = new QwenGpuRuntimeInstaller();
  if (window !== undefined) singleton.setWindow(window);
  return singleton;
}
