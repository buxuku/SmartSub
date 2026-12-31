/** @jest-environment node */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSubtitleCues, serializeSubtitleCues } from '../subtitleFormats';
import { writeSubtitleDeliverables } from '../subtitleDeliverables';
import { LEGACY_PROOFREAD_DIR } from '../proofreadDataStorage';
import { splitBilingualSubtitles } from '../toolbox/bilingualSubtitles';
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

const distinct = [
  ['10 mW', '10 MW'],
  ['10⁶', '106'],
  ['١.٥ kg', '١٥ kg'],
  ['१.५ kg', '१५ kg'],
  ['3·5', '35'],
  ['1、2', '12'],
  ['1, 2', '12'],
  ['10, 20%', '1020%'],
  ['1…3', '1.3'],
  ['1\n2', '12'],
  ['($100)', '$100'],
  ['(10%)', '10%'],
  ['now here', 'nowhere'],
  ['now\nhere', 'nowhere'],
  ['we’re', 'were'],
  ['不，要等。', '不要等。'],
  ['[音乐]', '音乐'],
  ['아버지가 방에 들어가신다', '아버지 가방에 들어가신다'],
];
const equivalent = [
  ['５％', '5%'],
  ['10:30', '10：30'],
  ['Hello\nworld', 'Hello world'],
  ['你\n好', '你好'],
];
const long = 'A long line that should be wrapped in two parts for readability.';
const makeSrt = (texts: string[]) =>
  serializeSubtitleCues(
    texts.map((text, i) => ({
      startMs: i * 2000,
      endMs: i * 2000 + 1000,
      text,
    })),
    'srt',
  );
const reread = (file: string) =>
  parseSubtitleCues(
    fs.readFileSync(file, 'utf8'),
    file.endsWith('.vtt') ? 'vtt' : 'srt',
    { strict: true },
  ).map((cue) => cue.text);

describe.each(['sourceAndTranslate', 'translateAndSource'])(
  '%s delivery',
  (order) => {
    test.each(['original', 'two-line'] as const)(
      '%s preserves both columns of distinct cues on disk',
      async (subtitleLayout) => {
        const pairs = [...distinct, ...equivalent];
        const { content, bilingual } = renderTranslationDelivery(
          makeSrt(pairs.map((p) => p[0])),
          makeSrt(pairs.map((p) => p[1])),
          { translateContent: order },
        );
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bilingual-'));
        try {
          const srtPath = path.join(dir, 'out.srt');
          fs.writeFileSync(srtPath, content);
          const [output] = await writeSubtitleDeliverables([
            {
              kind: 'target',
              srtPath,
              formats: ['srt', 'vtt'],
              layout: { subtitleLayout },
              bilingual,
              contentType: order,
            },
          ]);
          const expected = distinct
            .map(([source, target]) => {
              const first =
                subtitleLayout === 'two-line'
                  ? source.replace(/\n/g, ' ')
                  : source;
              return (
                order === 'sourceAndTranslate'
                  ? [first, target]
                  : [target, first]
              ).join('\n');
            })
            .concat(equivalent.map(([, target]) => target));
          for (const file of output.files)
            expect(reread(file)).toEqual(expected);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
    );
    test('empty lines do not truncate a cue or consume its neighbor', () => {
      const pasted = renderBilingualCueText(
        'hello world',
        'hello\r\n  \r\nworld',
        order,
      );
      expect(
        parseSubtitleCues(makeSrt([pasted, 'next']), 'srt', {
          strict: true,
        }).map((c) => c.text),
      ).toEqual(['hello\nworld', 'next']);
      const { content } = renderTranslationDelivery(
        makeSrt(['你好', 'next']),
        makeSrt(['你\n！\n好', 'next']),
        {
          translateContent: order,
          removeChinesePunctuation: true,
          targetLanguage: 'zh',
        },
      );
      expect(
        parseSubtitleCues(content, 'srt', { strict: true }).map((c) => c.text),
      ).toEqual(['你\n好', 'next']);
    });
    test('split uses a matching sidecar for a single wrapped column, not genuine bilingual lines', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bilingual-split-'));
      try {
        const filePath = path.join(dir, 'out.srt');
        const { content, bilingual } = renderTranslationDelivery(
          makeSrt([long, 'OK', 'Hello']),
          makeSrt([long, 'OK', '你好']),
          { translateContent: order },
        );
        fs.writeFileSync(filePath, content);
        await writeSubtitleDeliverables([
          {
            kind: 'target',
            srtPath: filePath,
            formats: ['srt'],
            layout: { subtitleLayout: 'two-line' },
            bilingual,
            contentType: order,
          },
        ]);
        const [wrapped] = reread(filePath);
        expect(wrapped).toContain('\n');
        const metadata = path.join(dir, LEGACY_PROOFREAD_DIR);
        fs.mkdirSync(metadata);
        fs.writeFileSync(
          path.join(metadata, 'cue.json'),
          JSON.stringify({
            version: 2,
            meta: { finalTargetFile: filePath, translateContent: order },
            speakers: [],
            cues: bilingual.map((cue, i) => ({
              ...cue,
              startMs: i * 2000,
              endMs: i * 2000 + 1000,
            })),
          }),
        );
        const result = await splitBilingualSubtitles({
          filePath,
          outputDir: dir,
        });
        expect(result.success).toBe(true);
        const columns =
          order === 'sourceAndTranslate'
            ? ['Hello', '你好']
            : ['你好', 'Hello'];
        expect(result.outputPaths.map(reread)).toEqual(
          columns.map((column) => [wrapped, 'OK', column]),
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
