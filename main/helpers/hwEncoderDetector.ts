/**
 * 硬件编码器运行时探测（合成硬件加速用）
 *
 * 用「带目标画质参数的黑帧试编码」做真实能力探测，而非仅看 ffmpeg 编码器列表
 * （Windows 构建三家硬件编码器永远在列表里，能否真跑取决于用户显卡+驱动）或
 * 嗅探平台/CPU 架构（Intel Mac / Rosetta 等场景嗅探不可靠）。
 * 结果按进程会话缓存，不持久化（避免用户换显卡/升驱动后缓存过期）。
 *
 * Linux 例外（#611）：打包 ffmpeg 无硬件编码器，改为在 PATH 中查找系统
 * ffmpeg 并只探测 h264_nvenc（VAAPI/QSV 在 Linux 上还需设备初始化，后续
 * 单独评估）；系统 ffmpeg 还须带 libass 的 ass 滤镜，否则硬烧链跑不通。
 * 找不到/不可用时与此前一致回退打包 ffmpeg + libx264。
 */

import ffmpegStatic from 'ffmpeg-static';
import { execFile } from 'child_process';
import { logMessage } from './logger';
import type {
  HwAccelInfo,
  HwEncoderId,
  HwRateMode,
} from '../../types/subtitleMerge';
import { HW_QUALITY_MAPPING } from '../../types/subtitleMerge';
import {
  ffmpegOutputHasAssFilter,
  ffmpegOutputHasEncoder,
  findSystemFfmpeg,
} from './systemFfmpeg';

/** 打包 ffmpeg-static 二进制路径（macOS/Windows 探测与全局 CPU 回退用） */
export const BUNDLED_FFMPEG_PATH = ffmpegStatic.replace(
  'app.asar',
  'app.asar.unpacked',
);

const ffmpegPath = BUNDLED_FFMPEG_PATH;

export const HW_ENCODER_LABELS: Record<HwEncoderId, string> = {
  h264_videotoolbox: 'VideoToolbox',
  h264_nvenc: 'NVIDIA NVENC',
  h264_qsv: 'Intel QSV',
};

/** 试编码正常亚秒级完成；超时兜底驱动挂起等异常 */
const PROBE_TIMEOUT_MS = 15000;

/** 640x360 黑帧 0.1s：避开 NVENC 最小分辨率限制，编码量可忽略 */
const PROBE_INPUT_ARGS = [
  '-hide_banner',
  '-f',
  'lavfi',
  '-i',
  'color=black:s=640x360:d=0.1',
];

/** 与正式合成路径一致：字幕滤镜后统一转 8-bit 4:2:0（此处仅对齐参数形状） */
const PROBE_FORMAT_ARGS = ['-vf', 'format=nv12'];

/**
 * 恒定质量试编码参数（与正式合成同形状，取 high 档值；
 * 探测关心的是「参数是否被接受」，具体数值不影响结论）
 */
export function buildHwCqArgs(encoderId: HwEncoderId, cq: number): string[] {
  switch (encoderId) {
    case 'h264_nvenc':
      return [
        '-c:v',
        'h264_nvenc',
        '-rc',
        'vbr',
        '-cq',
        String(cq),
        '-b:v',
        '0',
        '-preset',
        'p5',
      ];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-global_quality', String(cq)];
    case 'h264_videotoolbox':
      return [
        '-c:v',
        'h264_videotoolbox',
        '-q:v',
        String(cq),
        '-realtime',
        '0',
      ];
  }
}

/** VT 码率模式参数（Intel Mac：VideoToolbox 不支持 -q:v 时的降级路径） */
export function buildVtBitrateArgs(
  bitrate: number,
  maxrate: number,
  bufsize: number,
): string[] {
  return [
    '-c:v',
    'h264_videotoolbox',
    '-b:v',
    String(bitrate),
    '-maxrate',
    String(maxrate),
    '-bufsize',
    String(bufsize),
    '-realtime',
    '0',
  ];
}

/** 提取 stderr 最后一行非空内容（探测失败原因日志用） */
function lastStderrLine(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines[lines.length - 1] || '').slice(0, 300);
}

function probeEncode(
  binaryPath: string,
  encodeArgs: string[],
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      binaryPath,
      [
        ...PROBE_INPUT_ARGS,
        ...PROBE_FORMAT_ARGS,
        ...encodeArgs,
        '-f',
        'null',
        '-',
      ],
      // killSignal 用 SIGKILL：默认 SIGTERM 被外部二进制忽略时 execFile
      // 会一直等它退出，探测 Promise 永不落定并卡住调用方（#613 审查 P2）
      { timeout: timeoutMs, killSignal: 'SIGKILL' },
      (err, _stdout, stderr) => {
        resolve({ ok: !err, stderr: String(stderr || '') });
      },
    );
  });
}

/** 执行 ffmpeg 并收集输出（能力清单查询用；失败不抛错，返回 ok=false） */
function runFfmpegCapture(
  binaryPath: string,
  args: string[],
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      binaryPath,
      args,
      { timeout: timeoutMs, killSignal: 'SIGKILL' },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      },
    );
  });
}

/**
 * 探测单个编码器：先恒定质量参数，VT 失败再码率参数（Intel Mac）；
 * NVENC/QSV 恒定质量失败即视为不可用（第一期不为其开码率分支）。
 */
async function detectEncoder(
  encoderId: HwEncoderId,
  binaryPath: string,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<{ rateMode: HwRateMode } | null> {
  const cqValue = HW_QUALITY_MAPPING[encoderId].cq.high;
  const cqResult = await probeEncode(
    binaryPath,
    buildHwCqArgs(encoderId, cqValue),
    timeoutMs,
  );
  if (cqResult.ok) {
    return { rateMode: 'cq' };
  }
  logMessage(
    `硬件编码器试编码失败(恒定质量) ${encoderId}: ${lastStderrLine(cqResult.stderr)}`,
    'info',
  );

  if (encoderId === 'h264_videotoolbox') {
    const brResult = await probeEncode(
      binaryPath,
      buildVtBitrateArgs(2_000_000, 3_000_000, 4_000_000),
      timeoutMs,
    );
    if (brResult.ok) {
      return { rateMode: 'bitrate' };
    }
    logMessage(
      `硬件编码器试编码失败(码率模式) ${encoderId}: ${lastStderrLine(brResult.stderr)}`,
      'info',
    );
  }
  return null;
}

/** 平台候选编码器（优先级序）；Linux 只经系统 ffmpeg 探测 NVENC */
export function platformCandidates(
  platform: NodeJS.Platform = process.platform,
): HwEncoderId[] {
  if (platform === 'darwin') return ['h264_videotoolbox'];
  if (platform === 'win32') return ['h264_nvenc', 'h264_qsv'];
  if (platform === 'linux') return ['h264_nvenc'];
  return [];
}

export interface HwDetectionResult {
  info: HwAccelInfo;
  /** 探测成功的编码器应使用的 ffmpeg 二进制（不可用时为 null） */
  ffmpegPath: string | null;
}

/**
 * 执行一次完整探测。platform/pathEnv 可注入以便在 CI 中用假 ffmpeg
 * 二进制验证 Linux 路径（真实 GPU 试编码只能在用户机器上通过）。
 */
export async function detectHwAccel(options?: {
  platform?: NodeJS.Platform;
  pathEnv?: string;
  bundledPath?: string;
  /** 单次子进程超时（测试可注入短超时验证 SIGKILL 兜底） */
  probeTimeoutMs?: number;
}): Promise<HwDetectionResult> {
  const platform = options?.platform ?? process.platform;
  const bundledPath = options?.bundledPath ?? ffmpegPath;
  const probeTimeoutMs = options?.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const candidates = platformCandidates(platform);
  if (candidates.length === 0) {
    logMessage('当前平台不支持合成硬件加速', 'info');
    return {
      info: { available: false, platformSupported: false },
      ffmpegPath: null,
    };
  }

  // Linux：打包 ffmpeg 没有 NVENC，必须先找到系统 ffmpeg 并核对能力清单；
  // 清单不全时试编码注定无意义。找不到系统 ffmpeg 时保持旧行为（隐藏控件）。
  let binaryPath = bundledPath;
  if (platform === 'linux') {
    const systemPath = findSystemFfmpeg({
      platform,
      pathEnv: options?.pathEnv,
    });
    if (!systemPath) {
      logMessage(
        'Linux 未在 PATH 中找到系统 ffmpeg，合成硬件加速不可用（将使用打包 ffmpeg + CPU 编码）',
        'info',
      );
      return {
        info: { available: false, platformSupported: false },
        ffmpegPath: null,
      };
    }
    const [encoders, filters] = await Promise.all([
      runFfmpegCapture(
        systemPath,
        ['-hide_banner', '-encoders'],
        probeTimeoutMs,
      ),
      runFfmpegCapture(
        systemPath,
        ['-hide_banner', '-filters'],
        probeTimeoutMs,
      ),
    ]);
    if (
      !encoders.ok ||
      !ffmpegOutputHasEncoder(encoders.stdout + encoders.stderr, 'h264_nvenc')
    ) {
      logMessage(
        `系统 ffmpeg(${systemPath}) 未编入 h264_nvenc，合成硬件加速不可用`,
        'info',
      );
      return {
        info: { available: false, platformSupported: true },
        ffmpegPath: null,
      };
    }
    if (
      !filters.ok ||
      !ffmpegOutputHasAssFilter(filters.stdout + filters.stderr)
    ) {
      logMessage(
        `系统 ffmpeg(${systemPath}) 缺少 ass 字幕滤镜，合成硬件加速不可用`,
        'info',
      );
      return {
        info: { available: false, platformSupported: true },
        ffmpegPath: null,
      };
    }
    binaryPath = systemPath;
  }

  const started = Date.now();
  for (const encoderId of candidates) {
    const result = await detectEncoder(encoderId, binaryPath, probeTimeoutMs);
    if (result) {
      logMessage(
        `硬件编码器探测完成(${Date.now() - started}ms): ${encoderId} / ${result.rateMode} (ffmpeg=${binaryPath})`,
        'info',
      );
      return {
        info: {
          available: true,
          encoderId,
          encoderLabel: HW_ENCODER_LABELS[encoderId],
          rateMode: result.rateMode,
          platformSupported: true,
        },
        ffmpegPath: binaryPath,
      };
    }
  }
  logMessage(
    `硬件编码器探测完成(${Date.now() - started}ms): 无可用编码器`,
    'info',
  );
  return {
    info: { available: false, platformSupported: true },
    ffmpegPath: null,
  };
}

// 探测成功的编码器配套二进制（Linux 为系统 ffmpeg，其余为打包二进制）
let detectedFfmpegPath: string | null = null;

async function runDetection(): Promise<HwAccelInfo> {
  const result = await detectHwAccel();
  detectedFfmpegPath = result.info.available ? result.ffmpegPath : null;
  return result.info;
}

// Promise 缓存：并发请求共享同一次探测，结果保留整个会话
let cachedDetection: Promise<HwAccelInfo> | null = null;

/** 获取硬件编码器探测结果（首次调用触发探测，之后命中缓存） */
export function getHwAccelInfo(): Promise<HwAccelInfo> {
  if (!cachedDetection) {
    cachedDetection = runDetection().catch((err) => {
      // runDetection 内部不 reject；兜底意外异常，不缓存坏状态
      logMessage(`硬件编码器探测异常: ${err}`, 'warning');
      cachedDetection = null;
      return {
        available: false,
        platformSupported:
          process.platform === 'linux'
            ? findSystemFfmpeg() !== null
            : platformCandidates().length > 0,
      };
    });
  }
  return cachedDetection;
}

/**
 * 探测成功时编码器配套的 ffmpeg 二进制路径（Linux 为系统 ffmpeg）；
 * 无可用硬件编码器时为 null，合成层据此回退打包 ffmpeg + CPU。
 */
export async function getHwFfmpegPath(): Promise<string | null> {
  const info = await getHwAccelInfo();
  return info.available ? detectedFfmpegPath : null;
}
