import {
  formatAssTime,
  formatVttTime,
  parseTimeToMs,
  type SubtitleCue,
} from '../subtitleFormats';

type CueTiming = Pick<SubtitleCue, 'startMs' | 'endMs'>;
type ShiftTiming = (timing: CueTiming) => CueTiming | undefined;

const TIME = String.raw`(?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d+)?`;
const VTT_TIMING_LINE = new RegExp(
  `^([ \\t]*)(${TIME})([ \\t]*-->[ \\t]*)(${TIME})(?=[ \\t]|$)(.*)$`,
);
const VTT_INLINE_TIMESTAMP = /^<((?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3})>$/;
const ASS_TIME_FIELD = new RegExp(`^([ \\t]*)(${TIME})([ \\t]*)$`);

function formatVttTimeLike(time: number, original: string) {
  const formatted = formatVttTime(time);
  return original.split(':').length === 2 && formatted.startsWith('00:')
    ? formatted.slice(3)
    : formatted;
}

function retimeVtt(
  text: string,
  shift: ShiftTiming,
  mapTimestamp?: (ms: number) => number,
) {
  // Keep the original newline tokens, so everything except cue times survives.
  const lines = text.split(/(\r\n|\n|\r)/);
  let cuesCount = 0;

  for (let i = 0; i < lines.length; ) {
    const start = i;
    while (i < lines.length && lines[i] !== '') i += 2;
    const end = i;
    i += 2;
    if (start === end) continue;

    if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:[ \t]|$)/.test(lines[start].trim())) {
      continue;
    }

    // A cue can start with an identifier, but its text can also contain
    // timestamp-looking strings, so never scan beyond the first two lines.
    let timingIndex = start;
    let match = VTT_TIMING_LINE.exec(lines[start]);
    if (!match && start + 2 < end) {
      timingIndex = start + 2;
      match = VTT_TIMING_LINE.exec(lines[timingIndex]);
    }
    if (!match) continue;

    const [, leading, startTime, arrow, endTime, settings] = match;
    const startMs = parseTimeToMs(startTime);
    const endMs = parseTimeToMs(endTime);
    const next = shift({ startMs, endMs });
    if (!next) {
      for (let line = start; line < end; line++) lines[line] = '';
      continue;
    }

    lines[timingIndex] =
      leading +
      (next.startMs === startMs
        ? startTime
        : formatVttTimeLike(next.startMs, startTime)) +
      arrow +
      (next.endMs === endMs
        ? endTime
        : formatVttTimeLike(next.endMs, endTime)) +
      settings;

    if (mapTimestamp) {
      // Inline timestamps are absolute media times, in strictly increasing order
      // and strictly inside the serialized cue bounds.
      let previous = Math.round(next.startMs);
      const cueEnd = Math.round(next.endMs);
      for (let line = timingIndex + 2; line < end; line += 2) {
        const payload = lines[line].replace(/<[^>]*>/g, (tag) => {
          const match = VTT_INLINE_TIMESTAMP.exec(tag);
          if (!match) return tag;
          const original = parseTimeToMs(match[1]);
          const mapped = Math.round(mapTimestamp(original));
          if (!(mapped > previous && mapped < cueEnd)) return '';
          previous = mapped;
          return mapped === original
            ? tag
            : `<${formatVttTimeLike(mapped, match[1])}>`;
        });
        if (payload === '') {
          // A blank line would end the cue early, so remove a marker-only line.
          lines[line] = '';
          if (line + 1 < lines.length) lines[line + 1] = '';
        } else {
          // Removing timestamp tags can join '-' and '>' into a forbidden cue arrow.
          // Escape it only in rewritten payloads, never in timing or metadata lines.
          lines[line] =
            payload === lines[line]
              ? payload
              : payload.replace(/-->/g, '--&gt;');
        }
      }
    }
    cuesCount++;
  }

  return { text: lines.join(''), cuesCount };
}

function retimeAss(text: string, shift: ShiftTiming) {
  const lines = text.split(/(\r\n|\n|\r)/);
  let inEvents = false;
  let fields: string[] = [];
  let cuesCount = 0;

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    if (/^\s*\[.*\]\s*$/.test(line)) {
      inEvents = /^\s*\[events\]\s*$/i.test(line);
      fields = [];
      continue;
    }
    if (!inEvents) continue;

    const format = /^\s*Format\s*:(.*)$/i.exec(line);
    if (format) {
      fields = format[1].split(',').map((field) => field.trim().toLowerCase());
      continue;
    }

    const dialogue = /^(\s*Dialogue\s*:)(.*)$/i.exec(line);
    const start = fields.indexOf('start');
    const end = fields.indexOf('end');
    const textIndex = fields.indexOf('text');
    if (!dialogue || start < 0 || end < 0 || textIndex !== fields.length - 1) {
      continue;
    }

    // The final Text field may contain commas. Splitting and joining keeps its
    // bytes intact, and the preceding columns retain their original indexes.
    const values = dialogue[2].split(',');
    if (values.length < fields.length) continue;
    const startTime = ASS_TIME_FIELD.exec(values[start]);
    const endTime = ASS_TIME_FIELD.exec(values[end]);
    if (!startTime || !endTime) continue;

    const startMs = parseTimeToMs(startTime[2]);
    const endMs = parseTimeToMs(endTime[2]);
    const next = shift({ startMs, endMs });
    if (!next) {
      lines[i] = '';
      if (i + 1 < lines.length) lines[i + 1] = '';
      continue;
    }

    if (next.startMs !== startMs)
      values[start] = startTime[1] + formatAssTime(next.startMs) + startTime[3];
    if (next.endMs !== endMs)
      values[end] = endTime[1] + formatAssTime(next.endMs) + endTime[3];
    lines[i] = dialogue[1] + values.join(',');
    cuesCount++;
  }

  return { text: lines.join(''), cuesCount };
}

/** Edit cue times without converting format-specific markup to plain text. */
export function retimeFormattedSubtitle(
  text: string,
  format: 'vtt' | 'ass',
  shift: ShiftTiming,
  mapTimestamp?: (ms: number) => number,
) {
  return format === 'vtt'
    ? retimeVtt(text, shift, mapTimestamp)
    : retimeAss(text, shift);
}
