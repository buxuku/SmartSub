import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createTaskRunStore } from '../../main/helpers/taskRuns/store';
import {
  createTaskRunService,
  isFileCompatibleWithTaskType,
} from '../../main/helpers/taskRuns/service';
import type { IFiles } from '../../types';

function makeFile(uuid: string, filePath: string, extra: Partial<IFiles> = {}): IFiles {
  const fileExtension = path.extname(filePath);
  const fileName = path.basename(filePath, fileExtension);
  return {
    uuid,
    filePath,
    fileName,
    fileExtension,
    directory: path.dirname(filePath),
    ...extra,
  } as IFiles;
}

function setup(t: any, taskType: 'generateOnly' | 'generateAndTranslate' | 'translateOnly' = 'generateOnly') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-append-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createTaskRunStore(root);
  const service = createTaskRunService(store);
  const initialFile = makeFile(
    'f0',
    taskType === 'translateOnly' ? '/subs/a.srt' : '/media/a.mp4',
  );
  const run = service.accept({
    projectId: 'p',
    requestId: 'r0',
    config: { taskType },
    resolvedConfig: {},
    files: [initialFile],
  });
  return { store, service, run, projectId: 'p', initialFile };
}

test('isFileCompatibleWithTaskType accepts only matching media or subtitle extensions', () => {
  assert.equal(isFileCompatibleWithTaskType('/a/b.mp4', 'generateOnly'), true);
  assert.equal(isFileCompatibleWithTaskType('/a/b.mp3', 'generateAndTranslate'), true);
  assert.equal(isFileCompatibleWithTaskType('/a/b.srt', 'generateOnly'), false);
  assert.equal(isFileCompatibleWithTaskType('/a/b.srt', 'translateOnly'), true);
  assert.equal(isFileCompatibleWithTaskType('/a/b.mp4', 'translateOnly'), false);
});

test('appendFiles works for active states (running/paused/waiting_review), skips dupes, rejects incompatible, and preserves draft edits', (t) => {
  const { store, service, run, projectId, initialFile } = setup(t, 'generateAndTranslate');

  // Seed a draft where user edited manuscriptPath on the existing file
  store.writeDraft(projectId, {
    revision: 1,
    basedOnRunId: run.runId,
    config: { taskType: 'generateAndTranslate', customTag: 'keep-me' },
    files: [
      {
        ...initialFile,
        manuscriptPath: '/scripts/edited.txt',
        manuscriptName: 'edited',
      },
    ],
  });

  // Move run to running
  service.beginStage(projectId, run.runId, 'f0', 'prepareInput');
  const appended = service.appendFiles({
    projectId,
    expectedRunId: run.runId,
    files: [
      makeFile('f0', '/media/a.mp4'), // duplicate id
      makeFile('f-dup-path', '/media/a.mp4'), // duplicate path
      makeFile('f-bad', '/subs/wrong.srt'), // incompatible extension
      makeFile('f1', '/media/b.wav'), // valid audio
    ],
  });

  assert.deepEqual(appended.addedFileIds, ['f1']);
  assert.equal(appended.skippedDuplicates, 2);
  assert.equal(appended.rejectedIncompatible, 1);
  assert.equal(appended.run.files.length, 2);

  // Draft preserves edited manuscriptPath on f0 and config while appending f1
  const draft = store.readDraft(projectId)!;
  assert.equal(draft.revision, 2);
  assert.equal(draft.basedOnRunId, undefined);
  assert.equal(draft.config.customTag, 'keep-me');
  assert.equal(draft.files.length, 2);
  assert.equal(draft.files[0].manuscriptPath, '/scripts/edited.txt');
  assert.equal(draft.files[1].uuid, 'f1');

  // Pause allows appending without changing paused status
  service.command({
    projectId,
    expectedRunId: run.runId,
    requestId: 'pause-1',
    command: 'pause',
  });
  const whilePaused = service.appendFiles({
    projectId,
    expectedRunId: run.runId,
    files: [makeFile('f2', '/media/c.mkv')],
  });
  assert.deepEqual(whilePaused.addedFileIds, ['f2']);
  assert.equal(whilePaused.run.status, 'pausing');
});

test('appendFiles appends during waiting_review and transitions status back to queued', (t) => {
  const { store, service, run, projectId } = setup(t, 'generateOnly');
  const loaded = store.read(projectId, run.runId)!;
  store.write({ ...loaded, status: 'waiting_review' });
  const res = service.appendFiles({
    projectId,
    expectedRunId: run.runId,
    files: [makeFile('w1', '/media/w1.mp4')],
  });
  assert.deepEqual(res.addedFileIds, ['w1']);
  assert.equal(res.run.status, 'queued');
});

test('appendFiles rejects terminal and cancelling states with TASK_RUN_CONFLICT', (t) => {
  for (const status of ['succeeded', 'failed', 'interrupted', 'cancelling', 'cancelled'] as const) {
    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), `smartsub-append-${status}-`));
    t.after(() => fs.rmSync(storeRoot, { recursive: true, force: true }));
    const store = createTaskRunStore(storeRoot);
    const service = createTaskRunService(store);
    const run = service.accept({
      projectId: 'pt',
      requestId: 'rt',
      config: { taskType: 'generateOnly' },
      resolvedConfig: {},
      files: [makeFile('t0', '/media/t0.mp4')],
    });
    const loaded = store.read('pt', run.runId)!;
    store.write({ ...loaded, status });
    assert.throws(
      () =>
        service.appendFiles({
          projectId: 'pt',
          expectedRunId: run.runId,
          files: [makeFile('t1', '/media/t1.mp4')],
        }),
      /TASK_RUN_CONFLICT/,
    );
  }
});
