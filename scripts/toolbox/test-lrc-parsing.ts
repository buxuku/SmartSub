import assert from 'assert';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  convertSubtitleContent,
  parseStartEndTime,
  parseSubtitleCues,
  parseSubtitleEntries,
  serializeCue,
} from '../../main/helpers/subtitleFormats';
import { executeSubtitleSync } from '../../main/helpers/toolbox/subtitleSync';

async function runTests() {
  // 1. Merges bilingual LRC lines sharing the same timestamp
  {
    const lrc = [
      '[00:10.00]Hello world',
      '[00:10.00]你好世界',
      '[00:15.00]Next line',
    ].join('\n');

    const cues = parseSubtitleCues(lrc, 'lrc', { strict: true });
    assert.deepStrictEqual(cues, [
      { startMs: 10000, endMs: 15000, text: 'Hello world\n你好世界' },
      { startMs: 15000, endMs: 19000, text: 'Next line' },
    ]);

    const entries = parseSubtitleEntries(lrc, 'lrc', { strict: true });
    assert.deepStrictEqual(entries[0], {
      id: '1',
      startEndTime: '00:00:10,000 --> 00:00:15,000',
      content: ['Hello world', '你好世界'],
    });

    const srt = convertSubtitleContent(lrc, 'lrc', 'srt');
    assert.ok(
      srt.includes('00:00:10,000 --> 00:00:15,000\nHello world\n你好世界'),
    );
    assert.ok(!srt.includes('00:00:10,000 --> 00:00:10,000'));
  }

  // 2. Respects empty LRC timestamp lines as end markers for bilingual cues
  {
    const lrc = [
      '[00:10.00]Hello world',
      '[00:10.00]你好世界',
      '[00:12.00]',
      '[00:15.00]Next line',
    ].join('\n');

    const cues = parseSubtitleCues(lrc, 'lrc', { strict: true });
    assert.deepStrictEqual(cues, [
      { startMs: 10000, endMs: 12000, text: 'Hello world\n你好世界' },
      { startMs: 15000, endMs: 19000, text: 'Next line' },
    ]);
  }

  // 3. Applies positive LRC offset earlier and negative offset later
  {
    const positiveOffset = [
      '[offset:+500]',
      '[00:10.00]First line',
      '[00:15.00]Second line',
    ].join('\n');

    assert.deepStrictEqual(
      parseSubtitleCues(positiveOffset, 'lrc', { strict: true }),
      [
        { startMs: 9500, endMs: 14500, text: 'First line' },
        { startMs: 14500, endMs: 18500, text: 'Second line' },
      ],
    );

    const negativeOffset = [
      '[offset:-500]',
      '[00:10.00]First line',
      '[00:15.00]Second line',
    ].join('\n');

    assert.deepStrictEqual(
      parseSubtitleCues(negativeOffset, 'lrc', { strict: true }),
      [
        { startMs: 10500, endMs: 15500, text: 'First line' },
        { startMs: 15500, endMs: 19500, text: 'Second line' },
      ],
    );
  }

  // 4. Handles positive offset clamping unordered early cues to 0 in chronological order
  {
    const lrc = [
      '[offset:5000]',
      '[00:03.00]Early two',
      '[00:01.00]Early one',
      '[00:08.00]Later line',
    ].join('\n');

    const cues = parseSubtitleCues(lrc, 'lrc', { strict: true });
    assert.deepStrictEqual(cues, [
      { startMs: 0, endMs: 3000, text: 'Early one\nEarly two' },
      { startMs: 3000, endMs: 7000, text: 'Later line' },
    ]);
  }

  const bilingual = [
    '[00:10.00]Hello',
    '[00:10.00]你好',
    '[00:15.00]Goodbye',
    '[00:15.00]再见',
    '',
  ].join('\n');

  // 5. Saving a bilingual LRC keeps both lines under the same timestamp
  {
    assert.strictEqual(
      convertSubtitleContent(bilingual, 'lrc', 'lrc'),
      bilingual,
    );

    // The proofread editor saves entry by entry through serializeCue.
    const saved = parseSubtitleEntries(bilingual, 'lrc', { strict: true })
      .map(({ id, startEndTime, content }) =>
        serializeCue(
          { id, ...parseStartEndTime(startEndTime), text: content.join('\n') },
          'lrc',
        ),
      )
      .join('');
    assert.strictEqual(saved, bilingual);
  }

  // 6. Shifting a bilingual LRC moves both lines and keeps them separate
  {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'smartsub-lrc-'));
    try {
      const filePath = path.join(dir, 'input.lrc');
      await fs.writeFile(filePath, bilingual);
      for (const [offsetMs, first, second] of [
        [0, '00:10.00', '00:15.00'],
        [1500, '00:11.50', '00:16.50'],
        [-1500, '00:08.50', '00:13.50'],
      ] as const) {
        const result = await executeSubtitleSync({
          filePath,
          outputPath: path.join(dir, `output-${offsetMs}.lrc`),
          mode: 'offset',
          offsetMs,
        });
        assert.ok(result.success, result.error);
        assert.strictEqual(
          await fs.readFile(result.outputPath, 'utf-8'),
          bilingual
            .replaceAll('00:10.00', first)
            .replaceAll('00:15.00', second),
        );
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  console.log('All LRC parsing tests passed (6/6)');
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
