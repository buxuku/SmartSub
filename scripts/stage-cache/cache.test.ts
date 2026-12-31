import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createTaskRunStore } from '../../main/helpers/taskRuns/store';
import { createTaskRunService } from '../../main/helpers/taskRuns/service';
import { createStageArtifactStore } from '../../main/helpers/taskRuns/artifacts';
import {
  stageFingerprint,
  decideStageReuse,
} from '../../main/helpers/taskRuns/cache';
import { executeFileRun } from '../../main/helpers/taskRuns/execution';

test('all files are reevaluated; unchanged stages avoid calls and changed parameters invalidate descendants', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createTaskRunStore(root);
  const service = createTaskRunService(store);
  const artifacts = createStageArtifactStore(store);
  const counts: Record<string, number> = {};
  const files = [0, 1].map((i) => ({
    uuid: String(i),
    filePath: `/media${i}.mp4`,
    fileName: `media${i}`,
    fileExtension: '.mp4',
    directory: '/',
  }));
  const config = {
    taskType: 'generateAndTranslate',
    model: 'tiny',
    translateProvider: 'provider',
    aiCorrection: true,
    subtitleOutputFormat: 'srt',
  };
  const resolvedConfig = {
    settings: { vadThreshold: 0.5 },
    translationProviders: [
      { id: 'provider', model: 'llm', endpoint: 'https://example.test' },
    ],
  };
  const run = async (override: any = {}, digest = 'same') => {
    const accepted = service.accept({
      projectId: 'p',
      requestId: String(service.list('p').length),
      files,
      config: { ...config, ...override },
      resolvedConfig,
    });
    for (const file of files)
      await executeFileRun({
        service,
        projectId: 'p',
        runId: accepted.runId,
        fileId: file.uuid,
        execute: async (ctx) => {
          if (ctx.stage.id === 'prepareInput')
            return {
              outcome: 'executed',
              artifacts: [],
              projection: {
                ...ctx.file.projection,
                inputDigests: { media: digest },
              } as any,
              inputDigest: digest,
            };
          const previous = ctx.run.previousRunId
            ? service.get('p', ctx.run.previousRunId)
            : null;
          const decision = await decideStageReuse({
            run: ctx.run,
            file: ctx.file,
            stageId: ctx.stage.id,
            previous,
            artifacts,
          });
          if (decision.reusable)
            return {
              ...decision,
              outcome: 'reused',
              projection: { ...ctx.file.projection, ...decision.patch },
            };
          counts[ctx.stage.id] = (counts[ctx.stage.id] || 0) + 1;
          const workspace = artifacts.workspace(ctx.token);
          const target = path.join(workspace, `${ctx.stage.id}.txt`);
          fs.writeFileSync(target, 'automatic');
          const fingerprint = stageFingerprint(ctx.run, ctx.file, ctx.stage.id);
          const result = await artifacts.commit(
            ctx.token,
            workspace,
            fingerprint,
            { [`${ctx.stage.id}Output`]: target },
          );
          return {
            outcome: 'executed',
            artifacts: result.artifacts,
            fingerprint,
            projection: { ...ctx.file.projection, ...result.patch },
          };
        },
      });
    assert.equal(service.get('p')!.status, 'succeeded');
    return service.get('p')!;
  };
  await run();
  const first = { ...counts };
  await run();
  assert.deepEqual(counts, first);
  await run({ subtitleOutputFormat: 'vtt' });
  assert.equal(counts.extractSubtitle, 2);
  assert.equal(counts.exportSubtitle, 4);
  await run({ aiCorrection: false, subtitleOutputFormat: 'vtt' });
  assert.equal(counts.extractSubtitle, 2);
  assert.equal(counts.normalizeSubtitle, 4);
  assert.equal(counts.translateSubtitle, 4);
  await run({}, 'replaced');
  assert.equal(counts.extractSubtitle, 4);
});

test('degraded results, force policy, missing files, changed stage versions and unrelated history never hit', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createTaskRunStore(root);
  const service = createTaskRunService(store);
  const artifacts = createStageArtifactStore(store);
  const accepted = service.accept({
    projectId: 'p',
    requestId: 'r',
    config: { taskType: 'generateOnly' },
    resolvedConfig: {},
    files: [
      {
        uuid: 'f',
        filePath: '/m.mp4',
        fileName: 'm',
        fileExtension: '.mp4',
        directory: '/',
      },
    ],
  });
  const previous = service.get('p')!;
  const run = structuredClone(previous);
  run.runId = 'next';
  run.previousRunId = accepted.runId;
  const file = run.files[0];
  const old = previous.files[0].stages.extractAudio!;
  const stageId = 'extractAudio';
  old.status = 'succeeded';
  old.outcome = 'executed';
  old.fingerprint = stageFingerprint(run, file, stageId);
  const token = {
    projectId: 'p',
    runId: accepted.runId,
    fileId: 'f',
    stageId,
    attemptId: 'test',
  } as const;
  const workspace = artifacts.workspace(token);
  fs.writeFileSync(path.join(workspace, 'audio.wav'), 'wav');
  old.artifacts = (
    await artifacts.commit(token, workspace, old.fingerprint, {
      tempAudioFile: path.join(workspace, 'audio.wav'),
    })
  ).artifacts;
  const check = (extra = {}) =>
    decideStageReuse({ run, file, stageId, previous, artifacts, ...extra });
  assert.equal((await check()).reusable, true);
  assert.equal((await check({ force: true })).reason, 'FORCED');
  old.outcome = 'degraded';
  assert.equal((await check()).reason, 'DEGRADED_RESULT');
  old.outcome = 'executed';
  file.stages.extractAudio!.version++;
  assert.equal((await check()).reason, 'FINGERPRINT_CHANGED');
  file.stages.extractAudio!.version--;
  assert.equal(
    (await check({ previous: { ...previous, projectId: 'another' } })).reason,
    'NO_PREVIOUS_RUN',
  );
  fs.unlinkSync(old.artifacts[0].path);
  assert.equal((await check()).reason, 'ARTIFACT_INVALID');
});

test('recognition hints and every task VAD parameter participate in the ASR fingerprint', async (t) => {
  const { TASK_VAD_SPECS } = await import('../../types/subtitleOutcome');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-fingerprint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = createTaskRunService(createTaskRunStore(root));
  service.accept({
    projectId: 'p',
    requestId: 'r',
    config: {
      taskType: 'generateOnly',
      transcriptionEngine: 'builtin',
      model: 'tiny',
      prompt: 'one',
    },
    resolvedConfig: { settings: { vadThreshold: 0.5 } },
    files: [
      {
        uuid: 'f',
        filePath: '/v.mp4',
        directory: '/',
        fileName: 'v',
        fileExtension: '.mp4',
      },
    ],
  });
  const run = service.get('p')!;
  const baseline = stageFingerprint(run, run.files[0], 'extractSubtitle');
  for (const [key, value] of [
    ['prompt', 'two'],
    ...TASK_VAD_SPECS.map((spec) => [
      spec.key,
      spec.min + (spec.max - spec.min) / 2,
    ]),
  ]) {
    const changed = structuredClone(run);
    changed.config[key as string] = value;
    assert.notEqual(
      stageFingerprint(changed, changed.files[0], 'extractSubtitle'),
      baseline,
      String(key),
    );
  }
});

test('translation presentation does not change paid-stage fingerprints; refine uses glossary selection and target language', () => {
  const run: any = {
    config: {
      taskType: 'generateAndTranslate',
      translateProvider: 'p',
      sourceLanguage: 'zh',
      targetLanguage: 'en',
      translateContent: 'onlyTranslate',
      glossaryIds: ['a'],
    },
    resolvedConfig: { settings: {}, glossaries: [{ id: 'a' }, { id: 'b' }] },
  };
  const file: any = {
    projection: {},
    stages: {
      translateSubtitle: { version: 1, dependencies: [] },
      refineSubtitle: { version: 1, dependencies: [] },
    },
  };
  const translation = stageFingerprint(run, file, 'translateSubtitle');
  for (const change of [
    { translateContent: 'sourceAndTranslate' },
    { removeChinesePunctuation: true },
    { subtitleLayout: 'two-line', subtitleLineWidth: 12 },
  ])
    assert.equal(
      stageFingerprint(
        { ...run, config: { ...run.config, ...change } },
        file,
        'translateSubtitle',
      ),
      translation,
    );
  const refine = stageFingerprint(run, file, 'refineSubtitle');
  for (const change of [
    { glossaryIds: ['b'] },
    { targetLanguage: 'ja' },
    { preserveSpeechPauses: true },
  ])
    assert.notEqual(
      stageFingerprint(
        { ...run, config: { ...run.config, ...change } },
        file,
        'refineSubtitle',
      ),
      refine,
    );
});

test('source export filename tracks provider name without invalidating recognition', () => {
  const run: any = {
    config: {
      taskType: 'generateOnly',
      translateProvider: 'p',
      customSourceSrtFileName: '${fileName}.${translateProvider}',
    },
    resolvedConfig: { translationProviders: [{ id: 'p', name: 'Original' }] },
  };
  const file: any = {
    projection: {},
    stages: {
      extractSubtitle: { version: 1, dependencies: [] },
      exportSubtitle: { version: 2, dependencies: [] },
    },
  };
  const recognition = stageFingerprint(run, file, 'extractSubtitle');
  const delivery = stageFingerprint(run, file, 'exportSubtitle');
  run.resolvedConfig.translationProviders[0].name = 'Renamed';
  assert.equal(stageFingerprint(run, file, 'extractSubtitle'), recognition);
  assert.notEqual(stageFingerprint(run, file, 'exportSubtitle'), delivery);
});

test('new tasks reject legacy refinement outputs without invalidating recognition', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'refine-cache-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createTaskRunStore(root);
  const service = createTaskRunService(store);
  const artifacts = createStageArtifactStore(store);
  const input = {
    projectId: 'p',
    config: {
      taskType: 'generateOnly',
      aiCorrection: true,
      translateProvider: 'provider',
    },
    resolvedConfig: {
      providerParameters: {
        provider: {
          headerParameters: {},
          bodyParameters: { temperature: 0.7 },
          configVersion: '1.2.0',
          lastModified: 1,
        },
      },
    },
    files: [
      {
        uuid: 'f',
        filePath: '/m.mp4',
        fileName: 'm',
        fileExtension: '.mp4',
        directory: '/',
      },
    ],
  };
  const accepted = service.accept({ ...input, requestId: 'old' });
  const old = service.get('p', accepted.runId)!;
  const oldFile = old.files[0];
  const oldStage = oldFile.stages.refineSubtitle!;
  oldStage.version = 1;
  oldStage.fingerprint = stageFingerprint(old, oldFile, 'refineSubtitle');
  oldStage.status = 'succeeded';
  oldStage.outcome = 'executed';
  const token = {
    projectId: 'p',
    runId: old.runId,
    fileId: 'f',
    stageId: 'refineSubtitle',
    attemptId: 'old',
  } as const;
  const workspace = artifacts.workspace(token);
  const output = path.join(workspace, 'refined.srt');
  fs.writeFileSync(output, '1\n00:00:00,000 --> 00:00:02,000\nold\n');
  oldStage.artifacts = (
    await artifacts.commit(token, workspace, oldStage.fingerprint, {
      srtFile: output,
    })
  ).artifacts;
  old.status = 'succeeded';
  store.write(old);
  const nextId = service.accept({ ...input, requestId: 'new' }).runId;
  const next = service.get('p', nextId)!;
  const file = next.files[0];
  assert.equal(
    stageFingerprint(next, file, 'extractSubtitle'),
    stageFingerprint(old, oldFile, 'extractSubtitle'),
  );
  const decision = () =>
    decideStageReuse({
      run: next,
      file,
      stageId: 'refineSubtitle',
      previous: old,
      artifacts,
    });
  assert.equal((await decision()).reason, 'FINGERPRINT_CHANGED');
  assert.equal(file.stages.exportSubtitle!.version, 2);
  // The freshly recomputed v2 output is reusable in a subsequent task.
  const updatedStage = file.stages.refineSubtitle!;
  updatedStage.status = 'succeeded';
  updatedStage.outcome = 'executed';
  updatedStage.fingerprint = stageFingerprint(next, file, 'refineSubtitle');
  const updatedToken = { ...token, runId: next.runId, attemptId: 'new' };
  const updatedWorkspace = artifacts.workspace(updatedToken);
  const updatedOutput = path.join(updatedWorkspace, 'refined.srt');
  fs.writeFileSync(updatedOutput, '1\n00:00:00,000 --> 00:00:02,000\nnew\n');
  updatedStage.artifacts = (
    await artifacts.commit(
      updatedToken,
      updatedWorkspace,
      updatedStage.fingerprint,
      { srtFile: updatedOutput },
    )
  ).artifacts;
  next.status = 'succeeded';
  store.write(next);
  const thirdId = service.accept({ ...input, requestId: 'third' }).runId;
  const third = service.get('p', thirdId)!;
  assert.equal(
    (
      await decideStageReuse({
        run: third,
        file: third.files[0],
        stageId: 'refineSubtitle',
        previous: next,
        artifacts,
      })
    ).reason,
    'UNCHANGED',
  );
});

test('appended files and new runs agree on refinement and bilingual export cache versions', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'append-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createTaskRunStore(root);
  const service = createTaskRunService(store);
  const artifacts = createStageArtifactStore(store);
  const projectId = 'append';
  const file = {
    uuid: 'a',
    filePath: '/a.mp4',
    fileName: 'a',
    fileExtension: '.mp4',
    directory: '/',
  };
  const added = { ...file, uuid: 'b', filePath: '/b.mp4', fileName: 'b' };
  for (const translateContent of ['sourceAndTranslate', 'translateAndSource']) {
    const config = {
      taskType: 'generateAndTranslate',
      translateProvider: 'provider',
      translateContent,
      aiSegmentation: true,
    };
    const { runId } = service.accept({
      projectId,
      requestId: translateContent,
      config,
      resolvedConfig: {},
      files: [file],
    });
    const { run } = service.appendFiles({
      projectId,
      expectedRunId: runId,
      files: [added],
    });
    const appended = run.files[1];
    assert.deepEqual(appended.stages, run.files[0].stages);
    assert.equal(appended.stages.refineSubtitle!.version, 2);
    assert.equal(appended.stages.exportSubtitle!.version, 3);
    for (const stageId of [
      'refineSubtitle',
      'translateSubtitle',
      'exportSubtitle',
    ] as const) {
      const stage = appended.stages[stageId]!;
      const token = {
        projectId,
        runId,
        fileId: 'b',
        stageId,
        attemptId: 'first',
      };
      const workspace = artifacts.workspace(token);
      const output = path.join(workspace, 'output.srt');
      fs.writeFileSync(output, '1\n00:00:00,000 --> 00:00:01,000\nOK\n');
      stage.status = 'succeeded';
      stage.outcome = 'executed';
      stage.fingerprint = stageFingerprint(run, appended, stageId);
      stage.artifacts = (
        await artifacts.commit(token, workspace, stage.fingerprint, {
          srtFile: output,
        })
      ).artifacts;
    }
    run.status = 'succeeded';
    store.write(run);
    const next = service.accept({
      projectId,
      requestId: translateContent + '-next',
      config,
      resolvedConfig: {},
      files: [added],
    });
    const current = service.get(projectId, next.runId)!;
    const legacy = structuredClone(run);
    for (const [id, version] of [
      ['refineSubtitle', 1],
      ['exportSubtitle', 2],
    ] as const) {
      legacy.files[1].stages[id]!.fingerprint = stageFingerprint(
        run,
        appended,
        id,
        version,
      );
    }
    for (const stageId of [
      'refineSubtitle',
      'translateSubtitle',
      'exportSubtitle',
    ] as const) {
      const check = (previous: typeof run) =>
        decideStageReuse({
          run: current,
          file: current.files[0],
          stageId,
          previous,
          artifacts,
        });
      assert.equal((await check(run)).reason, 'UNCHANGED');
      assert.equal(
        (await check(legacy)).reason,
        stageId === 'translateSubtitle' ? 'UNCHANGED' : 'FINGERPRINT_CHANGED',
      );
    }
    store.write({ ...current, status: 'succeeded' });
  }
});
