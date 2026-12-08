/**
 * 系统 FFmpeg 查找与能力输出解析（Linux 硬字幕硬件编码用，见 #611）。
 *
 * 打包的 ffmpeg-static 在 Linux 上是纯静态构建，没有 NVENC/VAAPI/QSV
 * 硬件编码器；绝大多数 Linux 发行版自带的系统 ffmpeg 却已编入 NVENC。
 * 本模块只负责「在 PATH 里找到可执行的 ffmpeg」与解析 `-encoders` /
 * `-filters` 输出，不执行任何命令，便于单测。真正的可用性仍由
 * hwEncoderDetector 的黑帧试编码裁决。
 */

import * as fs from 'fs';
import * as path from 'path';

/** 默认可执行判断：文件存在、是普通文件且当前进程可执行 */
function defaultIsExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 在 PATH 中查找系统 ffmpeg。仅 Linux 需要（其它平台用打包二进制的
 * 硬件编码器即可）；找不到返回 null，调用方回退打包 ffmpeg + CPU。
 */
export function findSystemFfmpeg(options?: {
  platform?: NodeJS.Platform;
  pathEnv?: string;
  isExecutableFile?: (candidate: string) => boolean;
}): string | null {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'linux') return null;
  const pathEnv = options?.pathEnv ?? process.env.PATH ?? '';
  const isExecutableFile = options?.isExecutableFile ?? defaultIsExecutableFile;
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'ffmpeg');
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** `-encoders` 输出是否包含指定编码器（如 h264_nvenc） */
export function ffmpegOutputHasEncoder(
  encodersOutput: string,
  encoderId: string,
): boolean {
  // 行形如「 V....D h264_nvenc    NVIDIA NVENC ...」：第二列为编码器名。
  // 精确匹配第二列，避免 hevc_nvenc / 描述文本里的子串误判。
  return encodersOutput.split('\n').some((line) => {
    const parts = line.trim().split(/\s+/);
    return parts.length >= 2 && parts[1] === encoderId;
  });
}

/** `-filters` 输出是否包含 libass 的 ass 滤镜（硬烧字幕链的必需能力） */
export function ffmpegOutputHasAssFilter(filtersOutput: string): boolean {
  // 行形如「 ... ass    V->V    Render ASS subtitles ...」：第二列为滤镜名。
  return filtersOutput.split('\n').some((line) => {
    const parts = line.trim().split(/\s+/);
    return parts.length >= 2 && parts[1] === 'ass';
  });
}
