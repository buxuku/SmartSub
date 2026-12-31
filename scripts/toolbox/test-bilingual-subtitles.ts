import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  mergeBilingualSubtitles,
  splitBilingualSubtitles,
} from '../../main/helpers/toolbox/bilingualSubtitles';

async function runTests() {
  console.log('Running bilingualSubtitles tests...');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-test-bi-'));

  try {
    const pPath = path.join(tmpDir, 'primary.srt');
    const sPath = path.join(tmpDir, 'secondary.srt');

    fs.writeFileSync(
      pPath,
      '1\n00:00:01,000 --> 00:00:03,000\nHello World\n',
      'utf-8',
    );
    fs.writeFileSync(
      sPath,
      '1\n00:00:01,200 --> 00:00:02,900\n你好世界\n',
      'utf-8',
    );

    // 1. 测试合并
    const mergeRes = await mergeBilingualSubtitles({
      primaryPath: pPath,
      secondaryPath: sPath,
      primaryPosition: 'top',
      outputPath: path.join(tmpDir, 'merged.srt'),
    });
    assert.strictEqual(mergeRes.success, true);
    assert.strictEqual(mergeRes.cuesCount, 1);
    const mergedContent = fs.readFileSync(mergeRes.outputPaths[0], 'utf-8');
    assert.ok(mergedContent.includes('Hello World\n你好世界'));

    // 2. 测试拆分
    const splitRes = await splitBilingualSubtitles({
      filePath: mergeRes.outputPaths[0],
      outputDir: tmpDir,
    });
    assert.strictEqual(splitRes.success, true);
    assert.strictEqual(splitRes.outputPaths.length, 2);

    const part1 = fs.readFileSync(splitRes.outputPaths[0], 'utf-8');
    const part2 = fs.readFileSync(splitRes.outputPaths[1], 'utf-8');
    assert.ok(part1.includes('Hello World'));
    assert.ok(!part1.includes('你好世界'));
    assert.ok(part2.includes('你好世界'));
    assert.ok(!part2.includes('Hello World'));

    // 3. VTT 合并、拆分后，转义的尖括号文本不能变成标签
    const vttPrimary = path.join(tmpDir, 'primary.vtt');
    const vttSecondary = path.join(tmpDir, 'secondary.vtt');
    const vttCue = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n';
    fs.writeFileSync(vttPrimary, `${vttCue}Press &lt;Enter&gt;\n\n`);
    fs.writeFileSync(vttSecondary, `${vttCue}按 &lt;Enter&gt;\n\n`);
    const vttMerge = await mergeBilingualSubtitles({
      primaryPath: vttPrimary,
      secondaryPath: vttSecondary,
      primaryPosition: 'top',
    });
    assert.strictEqual(vttMerge.success, true);
    assert.strictEqual(
      fs.readFileSync(vttMerge.outputPaths[0], 'utf-8'),
      `${vttCue}Press &lt;Enter&gt;\n按 &lt;Enter&gt;\n\n`,
    );
    const vttSplit = await splitBilingualSubtitles({
      filePath: vttMerge.outputPaths[0],
      outputDir: tmpDir,
    });
    assert.strictEqual(vttSplit.success, true);
    assert.deepStrictEqual(
      vttSplit.outputPaths.map((file) => fs.readFileSync(file, 'utf-8')),
      [`${vttCue}Press &lt;Enter&gt;\n\n`, `${vttCue}按 &lt;Enter&gt;\n\n`],
    );

    const beforeFailure = fs.readdirSync(tmpDir).sort();
    const originalOpen = fs.openSync;
    try {
      fs.openSync = ((file, ...args) => {
        if (String(file).includes('_part2'))
          throw Object.assign(new Error('Test output reservation denied'), {
            code: 'EACCES',
          });
        return originalOpen(file, ...args);
      }) as typeof fs.openSync;
      const failed = await splitBilingualSubtitles({
        filePath: mergeRes.outputPaths[0],
        outputDir: tmpDir,
      });
      assert.equal(failed.success, false);
      assert.match(failed.error!, /reservation denied/);
      assert.deepEqual(
        fs.readdirSync(tmpDir).sort(),
        beforeFailure,
        'second reservation failure removes first placeholder only',
      );
    } finally {
      fs.openSync = originalOpen;
    }
    fs.writeFileSync(sPath, 'No subtitle timestamps');
    const emptySecondary = await mergeBilingualSubtitles({
      primaryPath: pPath,
      secondaryPath: sPath,
    });
    assert.equal(emptySecondary.success, false);
    assert.deepEqual(emptySecondary.outputPaths, []);

    // 3. 误命名为 .txt 或无扩展名的时间轴字幕：保留检测出的时间轴格式与输出扩展名
    const vttInTxtPath = path.join(tmpDir, 'primary_vtt.txt');
    const vttSecondaryPath = path.join(tmpDir, 'secondary.vtt');
    fs.writeFileSync(
      vttInTxtPath,
      'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello VTT\n',
      'utf-8',
    );
    fs.writeFileSync(
      vttSecondaryPath,
      'WEBVTT\n\n00:00:01.100 --> 00:00:02.900\n你好 VTT\n',
      'utf-8',
    );
    const vttFromTxtMerge = await mergeBilingualSubtitles({
      primaryPath: vttInTxtPath,
      secondaryPath: vttSecondaryPath,
    });
    assert.strictEqual(vttFromTxtMerge.success, true);
    assert.strictEqual(path.extname(vttFromTxtMerge.outputPaths[0]), '.vtt');
    const vttMergedText = fs.readFileSync(
      vttFromTxtMerge.outputPaths[0],
      'utf-8',
    );
    assert.ok(vttMergedText.startsWith('WEBVTT\n\n'));
    assert.ok(vttMergedText.includes('00:00:01.000 --> 00:00:03.000'));
    assert.ok(vttMergedText.includes('Hello VTT\n你好 VTT'));

    // 自定义无扩展名输出路径应继承主字幕的时间轴格式而非退回 SRT
    const customNoExtOut = path.join(tmpDir, 'custom_vtt_out');
    const customMerge = await mergeBilingualSubtitles({
      primaryPath: vttSecondaryPath,
      secondaryPath: vttInTxtPath,
      outputPath: customNoExtOut,
    });
    assert.strictEqual(customMerge.success, true);
    assert.ok(
      fs.readFileSync(customMerge.outputPaths[0], 'utf-8').startsWith('WEBVTT'),
    );

    // 拆分误命名为 .txt 的双语时间轴字幕时输出对应时间轴扩展名
    const vttBilingualInTxt = path.join(tmpDir, 'bilingual_vtt.txt');
    fs.writeFileSync(vttBilingualInTxt, vttMergedText, 'utf-8');
    const splitVttTxt = await splitBilingualSubtitles({
      filePath: vttBilingualInTxt,
      outputDir: tmpDir,
    });
    assert.strictEqual(splitVttTxt.success, true);
    assert.deepStrictEqual(
      splitVttTxt.outputPaths.map((p) => path.extname(p)),
      ['.vtt', '.vtt'],
    );
    assert.ok(
      fs
        .readFileSync(splitVttTxt.outputPaths[0], 'utf-8')
        .includes('00:00:01.000 --> 00:00:03.000'),
    );

    console.log('All bilingualSubtitles tests passed successfully!');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
