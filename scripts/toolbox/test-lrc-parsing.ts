import assert from 'assert';
import {
  convertSubtitleContent,
  parseSubtitleCues,
  parseSubtitleEntries,
} from '../../main/helpers/subtitleFormats';

function runTests() {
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

  console.log('All LRC parsing tests passed (4/4)');
}

runTests();
