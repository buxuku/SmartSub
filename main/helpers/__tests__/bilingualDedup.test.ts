import {
  isBilingualDuplicate,
  layoutSubtitleColumns,
  renderBilingualCueText,
} from '../subtitleLayout';

describe('bilingual subtitle deduplication', () => {
  describe('isBilingualDuplicate', () => {
    test('detects identical Chinese lines as duplicates', () => {
      expect(
        isBilingualDuplicate(
          '其实我们这站本来目标就是稳进前十。',
          '其实我们这站本来目标就是稳进前十。',
        ),
      ).toBe(true);
    });

    test('ignores whitespace, line breaks, NFKC width, and sentence punctuation', () => {
      expect(
        isBilingualDuplicate(
          '其实我们这站，\n本来目标就是“稳进前十”！',
          '其实我们这站 本来目标就是稳进前十',
        ),
      ).toBe(true);
    });

    test('detects identical short acronyms and case-insensitive words', () => {
      expect(isBilingualDuplicate('F1', 'F1')).toBe(true);
      expect(isBilingualDuplicate('OK!', 'ok')).toBe(true);
    });

    test('matches pure punctuation fallback when identical', () => {
      expect(isBilingualDuplicate('...', '...')).toBe(true);
    });

    test('returns false for real translations and distinct numbers/symbols', () => {
      expect(
        isBilingualDuplicate('Good job!', '干得好！'),
      ).toBe(false);
      expect(isBilingualDuplicate('-5', '5')).toBe(false);
      expect(isBilingualDuplicate('$100', '100')).toBe(false);
    });

    test('returns false when source or target is empty', () => {
      expect(isBilingualDuplicate('', '中文')).toBe(false);
      expect(isBilingualDuplicate('中文', '   ')).toBe(false);
    });
  });

  describe('renderBilingualCueText', () => {
    test('collapses duplicate Chinese lines to a single line in both bilingual orders', () => {
      expect(
        renderBilingualCueText(
          '今天正赛节奏很稳。',
          '今天正赛节奏很稳',
          'sourceAndTranslate',
        ),
      ).toBe('今天正赛节奏很稳');
      expect(
        renderBilingualCueText(
          '今天正赛节奏很稳。',
          '今天正赛节奏很稳',
          'translateAndSource',
        ),
      ).toBe('今天正赛节奏很稳');
    });

    test('keeps two lines in requested order when source and target differ', () => {
      expect(
        renderBilingualCueText('Hold on', '等一下', 'sourceAndTranslate'),
      ).toBe('Hold on\n等一下');
      expect(
        renderBilingualCueText('Hold on', '等一下', 'translateAndSource'),
      ).toBe('等一下\nHold on');
    });

    test('returns expected line for onlyTranslate and source modes', () => {
      expect(
        renderBilingualCueText('今天很稳。', '今天很稳', 'onlyTranslate'),
      ).toBe('今天很稳');
      expect(
        renderBilingualCueText('今天很稳。', '今天很稳', 'source'),
      ).toBe('今天很稳。');
    });
  });

  describe('layoutSubtitleColumns', () => {
    test('deduplicates identical bilingual cues in two-line layout', () => {
      const result = layoutSubtitleColumns(
        '今天正赛节奏很稳。',
        '今天正赛节奏很稳',
        'sourceAndTranslate',
        { subtitleLayout: 'two-line', subtitleLineWidth: 42 },
        '[车手] ',
      );
      expect(result).toBe('[车手] 今天正赛节奏很稳');
    });

    test('keeps both lines when source and target are distinct', () => {
      expect(
        layoutSubtitleColumns(
          'Hold on',
          '等一下',
          'translateAndSource',
          { subtitleLayout: 'two-line', subtitleLineWidth: 42 },
        ),
      ).toBe('等一下\nHold on');
    });
  });
});
