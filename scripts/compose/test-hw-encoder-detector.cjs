const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const ts = require('typescript');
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
Module._load = function (request, parent, isMain) {
  if (/\/(storeManager|logger)$/.test(request)) return { logMessage() {} };
  return originalLoad.call(this, request, parent, isMain);
};

const {
  findSystemFfmpeg,
  ffmpegOutputHasEncoder,
  ffmpegOutputHasAssFilter,
} = require('../../main/helpers/systemFfmpeg.ts');
const {
  detectHwAccel,
  platformCandidates,
} = require('../../main/helpers/hwEncoderDetector.ts');

const ENC_WITH_NVENC = [
  'Encoders:',
  ' V....D libx264              libx264 H.264 / AVC (codec h264)',
  ' V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)',
  ' V....D hevc_nvenc           NVIDIA NVENC HEVC encoder (codec hevc)',
].join('\n');
const ENC_NVENC_ONLY_HEVC = [
  'Encoders:',
  ' V....D hevc_nvenc           NVIDIA NVENC HEVC encoder (codec hevc)',
].join('\n');
const FILTERS_WITH_ASS = [
  'Filters:',
  ' ... ass               V->V       Render ASS subtitles onto input video using the libass library.',
  ' ... format            V->V       Convert the input video to one of the specified pixel formats.',
].join('\n');
const FILTERS_NO_ASS = [
  'Filters:',
  ' ... subtitlesx        V->V       Render assorted text (not the ass filter).',
  ' ... format            V->V       Convert the input video to one of the specified pixel formats.',
].join('\n');

/** 写一个假 ffmpeg（Node 脚本）：按参数分别回答 -encoders / -filters，其余（试编码）按 trialOk 退出 */
function writeFakeFfmpeg(dir, { encoders, filters, trialOk }) {
  const file = path.join(dir, 'ffmpeg');
  const script = [
    '#!/usr/bin/env node',
    `const encoders = ${JSON.stringify(encoders)};`,
    `const filters = ${JSON.stringify(filters)};`,
    'const args = process.argv.slice(2);',
    "if (args.includes('-encoders')) { process.stdout.write(encoders + '\\n'); process.exit(0); }",
    "if (args.includes('-filters')) { process.stdout.write(filters + '\\n'); process.exit(0); }",
    trialOk
      ? 'process.exit(0);'
      : 'process.stderr.write("NVENC init failed\\n"); process.exit(1);',
    '',
  ].join('\n');
  fs.writeFileSync(file, script);
  fs.chmodSync(file, 0o755);
  return file;
}

async function main() {
  // ── platformCandidates ──────────────────────────────────────────────
  assert.deepEqual(platformCandidates('darwin'), ['h264_videotoolbox']);
  assert.deepEqual(platformCandidates('win32'), ['h264_nvenc', 'h264_qsv']);
  assert.deepEqual(
    platformCandidates('linux'),
    ['h264_nvenc'],
    'Linux 第一期只探测 NVENC（#611）',
  );
  assert.deepEqual(platformCandidates('freebsd'), []);

  // ── 输出解析：精确匹配名称列，子串不误判 ─────────────────────────────
  assert.equal(ffmpegOutputHasEncoder(ENC_WITH_NVENC, 'h264_nvenc'), true);
  assert.equal(
    ffmpegOutputHasEncoder(ENC_NVENC_ONLY_HEVC, 'h264_nvenc'),
    false,
    'hevc_nvenc 不能误判为 h264_nvenc',
  );
  assert.equal(ffmpegOutputHasAssFilter(FILTERS_WITH_ASS), true);
  assert.equal(
    ffmpegOutputHasAssFilter(FILTERS_NO_ASS),
    false,
    '描述里的 assorted 不能误判为 ass 滤镜',
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-hw-detector-'));
  try {
    // ── findSystemFfmpeg：PATH 顺序、非 Linux、可执行位 ─────────────────
    const emptyDir = path.join(root, 'empty');
    fs.mkdirSync(emptyDir);
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir);
    const fake = writeFakeFfmpeg(binDir, {
      encoders: ENC_WITH_NVENC,
      filters: FILTERS_WITH_ASS,
      trialOk: true,
    });
    assert.equal(
      findSystemFfmpeg({
        platform: 'linux',
        pathEnv: [emptyDir, binDir].join(path.delimiter),
      }),
      fake,
    );
    assert.equal(
      findSystemFfmpeg({ platform: 'darwin', pathEnv: binDir }),
      null,
      '非 Linux 不找系统 ffmpeg',
    );
    assert.equal(
      findSystemFfmpeg({ platform: 'linux', pathEnv: emptyDir }),
      null,
    );
    const noExecDir = path.join(root, 'noexec');
    fs.mkdirSync(noExecDir);
    fs.writeFileSync(path.join(noExecDir, 'ffmpeg'), '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(noExecDir, 'ffmpeg'), 0o644);
    if (process.platform !== 'win32') {
      assert.equal(
        findSystemFfmpeg({ platform: 'linux', pathEnv: noExecDir }),
        null,
        '不可执行文件不算系统 ffmpeg',
      );
    }

    if (process.platform !== 'win32') {
      // ── detectHwAccel（Linux，假 ffmpeg） ─────────────────────────────
      const bundled = path.join(root, 'bundled-ffmpeg-missing');
      let result = await detectHwAccel({
        platform: 'linux',
        pathEnv: binDir,
        bundledPath: bundled,
      });
      assert.equal(result.info.available, true, '系统 ffmpeg 试编码成功应可用');
      assert.equal(result.info.encoderId, 'h264_nvenc');
      assert.equal(result.info.platformSupported, true);
      assert.equal(
        result.ffmpegPath,
        fake,
        '可用时必须返回系统 ffmpeg 供正式合成使用',
      );

      const failDir = path.join(root, 'trial-fail');
      fs.mkdirSync(failDir);
      writeFakeFfmpeg(failDir, {
        encoders: ENC_WITH_NVENC,
        filters: FILTERS_WITH_ASS,
        trialOk: false,
      });
      result = await detectHwAccel({
        platform: 'linux',
        pathEnv: failDir,
        bundledPath: bundled,
      });
      assert.equal(
        result.info.available,
        false,
        '无 GPU/驱动时试编码失败应不可用',
      );
      assert.equal(result.info.platformSupported, true);
      assert.equal(
        result.ffmpegPath,
        null,
        '不可用时不给二进制，合成回退打包 ffmpeg + CPU',
      );

      const noNvencDir = path.join(root, 'no-nvenc');
      fs.mkdirSync(noNvencDir);
      writeFakeFfmpeg(noNvencDir, {
        encoders: ENC_NVENC_ONLY_HEVC,
        filters: FILTERS_WITH_ASS,
        trialOk: true,
      });
      result = await detectHwAccel({
        platform: 'linux',
        pathEnv: noNvencDir,
        bundledPath: bundled,
      });
      assert.equal(result.info.available, false);
      assert.equal(result.info.platformSupported, true);
      assert.equal(result.ffmpegPath, null);

      const noAssDir = path.join(root, 'no-ass');
      fs.mkdirSync(noAssDir);
      writeFakeFfmpeg(noAssDir, {
        encoders: ENC_WITH_NVENC,
        filters: FILTERS_NO_ASS,
        trialOk: true,
      });
      result = await detectHwAccel({
        platform: 'linux',
        pathEnv: noAssDir,
        bundledPath: bundled,
      });
      assert.equal(
        result.info.available,
        false,
        '缺 ass 滤镜的系统 ffmpeg 不能用于硬烧',
      );
      assert.equal(result.info.platformSupported, true);
      assert.equal(result.ffmpegPath, null);

      result = await detectHwAccel({
        platform: 'linux',
        pathEnv: emptyDir,
        bundledPath: bundled,
      });
      assert.equal(result.info.available, false);
      assert.equal(
        result.info.platformSupported,
        false,
        '无系统 ffmpeg 时保持旧行为（隐藏控件）',
      );
      assert.equal(result.ffmpegPath, null);

      // ── P2：忽略 SIGTERM 的系统 ffmpeg 不能拖过探测超时 ───────────────
      const hangDir = path.join(root, 'hang');
      fs.mkdirSync(hangDir);
      const hangFile = path.join(hangDir, 'ffmpeg');
      fs.writeFileSync(
        hangFile,
        [
          '#!/usr/bin/env node',
          'const args = process.argv.slice(2);',
          "if (args.includes('-encoders')) { process.stdout.write('Encoders:\\n V....D h264_nvenc  NVENC\\n'); process.exit(0); }",
          "if (args.includes('-filters')) { process.stdout.write('Filters:\\n ... ass  V->V  ASS\\n'); process.exit(0); }",
          "process.on('SIGTERM', () => {});",
          'setTimeout(() => process.exit(0), 30000);',
          '',
        ].join('\n'),
      );
      fs.chmodSync(hangFile, 0o755);
      const hangStarted = Date.now();
      result = await detectHwAccel({
        platform: 'linux',
        pathEnv: hangDir,
        bundledPath: bundled,
        probeTimeoutMs: 400,
      });
      assert.equal(
        result.info.available,
        false,
        'ignoring SIGTERM must not be judged available',
      );
      assert.ok(
        Date.now() - hangStarted < 10000,
        'probe timeout must force-kill (SIGKILL), not wait for exit',
      );

      // ── 非 Linux 仍走打包二进制 ───────────────────────────────────────
      result = await detectHwAccel({ platform: 'darwin', bundledPath: fake });
      assert.equal(result.info.available, true);
      assert.equal(result.info.encoderId, 'h264_videotoolbox');
      assert.equal(result.ffmpegPath, fake, 'macOS 探测配套打包二进制');
    }

    // ── CI 真机冒烟（ubuntu runner 装系统 ffmpeg 后置位该 env） ─────────
    if (process.env.SMARTSUB_TEST_REAL_SYSTEM_FFMPEG === '1') {
      assert.equal(process.platform, 'linux');
      const systemPath = findSystemFfmpeg();
      assert.ok(systemPath, 'CI 应能在 PATH 中找到 apt 安装的系统 ffmpeg');
      const result = await detectHwAccel({ platform: 'linux' });
      assert.equal(result.info.platformSupported, true);
      if (result.info.available) {
        assert.equal(result.ffmpegPath, systemPath);
      } else {
        // CI 无 NVIDIA GPU：试编码失败而优雅不可用是预期结果，不算失败
        assert.equal(result.ffmpegPath, null);
        console.log(
          `real system ffmpeg (${systemPath}): NVENC unavailable without GPU, graceful fallback OK`,
        );
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(
    JSON.stringify({
      checks:
        'platform candidates, encoder/ass output parsing (no substring false positives), PATH lookup + exec bit, linux fake-ffmpeg detection (success / trial failure / no NVENC / no ass / no system ffmpeg), darwin bundled path, SIGTERM-ignoring probe timeout (SIGKILL), optional real-system-ffmpeg CI smoke',
    }),
  );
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
