import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { spawn } from 'child_process';
import {
  QWEN_GPU_ENGINE_SCRIPTS,
  assertScriptsComplete,
} from './validation';

function safeRm(target: string): void {
  try {
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
    }
  } catch {
    // best-effort cleanup
  }
}

function renameWithRetry(src: string, dest: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err: any) {
      lastErr = err;
      if (
        (err?.code === 'EPERM' ||
          err?.code === 'EBUSY' ||
          err?.code === 'EACCES') &&
        attempt < 3
      ) {
        const end = Date.now() + 150 * (attempt + 1);
        while (Date.now() < end) {
          // short synchronous wait for Windows handle release
        }
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * 同盘目录原子替换：先将旧目录移入 backup，再将 staging 移入 target；
 * 若移入 target 失败，立即将 backup 回滚回 target，保留原可用版本。
 */
export function commitDirectorySwap(
  stagingDir: string,
  targetDir: string,
  backupDir: string,
): void {
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  safeRm(backupDir);
  const hadExisting = fs.existsSync(targetDir);
  if (hadExisting) {
    renameWithRetry(targetDir, backupDir);
  }
  try {
    renameWithRetry(stagingDir, targetDir);
  } catch (swapErr) {
    if (hadExisting && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
      try {
        renameWithRetry(backupDir, targetDir);
      } catch {
        // leave backup intact for manual recovery
      }
    }
    throw swapErr;
  }
  if (hadExisting) {
    safeRm(backupDir);
  }
}

/**
 * 计算运行时真实 64 位 hex sha256（涵盖全部 5 个生产脚本字节、依赖清单与底层版本信息）。
 */
export function computeRuntimeManifestSha256(input: {
  scriptsDir: string;
  deps: readonly string[];
  torchVersion: string;
  pbsPythonSha256?: string;
  extras?: Record<string, string>;
}): string {
  const hash = crypto.createHash('sha256');
  hash.update(`torch:${input.torchVersion}\n`);
  if (input.pbsPythonSha256) {
    hash.update(`pbs:${input.pbsPythonSha256}\n`);
  }
  for (const dep of [...input.deps].sort()) {
    hash.update(`dep:${dep}\n`);
  }
  if (input.extras) {
    for (const k of Object.keys(input.extras).sort()) {
      hash.update(`extra:${k}=${input.extras[k]}\n`);
    }
  }
  for (const name of [...QWEN_GPU_ENGINE_SCRIPTS].sort()) {
    hash.update(`script:${name}\n`);
    const content = fs.readFileSync(path.join(input.scriptsDir, name));
    hash.update(content);
    hash.update('\n');
  }
  return hash.digest('hex');
}

export interface AtomicInstallOptions {
  targetDir: string;
  stagingRoot: string;
  stagingPrefix?: string;
  verifyPreconditions?: () => void;
  buildStaging: (stagingDir: string) => Promise<void>;
  probeStaging: (stagingDir: string) => Promise<void>;
  beforeSwap?: () => Promise<void>;
}

/**
 * 通用原子暂存安装流程：
 * 1) 执行预检（平台、脚本完整性等）；
 * 2) 在同盘 staging 目录构建；
 * 3) 对 staging 目录执行探活校验；
 * 4) 停旧进程 -> 原子替换（失败自动回滚）-> 清理暂存目录。
 */
export async function runAtomicRuntimeInstall(
  opts: AtomicInstallOptions,
): Promise<{ stagingDir: string }> {
  opts.verifyPreconditions?.();
  fs.mkdirSync(opts.stagingRoot, { recursive: true });
  const txId = crypto.randomUUID();
  const prefix = opts.stagingPrefix || '.qwen3-asr-gpu.staging';
  const stagingDir = path.join(opts.stagingRoot, `${prefix}-${txId}`);
  const backupDir = path.join(
    opts.stagingRoot,
    `${prefix.replace(/staging$/, 'backup')}-${txId}`,
  );
  fs.mkdirSync(stagingDir, { recursive: true });
  try {
    await opts.buildStaging(stagingDir);
    await opts.probeStaging(stagingDir);
    await opts.beforeSwap?.();
    commitDirectorySwap(stagingDir, opts.targetDir, backupDir);
    return { stagingDir };
  } finally {
    safeRm(stagingDir);
  }
}

export interface SidecarPingProbeResult {
  version?: string;
  python?: string;
  engines?: Record<string, boolean>;
}

/**
 * 在暂存目录真实启动 `python main.py`，发送 `ping` 验证 sidecar 协议入口和引擎可用性，随后优雅 `shutdown`。
 */
export function probeRuntimeSidecarPing(opts: {
  pythonExe: string;
  runtimeDir: string;
  pythonPaths: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<SidecarPingProbeResult> {
  const {
    pythonExe,
    runtimeDir,
    pythonPaths,
    env,
    timeoutMs = 60_000,
    signal,
  } = opts;
  assertScriptsComplete(runtimeDir, 'staging runtime');

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Installation cancelled'));
      return;
    }
    const child = spawn(pythonExe, [path.join(runtimeDir, 'main.py')], {
      cwd: runtimeDir,
      env: {
        ...env,
        PYTHONHOME: runtimeDir,
        PYTHONPATH: pythonPaths.join(path.delimiter),
        PYTHONNOUSERSITE: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
      },
      windowsHide: true,
    });

    let settled = false;
    let stderrBuf = '';
    const rl = readline.createInterface({ input: child.stdout! });

    const killChild = () => {
      try {
        if (!child.killed) {
          if (process.platform === 'win32' && child.pid) {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
              windowsHide: true,
            });
          } else {
            child.kill('SIGKILL');
          }
        }
      } catch {
        // ignore
      }
    };

    const finish = (err?: Error, res?: SidecarPingProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      rl.close();
      try {
        child.stdin?.write(`${JSON.stringify({ method: 'shutdown' })}\n`);
        child.stdin?.end();
      } catch {
        // ignore
      }
      const closeTimer = setTimeout(killChild, 2_000);
      closeTimer.unref?.();
      child.once('close', () => clearTimeout(closeTimer));
      if (err) reject(err);
      else resolve(res!);
    };

    const timer = setTimeout(() => {
      killChild();
      finish(
        new Error(
          `Staging sidecar ping timed out after ${timeoutMs}ms: ${stderrBuf.slice(-400)}`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      killChild();
      finish(new Error('Installation cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf-8');
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed);
        if (msg?.id === 'probe-ping') {
          if (msg.error) {
            finish(
              new Error(
                `Staging sidecar ping error: ${msg.error.message || msg.error.code}`,
              ),
            );
          } else {
            finish(undefined, msg.result || {});
          }
        }
      } catch {
        // ignore non-json noise
      }
    });

    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (!settled) {
        finish(
          new Error(
            `Staging sidecar exited before ping response (code=${code}): ${stderrBuf.slice(-400)}`,
          ),
        );
      }
    });

    try {
      child.stdin?.write(
        `${JSON.stringify({ id: 'probe-ping', method: 'ping', params: {} })}\n`,
      );
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
