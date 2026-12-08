/**
 * 统一合成引擎 · 执行层。
 *
 * 职责：把 ComposeConfig 解析为可执行计划（硬烧字幕滤镜/编码参数解析、临时文件），
 * 执行 prep 步骤与主 ffmpeg 命令（进度/取消/半成品清理），硬件编码失败自动回退
 * libx264 重跑一次（沿 subtitle-burn-encoding 既有要求，音轨配置保持不变）。
 *
 * 本模块从 subtitleMerger.mergeSubtitleToVideo 迁移并泛化（收敛前该函数只支持
 * 「字幕 × keep」两列）；字幕滤镜与样式助手仍留在 subtitleMerger（预览 IPC 共用）。
 */

import ffmpegStatic from 'ffmpeg-static';
import ffmpeg from 'fluent-ffmpeg';
import { spawn } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { logMessage } from '../storeManager';
import { timemarkToSeconds } from '../fileUtils';
import type {
  ComposeConfig,
  EncoderMode,
  HwEncoderId,
  MergeProgress,
  VideoQuality,
} from '../../../types/subtitleMerge';
import {
  VIDEO_QUALITY_CRF,
  HW_QUALITY_MAPPING,
  VT_BITRATE_QUALITY_FACTOR,
} from '../../../types/subtitleMerge';
import {
  getHwAccelInfo,
  getHwFfmpegPath,
  buildHwCqArgs,
  buildVtBitrateArgs,
} from '../hwEncoderDetector';
import {
  MERGE_CANCELLED,
  buildAssForSubtitle,
  cleanupTempSubtitle,
  escapeSubtitlePath,
  getVideoInfo,
} from '../subtitleMerger';
import { buildAssStyleLine } from '../assStyleBuilder';
import { translatedAssFilter } from '../assCanvas';
import {
  buildComposeFfmpegArgs,
  buildComposePlan,
  type ComposePlan,
  type ComposePlanSubtitle,
} from './composeCommandBuilder';
import { createComposeOutput } from './composeOutput';
import { withFfmpegFailureReason } from './ffmpegFailure';
import { stderrTail } from '../ffmpegErrorUtils';
import { scanEmbeddedSubtitles } from '../toolbox/embeddedSubtitleExtractor';
import { probeVideoInfo } from '../toolbox/videoTrimmer';
import { assertValidSubtitleStyle } from '../../../types/subtitleStyleValidation';
import { assertComposeOutputWritable } from '../../../types/composeContainer';
import { prepareSubtitleFonts } from '../fontResolver';
import { COMPATIBLE_PIXEL_FORMAT } from '../videoEncoding';

const ffmpegPath = ffmpegStatic.replace('app.asar', 'app.asar.unpacked');
ffmpeg.setFfmpegPath(ffmpegPath);

/** ffmpeg 失败时写进日志的输出行数 */
const FAILURE_LOG_LINES = 40;

/** 4K（高度≥1800）在画质档位基准上 CRF +2：高像素密度下感知质量冗余，控制体积 */
const CRF_4K_HEIGHT_THRESHOLD = 1800;
const CRF_4K_ADJUSTMENT = 2;

/** VT 码率模式：总码率中视频占比估算系数（扣除音频等非视频流） */
const VT_AUDIO_DEDUCTION = 0.85;

/** 解析后的视频编码方案（hard 字幕分支用） */
interface ResolvedVideoEncoding {
  /** 实际选用的编码器 */
  encoder: 'libx264' | HwEncoderId;
  /** 从 -c:v 起的完整视频编码参数 */
  args: string[];
  /** 硬件编码器仅接受 8-bit 4:2:0：滤镜链需追加 format=nv12 */
  needsNv12: boolean;
  /**
   * 执行本次编码的 ffmpeg 二进制。Linux 硬件编码用系统 ffmpeg（打包版
   * 无 NVENC，见 #611）；其余情况（CPU / macOS / Windows）用打包二进制。
   */
  ffmpegPath: string;
}

/** 失败/取消后删除写了一半的输出文件，不留半成品 */
function cleanupPartialOutput(outputPath: string): void {
  try {
    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath);
      logMessage(`已删除未完成的输出文件: ${outputPath}`, 'info');
    }
  } catch (cleanupErr) {
    logMessage(`删除未完成输出文件失败: ${cleanupErr}`, 'warning');
  }
}

/**
 * ffmpeg 失败时把输出末尾写进日志。界面与错误消息只给提炼后的原因，
 * 完整上下文（输入流、滤镜与编码器的状态）留给日志排查。
 */
function logFfmpegFailureOutput(stderr?: string | null): void {
  const tail = stderrTail(stderr ?? undefined, FAILURE_LOG_LINES);
  if (!tail) return;
  logMessage(
    `FFmpeg 失败输出（末尾 ${tail.split('\n').length} 行）:\n${tail}`,
    'error',
  );
}

/** CPU 编码方案：libx264 + 画质档位 CRF（含 4K 偏移），维持既有行为 */
function buildCpuEncoding(
  videoQuality: VideoQuality,
  videoHeight: number,
): ResolvedVideoEncoding {
  const baseCrf = VIDEO_QUALITY_CRF[videoQuality] ?? VIDEO_QUALITY_CRF.original;
  const crfAdjustment =
    videoHeight >= CRF_4K_HEIGHT_THRESHOLD ? CRF_4K_ADJUSTMENT : 0;
  const crf = baseCrf + crfAdjustment;
  logMessage(
    `hardcode video quality: ${videoQuality} (encoder=libx264, base crf=${baseCrf}, ` +
      `resolution adjustment=${crfAdjustment > 0 ? `+${crfAdjustment} (height=${videoHeight})` : '0'}, final crf=${crf})`,
    'info',
  );
  return {
    encoder: 'libx264',
    args: [
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      String(crf),
      '-pix_fmt',
      COMPATIBLE_PIXEL_FORMAT,
    ],
    needsNv12: false,
    ffmpegPath,
  };
}

/** VT 码率模式目标码率按分辨率钳位（实现期定值，防低码率糊片与高码率浪费） */
function clampVtBitrate(bitrate: number, videoHeight: number): number {
  let min = 800_000;
  let max = 16_000_000;
  if (videoHeight >= CRF_4K_HEIGHT_THRESHOLD) {
    min = 4_000_000;
    max = 50_000_000;
  } else if (videoHeight >= 900) {
    min = 1_500_000;
    max = 16_000_000;
  } else if (videoHeight > 0) {
    min = 500_000;
    max = 8_000_000;
  }
  return Math.min(Math.max(Math.round(bitrate), min), max);
}

/** 恒定质量参数按编码器量纲钳位（VT 1-100，nvenc/qsv 1-51） */
function clampHwCq(encoderId: HwEncoderId, value: number): number {
  const max = encoderId === 'h264_videotoolbox' ? 100 : 51;
  return Math.min(Math.max(Math.round(value), 1), max);
}

/**
 * 按编码方式解析视频编码方案：
 * - cpu/未传 → libx264 现状参数；
 * - hardware → 探测缓存编码器 + 画质映射参数；探测不可用、码率估算失败均回落 libx264。
 */
async function resolveVideoEncoding(params: {
  encoderMode: EncoderMode;
  videoQuality: VideoQuality;
  videoHeight: number;
  videoPath: string;
  durationSec: number;
}): Promise<ResolvedVideoEncoding> {
  const { encoderMode, videoQuality, videoHeight, videoPath, durationSec } =
    params;
  if (encoderMode !== 'hardware') {
    return buildCpuEncoding(videoQuality, videoHeight);
  }

  const hwInfo = await getHwAccelInfo();
  if (!hwInfo.available || !hwInfo.encoderId || !hwInfo.rateMode) {
    logMessage('硬件加速不可用（探测无可用编码器），改用 CPU 编码', 'warning');
    return buildCpuEncoding(videoQuality, videoHeight);
  }
  const encoderId = hwInfo.encoderId;
  // Linux 的 NVENC 在系统 ffmpeg 里，正式合成必须用同一个二进制；
  // 探测说可用但拿不到配套二进制（不应发生）时安全回落 CPU。
  const hwFfmpegPath = await getHwFfmpegPath();
  if (!hwFfmpegPath) {
    logMessage(
      '硬件加速不可用（无配套 ffmpeg 二进制），改用 CPU 编码',
      'warning',
    );
    return buildCpuEncoding(videoQuality, videoHeight);
  }

  if (hwInfo.rateMode === 'bitrate') {
    // VT 码率模式（Intel Mac，无恒定质量支持）：按源码率估算目标码率
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(videoPath).size;
    } catch {
      // 统计失败按 0 处理，走下方回落
    }
    if (sizeBytes <= 0 || durationSec <= 0) {
      logMessage(
        '硬件加速码率估算失败（无法获取文件大小/时长），改用 CPU 编码',
        'warning',
      );
      return buildCpuEncoding(videoQuality, videoHeight);
    }
    const totalBitrate = (sizeBytes * 8) / durationSec;
    const factor = VT_BITRATE_QUALITY_FACTOR[videoQuality] ?? 1.0;
    const target = clampVtBitrate(
      totalBitrate * VT_AUDIO_DEDUCTION * factor,
      videoHeight,
    );
    const maxrate = Math.round(target * 1.5);
    const bufsize = target * 2;
    logMessage(
      `hardcode video quality: ${videoQuality} (encoder=${encoderId}, mode=bitrate, ` +
        `source total=${Math.round(totalBitrate / 1000)}kbps, target=${Math.round(target / 1000)}kbps)`,
      'info',
    );
    return {
      encoder: encoderId,
      args: buildVtBitrateArgs(target, maxrate, bufsize),
      needsNv12: true,
      ffmpegPath: hwFfmpegPath,
    };
  }

  const mapping = HW_QUALITY_MAPPING[encoderId];
  const base = mapping.cq[videoQuality] ?? mapping.cq.original;
  const adjustment =
    videoHeight >= CRF_4K_HEIGHT_THRESHOLD ? mapping.fourKAdjustment : 0;
  const cq = clampHwCq(encoderId, base + adjustment);
  logMessage(
    `hardcode video quality: ${videoQuality} (encoder=${encoderId}, mode=cq, base=${base}, ` +
      `resolution adjustment=${adjustment !== 0 ? `${adjustment > 0 ? '+' : ''}${adjustment} (height=${videoHeight})` : '0'}, final=${cq})`,
    'info',
  );
  return {
    encoder: encoderId,
    args: buildHwCqArgs(encoderId, cq),
    needsNv12: true,
    ffmpegPath: hwFfmpegPath,
  };
}

/**
 * 用打包的 ffmpeg-static 探测视频分辨率与时长（ffprobe 兜底）。
 * getVideoInfo 依赖系统 ffprobe（应用不打包），大量用户环境没有；
 * `ffmpeg -i` 的 stderr 流信息始终可用。时长供 VT 码率模式估算源码率。
 */
function probeResolutionViaFfmpeg(
  videoPath: string,
): Promise<{ width: number; height: number; durationSec: number } | null> {
  return new Promise((resolve) => {
    const { execFile } =
      require('child_process') as typeof import('child_process');
    execFile(
      ffmpegPath,
      ['-hide_banner', '-i', videoPath],
      { timeout: 10000 },
      (_err, _stdout, stderr) => {
        const match = /Video:[^\n]*?(\d{2,5})x(\d{2,5})/.exec(stderr || '');
        if (match) {
          const durationMatch =
            /Duration:\s*(\d{2,}:\d{2}:\d{2}(?:\.\d+)?)/.exec(stderr || '');
          resolve({
            width: Number(match[1]),
            height: Number(match[2]),
            durationSec: durationMatch
              ? timemarkToSeconds(durationMatch[1])
              : 0,
          });
        } else {
          resolve(null);
        }
      },
    );
  });
}

/** 将生成的 ASS 文本写入临时目录，返回临时文件路径（调用方负责清理） */
function writeTempAssFile(assContent: string): string {
  const tmpDir = path.join(os.tmpdir(), 'video-subtitle-master');
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true });
  }
  const tmpPath = path.join(tmpDir, `burn_${randomUUID()}.ass`);
  fs.writeFileSync(tmpPath, assContent, { encoding: 'utf-8', flag: 'wx' });
  logMessage(`生成临时 ASS 字幕文件: ${tmpPath}`, 'info');
  return tmpPath;
}

/** 硬烧字幕解析产物：计划输入 + 需清理的临时文件 + 回退所需上下文 */
interface PreparedHardSubtitle {
  plan: ComposePlanSubtitle;
  encoder: ResolvedVideoEncoding['encoder'];
  /** 本次编码使用的 ffmpeg 二进制（硬件失败回退时切回打包二进制） */
  ffmpegPath: string;
  tempFiles: string[];
  videoHeight: number;
  videoQuality: VideoQuality;
}

/** 运行时挂载：runner 向队列暴露"杀当前 ffmpeg"的取消入口 */
export interface ComposeRunContext {
  beforePublish?: () => Promise<void>;
  jobId: string;
  onProgress?: (progress: MergeProgress) => void;
  /** 注册取消函数（每次 ffmpeg 启动前更新；队列 cancel 时调用） */
  setCancel: (cancel: () => void) => void;
}

/**
 * 执行一个合成作业。成功返回输出路径；用户取消抛 Error(MERGE_CANCELLED)；
 * 其余失败抛原始错误（最终 error 进度已在内部上报）。
 */
export async function runComposeJob(
  config: ComposeConfig,
  ctx: ComposeRunContext,
): Promise<string> {
  const { videoPath, subtitle, audio } = config;
  let output: ReturnType<typeof createComposeOutput> | undefined;
  let outputPath = '';
  const publication = new AbortController();
  const tempFiles: string[] = [];
  let cancelled = false;
  /** 当前正在执行的 ffmpeg 的终止入口（fluent 与直跑两种执行方式共用） */
  let currentKill: (() => void) | null = null;

  ctx.setCancel(() => {
    cancelled = true;
    publication.abort();
    try {
      currentKill?.();
      logMessage('合成作业已被用户取消', 'warning');
    } catch (error) {
      logMessage(`取消合成失败: ${error}`, 'warning');
    }
  });

  const emit = (progress: Omit<MergeProgress, 'jobId'>) => {
    ctx.onProgress?.({ ...progress, jobId: ctx.jobId });
  };

  emit({
    percent: 0,
    timeMark: '00:00:00',
    targetSize: 0,
    status: 'processing',
  });

  // 视频总时长（秒）：进度分母（progress.percent 不可用时按 timemark 自算）
  let totalDurationSec = 0;

  /**
   * 用 fluent-ffmpeg 执行一次打包 ffmpeg 命令（prep 或主命令）。
   * fluent 的二进制路径与编码器/格式能力清单都是进程级共享缓存，
   * 因此这里恒用打包二进制；外部（系统）ffmpeg 一律走 runDirectFfmpeg，
   * 绝不写进 fluent 的共享状态（#613 审查 P1）。
   * 取消 → reject MERGE_CANCELLED。
   */
  const runCommand = (
    build: () => ReturnType<typeof ffmpeg>,
    outPath: string,
    opts?: { reportProgress?: boolean },
  ) =>
    new Promise<void>((resolve, reject) => {
      if (cancelled) {
        reject(new Error(MERGE_CANCELLED));
        return;
      }
      const command = build();
      command.setFfmpegPath(ffmpegPath);
      command
        .on('start', (cmd) => {
          logMessage(`FFmpeg 命令: ${cmd}`, 'info');
        })
        .on('codecData', (data: { duration?: string }) => {
          const parsed = timemarkToSeconds(data?.duration || '');
          if (parsed > 0) {
            totalDurationSec = parsed;
          }
        })
        .on('progress', (progress) => {
          if (!opts?.reportProgress) return;
          let percent = progress.percent;
          if (
            (percent === undefined ||
              percent === null ||
              Number.isNaN(percent) ||
              percent <= 0) &&
            totalDurationSec > 0 &&
            progress.timemark
          ) {
            percent =
              (timemarkToSeconds(progress.timemark) / totalDurationSec) * 100;
          }
          percent = Math.max(percent || 0, 0);
          emit({
            percent: Math.min(percent, 99),
            timeMark: progress.timemark || '00:00:00',
            targetSize: progress.targetSize || 0,
            status: 'processing',
          });
        })
        .on('end', () => {
          currentKill = null;
          resolve();
        })
        .on('error', (err, _stdout, stderr) => {
          currentKill = null;
          if (cancelled) {
            cleanupPartialOutput(outPath);
            reject(new Error(MERGE_CANCELLED));
            return;
          }
          cleanupPartialOutput(outPath);
          // fluent-ffmpeg 拼的 err.message 会丢掉带 `[xxx @ 0x…]` 前缀的原因行（#521），
          // 真实原因要从 stderr 里取；硬件回退日志、作业失败日志与界面都读这个 message
          logFfmpegFailureOutput(stderr);
          reject(withFfmpegFailureReason(err, stderr));
        });
      currentKill = () => command.kill('SIGKILL');
      command.save(outPath);
    });

  /**
   * 用给定的外部 ffmpeg 二进制直跑主命令（Linux 系统 ffmpeg 的硬件编码）。
   *
   * 不经过 fluent-ffmpeg：它的二进制路径与 -encoders/-formats 能力清单是
   * 进程级共享缓存，写入系统 ffmpeg 会污染转写抽音频、配音等其它工作流
   * （路径被沿用、能力清单不按二进制区分，见 #613 审查 P1）。直跑只用
   * child_process，进度从 stderr 的 Duration/time=/size= 行解析，语义与
   * fluent 分支的进度事件保持一致；失败同样清理半成品并带真实原因。
   */
  const runDirectFfmpeg = (
    binaryPath: string,
    args: string[],
    outPath: string,
  ) =>
    new Promise<void>((resolve, reject) => {
      if (cancelled) {
        reject(new Error(MERGE_CANCELLED));
        return;
      }
      logMessage(`FFmpeg 命令: ${binaryPath} ${args.join(' ')}`, 'info');
      const proc = spawn(binaryPath, args, { windowsHide: true });
      currentKill = () => proc.kill('SIGKILL');
      let stderrText = '';
      let lineBuffer = '';
      const handleLine = (line: string) => {
        const duration = /Duration:\s*(\d{2,}:\d{2}:\d{2}(?:\.\d+)?)/.exec(
          line,
        );
        if (duration) {
          const parsed = timemarkToSeconds(duration[1]);
          if (parsed > 0) totalDurationSec = parsed;
        }
        const time = /(?:^|\s)time=(\d{2,}:\d{2}:\d{2}(?:\.\d+)?)/.exec(line);
        if (!time) return;
        const size = /(?:^|\s)size=\s*(\d+)\s*KiB/i.exec(line);
        const timemark = time[1];
        const percent =
          totalDurationSec > 0
            ? (timemarkToSeconds(timemark) / totalDurationSec) * 100
            : 0;
        emit({
          percent: Math.min(Math.max(percent, 0), 99),
          timeMark: timemark,
          targetSize: size ? Number(size[1]) : 0,
          status: 'processing',
        });
      };
      proc.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stderrText = (stderrText + text).slice(-512 * 1024);
        lineBuffer += text;
        const lines = lineBuffer.split(/[\r\n]+/);
        lineBuffer = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });
      proc.on('error', (err) => {
        currentKill = null;
        if (cancelled) {
          cleanupPartialOutput(outPath);
          reject(new Error(MERGE_CANCELLED));
          return;
        }
        cleanupPartialOutput(outPath);
        reject(err);
      });
      proc.on('close', (code) => {
        currentKill = null;
        if (lineBuffer) handleLine(lineBuffer);
        if (cancelled) {
          cleanupPartialOutput(outPath);
          reject(new Error(MERGE_CANCELLED));
          return;
        }
        if (code === 0) {
          resolve();
          return;
        }
        cleanupPartialOutput(outPath);
        logFfmpegFailureOutput(stderrText);
        reject(
          withFfmpegFailureReason(
            new Error(`ffmpeg exited with code ${code ?? -1}: `),
            stderrText,
          ),
        );
      });
    });

  /** 按计划组装并执行主命令（外部二进制走直跑隔离，其余走打包 ffmpeg） */
  const runPlan = (plan: ComposePlan, planFfmpegPath?: string) => {
    if (planFfmpegPath && planFfmpegPath !== ffmpegPath) {
      return runDirectFfmpeg(
        planFfmpegPath,
        buildComposeFfmpegArgs(plan, outputPath),
        outputPath,
      );
    }
    return runCommand(
      () => {
        const command = ffmpeg(plan.inputs[0]);
        for (const input of plan.inputs.slice(1)) command.input(input);
        if (plan.videoFilter) {
          logMessage(`video filter: ${plan.videoFilter}`, 'info');
          command.videoFilters(plan.videoFilter);
        }
        if (plan.complexFilter) {
          logMessage(
            `filter_complex: ${plan.complexFilter.join('; ')}`,
            'info',
          );
          command.complexFilter(plan.complexFilter);
        }
        command.outputOptions(plan.outputOptions);
        return command;
      },
      outputPath,
      { reportProgress: true },
    );
  };

  try {
    if (subtitle.mode === 'hard') assertValidSubtitleStyle(subtitle.style);
    // WebM/Ogg 写不下 H.264/AAC：在建暂存目录、启动 ffmpeg 之前拒绝（#521）
    assertComposeOutputWritable(config.outputPath);
    const inputs = [
      videoPath,
      ...(subtitle.mode === 'none' ? [] : [subtitle.subtitlePath]),
      ...(audio.mode === 'keep' ? [] : [audio.trackPath]),
    ];
    output = createComposeOutput(config.outputPath, inputs);
    outputPath = output.staged;
    const embeddedSubtitles =
      subtitle.mode !== 'hard'
        ? await scanEmbeddedSubtitles(videoPath, publication.signal)
        : undefined;
    const mediaInfo = await probeVideoInfo(videoPath, publication.signal, {
      allowUnknownDuration: true,
    });
    const hasOriginalAudio = mediaInfo.hasAudio;
    // ── 解析硬烧字幕（滤镜 + 编码参数），探测分辨率/时长 ─────────────────────
    let prepared: PreparedHardSubtitle | null = null;
    if (subtitle.mode === 'hard') {
      prepared = await prepareHardSubtitle(config, tempFiles, (sec) => {
        totalDurationSec = sec;
      });
    }

    const planSubtitle: ComposePlanSubtitle =
      subtitle.mode === 'hard'
        ? prepared!.plan
        : subtitle.mode === 'soft'
          ? { mode: 'soft', subtitlePath: subtitle.subtitlePath }
          : { mode: 'none' };

    // This directory is unique to the job; never use an external ID as a path.
    const planOptions = { tempTag: 'audio' };
    const plan = buildComposePlan(
      {
        videoPath,
        outputPath,
        subtitle: planSubtitle,
        audio,
        embeddedSubtitles,
        audioCodecs: mediaInfo.audioCodecs,
        hasOriginalAudio,
      },
      planOptions,
    );

    // ── prep 步骤：addTrack 的配音轨预编码 aac ──────────────────────────────
    if (plan.prep) {
      tempFiles.push(plan.prep.dst);
      const { src, dst } = plan.prep;
      logMessage(`预编码配音轨: ${src} -> ${dst}`, 'info');
      await runCommand(
        () =>
          ffmpeg(src)
            .audioCodec('aac')
            .audioBitrate('192k')
            .outputOptions('-y'),
        dst,
      );
    }

    // ── 主命令（硬件编码失败自动回退 libx264 一次） ─────────────────────────
    try {
      await runPlan(plan, prepared?.ffmpegPath);
    } catch (err) {
      const error = err as Error;
      if (error.message === MERGE_CANCELLED) throw error;
      if (prepared && prepared.encoder !== 'libx264') {
        cleanupPartialOutput(outputPath);
        logMessage(
          `硬件编码(${prepared.encoder})失败，自动切换 CPU 编码重试(打包 ffmpeg + libx264): ${error.message}`,
          'warning',
        );
        emit({
          percent: 0,
          timeMark: '00:00:00',
          targetSize: 0,
          status: 'processing',
          hwFallback: true,
        });
        const cpuEncoding = buildCpuEncoding(
          prepared.videoQuality,
          prepared.videoHeight,
        );
        const fallbackPlan = buildComposePlan(
          {
            videoPath,
            outputPath,
            subtitle: {
              ...(prepared.plan as Extract<
                ComposePlanSubtitle,
                { mode: 'hard' }
              >),
              encoderArgs: cpuEncoding.args,
              needsNv12: cpuEncoding.needsNv12,
            },
            audio,
            hasOriginalAudio,
            audioCodecs: mediaInfo.audioCodecs,
          },
          planOptions,
        );
        // 回退必须连二进制一起切回打包 ffmpeg：Linux 的硬件尝试用的是
        // 系统 ffmpeg，只换编码参数可能继续踩系统版的兼容问题（#611）。
        await runPlan(fallbackPlan, ffmpegPath);
      } else {
        throw error;
      }
    }

    if (cancelled) throw new Error(MERGE_CANCELLED);
    await ctx.beforePublish?.();
    const published = await output.publish(publication.signal);
    logMessage(`合成作业完成: ${published}`, 'info');
    emit({ percent: 100, timeMark: '', targetSize: 0, status: 'completed' });
    return published;
  } catch (err) {
    const error = err as Error;
    if (cancelled || error.message === MERGE_CANCELLED) {
      emit({ percent: 0, timeMark: '', targetSize: 0, status: 'idle' });
      throw new Error(MERGE_CANCELLED);
    }
    logMessage(`合成作业失败: ${error.message}`, 'error');
    emit({
      percent: 0,
      timeMark: '',
      targetSize: 0,
      status: 'error',
      errorMessage: error.message,
    });
    throw error;
  } finally {
    try {
      output?.cleanup();
    } catch (error) {
      logMessage(`清理合成临时目录失败: ${error}`, 'warning');
    }
    for (const file of tempFiles) {
      if (file.endsWith('.m4a')) {
        try {
          if (fs.existsSync(file)) fs.unlinkSync(file);
        } catch {
          /* ignore */
        }
      } else {
        cleanupTempSubtitle(file);
      }
    }
  }
}

/**
 * 解析硬烧字幕：探测分辨率/时长 → 生成共享 ASS → 解析编码参数。
 * 从 mergeSubtitleToVideo 的 hardcode 前置段迁移，行为不变。
 */
async function prepareHardSubtitle(
  config: ComposeConfig,
  tempFiles: string[],
  onDuration: (sec: number) => void,
): Promise<PreparedHardSubtitle> {
  const { videoPath, subtitle } = config;
  if (subtitle.mode !== 'hard') {
    throw new Error('prepareHardSubtitle: subtitle.mode must be hard');
  }
  const {
    subtitlePath,
    style,
    videoQuality = 'original',
    encoderMode = 'cpu',
  } = subtitle;

  // 分辨率/时长探测（ffprobe → 打包 ffmpeg 兜底）
  let videoHeight = 0;
  let totalDurationSec = 0;
  try {
    const videoInfo = await getVideoInfo(videoPath);
    if (videoInfo.width > 0 && videoInfo.height > 0) {
      videoHeight = videoInfo.height;
    }
    totalDurationSec = videoInfo.duration || 0;
  } catch (err) {
    logMessage(
      `获取视频分辨率失败，跳过 original_size 设置: ${err}`,
      'warning',
    );
  }
  if (videoHeight <= 0) {
    const probed = await probeResolutionViaFfmpeg(videoPath);
    if (probed) {
      videoHeight = probed.height;
      if (totalDurationSec <= 0 && probed.durationSec > 0) {
        totalDurationSec = probed.durationSec;
      }
      logMessage(
        `ffmpeg 探测到分辨率: ${probed.width}x${probed.height}`,
        'info',
      );
    }
  }
  if (totalDurationSec > 0) onDuration(totalDurationSec);

  // Preview and export consume the same ASS, including native ASS/SSA input.
  const subtitleContent = fs.readFileSync(subtitlePath, 'utf-8');
  await prepareSubtitleFonts();
  const { assContent, effectiveStyle, translateY } = buildAssForSubtitle(
    subtitleContent,
    subtitlePath,
    style,
  );
  let tmpAssPath: string;
  try {
    tmpAssPath = writeTempAssFile(assContent);
  } catch (writeErr) {
    throw new Error(`写入临时 ASS 文件失败: ${writeErr}`);
  }
  tempFiles.push(tmpAssPath);
  logMessage(`ASS Style: ${buildAssStyleLine(effectiveStyle)}`, 'info');
  const filter = translatedAssFilter(
    `ass='${escapeSubtitlePath(tmpAssPath)}'`,
    translateY,
  );
  logMessage(`subtitle filter: ${filter}`, 'info');

  const encoding = await resolveVideoEncoding({
    encoderMode,
    videoQuality,
    videoHeight,
    videoPath,
    durationSec: totalDurationSec,
  });

  return {
    plan: {
      mode: 'hard',
      filter,
      encoderArgs: encoding.args,
      needsNv12: encoding.needsNv12,
    },
    encoder: encoding.encoder,
    ffmpegPath: encoding.ffmpegPath,
    tempFiles,
    videoHeight,
    videoQuality,
  };
}
