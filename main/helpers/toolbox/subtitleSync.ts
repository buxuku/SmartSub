/**
 * 字幕时间轴校准与漂移修复服务
 *
 * 支持三类常用校准算法：
 * 1. 整体平移（加减 offsetMs）；
 * 2. 帧率比例伸缩（乘 scaleRatio，如 24/25 或 25/24 消除线性漂移）；
 * 3. 首尾双锚点重采样（根据首句和尾句的实际时刻线性内插修正）。
 */

import fs from 'fs';
import { reserveToolboxOutput, writeToolboxOutput } from './outputPath';
import { retimeFormattedSubtitle } from './subtitleSyncFormats';
import path from 'path';
import {
  FRAMERATE_RATIO_PRESETS,
  scaleTimestampMs,
} from '../../../types/framerates';
import { decodeBufferToString, encodeStringToBuffer } from './encodingDetector';
import {
  detectSubtitleFormatFromContent,
  parseSubtitleCues,
  serializeSubtitleCues,
  type SubtitleCue,
  type SubtitleFormat,
} from '../subtitleFormats';
import type {
  SubtitleSyncConfig,
  SubtitleSyncResult,
} from '../../../types/toolbox';

export function syncCues(
  cues: SubtitleCue[],
  config: SubtitleSyncConfig,
  format?: SubtitleFormat,
): SubtitleCue[] {
  const {
    mode,
    offsetMs = 0,
    scaleRatio = 1,
    p1SourceMs = 0,
    p1TargetMs = 0,
    p2SourceMs = 1,
    p2TargetMs = 1,
  } = config;
  if (mode === 'scale' && (!Number.isFinite(scaleRatio) || scaleRatio <= 0))
    throw new Error('Scale ratio must be positive and finite');
  const fraction =
    config.scaleFraction ||
    FRAMERATE_RATIO_PRESETS.find((preset) => preset.ratio === scaleRatio)
      ?.fraction;
  const scale = (ms: number) =>
    fraction ? scaleTimestampMs(ms, fraction) : Math.round(ms * scaleRatio);
  if (mode === 'offset' && !Number.isFinite(offsetMs))
    throw new Error('Offset must be finite');
  if (
    mode === 'two-point' &&
    (![p1SourceMs, p1TargetMs, p2SourceMs, p2TargetMs].every(Number.isFinite) ||
      p2SourceMs <= p1SourceMs ||
      p2TargetMs <= p1TargetMs)
  )
    throw new Error('Anchor timestamps must be finite and increasing');

  return cues.flatMap((cue) => {
    let newStart = cue.startMs;
    let newEnd = cue.endMs;

    if (mode === 'offset') {
      newStart = Math.max(0, cue.startMs + offsetMs);
      const shiftedEnd = cue.endMs + offsetMs;
      // A cue wholly before the new timeline has no visible part.
      if (offsetMs < 0 && shiftedEnd <= 0) return [];
      newEnd =
        offsetMs < 0 && shiftedEnd > newStart
          ? format === 'ass'
            ? // ASS stores centiseconds; don't serialize a visible cue at zero duration.
              Math.max(shiftedEnd, (Math.floor(newStart / 10) + 1) * 10)
            : shiftedEnd
          : Math.max(newStart + 10, shiftedEnd);
    } else if (mode === 'scale') {
      newStart = Math.max(0, scale(cue.startMs));
      newEnd = Math.max(newStart + 10, scale(cue.endMs));
    } else if (mode === 'two-point') {
      const srcRange = p2SourceMs - p1SourceMs;
      const tgtRange = p2TargetMs - p1TargetMs;
      if (srcRange !== 0) {
        const factor = tgtRange / srcRange;
        newStart = Math.max(
          0,
          Math.round(p1TargetMs + (cue.startMs - p1SourceMs) * factor),
        );
        newEnd = Math.max(
          newStart + 10,
          Math.round(p1TargetMs + (cue.endMs - p1SourceMs) * factor),
        );
      }
    }

    return {
      ...cue,
      startMs: newStart,
      endMs: newEnd,
    };
  });
}

export async function executeSubtitleSync(
  config: SubtitleSyncConfig,
): Promise<SubtitleSyncResult> {
  try {
    const { filePath, outputPath } = config;
    if (!fs.existsSync(filePath)) {
      return {
        success: false,
        outputPath: '',
        cuesCount: 0,
        error: `File not found: ${filePath}`,
      };
    }

    const buffer = await fs.promises.readFile(filePath);
    const { text, detectedEncoding } = decodeBufferToString(buffer, undefined, {
      preserveLineEndings: true,
    });
    const format = detectSubtitleFormatFromContent(filePath, text);
    let outputContent: string;
    let cuesCount: number;
    let inputCuesCount = 0;
    if (format === 'vtt' || format === 'ass') {
      const unchangedOffset =
        config.mode === 'offset' && (config.offsetMs ?? 0) === 0;
      const retimed = retimeFormattedSubtitle(text, format, (timing) => {
        inputCuesCount++;
        return unchangedOffset
          ? timing
          : syncCues([{ ...timing, text: '' }], config, format)[0];
      });
      outputContent = retimed.text;
      cuesCount = retimed.cuesCount;
    } else {
      const cues = parseSubtitleCues(text, format);
      inputCuesCount = cues.length;
      const updatedCues = inputCuesCount ? syncCues(cues, config, format) : [];
      outputContent = serializeSubtitleCues(updatedCues, format);
      cuesCount = updatedCues.length;
    }

    if (cuesCount === 0) {
      return {
        success: false,
        outputPath: '',
        cuesCount: 0,
        error: inputCuesCount
          ? 'All subtitle cues end before or at zero after the offset'
          : 'No valid subtitle cues found',
      };
    }

    const dir = outputPath ? path.dirname(outputPath) : path.dirname(filePath);
    const ext = path.extname(filePath);
    const baseName = path.basename(filePath, ext);

    const targetOutput = reserveToolboxOutput(
      outputPath || path.join(dir, `${baseName}_synced${ext}`),
    );

    const outBuf = encodeStringToBuffer(
      outputContent,
      detectedEncoding.toLowerCase().includes('bom') ? 'utf-8-bom' : 'utf-8',
      { preserveLineEndings: format === 'vtt' || format === 'ass' },
    );

    await writeToolboxOutput(targetOutput, outBuf);

    return {
      success: true,
      outputPath: targetOutput,
      cuesCount,
    };
  } catch (err: any) {
    return {
      success: false,
      outputPath: '',
      cuesCount: 0,
      error: err.message || String(err),
    };
  }
}
