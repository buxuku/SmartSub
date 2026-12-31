import { visualWidth } from './subtitleSegmentation';

export interface SubtitleLayoutOptions {
  subtitleLayout?: 'original' | 'two-line';
  subtitleLineWidth?: number;
}

const cjk =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const lineJoiner = (left: string, right: string) =>
  cjk.test(left) || cjk.test(right) ? '' : ' ';

const collapse = (text: string) =>
  text
    .replace(/([^\s])[^\S\n]*\n\s*(?=\S)/gu, (match, left, offset) => {
      const right = String.fromCodePoint(
        text.codePointAt(offset + match.length)!,
      );
      return left + lineJoiner(left, right);
    })
    .replace(/\s+/g, ' ')
    .trim();

/** Presentation-only wrapping: never changes cue timing, count or visible words. */
export function layoutSubtitleText(
  text: string,
  options?: SubtitleLayoutOptions,
): string {
  if (options?.subtitleLayout !== 'two-line') return text;
  const flat = collapse(text);
  const requestedWidth = options.subtitleLineWidth;
  const width =
    typeof requestedWidth === 'number' && Number.isFinite(requestedWidth)
      ? Math.max(16, Math.min(80, requestedWidth))
      : 42;
  if (visualWidth(flat) <= width) return flat;
  const segmenter = new (Intl as any).Segmenter(undefined, {
    granularity: 'word',
  });
  const widths = new Uint32Array(flat.length + 1);
  let cursor = 0;
  for (const char of flat) {
    widths[cursor + char.length] = widths[cursor] + visualWidth(char);
    cursor += char.length;
  }
  const prefixLength = flat.match(/^\[[^\]\r\n]+\]\s*/u)?.[0].length || 0;
  let best: { index: number; score: number } | undefined;
  for (const { index } of segmenter.segment(flat)) {
    const leftEnd = flat[index - 1] === ' ' ? index - 1 : index;
    const rightStart = flat[index] === ' ' ? index + 1 : index;
    const leftLast =
      Array.from(flat.slice(Math.max(0, leftEnd - 2), leftEnd)).pop() || '';
    const rightFirst = String.fromCodePoint(flat.codePointAt(rightStart) || 0);
    if (
      leftEnd <= prefixLength ||
      rightStart >= flat.length ||
      /^[,.;:!?，。；：！？、）】》”’]/u.test(rightFirst) ||
      /[（【《“‘]$/u.test(leftLast) ||
      // Only choose boundaries that can be collapsed losslessly on an export retry.
      lineJoiner(leftLast, rightFirst) !== flat.slice(leftEnd, rightStart)
    )
      continue;
    const leftWidth = widths[leftEnd];
    const rightWidth = widths[flat.length] - widths[rightStart];
    const overflow =
      Math.max(0, leftWidth - width) + Math.max(0, rightWidth - width);
    const score =
      overflow * 10 +
      Math.abs(leftWidth - rightWidth) -
      (/[,.!?;:，。！？；：]$/u.test(leftLast) ? 4 : 0);
    if (!best || score < best.score) best = { index, score };
  }
  // An indivisible long word remains intact; do not invent timing or truncate it.
  return best
    ? `${flat.slice(0, best.index).trimEnd()}\n${flat.slice(best.index).trimStart()}`
    : flat;
}

// Avoid compatibility folding: e.g. NFKC turns 10⁶ into 106. Full-width
// ASCII has a direct equivalent, unlike other compatibility characters.
function normalizeForBilingualDedup(text: string): string {
  const value = text
    .normalize('NFC')
    .trim()
    .replace(/[！-～]/gu, (char) =>
      String.fromCharCode(char.charCodeAt(0) - 0xfee0),
    );
  if (/\p{N}/u.test(value)) {
    // Units are case sensitive. Keep separators, signs, grouping and exponents.
    return value.replace(/\s+/gu, ' ').replace(/(?<=\p{N})[.。]$/u, '');
  }
  const normalized = value
    // Preserve word boundaries (including Korean) and internal punctuation.
    .replace(/(?<=\p{Script=Han})[,，]\s*\n(?=\p{Script=Han})/gu, ' ')
    .replace(/(?<=\p{Script=Han})\s*\n\s*(?=\p{Script=Han})/gu, '')
    .replace(/“([\p{Script=Han}]+)”/gu, '$1')
    .replace(/\s+/gu, ' ')
    .replace(/[。.!?]+$/u, '')
    .trimEnd();
  return (normalized || value).toLowerCase();
}

export function isBilingualDuplicate(source: string, target: string): boolean {
  if (!(source || '').trim() || !(target || '').trim()) return false;
  return (
    normalizeForBilingualDedup(source) === normalizeForBilingualDedup(target)
  );
}

export function renderBilingualCueText(
  sourceContent: string,
  targetContent: string,
  contentType: string,
): string {
  // Empty lines inside SRT/VTT text would terminate the cue on re-import.
  const clean = (text: string) =>
    text
      .split(/\r\n?|\n/)
      .filter((line) => line.trim())
      .join('\n');
  sourceContent = clean(sourceContent);
  targetContent = clean(targetContent);
  if (contentType === 'source') return sourceContent;
  if (
    contentType === 'sourceAndTranslate' ||
    contentType === 'translateAndSource'
  ) {
    if (isBilingualDuplicate(sourceContent, targetContent)) {
      return targetContent;
    }
    if (!sourceContent.trim()) return targetContent;
    if (!targetContent.trim()) return sourceContent;
    return contentType === 'sourceAndTranslate'
      ? `${sourceContent}\n${targetContent}`
      : `${targetContent}\n${sourceContent}`;
  }
  return targetContent;
}

export function layoutSubtitleColumns(
  source: string,
  target: string,
  contentType: string,
  options?: SubtitleLayoutOptions,
  speakerPrefix = '',
): string {
  if (
    contentType === 'sourceAndTranslate' ||
    contentType === 'translateAndSource'
  ) {
    if (isBilingualDuplicate(source, target)) {
      return layoutSubtitleText(speakerPrefix + target, options);
    }
    const columns =
      contentType === 'sourceAndTranslate'
        ? [source, target]
        : [target, source];
    return speakerPrefix + columns.map(collapse).filter(Boolean).join('\n');
  }
  return layoutSubtitleText(
    speakerPrefix + (contentType === 'source' ? source : target),
    options,
  );
}
