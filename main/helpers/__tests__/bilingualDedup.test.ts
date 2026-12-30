import {
  isBilingualDuplicate,
  layoutSubtitleColumns,
  renderBilingualCueText,
} from '../subtitleLayout';
import { renderTranslationDelivery } from '../taskRuns/deliveryText';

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
      expect(isBilingualDuplicate('你好！', '你好')).toBe(true);
      expect(isBilingualDuplicate('Version 3.13.', 'Version 3.13')).toBe(true);
    });

    test('detects identical short acronyms, case-insensitive words, and equivalent time colons', () => {
      expect(isBilingualDuplicate('F1', 'F1')).toBe(true);
      expect(isBilingualDuplicate('OK!', 'ok')).toBe(true);
      expect(isBilingualDuplicate('10:30', '10：30')).toBe(true);
    });

    test('matches pure punctuation fallback when identical', () => {
      expect(isBilingualDuplicate('...', '...')).toBe(true);
    });

    test('preserves meaningful numeric punctuation, decimals, times, and ranges', () => {
      expect(isBilingualDuplicate('1.5 kg', '15 kg')).toBe(false);
      expect(isBilingualDuplicate('.5 kg', '5 kg')).toBe(false);
      expect(isBilingualDuplicate('1.5', '1.50')).toBe(false);
      expect(isBilingualDuplicate('10:30', '1030')).toBe(false);
      expect(isBilingualDuplicate('1,000', '1000')).toBe(false);
      expect(isBilingualDuplicate('1, 2', '1,000')).toBe(false);
      expect(isBilingualDuplicate('1-3', '13')).toBe(false);
      expect(isBilingualDuplicate('1–3', '13')).toBe(false);
      expect(isBilingualDuplicate('1~3', '13')).toBe(false);
      expect(isBilingualDuplicate('-5', '5')).toBe(false);
      expect(isBilingualDuplicate('$100', '100')).toBe(false);
      expect(isBilingualDuplicate('Good job!', '干得好！')).toBe(false);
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
      expect(renderBilingualCueText('今天很稳。', '今天很稳', 'source')).toBe(
        '今天很稳。',
      );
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
        layoutSubtitleColumns('Hold on', '等一下', 'translateAndSource', {
          subtitleLayout: 'two-line',
          subtitleLineWidth: 42,
        }),
      ).toBe('等一下\nHold on');
    });
  });

  describe('renderTranslationDelivery', () => {
    const makeSrt = (line: string) =>
      `1\n00:00:01,000 --> 00:00:03,000\n${line}\n\n`;

    test('collapses duplicate bilingual lines in both orders and preserves speaker prefix', () => {
      for (const translateContent of [
        'sourceAndTranslate',
        'translateAndSource',
      ] as const) {
        const { content } = renderTranslationDelivery(
          makeSrt('你好'),
          makeSrt('你好'),
          { translateContent },
        );
        expect(content.trim()).toBe('1\n00:00:01,000 --> 00:00:03,000\n你好');

        const withSpeaker = renderTranslationDelivery(
          makeSrt('[Speaker 1] 你好！'),
          makeSrt('[Speaker 1] 你好'),
          { translateContent },
        );
        expect(withSpeaker.content.trim()).toBe(
          '1\n00:00:01,000 --> 00:00:03,000\n[Speaker 1] 你好',
        );
      }
    });

    test('keeps both lines when numeric values differ (1.5 kg vs 15 kg)', () => {
      const { content } = renderTranslationDelivery(
        makeSrt('1.5 kg'),
        makeSrt('15 kg'),
        { translateContent: 'sourceAndTranslate' },
      );
      expect(content.trim()).toBe(
        '1\n00:00:01,000 --> 00:00:03,000\n1.5 kg\n15 kg',
      );
    });
  });
});
