import fs from 'fs';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { BrowserWindow } from 'electron';
import decompress from 'decompress';
import type { QwenGpuRuntimeInstallProgress } from '../../../types/engine';
import { getQwenGpuPlatformSupport } from '../../../types/qwenGpuModels';
import {
  getEngineDir,
  getPyEnginesRoot,
  getRuntimePythonPath,
  isRuntimeInstalled,
  readEngineManifest,
} from '../pythonRuntime/paths';
import { getPythonRuntimeManager } from '../pythonRuntime';
import { logMessage, store } from '../storeManager';
import { resolveProxyEnv } from '../network/proxyEnv';
import {
  FIRERED2_GPU_ENGINE_ID,
  OMNIASR_GPU_ENGINE_ID,
  QWEN_GPU_ENGINE_ID,
  QWEN_GPU_ENGINE_SCRIPTS,
  assertScriptsComplete,
  getBundledQwenGpuScriptsDir,
  getQwenGpuFireRed2SitePackages,
  getQwenGpuHf5SitePackages,
  isQwenGpuFireRed2Installed,
  isQwenGpuHf5Installed,
  verifyBundledQwenGpuScripts,
} from './paths';
import {
  commitDirectorySwap,
  computeRuntimeManifestSha256,
  probeRuntimeSidecarPing,
  runAtomicRuntimeInstall,
} from './atomicInstall';
import {
  computeFileSha256,
  downloadFileResumable,
} from './resumableDownload';

const PBS_PYTHON_URL =
  'https://github.com/indygreg/python-build-standalone/releases/download/20250317/cpython-3.12.9+20250317-x86_64-pc-windows-msvc-install_only.tar.gz';
const PBS_PYTHON_SHA256 =
  'd15361fd202dd74ae9c3eece1abdab7655f1eba90bf6255cad1d7c53d463ed4d';

const BASE_TORCH_DEPS = [
  'torch==2.11.0+cu128',
  'torchaudio==2.11.0+cu128',
  'qwen-asr',
  'soundfile',
  'numpy',
  'onnxruntime',
  'huggingface_hub',
  'modelscope',
] as const;

const HF5_OVERLAY_DEPS = [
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
] as const;

const FIRERED2_COMMIT = '4e7d9aaf4482a47cec1724807026b9b151926eb5';
const FIRERED2_ARCHIVE_URLS = [
  `https://github.com/FireRedTeam/FireRedASR2S/archive/${FIRERED2_COMMIT}.zip`,
  `https://gh-proxy.org/https://github.com/FireRedTeam/FireRedASR2S/archive/${FIRERED2_COMMIT}.zip`,
] as const;
const FIRERED2_OVERLAY_DEPS = [
  'kaldi-native-fbank',
  'kaldiio',
  'sentencepiece',
  'peft>=0.13.2',
  'cn2an',
  'textgrid',
  'typing_extensions',
] as const;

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

function buildPipEnv(
  runtimeDir: string,
  sitePackages: string,
): NodeJS.ProcessEnv {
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

function copyPythonSkeletonFromFasterWhisper(targetDir: string): boolean {
  const fwDir = getEngineDir('faster-whisper');
  const fwPy = getRuntimePythonPath(fwDir);
  if (!fs.existsSync(fwPy)) return false;

  fs.mkdirSync(targetDir, { recursive: true });
  for (const dir of PYTHON_SKELETON_DIRS) {
    const src = path.join(fwDir, dir);
    const dst = path.join(targetDir, dir);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.cpSync(src, dst, { recursive: true });
    }
  }
  for (const file of PYTHON_SKELETON_FILES) {
    const src = path.join(fwDir, file);
    const dst = path.join(targetDir, file);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
    }
  }
  return fs.existsSync(getRuntimePythonPath(targetDir));
}

/**
 * 同步 5 个生产推理脚本到运行时目录。先严格校验打包目录脚本完整，缺失时立即抛错（绝不静默跳过）。
 */
export function syncQwenGpuEngineScripts(
  runtimeDir: string = getEngineDir(QWEN_GPU_ENGINE_ID),
  bundledDir: string = getBundledQwenGpuScriptsDir(),
): void {
  if (!fs.existsSync(runtimeDir)) return;
  assertScriptsComplete(bundledDir, 'bundled extraResources/qwen-gpu-engine');
  for (const name of QWEN_GPU_ENGINE_SCRIPTS) {
    fs.copyFileSync(path.join(bundledDir, name), path.join(runtimeDir, name));
  }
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
          spawn(
            'taskkill',
            ['/pid', String(this.activeChild.pid), '/T', '/F'],
            {
              windowsHide: true,
            },
          );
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
    pythonPath: string,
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
        env: buildPipEnv(runtimeDir, pythonPath),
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

  private async stopActiveGpuSidecar(): Promise<void> {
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
  }

  async install(): Promise<{ success: boolean; error?: string }> {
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
    if (this.busy) {
      return { success: false, error: 'operation_in_progress' };
    }

    this.busy = true;
    const controller = new AbortController();
    this.abortController = controller;
    const pyEnginesRoot = getPyEnginesRoot();
    const runtimeDir = getEngineDir(QWEN_GPU_ENGINE_ID);
    const bundledDir = getBundledQwenGpuScriptsDir();

    try {
      let cudaAvailable = false;
      let gpuName = '';
      let torchVersion = '';

      await runAtomicRuntimeInstall({
        targetDir: runtimeDir,
        stagingRoot: pyEnginesRoot,
        stagingPrefix: '.qwen3-asr-gpu.staging',
        verifyPreconditions: () => {
          // 下载大依赖前优先校验 5 个生产推理脚本完整，缺任何脚本立即失败
          verifyBundledQwenGpuScripts(bundledDir);
        },
        buildStaging: async (stagingDir) => {
          const stagingSitePackages = path.join(stagingDir, 'site-packages');
          const stagingHf5Dir = path.join(stagingDir, 'site-packages-hf5');

          this.emitProgress({
            status: 'preparing',
            progress: 5,
            message: 'Preparing isolated Python 3.12 runtime',
          });

          const copied = copyPythonSkeletonFromFasterWhisper(stagingDir);
          if (!copied) {
            this.emitProgress({
              status: 'preparing',
              progress: 10,
              message: 'Downloading Python 3.12 standalone runtime',
            });
            const archivePath = path.join(
              pyEnginesRoot,
              `python-3.12-qwen-gpu.tar.gz`,
            );
            const extractTmp = path.join(
              pyEnginesRoot,
              `.qwen-gpu-py-extract-${Date.now()}`,
            );
            fs.mkdirSync(pyEnginesRoot, { recursive: true });
            try {
              await downloadFileResumable({
                url: PBS_PYTHON_URL,
                destPath: archivePath,
                expectedSha256: PBS_PYTHON_SHA256,
                signal: controller.signal,
              });
              fs.mkdirSync(extractTmp, { recursive: true });
              await decompress(archivePath, extractTmp);
              const innerPython = path.join(extractTmp, 'python');
              const srcRoot = fs.existsSync(innerPython)
                ? innerPython
                : extractTmp;
              for (const entry of fs.readdirSync(srcRoot)) {
                fs.renameSync(
                  path.join(srcRoot, entry),
                  path.join(stagingDir, entry),
                );
              }
            } finally {
              if (fs.existsSync(extractTmp)) {
                fs.rmSync(extractTmp, { recursive: true, force: true });
              }
              if (fs.existsSync(archivePath)) {
                fs.rmSync(archivePath, { force: true });
              }
            }
          }

          fs.mkdirSync(stagingSitePackages, { recursive: true });
          syncQwenGpuEngineScripts(stagingDir, bundledDir);

          const pythonExe = getRuntimePythonPath(stagingDir);
          if (!fs.existsSync(pythonExe)) {
            throw new Error(`Python executable missing at ${pythonExe}`);
          }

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
              stagingSitePackages,
              '--extra-index-url',
              'https://download.pytorch.org/whl/cu128',
              ...BASE_TORCH_DEPS,
            ],
            stagingDir,
            stagingSitePackages,
            (line) => {
              if (
                line.includes('qwen-asr') ||
                line.includes('transformers')
              ) {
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
                pipProgress = Math.min(84, pipProgress + 2);
                this.emitProgress({
                  status:
                    pipProgress >= 65 ? 'installing_qwen' : 'installing_torch',
                  progress: pipProgress,
                  message: line.slice(0, 120),
                });
              }
            },
            controller.signal,
          );

          this.emitProgress({
            status: 'installing_qwen',
            progress: 86,
            message: 'Installing Transformers 5.27.0 overlay for OmniASR',
          });
          await this.installHf5OverlayInto(
            pythonExe,
            stagingDir,
            stagingSitePackages,
            stagingHf5Dir,
            (line) => {
              this.emitProgress({
                status: 'installing_qwen',
                progress: 90,
                message: line.slice(0, 120),
              });
            },
            controller.signal,
          );

          // 写入真实 sha256 与 staging 标记（probe 通过后再切换为 ready）
          fs.writeFileSync(
            path.join(stagingDir, 'manifest.json'),
            JSON.stringify(
              {
                version: '1.0.0',
                engineVersion: '1.0.0',
                protocolVersion: 1,
                status: 'installing',
                platform: `${process.platform}-${process.arch}`,
                installedAt: new Date().toISOString(),
                engineId: QWEN_GPU_ENGINE_ID,
                pythonAbi: 'cp312',
              },
              null,
              2,
            ),
          );
        },
        probeStaging: async (stagingDir) => {
          const pythonExe = getRuntimePythonPath(stagingDir);
          const stagingSitePackages = path.join(stagingDir, 'site-packages');
          const stagingHf5Dir = path.join(stagingDir, 'site-packages-hf5');

          this.emitProgress({
            status: 'verifying',
            progress: 94,
            message: 'Verifying CUDA, qwen_asr and sidecar ping in staging',
          });
          const probeOut = await this.runPythonCommand(
            pythonExe,
            [
              '-c',
              'import json, torch, qwen_asr; ok = bool(torch.cuda.is_available()); name = torch.cuda.get_device_name(0) if ok else ""; ' +
                'x = (torch.randn(4,4,device="cuda") @ torch.randn(4,4,device="cuda")).sum().item() if ok else 0.0; ' +
                'print(json.dumps({"cuda": ok, "gpu": name, "torch": torch.__version__, "probe": x}))',
            ],
            stagingDir,
            stagingSitePackages,
            () => {},
            controller.signal,
          );

          const lastLine = probeOut.trim().split(/\r?\n/).pop() || '';
          const parsed = JSON.parse(lastLine);
          cudaAvailable = !!parsed.cuda;
          gpuName = parsed.gpu || '';
          torchVersion = parsed.torch || '';

          const pingInfo = await probeRuntimeSidecarPing({
            pythonExe,
            runtimeDir: stagingDir,
            pythonPaths: [stagingHf5Dir, stagingSitePackages, stagingDir],
            env: buildPipEnv(stagingDir, stagingSitePackages),
            signal: controller.signal,
          });
          if (!pingInfo?.engines?.qwen_gpu) {
            throw new Error(
              `Staging sidecar ping failed: qwen_gpu unavailable (${JSON.stringify(pingInfo?.engines)})`,
            );
          }
          if (!pingInfo?.engines?.omniasr_gpu) {
            throw new Error(
              `Staging sidecar ping failed: omniasr_gpu unavailable (${JSON.stringify(pingInfo?.engines)})`,
            );
          }

          const realSha256 = computeRuntimeManifestSha256({
            scriptsDir: stagingDir,
            deps: [...BASE_TORCH_DEPS, ...HF5_OVERLAY_DEPS],
            torchVersion,
            pbsPythonSha256: PBS_PYTHON_SHA256,
          });
          fs.writeFileSync(
            path.join(stagingDir, 'manifest.json'),
            JSON.stringify(
              {
                version: '1.0.0',
                engineVersion: '1.0.0',
                protocolVersion: 1,
                status: 'ready',
                platform: `${process.platform}-${process.arch}`,
                sha256: realSha256,
                torchVersion,
                installedAt: new Date().toISOString(),
                engineId: QWEN_GPU_ENGINE_ID,
                pythonAbi: 'cp312',
                variant: cudaAvailable ? 'cuda' : 'cpu',
                ...(gpuName ? { gpuName } : {}),
              },
              null,
              2,
            ),
          );
        },
        beforeSwap: () => this.stopActiveGpuSidecar(),
      });

      this.emitProgress({
        status: 'completed',
        progress: 100,
        message: cudaAvailable
          ? `CUDA ready (${gpuName})`
          : 'Installed (CPU mode)',
      });
      logMessage(
        `PyTorch CUDA runtime installed atomically (cuda=${cudaAvailable}, gpu=${gpuName}, torch=${torchVersion})`,
        'info',
      );
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logMessage(`PyTorch CUDA runtime install failed: ${message}`, 'error');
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

  private async installHf5OverlayInto(
    pythonExe: string,
    runtimeDir: string,
    baseSitePackages: string,
    targetDir: string,
    onLine: (line: string) => void,
    signal: AbortSignal,
  ): Promise<void> {
    fs.mkdirSync(targetDir, { recursive: true });
    await this.runPythonCommand(
      pythonExe,
      [
        '-m',
        'pip',
        'install',
        '--no-warn-script-location',
        '--no-deps',
        '--target',
        targetDir,
        ...HF5_OVERLAY_DEPS,
      ],
      runtimeDir,
      baseSitePackages,
      onLine,
      signal,
    );
  }

  async ensureHf5Overlay(): Promise<{ success: boolean; error?: string }> {
    const runtimeDir = getEngineDir(QWEN_GPU_ENGINE_ID);
    const sitePackages = path.join(runtimeDir, 'site-packages');
    const pythonExe = getRuntimePythonPath(runtimeDir);
    if (!isRuntimeInstalled(QWEN_GPU_ENGINE_ID) || !fs.existsSync(pythonExe)) {
      return this.install();
    }
    syncQwenGpuEngineScripts(runtimeDir);
    if (isQwenGpuHf5Installed()) {
      return { success: true };
    }
    if (this.busy) {
      return { success: false, error: 'operation_in_progress' };
    }
    this.busy = true;
    const controller = new AbortController();
    this.abortController = controller;
    const hf5Dir = getQwenGpuHf5SitePackages();
    const stagingDir = `${hf5Dir}.staging-${Date.now()}`;
    const backupDir = `${hf5Dir}.backup-${Date.now()}`;
    try {
      this.emitProgress({
        status: 'installing_qwen',
        progress: 60,
        message: 'Installing Transformers 5.27.0 overlay for OmniASR',
      });
      await this.installHf5OverlayInto(
        pythonExe,
        runtimeDir,
        sitePackages,
        stagingDir,
        (line) => {
          this.emitProgress({
            status: 'installing_qwen',
            progress: 80,
            message: line.slice(0, 120),
          });
        },
        controller.signal,
      );
      await this.runPythonCommand(
        pythonExe,
        [
          '-c',
          'import transformers; assert int(str(transformers.__version__).split(".")[0]) >= 5 and hasattr(transformers, "AutoModelForMultimodalLM")',
        ],
        runtimeDir,
        `${stagingDir}${path.delimiter}${sitePackages}`,
        () => {},
        controller.signal,
      );
      await this.stopActiveGpuSidecar();
      commitDirectorySwap(stagingDir, hf5Dir, backupDir);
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
      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
      this.busy = false;
      this.abortController = null;
      this.activeChild = null;
    }
  }

  async ensureFireRed2Overlay(): Promise<{ success: boolean; error?: string }> {
    const runtimeDir = getEngineDir(QWEN_GPU_ENGINE_ID);
    const sitePackages = path.join(runtimeDir, 'site-packages');
    const pythonExe = getRuntimePythonPath(runtimeDir);
    if (!isRuntimeInstalled(QWEN_GPU_ENGINE_ID) || !fs.existsSync(pythonExe)) {
      return this.install();
    }
    syncQwenGpuEngineScripts(runtimeDir);
    if (isQwenGpuFireRed2Installed()) {
      return { success: true };
    }
    if (this.busy) {
      return { success: false, error: 'operation_in_progress' };
    }
    this.busy = true;
    const controller = new AbortController();
    this.abortController = controller;
    const fr2Dir = getQwenGpuFireRed2SitePackages();
    const stagingDir = `${fr2Dir}.staging-${Date.now()}`;
    const backupDir = `${fr2Dir}.backup-${Date.now()}`;
    const zipTmp = path.join(
      getPyEnginesRoot(),
      `fireredasr2s-${FIRERED2_COMMIT}.zip`,
    );
    try {
      fs.mkdirSync(stagingDir, { recursive: true });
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
          stagingDir,
          ...FIRERED2_OVERLAY_DEPS,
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
        message: `Downloading pinned FireRedASR2S (${FIRERED2_COMMIT.slice(0, 8)})`,
      });
      let downloadedZip = false;
      let lastErr: unknown;
      for (const pkgUrl of FIRERED2_ARCHIVE_URLS) {
        try {
          await downloadFileResumable({
            url: pkgUrl,
            destPath: zipTmp,
            signal: controller.signal,
          });
          downloadedZip = true;
          break;
        } catch (err) {
          lastErr = err;
          if (controller.signal.aborted) throw err;
        }
      }
      if (!downloadedZip) {
        throw lastErr instanceof Error
          ? lastErr
          : new Error('Failed to download FireRedASR2S archive');
      }
      const archiveSha256 = await computeFileSha256(zipTmp);

      await this.runPythonCommand(
        pythonExe,
        [
          '-m',
          'pip',
          'install',
          '--no-warn-script-location',
          '--no-deps',
          '--target',
          stagingDir,
          zipTmp,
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

      await this.runPythonCommand(
        pythonExe,
        [
          '-c',
          'from fireredasr2s.fireredasr2.asr import FireRedAsr2, FireRedAsr2Config; import kaldi_native_fbank',
        ],
        runtimeDir,
        `${stagingDir}${path.delimiter}${sitePackages}`,
        () => {},
        controller.signal,
      );

      await this.stopActiveGpuSidecar();
      commitDirectorySwap(stagingDir, fr2Dir, backupDir);
      logMessage(
        `FireRedASR2 overlay installed (commit=${FIRERED2_COMMIT}, sha256=${archiveSha256})`,
        'info',
      );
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
      if (fs.existsSync(zipTmp)) {
        fs.rmSync(zipTmp, { force: true });
      }
      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
      this.busy = false;
      this.abortController = null;
      this.activeChild = null;
    }
  }

  async uninstall(): Promise<{ success: boolean; error?: string }> {
    if (this.busy) {
      return { success: false, error: 'operation_in_progress' };
    }
    await this.stopActiveGpuSidecar();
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
