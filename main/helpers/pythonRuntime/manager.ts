import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import { createInterface } from 'readline';
import {
  EngineMessage,
  EngineResponse,
  PingResult,
  TranscribeHandlers,
  TranscribeResult,
  TranscribeSegment,
} from './protocol';
import { isProtocolSupported } from './protocolSupport';
import type { PyEngineId } from '../../../types/engine';

export interface EngineCommand {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** 基座 prefix（设为 PYTHONHOME，定位 stdlib） */
  pythonHome?: string;
  /** 引擎包 site-packages（设为 PYTHONPATH，挂载该引擎依赖） */
  pythonPath?: string;
}

export type EngineLogger = (
  message: string,
  level: 'info' | 'warning' | 'error',
) => void;

export class PythonEngineError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PythonEngineError';
    this.code = code;
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  onEvent?: (method: string, params: Record<string, unknown>) => void;
  timer?: NodeJS.Timeout;
}

interface RequestOptions {
  timeoutMs?: number;
  onEvent?: (method: string, params: Record<string, unknown>) => void;
}

// 冷启动 ping 超时：Windows 下基座解释器首次加载 + 杀软扫描可能较久。
// 重依赖已推迟到首个 transcribe（见 py-engine list_engines/find_spec），ping 本身很快，
// 这里给足冗余并配合一次重试，彻底消除"偶发冷启动超时"。
export const START_PING_TIMEOUT_MS = 60_000;
const SHUTDOWN_GRACE_MS = 3_000;
export const DEFAULT_IDLE_UNLOAD_MS = 10 * 60 * 1000;

export function buildSanitizedEnv(
  base: NodeJS.ProcessEnv = process.env,
  overrides?: { pythonHome?: string; pythonPath?: string },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    PYTHONNOUSERSITE: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
    // 原生扩展（ctranslate2 / onnxruntime 等）崩溃时让 Python 把各线程的回溯写到 stderr，
    // sidecar 的 stderr 会进应用日志，崩溃排查才有现场可看。
    PYTHONFAULTHANDLER: '1',
    // 散装 site-packages 下 numpy/ctranslate2/onnxruntime 可能各带一份 Intel
    // OpenMP(libiomp5md)。容忍重复加载，规避 Windows 上 "OMP: Error #15 ...
    // already initialized" 直接 abort/卡死。
    KMP_DUPLICATE_LIB_OK: 'TRUE',
  };
  // 先清宿主机污染源（全局 conda/venv/PYTHONPATH 会污染基座解释器）
  delete env.PYTHONPATH;
  delete env.PYTHONHOME;
  delete env.PYTHONSTARTUP;
  delete env.VIRTUAL_ENV;
  delete env.CONDA_PREFIX;
  // 再按三层模型注入受控值：基座 prefix + 当前引擎包 site-packages
  if (overrides?.pythonHome) env.PYTHONHOME = overrides.pythonHome;
  if (overrides?.pythonPath) env.PYTHONPATH = overrides.pythonPath;
  return env;
}

export class PythonRuntimeManager {
  private resolveCommand: (engineId: PyEngineId) => EngineCommand;
  private logger: EngineLogger;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, PendingRequest>();
  private seq = 0;
  private startingPromise: Promise<PingResult> | null = null;
  private lastPingInfo: PingResult | null = null;
  private stopping = false;
  // 当前 sidecar 服务的引擎；切换引擎需重启（换 PYTHONPATH / 模型环境）。
  private currentEngineId: PyEngineId | null = null;
  private idleUnloadMs: number;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    resolveCommand: (engineId: PyEngineId) => EngineCommand,
    logger?: EngineLogger,
    idleUnloadMs: number = DEFAULT_IDLE_UNLOAD_MS,
  ) {
    this.resolveCommand = resolveCommand;
    this.logger = logger || (() => {});
    this.idleUnloadMs = idleUnloadMs;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleUnload(): void {
    this.clearIdleTimer();
    if (
      this.idleUnloadMs <= 0 ||
      !this.proc ||
      this.stopping ||
      this.startingPromise ||
      this.pending.size > 0
    ) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (
        this.proc &&
        this.pending.size === 0 &&
        !this.stopping &&
        !this.startingPromise
      ) {
        this.logger(
          `Python engine (${this.currentEngineId}) idle for ${Math.round(this.idleUnloadMs / 1000)}s; stopping sidecar to release VRAM`,
          'info',
        );
        void this.stop();
      }
    }, this.idleUnloadMs);
    this.idleTimer.unref?.();
  }

  get isRunning(): boolean {
    return this.proc !== null;
  }

  get engineInfo(): PingResult | null {
    return this.lastPingInfo;
  }

  get activeEngineId(): PyEngineId | null {
    return this.currentEngineId;
  }

  async ensureStarted(
    engineId: PyEngineId = 'faster-whisper',
  ): Promise<PingResult> {
    // 已在跑且就是目标引擎 → 直接复用缓存 ping。
    if (this.proc && this.lastPingInfo && this.currentEngineId === engineId) {
      return this.lastPingInfo;
    }
    // 在跑但引擎不同 → 切换：停旧 sidecar，换 PYTHONPATH 重启（一次冷启动）。
    if (this.proc && this.currentEngineId !== engineId) {
      this.logger(
        `Switching python engine ${this.currentEngineId} -> ${engineId}; restarting sidecar`,
        'info',
      );
      await this.stop();
    }
    if (!this.startingPromise) {
      const target = engineId;
      this.startingPromise = this.start(target).finally(() => {
        this.startingPromise = null;
        this.scheduleIdleUnload();
      });
    }
    return this.startingPromise;
  }

  private async start(engineId: PyEngineId): Promise<PingResult> {
    this.clearIdleTimer();
    this.currentEngineId = engineId;
    // 防重入：若残留旧进程（如上次 ping 超时未清理），先杀掉，避免孤儿 + 引用覆盖。
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // already exited
      }
      this.proc = null;
    }

    const attempt = async (): Promise<PingResult> => {
      const cmd = this.resolveCommand(engineId);
      this.logger(
        `Starting python engine: ${cmd.command} ${cmd.args.join(' ')}`,
        'info',
      );
      this.logger(
        `python env: cwd=${cmd.cwd ?? ''} PYTHONHOME=${cmd.pythonHome ?? ''} PYTHONPATH=${cmd.pythonPath ?? ''}`,
        'info',
      );

      const proc = spawn(cmd.command, cmd.args, {
        cwd: cmd.cwd,
        env: {
          ...buildSanitizedEnv(process.env, {
            pythonHome: cmd.pythonHome,
            pythonPath: cmd.pythonPath,
          }),
          ...(cmd.env || {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.proc = proc;

      // 写 stdin 失败（引擎已退出时的 EPIPE）是异步的 'error' 事件，write() 外面的 try/catch
      // 接不住；没有监听器它就是主进程里的未捕获异常（弹 “write EPIPE” 对话框）。
      // 这里只记日志：引擎真的没了，'exit' 会负责拒绝在途请求并清理状态。
      proc.stdin.on('error', (error) => {
        if (this.proc !== proc) return;
        this.logger(
          `Python engine stdin error: ${error.message}`,
          this.stopping ? 'info' : 'warning',
        );
      });
      proc.on('error', (error) => {
        this.handleExit(`spawn error: ${error.message}`);
      });
      proc.on('exit', (code, signal) => {
        this.handleExit(`exited with code=${code} signal=${signal}`);
      });

      createInterface({ input: proc.stdout }).on('line', (line) => {
        this.handleLine(line);
      });
      createInterface({ input: proc.stderr }).on('line', (line) => {
        this.logger(line, 'info');
      });

      try {
        const info = await this.request<PingResult>(
          'ping',
          {},
          {
            timeoutMs: START_PING_TIMEOUT_MS,
          },
        );

        // 协议区间校验：超出 app 支持区间则停机并报错（提示升级 SmartSub，而非崩溃）。
        // 旧引擎不返回 protocolVersion 时放行（向后兼容）。
        if (
          typeof info.protocolVersion === 'number' &&
          !isProtocolSupported(info.protocolVersion)
        ) {
          if (this.proc === proc) {
            try {
              proc.kill();
            } catch {
              // already exited
            }
            this.proc = null;
            this.lastPingInfo = null;
          }
          throw new PythonEngineError(
            'protocol_unsupported',
            `engine protocolVersion=${info.protocolVersion} not supported by this SmartSub`,
          );
        }

        this.lastPingInfo = info;
        this.logger(
          `Python engine ready: version=${info.version} python=${info.python} engines=${JSON.stringify(info.engines)}`,
          'info',
        );
        this.scheduleIdleUnload();
        return info;
      } catch (error) {
        // 关键：ping 失败（超时/退出）时务必杀掉仍在启动的进程，
        // 避免孤儿 + 二次 spawn + Windows 文件锁。
        if (this.proc === proc) {
          try {
            proc.kill();
          } catch {
            // already exited
          }
          this.proc = null;
          this.lastPingInfo = null;
        }
        throw error;
      }
    };

    try {
      return await attempt();
    } catch (firstError) {
      // 协议不兼容重试无意义，直接抛出。
      if (
        firstError instanceof PythonEngineError &&
        firstError.code === 'protocol_unsupported'
      ) {
        throw firstError;
      }
      this.logger(
        `Python engine start failed, retrying once: ${firstError}`,
        'warning',
      );
      return attempt();
    }
  }

  request<T>(
    method: string,
    params: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<T> {
    const id = `${method}-${++this.seq}`;
    return this.requestWithId<T>(id, method, params, options);
  }

  private requestWithId<T>(
    id: string,
    method: string,
    params: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<T> {
    this.clearIdleTimer();
    if (!this.proc) {
      return Promise.reject(
        new PythonEngineError(
          'engine_not_running',
          'python engine is not running',
        ),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const entry: PendingRequest = {
        resolve: resolve as (value: unknown) => void,
        reject,
        onEvent: options?.onEvent,
      };
      if (options?.timeoutMs) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          this.scheduleIdleUnload();
          reject(
            new PythonEngineError(
              'timeout',
              `${method} timed out after ${options.timeoutMs}ms`,
            ),
          );
        }, options.timeoutMs);
      }
      this.pending.set(id, entry);
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc) return;
    this.write({ method, params });
  }

  transcribe(
    params: Record<string, unknown>,
    handlers?: TranscribeHandlers,
  ): { id: string; result: Promise<TranscribeResult> } {
    const id = `transcribe-${++this.seq}`;
    const result = this.requestWithId<TranscribeResult>(
      id,
      'transcribe',
      params,
      {
        onEvent: (method, eventParams) => {
          if (method === 'progress' && handlers?.onProgress) {
            handlers.onProgress(Number(eventParams.percent) || 0);
          } else if (method === 'segment' && handlers?.onSegment) {
            handlers.onSegment(eventParams as unknown as TranscribeSegment);
          } else if (method === 'review' && handlers?.onReview) {
            handlers.onReview(
              eventParams as unknown as Parameters<
                NonNullable<TranscribeHandlers['onReview']>
              >[0],
            );
          }
        },
      },
    );
    return { id, result };
  }

  cancel(id: string): void {
    this.notify('cancel', { id });
  }

  async stop(): Promise<void> {
    this.clearIdleTimer();
    const proc = this.proc;
    if (!proc) return;
    this.stopping = true;
    try {
      this.notify('shutdown', {});
      proc.stdin.end();
    } catch {
      // process may have already exited
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // already exited
        }
        resolve();
      }, SHUTDOWN_GRACE_MS);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.stopping = false;
  }

  private write(message: Record<string, unknown>): void {
    if (!this.proc) return;
    try {
      this.proc.stdin.write(JSON.stringify(message) + '\n');
    } catch (error) {
      this.logger(`Failed to write to python engine: ${error}`, 'error');
    }
  }

  private handleLine(line: string): void {
    let message: EngineMessage;
    try {
      message = JSON.parse(line);
    } catch {
      this.logger(
        `Invalid JSON from python engine: ${line.slice(0, 200)}`,
        'warning',
      );
      return;
    }

    const response = message as EngineResponse;
    if (response.id !== undefined) {
      const entry = this.pending.get(response.id);
      if (!entry) {
        this.logger(`Response for unknown request: ${response.id}`, 'warning');
        return;
      }
      this.pending.delete(response.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (response.error) {
        entry.reject(
          new PythonEngineError(response.error.code, response.error.message),
        );
      } else {
        entry.resolve(response.result);
      }
      this.scheduleIdleUnload();
      return;
    }

    const notification = message as {
      method: string;
      params?: Record<string, unknown>;
    };
    const targetId = notification.params?.id;
    if (targetId) {
      const entry = this.pending.get(String(targetId));
      if (entry?.onEvent) {
        entry.onEvent(notification.method, notification.params || {});
        return;
      }
    }
    if (notification.method === 'log') {
      this.logger(`[py-engine] ${notification.params?.message}`, 'info');
    }
  }

  private handleExit(reason: string): void {
    this.clearIdleTimer();
    if (!this.proc) return;
    this.proc = null;
    this.lastPingInfo = null;
    this.currentEngineId = null;

    const level = this.stopping ? 'info' : 'error';
    this.logger(`Python engine ${reason}`, level);

    const error = new PythonEngineError(
      'engine_exited',
      `python engine ${reason}`,
    );
    this.pending.forEach((entry) => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    });
    this.pending.clear();
  }
}
