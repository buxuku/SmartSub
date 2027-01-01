import assert from 'assert';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { SubtitleSyncConfig } from '../../types/toolbox';
import { executeSubtitleSync } from '../../main/helpers/toolbox/subtitleSync';

const vtt = [
  '\uFEFFWEBVTT subtitles',
  'Kind: captions',
  '',
  'NOTE preserve this block',
  '00:01.000 --> 00:03.000',
  '',
  'STYLE',
  '::cue { color: lime }',
  '',
  'REGION',
  'id:top',
  '',
  'intro-cue',
  '00:01.000   -->  00:03.000 position:20% align:start region:top',
  '<v Narrator>Hello world</v>',
  '',
  '00:04.000 --> 00:06.000',
  'Second cue',
  '',
].join('\r\n');

const ass = [
  '[Script Info]',
  'Title: Preserved',
  'ScriptType: v4.00+',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize',
  'Style: Fancy,Arial,22',
  '',
  '[Events]',
  'Format: Layer, Style, Start, End, Name, MarginL, MarginR, MarginV, Effect, Text',
  'Comment: 0,Fancy,0:00:01.00,0:00:02.00,,0,0,0,,unmodified comment',
  'Dialogue: 0,Fancy, 0:00:01.00 , 0:00:03.00 ,Actor,10,20,30,,{\\pos(10,20)}Hello, world\\NSecond line',
  '',
].join('\n');

async function testVttInlineTimestamps(dir: string) {
  const prefix = [
    '\uFEFFWEBVTT',
    '',
    'NOTE leave <00:02.000> alone',
    '',
    'lyrics',
  ].join('\r\n');
  const literal = ' &lt;00:03.000&gt;</v>\r\n';
  const makeVtt = (start: string, end: string, lyric: string) =>
    `${prefix}\r\n${start} --> ${end} line:90%\r\n<v Singer>${lyric}${literal}`;
  const input = makeVtt(
    '00:01.000',
    '00:04.000',
    '甲\r\n<00:02.000>\r\n乙<00:00:03.000>丙',
  );
  const filePath = path.join(dir, 'inline.vtt');
  await fs.writeFile(filePath, input);
  const cases: Array<{
    config: Omit<SubtitleSyncConfig, 'filePath' | 'outputPath'>;
    expected: string;
  }> = [
    { config: { mode: 'offset', offsetMs: 0 }, expected: input },
    {
      config: { mode: 'offset', offsetMs: 5000 },
      expected: makeVtt(
        '00:06.000',
        '00:09.000',
        '甲\r\n<00:07.000>\r\n乙<00:00:08.000>丙',
      ),
    },
    {
      config: { mode: 'offset', offsetMs: -2000 },
      expected: makeVtt('00:00.000', '00:02.000', '甲\r\n乙<00:00:01.000>丙'),
    },
    {
      config: { mode: 'scale', scaleRatio: 2.5 },
      expected: makeVtt(
        '00:02.500',
        '00:10.000',
        '甲\r\n<00:05.000>\r\n乙<00:00:07.500>丙',
      ),
    },
    {
      config: { mode: 'scale', scaleRatio: 960 / 1001 },
      expected: makeVtt(
        '00:00.959',
        '00:03.836',
        '甲\r\n<00:01.918>\r\n乙<00:00:02.877>丙',
      ),
    },
    {
      config: {
        mode: 'two-point',
        p1SourceMs: 1000,
        p1TargetMs: 2000,
        p2SourceMs: 4000,
        p2TargetMs: 8000,
      },
      expected: makeVtt(
        '00:02.000',
        '00:08.000',
        '甲\r\n<00:04.000>\r\n乙<00:00:06.000>丙',
      ),
    },
    {
      config: { mode: 'offset', offsetMs: 3_600_000 },
      expected: makeVtt(
        '01:00:01.000',
        '01:00:04.000',
        '甲\r\n<01:00:02.000>\r\n乙<01:00:03.000>丙',
      ),
    },
  ];

  const outputs = await Promise.all(
    cases.map(async ({ config, expected }, i) => {
      const result = await executeSubtitleSync({
        ...config,
        filePath,
        outputPath: path.join(dir, `inline-output-${i}.vtt`),
      });
      return { result, expected, config };
    }),
  );
  for (const { result, expected, config } of outputs) {
    assert.ok(result.success, result.error);
    assert.equal(result.cuesCount, 1);
    assert.equal(
      await fs.readFile(result.outputPath, 'utf8'),
      expected,
      JSON.stringify(config),
    );
  }
  assert.deepStrictEqual(await fs.readFile(filePath), Buffer.from(input));

  const collisionPath = path.join(dir, 'collision.vtt');
  await fs.writeFile(
    collisionPath,
    makeVtt(
      '00:01.000',
      '00:01.022',
      'a<00:01.001>b<00:01.003>c<00:01.004>d<00:01.021>e',
    ),
  );
  const collision = await executeSubtitleSync({
    filePath: collisionPath,
    mode: 'scale',
    scaleRatio: 0.25,
  });
  assert.ok(collision.success, collision.error);
  assert.equal(
    await fs.readFile(collision.outputPath, 'utf8'),
    makeVtt('00:00.250', '00:00.260', 'ab<00:00.251>cd<00:00.255>e'),
    'rounding collisions and start-boundary tags keep the surrounding text',
  );
}

async function testVttPayloadBoundaries(dir: string) {
  const makeVtt = (start: string, end: string, payload: string) =>
    ['WEBVTT', '', `${start} --> ${end}`, payload, ''].join('\r\n');

  const cases = [
    {
      name: 'whitespace payload lines',
      offsetMs: 5000,
      input:
        makeVtt(
          '00:01.000',
          '00:04.000',
          'A<00:01.500>B\r\n   \r\n\u00A0\r\nC<00:02.000>D',
        ) + '\r\n00:05.000 --> 00:08.000\r\nE<00:06.000>F\r\n',
      expected:
        makeVtt(
          '00:06.000',
          '00:09.000',
          'A<00:06.500>B\r\n   \r\n\u00A0\r\nC<00:07.000>D',
        ) + '\r\n00:10.000 --> 00:13.000\r\nE<00:11.000>F\r\n',
      count: 2,
    },
    {
      name: 'single removed marker',
      offsetMs: -2000,
      input: makeVtt(
        '00:01.000',
        '00:04.000',
        'one --<00:02.000>> two<00:03.000> last',
      ),
      expected: makeVtt(
        '00:00.000',
        '00:02.000',
        'one --&gt; two<00:01.000> last',
      ),
      count: 1,
    },
    {
      name: 'adjacent removed markers and marker-only line',
      offsetMs: -2000,
      input: makeVtt(
        '00:01.000',
        '00:04.000',
        '<00:01.100>\r\n    <00:01.200>\r\none --<00:01.500><00:02.000>> two<00:03.000> last',
      ),
      expected: makeVtt(
        '00:00.000',
        '00:02.000',
        '    \r\none --&gt; two<00:01.000> last',
      ),
      count: 1,
    },
  ];

  for (const [
    i,
    { name, offsetMs, input, expected, count },
  ] of cases.entries()) {
    const filePath = path.join(dir, `payload-boundary-${i}.vtt`);
    await fs.writeFile(filePath, input);
    const unchanged = await executeSubtitleSync({
      filePath,
      mode: 'offset',
      offsetMs: 0,
    });
    assert.ok(unchanged.success, unchanged.error);
    assert.equal(unchanged.cuesCount, count);
    assert.deepStrictEqual(
      await fs.readFile(unchanged.outputPath),
      Buffer.from(input),
    );
    const result = await executeSubtitleSync({
      filePath,
      mode: 'offset',
      offsetMs,
    });
    assert.ok(result.success, result.error);
    assert.equal(result.cuesCount, count);
    assert.deepStrictEqual(
      await fs.readFile(result.outputPath),
      Buffer.from(expected),
      name,
    );
    assert.deepStrictEqual(await fs.readFile(filePath), Buffer.from(input));
  }
}

async function runTests() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'smartsub-sync-format-'));
  try {
    await testVttInlineTimestamps(dir);
    await testVttPayloadBoundaries(dir);

    const cases = [
      {
        extension: 'vtt',
        input: vtt,
        shifted: vtt
          .replace('00:01.000   -->  00:03.000', '00:02.000   -->  00:04.000')
          .replace('00:04.000 --> 00:06.000', '00:05.000 --> 00:07.000'),
        count: 2,
      },
      {
        extension: 'ass',
        input: ass,
        shifted: ass.replace(
          ' 0:00:01.00 , 0:00:03.00 ',
          ' 0:00:02.00 , 0:00:04.00 ',
        ),
        count: 1,
      },
      {
        extension: 'ssa',
        input: ass
          .replace('v4.00+', 'v4.00')
          .replace('[V4+ Styles]', '[V4 Styles]'),
        shifted: ass
          .replace('v4.00+', 'v4.00')
          .replace('[V4+ Styles]', '[V4 Styles]')
          .replace(' 0:00:01.00 , 0:00:03.00 ', ' 0:00:02.00 , 0:00:04.00 '),
        count: 1,
      },
    ];

    for (const { extension, input, shifted, count } of cases) {
      const filePath = path.join(dir, `input.${extension}`);
      await fs.writeFile(filePath, input);
      for (const [offsetMs, expected] of [
        [0, input],
        [1000, shifted],
      ] as const) {
        const result = await executeSubtitleSync({
          filePath,
          outputPath: path.join(dir, `output-${offsetMs}.${extension}`),
          mode: 'offset',
          offsetMs,
        });
        assert.ok(result.success, result.error);
        assert.equal(result.cuesCount, count);
        assert.deepStrictEqual(
          await fs.readFile(result.outputPath),
          Buffer.from(expected),
          `${extension} at offset ${offsetMs} should only change cue times`,
        );
      }
    }

    const vttCue = '00:01.000   -->  00:03.000';
    const earlyVttCue =
      'early-cue\r\n00:00.500 --> 00:02.000\r\nBefore zero\r\n';
    const assTiming = ' 0:00:01.00 , 0:00:03.00 ';
    const crossingCases = [
      {
        extension: 'vtt',
        input: vtt.replace('intro-cue', `${earlyVttCue}\r\nintro-cue`),
        offsetMs: -2995,
        expected: vtt
          .replace('intro-cue', '\r\nintro-cue')
          .replace(vttCue, '00:00.000   -->  00:00.005')
          .replace('00:04.000 --> 00:06.000', '00:01.005 --> 00:03.005'),
        count: 2,
      },
      {
        extension: 'ass',
        input: ass.replace(
          'Dialogue:',
          'Dialogue: 0,Fancy,0:00:01.00,0:00:02.00,,0,0,0,,Before zero\nDialogue:',
        ),
        offsetMs: -2995,
        expected: ass.replace(assTiming, ' 0:00:00.00 , 0:00:00.01 '),
        count: 1,
      },
    ];
    for (const {
      extension,
      input,
      offsetMs,
      expected,
      count,
    } of crossingCases) {
      const filePath = path.join(dir, `crossing.${extension}`);
      await fs.writeFile(filePath, input);
      const clipped = await executeSubtitleSync({
        filePath,
        mode: 'offset',
        offsetMs,
      });
      assert.ok(clipped.success, clipped.error);
      assert.equal(clipped.cuesCount, count);
      assert.deepStrictEqual(
        await fs.readFile(clipped.outputPath),
        Buffer.from(expected),
      );

      const outputPath = path.join(dir, `all-before-zero.${extension}`);
      const allClipped = await executeSubtitleSync({
        filePath,
        outputPath,
        mode: 'offset',
        offsetMs: -6000,
      });
      assert.equal(allClipped.success, false);
      assert.equal(allClipped.cuesCount, 0);
      assert.match(allClipped.error ?? '', /before or at zero/);
      await assert.rejects(fs.stat(outputPath), { code: 'ENOENT' });
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
