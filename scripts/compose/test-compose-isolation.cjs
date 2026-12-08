const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const Module = require('node:module');
const ts = require('typescript');
const ffmpegStatic = require('ffmpeg-static');
const originalLoad = Module._load;
const originalTs = require.extensions['.ts'];
require.extensions['.ts'] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    }).outputText,
    filename,
  );

// 假「系统 ffmpeg」：记录每次调用；-encoders 故意不含 aac（复现能力缓存陷阱）；
// 编码时把 h264_nvenc 参数换成 libx264 后委托真实打包 ffmpeg。
let fakeSystemPath = null;
let markerPath = null;
const { buildAssDocument } = require('../../main/helpers/assStyleBuilder.ts');
const {
  DEFAULT_STYLE,
} = require('../../renderer/components/subtitleMerge/constants.ts');
Module._load = function (request, parent, isMain) {
  if (/\/(storeManager|logger)$/.test(request)) return { logMessage() {} };
  if (request.endsWith('/fileUtils'))
    return {
      timemarkToSeconds: (value) =>
        value.split(':').reduce((total, n) => total * 60 + Number(n), 0),
    };
  if (request.endsWith('/subtitleMerger'))
    return {
      MERGE_CANCELLED: 'MERGE_CANCELLED',
      getVideoInfo: async () => ({ width: 640, height: 360, duration: 3 }),
      buildAssForSubtitle: (_text, _file, style) => ({
        assContent: buildAssDocument(
          [{ startMs: 0, endMs: 3000, text: 'Isolation' }],
          style,
        ),
        effectiveStyle: style,
      }),
      escapeSubtitlePath: originalLoad.call(this, request, parent, isMain)
        .escapeSubtitlePath,
      cleanupTempSubtitle: (value) => fs.rmSync(value, { force: true }),
    };
  if (request.endsWith('/hwEncoderDetector'))
    return {
      getHwAccelInfo: async () => ({
        available: true,
        encoderId: 'h264_nvenc',
        rateMode: 'cq',
      }),
      getHwFfmpegPath: async () => fakeSystemPath,
      buildHwCqArgs: () => [
        '-c:v',
        'h264_nvenc',
        '-rc',
        'vbr',
        '-cq',
        '21',
        '-b:v',
        '0',
        '-preset',
        'p5',
      ],
    };
  return originalLoad.call(this, request, parent, isMain);
};

function writeFakeSystemFfmpeg(dir, bundled, marker) {
  const file = path.join(dir, 'ffmpeg-system');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify(args) + '\\n');
if (args.includes('-encoders')) {
  // 故意不含 aac：若这份清单被 fluent 的进程级能力缓存记住，
  // 后续任何 .audioCodec('aac') 都会误报不可用（#613 审查 P1）。
  process.stdout.write('Encoders:\\n V....D libx264  libx264\\n V....D h264_nvenc  NVENC\\n');
  process.exit(0);
}
if (args.includes('-filters')) { process.stdout.write('Filters:\\n ... ass  V->V  ASS\\n'); process.exit(0); }
const out = [];
const drop = new Set(['-rc', '-cq', '-b:v', '-preset']);
for (let i = 0; i < args.length; i++) {
  if (drop.has(args[i])) { i++; continue; }
  if (args[i] === 'h264_nvenc') { out.push('libx264', '-crf', '20'); continue; }
  out.push(args[i]);
}
const result = spawnSync(${JSON.stringify(bundled)}, out, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`;
  fs.writeFileSync(file, script);
  fs.chmodSync(file, 0o755);
  return file;
}

async function main() {
  if (process.platform === 'win32') {
    console.log(JSON.stringify({ skipped: 'posix fake system ffmpeg only' }));
    return;
  }
  const {
    runComposeJob,
  } = require('../../main/helpers/compose/composeRunner.ts');
  const {
    buildComposePlan,
    buildComposeFfmpegArgs,
  } = require('../../main/helpers/compose/composeCommandBuilder.ts');
  const fluent = require('fluent-ffmpeg');

  // 纯函数 argv 组装（直跑分支的命令来源）
  const plan = buildComposePlan({
    videoPath: 'in.mp4',
    outputPath: 'out.mp4',
    subtitle: {
      mode: 'hard',
      filter: "ass='x.ass'",
      encoderArgs: ['-c:v', 'h264_nvenc'],
      needsNv12: true,
    },
    audio: { mode: 'keep' },
    audioCodecs: ['aac'],
    hasOriginalAudio: true,
  });
  assert.deepEqual(buildComposeFfmpegArgs(plan, 'out.mp4'), [
    '-i',
    'in.mp4',
    '-vf',
    "ass='x.ass',crop=trunc(iw/2)*2:trunc(ih/2)*2:0:0,format=nv12",
    '-map',
    '0:V',
    '-map',
    '0:a?',
    '-c:v',
    'h264_nvenc',
    '-c:a',
    'copy',
    '-movflags',
    '+faststart',
    '-y',
    'out.mp4',
  ]);

  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'smartsub-compose-isolation-'),
  );
  try {
    const bundled = ffmpegStatic;
    markerPath = path.join(root, 'invocations.log');
    fs.writeFileSync(markerPath, '');
    fakeSystemPath = writeFakeSystemFfmpeg(root, bundled, markerPath);

    const video = path.join(root, 'input.mp4');
    const sub = path.join(root, 'input.srt');
    execFileSync(bundled, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=black:s=640x360:r=25:d=3',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=3',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      '-shortest',
      video,
    ]);
    fs.writeFileSync(sub, '1\n00:00:00,100 --> 00:00:02,900\nIsolation\n');

    let progress = [];
    const output = await runComposeJob(
      {
        videoPath: video,
        outputPath: path.join(root, 'burned.mp4'),
        subtitle: {
          mode: 'hard',
          subtitlePath: sub,
          style: { ...DEFAULT_STYLE, fontName: 'Arial' },
          encoderMode: 'hardware',
        },
        audio: { mode: 'keep' },
      },
      {
        jobId: 'isolation-test',
        setCancel: () => {},
        onProgress: (event) => progress.push(event),
      },
    );

    let streams = '';
    try {
      execFileSync(bundled, ['-hide_banner', '-i', output], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (error) {
      streams = error.stderr.toString();
    }
    assert.match(
      streams,
      /Video: h264/,
      'system-ffmpeg hardware path produced the burn via direct spawn',
    );
    assert.ok(
      progress.some((event) => event.percent > 0),
      'direct spawn reports progress from stderr',
    );

    const markerAfterCompose = fs
      .readFileSync(markerPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.equal(
      markerAfterCompose.length,
      1,
      'only the hardware encode itself invoked the system ffmpeg',
    );
    assert.ok(
      markerAfterCompose[0].includes('h264_nvenc'),
      'the single system invocation is the NVENC encode',
    );

    // 跨工作流：模拟其它模块的 fluent 用法（导入时才 setFfmpegPath，运行时不再设置）。
    // 若合成污染了 fluent 的全局路径/能力缓存，这里会启动假系统 ffmpeg 或误报 aac 不可用。
    const extracted = path.join(root, 'voice.m4a');
    await new Promise((resolve, reject) => {
      fluent(video)
        .audioCodec('aac')
        .audioBitrate('192k')
        .outputOptions('-y')
        .on('error', reject)
        .on('end', resolve)
        .save(extracted);
    });
    assert.ok(
      fs.existsSync(extracted),
      'subsequent fluent workflow still encodes AAC with the bundled ffmpeg',
    );
    const markerAfterWorkflow = fs
      .readFileSync(markerPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.equal(
      markerAfterWorkflow.length,
      1,
      'subsequent fluent workflow never touched the system ffmpeg',
    );

    console.log(
      JSON.stringify({
        checks:
          'direct-spawn argv assembly, hardware burn via fake system ffmpeg (delegating to bundled libx264), stderr progress, single system invocation marker, subsequent fluent AAC workflow unaffected (no path or capability-cache leakage)',
      }),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    Module._load = originalLoad;
    require.extensions['.ts'] = originalTs;
  });
