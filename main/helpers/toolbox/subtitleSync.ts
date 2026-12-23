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

function createRetimer(config: SubtitleSyncConfig, format?: SubtitleFormat) {
  const {
    mode,
    offsetMs = 0,
    scaleRatio = 1,
    p1SourceMs = 0,
    p1TargetMs = 0,
    p2SourceMs = 1,
    p2TargetMs = 1,
  } = config;
  let mapTimestamp = (ms: number) => ms;
  if (mode === 'offset') {
    if (!Number.isFinite(offsetMs)) throw new Error('Offset must be finite');
    mapTimestamp = (ms) => ms + offsetMs;
  } else if (mode === 'scale') {
    if (!Number.isFinite(scaleRatio) || scaleRatio <= 0)
      throw new Error('Scale ratio must be positive and finite');
    const fraction =
      config.scaleFraction ||
      FRAMERATE_RATIO_PRESETS.find((preset) => preset.ratio === scaleRatio)
        ?.fraction;
    mapTimestamp = (ms) =>
      fraction ? scaleTimestampMs(ms, fraction) : Math.round(ms * scaleRatio);
  } else if (mode === 'two-point') {
    if (
      ![p1SourceMs, p1TargetMs, p2SourceMs, p2TargetMs].every(
        Number.isFinite,
      ) ||
      p2SourceMs <= p1SourceMs ||
      p2TargetMs <= p1TargetMs
    )
      throw new Error('Anchor timestamps must be finite and increasing');
    const factor = (p2TargetMs - p1TargetMs) / (p2SourceMs - p1SourceMs);
    mapTimestamp = (ms) => Math.round(p1TargetMs + (ms - p1SourceMs) * factor);
  }

  const shiftCue = ({
    startMs,
    endMs,
  }: Pick<SubtitleCue, 'startMs' | 'endMs'>) => {
    const newStart = Math.max(0, mapTimestamp(startMs));
    const shiftedEnd = mapTimestamp(endMs);
    if (mode === 'offset' && offsetMs < 0) {
      // A cue wholly before the new timeline has no visible part.
      if (shiftedEnd <= 0) return undefined;
      if (shiftedEnd > newStart) {
        return {
          startMs: newStart,
          // ASS stores centiseconds; don't serialize a visible cue at zero duration.
          endMs:
            format === 'ass'
              ? Math.max(shiftedEnd, (Math.floor(newStart / 10) + 1) * 10)
              : shiftedEnd,
        };
      }
    }
    return {
      startMs: newStart,
      endMs: Math.max(newStart + 10, shiftedEnd),
    };
  };

  return { mapTimestamp, shiftCue };
}

export function syncCues(
  cues: SubtitleCue[],
  config: SubtitleSyncConfig,
  format?: SubtitleFormat,
): SubtitleCue[] {
  const { shiftCue } = createRetimer(config, format);
  return cues.flatMap((cue) => {
    const next = shiftCue(cue);
    return next ? [{ ...cue, ...next }] : [];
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
      let retimer: ReturnType<typeof createRetimer> | undefined;
      const getRetimer = () => (retimer ??= createRetimer(config, format));
      const retimed = retimeFormattedSubtitle(
        text,
        format,
        (timing) => {
          inputCuesCount++;
          if (unchangedOffset) return timing;
          return getRetimer().shiftCue(timing);
        },
        unchangedOffset ? undefined : (ms) => getRetimer().mapTimestamp(ms),
      );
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
