import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  getSharedAlignerDirForRoot,
  resolveSafeModelBundleDir,
  resolveSafeRepoFileDest,
} from '../../main/helpers/qwenGpu/validation';
import {
  FIRERED2_ARCHIVE_SHA256,
  FIRERED2_OVERLAY_FILES,
  FIRERED2_OVERLAY_SHA256,
  FIRERED2_RECEIPT,
  FIRERED2_REQUIREMENTS,
  downloadFireRedArchive,
  fireRedDownloads,
  fireRedRequirements,
  isVerifiedFireRedOverlay,
  matchesFireRedDigest,
  stageFireRedImport,
} from '../../main/helpers/qwenGpu/fireRed2Integrity';
import { downloadFileResumable } from '../../main/helpers/qwenGpu/resumableDownload';
import { QWEN_GPU_MODEL_CATALOG } from '../../types/qwenGpuModels';

function makeTempDir(t: any, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function startServer(
  t: any,
  handler: http.RequestListener,
): Promise<{ baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      t.after(() => server.close());
      resolve({ baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('resolveSafeModelBundleDir accepts known catalog IDs and rejects traversal/unknown/symlinks', (t) => {
  const root = makeTempDir(t, 'smartsub-safe-bundle-');
  const valid = resolveSafeModelBundleDir('qwen3-asr-1.7b-aligned', root);
  assert.equal(valid, path.join(root, 'qwen3-asr-1.7b-aligned'));

  for (const badId of [
    '',
    '../outside',
    '../../Windows',
    'qwen3-asr-1.7b-aligned/../other',
    'unknown-model-id',
    'C:\\Windows',
  ]) {
    assert.throws(
      () => resolveSafeModelBundleDir(badId, root),
      /INVALID_MODEL_ID/,
    );
  }

  // Symlink / junction target must be rejected
  const externalDir = makeTempDir(t, 'smartsub-external-');
  const linkPath = path.join(root, 'qwen3-asr-0.6b-aligned');
  fs.symlinkSync(
    externalDir,
    linkPath,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  assert.throws(
    () => resolveSafeModelBundleDir('qwen3-asr-0.6b-aligned', root),
    /UNSAFE_MODEL_TARGET/,
  );
});

test('resolveSafeRepoFileDest rejects path traversal, absolute paths, drive letters, and backslashes', (t) => {
  const destDir = makeTempDir(t, 'smartsub-safe-dest-');
  assert.equal(
    resolveSafeRepoFileDest(destDir, 'Qwen2-7B-Instruct/model.safetensors'),
    path.join(destDir, 'Qwen2-7B-Instruct', 'model.safetensors'),
  );
  for (const badRel of [
    '',
    '../escape.bin',
    'sub/../../escape.bin',
    '/etc/passwd',
    '\\windows\\system32\\x',
    'sub\\file.bin',
    'C:/evil.bin',
    './config.json',
    'bad\0name.bin',
  ]) {
    assert.throws(
      () => resolveSafeRepoFileDest(destDir, badRel),
      /UNSAFE_REMOTE_PATH/,
    );
  }
});

test('downloadFileResumable preserves .tmp on drop and resumes with HTTP 206 Range', async (t) => {
  const destDir = makeTempDir(t, 'smartsub-resume-206-');
  const payload = crypto.randomBytes(64 * 1024);
  const expectedHash = sha256(payload);
  let requestCount = 0;
  let sawRangeHeader = '';

  const { baseUrl } = await startServer(t, (req, res) => {
    requestCount++;
    if (requestCount === 1) {
      res.writeHead(200, { 'Content-Length': String(payload.length) });
      res.write(payload.subarray(0, 20_000));
      setTimeout(() => req.socket.destroy(), 10);
      return;
    }
    sawRangeHeader = String(req.headers.range || '');
    const m = /^bytes=(\d+)-$/.exec(sawRangeHeader);
    assert.ok(m, `Expected Range header, got: ${sawRangeHeader}`);
    const start = Number(m[1]);
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
      'Content-Length': String(payload.length - start),
    });
    res.end(payload.subarray(start));
  });

  const destPath = path.join(destDir, 'weights.safetensors');
  const tmpPath = `${destPath}.tmp`;

  await assert.rejects(() =>
    downloadFileResumable({
      url: `${baseUrl}/weights.safetensors`,
      destPath,
      expectedSize: payload.length,
      expectedSha256: expectedHash,
    }),
  );
  assert.equal(fs.existsSync(tmpPath), true, '.tmp must be kept after drop');
  assert.equal(fs.statSync(tmpPath).size, 20_000);
  assert.equal(fs.existsSync(destPath), false);

  const deltas: number[] = [];
  await downloadFileResumable({
    url: `${baseUrl}/weights.safetensors`,
    destPath,
    expectedSize: payload.length,
    expectedSha256: expectedHash,
    onDelta: (d) => deltas.push(d),
  });
  assert.equal(sawRangeHeader, 'bytes=20000-');
  assert.equal(fs.existsSync(tmpPath), false);
  assert.deepEqual(fs.readFileSync(destPath), payload);
  assert.equal(
    deltas.reduce((a, b) => a + b, 0),
    payload.length - 20_000,
  );
});

test('downloadFileResumable falls back cleanly when server returns 200 instead of 206', async (t) => {
  const destDir = makeTempDir(t, 'smartsub-resume-200-');
  const payload = crypto.randomBytes(8192);
  const destPath = path.join(destDir, 'model.bin');
  const tmpPath = `${destPath}.tmp`;
  fs.writeFileSync(tmpPath, Buffer.alloc(1024, 0xaa));

  const { baseUrl } = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Length': String(payload.length) });
    res.end(payload);
  });

  let discarded = 0;
  await downloadFileResumable({
    url: `${baseUrl}/model.bin`,
    destPath,
    expectedSize: payload.length,
    expectedSha256: sha256(payload),
    onResetOffset: (n) => {
      discarded += n;
    },
  });
  assert.equal(discarded, 1024);
  assert.deepEqual(fs.readFileSync(destPath), payload);
});

test('downloadFileResumable deletes .tmp and throws on SHA256 mismatch', async (t) => {
  const destDir = makeTempDir(t, 'smartsub-resume-sha-');
  const payload = Buffer.from('corrupted payload bytes');
  const destPath = path.join(destDir, 'bad.bin');
  const tmpPath = `${destPath}.tmp`;

  const { baseUrl } = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Length': String(payload.length) });
    res.end(payload);
  });

  await assert.rejects(
    () =>
      downloadFileResumable({
        url: `${baseUrl}/bad.bin`,
        destPath,
        expectedSize: payload.length,
        expectedSha256: '0'.repeat(64),
      }),
    /SHA256 mismatch/,
  );
  assert.equal(fs.existsSync(tmpPath), false);
  assert.equal(fs.existsSync(destPath), false);
});

test('shared ForcedAligner directory is single root folder shared by Qwen3 specs', (t) => {
  const root = makeTempDir(t, 'smartsub-shared-aligner-');
  const shared = getSharedAlignerDirForRoot(root);
  assert.equal(shared, path.join(root, 'Qwen3-ForcedAligner-0.6B'));
  const qwenSpecs = QWEN_GPU_MODEL_CATALOG.filter(
    (s) => s.supportsForcedAligner,
  );
  assert.equal(qwenSpecs.length >= 2, true);
  assert.equal(
    new Set(qwenSpecs.map((s) => s.alignerDirName)).size,
    1,
  );
});

test('FireRed archive fallback cannot provide its own matching checksum', async (t) => {
  const dir = makeTempDir(t, 'smartsub-firered-zip-');
  const dest = path.join(dir, 'package.zip');
  const payload = Buffer.from('not the pinned ZIP');
  const requests: string[] = [];
  const { baseUrl } = await startServer(t, (req, res) => {
    requests.push(req.url!);
    if (req.url === '/primary') {
      res.writeHead(503);
      res.end();
      return;
    }
    res.writeHead(200, { 'x-amz-checksum-sha256': sha256(payload) });
    res.end(payload);
  });
  await assert.rejects(
    downloadFireRedArchive(
      [baseUrl + '/primary', baseUrl + '/proxy'],
      dest,
      new AbortController().signal,
    ),
    /SHA256 mismatch/,
  );
  assert.deepEqual(requests, ['/primary', '/proxy']);
  assert.equal(fs.existsSync(dest), false);
  for (const line of FIRERED2_REQUIREMENTS.split('\n'))
    assert.match(line, /^[\w-]+==[\d.]+ --hash=sha256:[a-f0-9]{64}$/);
  const req = fireRedRequirements(path.join(dir, 'a #1.zip'));
  assert.equal(req.split('\n').length, 8);
  assert.ok(
    req.endsWith('a%20%231.zip --hash=sha256:' + FIRERED2_ARCHIVE_SHA256),
  );
});

test('FireRed legacy overlay without a trusted install receipt needs refresh', (t) => {
  const dir = makeTempDir(t, 'smartsub-firered-overlay-');
  for (const name of FIRERED2_OVERLAY_FILES) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# stub');
  }
  assert.equal(isVerifiedFireRedOverlay(dir), false);
  fs.writeFileSync(path.join(dir, FIRERED2_RECEIPT), FIRERED2_ARCHIVE_SHA256);
  assert.equal(isVerifiedFireRedOverlay(dir), false);
  fs.writeFileSync(path.join(dir, FIRERED2_RECEIPT), FIRERED2_OVERLAY_SHA256);
  assert.equal(isVerifiedFireRedOverlay(dir), true);
  fs.truncateSync(path.join(dir, 'kaldiio', '__init__.py'));
  assert.equal(isVerifiedFireRedOverlay(dir), false);
});

test('FireRed mirrors and cold-load guards use official pins; same-size corrupt files fail cache and import', async (t) => {
  const dir = makeTempDir(t, 'smartsub-firered-pins-');
  const guard = fs.readFileSync(
    path.join('extraResources', 'qwen-gpu-engine', 'firered2_gpu_engine.py'),
    'utf8',
  );
  for (const spec of QWEN_GPU_MODEL_CATALOG.filter(
    (s) => s.family === 'firered2',
  )) {
    const official = fireRedDownloads(spec.arch, spec.asrRepo, dir, false);
    const mirror = fireRedDownloads(spec.arch, spec.asrRepo, dir, true);
    assert.equal(official.length, spec.arch === 'firered2-aed' ? 4 : 14);
    for (let i = 0; i < official.length; i++) {
      const item = official[i];
      assert.match(item.url, /\/resolve\/[a-f0-9]{40}\//);
      assert.equal(
        mirror[i].url,
        item.url.replace('huggingface.co', 'hf-mirror.com'),
      );
      assert.match(item.sha256, /^[a-f0-9]{64}$/);
      assert.equal(mirror[i].sha256, item.sha256);
      if (item.relPath.endsWith('.pth.tar'))
        assert.ok(guard.includes(item.sha256));
    }
    if (spec.arch === 'firered2-llm') {
      const encoder = official.find(
        (item) => item.relPath === 'asr_encoder.pth.tar',
      )!;
      const wrong = Buffer.alloc(1472, 0xff);
      assert.equal(wrong.length, encoder.size);
      fs.writeFileSync(encoder.destPath, wrong);
      assert.equal(
        await matchesFireRedDigest(encoder.destPath, encoder.sha256),
        false,
      );
      const staging = makeTempDir(t, 'smartsub-firered-import-');
      fs.writeFileSync(path.join(dir, 'extra.py'), 'not part of the manifest');
      await assert.rejects(
        stageFireRedImport(dir, staging, spec.arch),
        /SHA256 mismatch: asr_encoder/,
      );
      assert.deepEqual(fs.readdirSync(staging), ['asr_encoder.pth.tar']);
    }
  }
});
