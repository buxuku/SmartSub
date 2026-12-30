import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { captureModelIdentity } from '../../main/helpers/taskRuns/modelIdentity';

test('captureModelIdentity tracks qwenGpu ASR weights and shared ForcedAligner weights', (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-qwen-id-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));

  const qwenRoot = path.join(userData, 'models', 'qwen-gpu');
  const modelDir = path.join(qwenRoot, 'qwen3-asr-1.7b-aligned', 'Qwen3-ASR-1.7B');
  const sharedAligner = path.join(qwenRoot, 'Qwen3-ForcedAligner-0.6B');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.mkdirSync(sharedAligner, { recursive: true });

  const asrFile = path.join(modelDir, 'model.safetensors');
  const alignerFile = path.join(sharedAligner, 'model.safetensors');
  fs.writeFileSync(asrFile, Buffer.alloc(2048, 1));
  fs.writeFileSync(alignerFile, Buffer.alloc(2048, 2));

  const config = {
    transcriptionEngine: 'qwenGpu',
    model: 'qwen3-asr-1.7b-aligned',
    qwenGpuUseForcedAligner: true,
  };

  const id1 = captureModelIdentity(config, {}, userData);
  assert.equal(id1.files.length, 2);
  assert.deepEqual(
    id1.files.map((f) => f.path).sort(),
    [
      path.join('Qwen3-ForcedAligner-0.6B', 'model.safetensors'),
      path.join('qwen3-asr-1.7b-aligned', 'Qwen3-ASR-1.7B', 'model.safetensors'),
    ].sort(),
  );

  // Replace ASR weights under the same model ID -> identity changes -> cache miss
  fs.writeFileSync(asrFile, Buffer.alloc(4096, 3));
  const id2 = captureModelIdentity(config, {}, userData);
  assert.notDeepEqual(id1.files, id2.files);

  // Replace shared ForcedAligner weights -> identity changes -> cache miss
  fs.writeFileSync(alignerFile, Buffer.alloc(5120, 4));
  const id3 = captureModelIdentity(config, {}, userData);
  assert.notDeepEqual(id2.files, id3.files);
});
