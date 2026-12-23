const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { EventEmitter } = require('node:events');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-review-'));
const cache = new Map();
const handlers = new Map();
const items = new Map();
const runs = new Map();
let now = Date.now(),
  quitCount = 0,
  tick;
const electronApp = new EventEmitter();
electronApp.getPath = () => root;
electronApp.getVersion = () => 'test';
electronApp.quit = () => quitCount++;
const electron = {
  app: electronApp,
  BrowserWindow: { getAllWindows: () => [] },
  session: {},
};
const definition = (relative) => path.resolve(relative);
const stubs = new Map();
function stub(relative, value) {
  stubs.set(definition(relative), value);
}
const real = new Set(
  [
    'main/automation/service.ts',
    'main/helpers/providerManager.ts',
    'main/helpers/providerMigration.ts',
    'main/helpers/providerPersistence.ts',
    'types/providerPersistence.ts',
    'main/helpers/taskRuns/access.ts',
    'types/taskRun.ts',
    'main/automation/pipelineConfig.ts',
    'types/provider.ts',
    'types/asrProvider.ts',
    'types/ttsProvider.ts',
    'main/automation/jobs.ts',
    'main/automation/events.ts',
    'main/automation/progress.ts',
    'main/automation/server.ts',
    'automation/redact.ts',
    'automation/catalog.ts',
    'automation/schemas.ts',
    'types/taskSubmission.ts',
    'types/translateContent.ts',
    'types/workItem.ts',
    'main/helpers/pythonRuntime/downloader.ts',
    'main/helpers/taskDataReclaim.ts',
    'main/automation/reclaim.ts',
    'main/helpers/taskRuns/cleanup.ts',
    'main/helpers/taskRuns/storageIO.ts',
    'main/helpers/ensureDirectory.ts',
    'main/helpers/subtitleFormats.ts',
    'main/helpers/atomicFile.ts',
  ].map(definition),
);
const configValues = new Map();
const store = {
  set(key, value) {
    configValues.set(key, value);
  },
  get(key) {
    if (configValues.has(key)) return configValues.get(key);
    return key === 'settings'
      ? { proxyUrl: 'http://alice:privatepass@127.0.0.1:6553' }
      : {};
  },
};
stub('main/helpers/store.ts', { store });
stub('main/helpers/logger.ts', { logMessage() {} });
let dependencyFailure, validatedSubmission;
const submissions = [];
stub('main/helpers/videoDownload/pipelineReadiness.ts', {
  validateDownloadDependencies(input) {
    validatedSubmission = input;
    if (dependencyFailure) throw new Error(dependencyFailure);
  },
});
stub('main/helpers/engines/registry.ts', {
  getEngineAdapter: () => ({ isAvailable: async () => ({ state: 'ready' }) }),
});
stub('main/helpers/fileUtils.ts', {
  wrapFileObject: (filePath) => ({
    filePath,
    fileName: path.basename(filePath),
  }),
});
stub('main/helpers/workItemStore.ts', {
  getWorkItems: () =>
    [...items.values()].sort((a, b) => b.updatedAt - a.updatedAt),
  getWorkItemById: (id) => items.get(id),
  // Like the real one: drop the item, then let the task data reclaimer clean up after it.
  deleteWorkItem(id) {
    const item = items.get(id);
    if (!item) return false;
    items.delete(id);
    load(definition('main/helpers/taskDataReclaim.ts')).startTaskDataReclaim({
      items: [item],
      proofreadFiles: [],
    });
    return true;
  },
});
stub('main/helpers/taskProcessor.ts', {
  isTranscriptionBusy: () => false,
  isTaskProjectBusy: (id) => runs.has(id),
  getTaskProjectSignal: (id) => runs.get(id)?.signal,
  enqueueTaskSubmission(input) {
    const { projectId } = input;
    if (input.files?.length) {
      submissions.push(input);
      items.set(projectId, {
        id: projectId,
        status: 'done',
        pipelineFiles: [],
      });
      return { success: true };
    }
    runs.set(projectId, new AbortController());
    return { success: true };
  },
});
stub('main/automation/handlers.ts', {
  invokeHandler: async (name, event, ...args) => {
    assert.ok(handlers.has(name), `missing fixture: ${name}`);
    return handlers.get(name)(event, ...args);
  },
  sendHandler: async () => {},
});
stub('main/helpers/systemInfoManager.ts', { isModelDownloadBusy: () => false });
stub('main/helpers/pipeline/deriveComposeConfig.ts', {
  DEFAULT_PIPELINE_STYLE: {},
  platformDefaultFont: () => 'Arial',
});
stub('main/helpers/dubbing/configDraftStore.ts', {
  readConfigDraft: () => null,
  readCueDraft: () => null,
});
stub('main/helpers/dubbing/sessionOwnership.ts', {
  dubbingSessionOwnership: { acquire: () => true, release: () => {} },
});
stub('main/helpers/dubbing/dubbingProcessor.ts', {
  getDubbingSession: () => ({ subtitlePath: '/fixture.srt' }),
});
stub('main/helpers/compose/composeQueue.ts', { isComposeBusy: () => false });
stub('main/helpers/videoDownload/scheduler.ts', {
  isVideoDownloadBusy: () => false,
});
stub('main/helpers/download/mirrorDownloader.ts', {
  MirrorDownloader: class {
    getProgress() {
      return { status: 'idle' };
    }
  },
});
for (const [file, method, prefix] of [
  ['fasterWhisperModelDownloader', 'getCt2ProgressKey', 'ct2'],
  ['funasrModelDownloader', 'getFunasrProgressKey', 'funasr'],
  ['qwenModelDownloader', 'getQwenProgressKey', 'qwen'],
  ['fireRedModelDownloader', 'getFireRedProgressKey', 'firered'],
  ['parakeetModelDownloader', 'getParakeetProgressKey', 'parakeet'],
  ['ttsModelDownloader', 'getTtsProgressKey', 'tts'],
])
  stub(`main/helpers/${file}.ts`, { [method]: (id) => `${prefix}:${id}` });
function load(filename) {
  if (stubs.has(filename)) return stubs.get(filename);
  if (cache.has(filename)) return cache.get(filename).exports;
  if (!real.has(filename)) return {};
  const module = { exports: {} };
  cache.set(filename, module);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  vm.runInNewContext(
    source,
    {
      module,
      exports: module.exports,
      console,
      Error,
      Buffer,
      process,
      AbortController,
      setTimeout,
      clearTimeout,
      setImmediate,
      structuredClone,
      URL,
      Date: class extends Date {
        static now() {
          return now;
        }
      },
      setInterval: (fn) => {
        tick = fn;
        return { unref() {} };
      },
      clearInterval() {},
      require(request) {
        if (request === 'electron') return electron;
        if (!request.startsWith('.')) return require(request);
        return load(path.resolve(path.dirname(filename), request + '.ts'));
      },
    },
    { filename },
  );
  return module.exports;
}
const { redact, safeMessage, redactDiagnostics } = load(
  definition('automation/redact.ts'),
);
const json = (value) => JSON.parse(JSON.stringify(value));
const sourceText =
  'The password: example is shown. Bearer trees are nearby. sk-fictionalword';
assert.deepEqual(
  json(
    redact({
      cues: [{ text: sourceText }],
      filePath: '/tmp/Bearer trees/password: example.srt',
    }),
  ),
  {
    cues: [{ text: sourceText }],
    filePath: '/tmp/Bearer trees/password: example.srt',
  },
);
for (const url of [
  'http://alice:privatepass@127.0.0.1:6553',
  'socks5://alice:p%40ss@localhost:6553',
  '//alice:privatepass@host',
]) {
  assert.ok(!redact({ proxyUrl: url }).proxyUrl.includes('alice'));
  assert.ok(!safeMessage(`Cannot connect to ${url}`).includes('alice'));
  assert.ok(
    !JSON.stringify(redactDiagnostics({ message: url })).includes(
      'privatepass',
    ),
  );
}
assert.equal(redact({ apiKey: 'credential' }).apiKey, '[REDACTED]');
const { AutomationService } = load(definition('main/automation/service.ts'));
const { automationEvents } = load(definition('main/automation/events.ts'));
const service = new AutomationService();
const until = async (predicate) => {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('condition timed out');
};
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
/**
 * Deleting a task reclaims what automation kept for it. The task storage side is played by
 * a small stand-in that honors the same contract as the real reclaimer: it asks automation
 * to reclaim, and hands over what the remaining records still reference.
 */
async function deletedTasksTakeTheirAutomationDataAlong() {
  const registry = load(definition('main/helpers/taskDataReclaim.ts'));
  const automation = (...parts) => path.join(root, 'automation', ...parts);
  const receipt = (id) => automation('jobs', `${id}.json`);
  const remaining = new Map();
  registry.setTaskDataReclaimer(async (request) => {
    await registry.reclaimAutomationData({
      ids: [...request.items.map((item) => item.id), ...(request.jobIds || [])],
      protector: async (ignore) => {
        const used = [...remaining]
          .filter(([file]) => !ignore(file))
          .flatMap(([, paths]) => paths);
        return (target) =>
          used.some(
            (file) => file === target || file.startsWith(target + path.sep),
          );
      },
    });
  });
  registry.setAutomationReclaimer((scope) => service.reclaimWorkItems(scope));
  const input = path.join(root, 'deletion-input.wav');
  fs.writeFileSync(input, 'audio fixture');
  const finish = async (args = {}) => {
    const job = await service.call('transcribe', { files: [input], ...args });
    const done = await service.jobs.wait(job.id, 1000);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    return done;
  };
  /** The files a pipeline job leaves in its (default) output folder. */
  const output = (directory) => {
    const file = path.join(directory, '1-deletion-input', 'deletion-input.srt');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '1\n');
    return file;
  };
  try {
    // deleting through automation removes the task, its receipt and its default outputs
    const first = await finish();
    const firstOutput = output(automation('outputs', first.id));
    assert.ok(fs.existsSync(receipt(first.id)));
    assert.deepEqual(
      json(await service.call('tasks.delete', { id: first.id })),
      { deleted: true },
    );
    assert.equal(items.has(first.id), false);
    assert.equal(fs.existsSync(firstOutput), false);
    assert.equal(fs.existsSync(automation('outputs', first.id)), false);
    assert.equal(fs.existsSync(receipt(first.id)), false);
    assert.equal(service.jobs.get(first.id), undefined);

    // a folder the caller chose is theirs: the receipt goes, the files stay
    const chosen = path.join(root, 'my-exports');
    const second = await finish({ outputDir: chosen });
    const chosenOutput = output(chosen);
    await service.call('tasks.delete', { id: second.id });
    assert.equal(fs.readFileSync(chosenOutput, 'utf8'), '1\n');
    assert.equal(fs.existsSync(receipt(second.id)), false);
    assert.equal(service.jobs.get(second.id), undefined);

    // deleting the task on the desktop does the same, without tasks.delete
    const third = await finish();
    const thirdOutput = output(automation('outputs', third.id));
    load(definition('main/helpers/workItemStore.ts')).deleteWorkItem(third.id);
    await registry.settleTaskDataReclaim();
    assert.equal(fs.existsSync(thirdOutput), false);
    assert.equal(fs.existsSync(receipt(third.id)), false);
    assert.equal(service.jobs.get(third.id), undefined);

    // outputs a remaining record uses stay; the receipt still goes
    const fourth = await finish();
    const fourthOutput = output(automation('outputs', fourth.id));
    remaining.set('/records/task.json', [fourthOutput]);
    await service.call('tasks.delete', { id: fourth.id });
    assert.equal(fs.readFileSync(fourthOutput, 'utf8'), '1\n');
    assert.equal(fs.existsSync(receipt(fourth.id)), false);
    remaining.clear();

    // a job without a task of its own (speech synthesis, say) takes its outputs along too
    const speech = service.jobs.submit('tts.synthesize', {}, async () => ({
      ok: true,
    }));
    await service.jobs.wait(speech.id, 1000);
    const speechFolder = automation('outputs', speech.id);
    fs.mkdirSync(speechFolder, { recursive: true });
    fs.writeFileSync(path.join(speechFolder, 'speech.wav'), 'wav');
    await service.call('tasks.delete', { id: speech.id });
    assert.equal(fs.existsSync(speechFolder), false);
    assert.equal(fs.existsSync(receipt(speech.id)), false);
    assert.equal(service.jobs.get(speech.id), undefined);

    // a job that has not finished keeps its receipt and outputs, even if its task is gone
    const gate = deferred();
    const running = service.jobs.submit('pipeline.run', {}, async (ctx) => {
      ctx.setCancel(() => gate.resolve({ cancelled: true }));
      return gate.promise;
    });
    await until(() => running.status === 'running');
    const runningOutput = output(automation('outputs', running.id));
    try {
      const report = await service.reclaimWorkItems({
        ids: [running.id],
        protector: async () => () => false,
      });
      assert.equal(report.files, 0);
      assert.equal(fs.existsSync(runningOutput), true);
      assert.equal(fs.existsSync(receipt(running.id)), true);
      // and the store itself refuses to drop a job that is still running
      assert.throws(() => service.jobs.discard(running.id), /TASK_BUSY/);
      assert.equal(service.jobs.get(running.id)?.id, running.id);
    } finally {
      gate.resolve({ cancelled: true });
      await service.jobs.wait(running.id, 1000);
    }

    // without a reclaimer (headless, tests) deleting a task still removes its receipt
    registry.setTaskDataReclaimer(undefined);
    const last = await finish();
    const lastOutput = output(automation('outputs', last.id));
    await service.call('tasks.delete', { id: last.id });
    assert.equal(fs.existsSync(receipt(last.id)), false);
    assert.equal(service.jobs.get(last.id), undefined);
    assert.ok(fs.existsSync(lastOutput), 'nothing else is removed then');
  } finally {
    registry.setTaskDataReclaimer(undefined);
    registry.setAutomationReclaimer(undefined);
  }
  console.log(
    'PASS deleting a task removes the automation receipts and default outputs it left, never a chosen folder',
  );
}
async function providerMigrationKeepsUserIds(version) {
  const { getAndInitializeProviders } = load(
    definition('main/helpers/providerManager.ts'),
  );
  const { saveProviderList } = load(
    definition('main/helpers/providerPersistence.ts'),
  );
  const kind = 'translation';
  const id = 'indexTranslate';
  const custom = {
    id,
    type: 'openai',
    name: 'Index via OpenAI',
    isAi: true,
    apiUrl: 'http://127.0.0.1:8081/v1',
    apiKey: 'fixture',
    modelName: 'custom-alias',
    batchSize: 7,
    batchConcurrency: 3,
  };
  const primary = { ...custom, id: 'primary', fallbackProviderIds: [id] };
  const read = () => store.get('translationProviders');
  store.set('providerVersion', version);
  store.set('translationProviders', [primary, custom]);
  handlers.set('getTranslationProviders', getAndInitializeProviders);
  handlers.set('setTranslationProviders', (_, request) =>
    saveProviderList(request, read, (list) =>
      store.set('translationProviders', list),
    ),
  );

  const migrated = await getAndInitializeProviders();
  assert.equal(store.get('providerVersion'), 28);
  assert.deepEqual(await getAndInitializeProviders(), migrated);
  const { translation } = await service.call('providers.list', { kind });
  const instances = translation.filter((p) => p.type === 'openai');
  assert.deepEqual(json(instances.map((p) => p.id)), [primary.id, id]);
  assert.deepEqual(json(instances[0].fallbackProviderIds), [id]);
  assert.equal(instances[1].configured, true);
  assert.equal(
    translation.some((p) => p.type === 'googleFree'),
    version < 27,
  );
  assert.equal(
    translation.some((p) => p.type === 'indexTranslate'),
    false,
  );

  await service.call('providers.save', {
    kind,
    provider: { id, name: 'Edited' },
  });
  const edited = read().find((p) => p.id === id);
  for (const [key, value] of Object.entries({ ...custom, name: 'Edited' })) {
    assert.equal(edited[key], value, key);
  }
  await service.call('providers.delete', { kind, id });
  const remaining = (await service.call('providers.list', { kind }))
    .translation;
  assert.ok(!remaining.some((p) => p.id === id));
  assert.equal(
    remaining.find((p) => p.id === primary.id).fallbackProviderIds,
    undefined,
  );
  handlers.delete('setTranslationProviders');
  handlers.delete('getTranslationProviders');
  configValues.delete('translationProviders');
  configValues.delete('providerVersion');
  console.log(
    'PASS v' + version + ' provider migration keeps user IDs editable',
  );
}

async function main() {
  await providerMigrationKeepsUserIds(27);
  await providerMigrationKeepsUserIds(26);
  const { setTaskRunServiceResolver } = load(
    definition('main/helpers/taskRuns/access.ts'),
  );
  const projectId = 'mixed-review';
  const reviewRun = {
    projectId,
    runId: 'mixed-run',
    status: 'running',
    revision: 1,
    files: [
      {
        fileId: 'ready',
        projection: { uuid: 'ready', subtitleGate: 'review' },
        stages: {
          subtitleReview: {
            id: 'subtitleReview',
            status: 'waiting_review',
            progress: 0,
          },
        },
      },
      {
        fileId: 'working',
        projection: { uuid: 'working' },
        stages: {
          extractSubtitle: {
            id: 'extractSubtitle',
            status: 'running',
            progress: 30,
          },
        },
      },
    ],
  };
  setTaskRunServiceResolver(() => ({
    get: (id) => (id === projectId ? reviewRun : null),
  }));
  items.set(projectId, {
    id: projectId,
    type: 'generateOnly',
    status: 'running',
    currentRunId: reviewRun.runId,
    pipelineFiles: [],
  });
  const held = deferred();
  let cancelled = false;
  const reviewJob = service.jobs.submit('pipeline.run', {}, async (ctx) => {
    ctx.setCancel(() => {
      cancelled = true;
      held.resolve({ cancelled: true });
    });
    return held.promise;
  });
  reviewJob.projectId = projectId;
  try {
    await until(() => reviewJob.status === 'running');
    const result = await service.call('tasks.wait', {
      id: reviewJob.id,
      timeoutMs: 0,
    });
    assert.equal(result.status, 'review');
    assert.equal(result.result.files[0].subtitleGate, 'review');
    assert.equal(
      result.progress[1].stageRuns.extractSubtitle.status,
      'running',
    );
    assert.equal(
      reviewJob.status,
      'running',
      'attention state must not end the background job',
    );
    assert.equal(service.jobs.isActive(reviewJob.id), true);
    assert.equal(
      (await service.call('tasks.get', { id: projectId })).status,
      'review',
    );
    reviewRun.files[0].stages.subtitleReview.status = 'succeeded';
    assert.equal(
      (await service.call('tasks.get', { id: reviewJob.id })).status,
      'running',
    );
    reviewRun.files[0].stages.subtitleReview.status = 'waiting_review';
    reviewRun.status = 'paused';
    assert.notEqual(
      (await service.call('tasks.get', { id: reviewJob.id })).status,
      'review',
    );
    reviewRun.status = 'running';
    await service.call('tasks.cancel', { id: reviewJob.id });
    assert.equal(
      cancelled,
      true,
      'partial review must retain the running files cancellation hook',
    );
  } finally {
    held.resolve({ cancelled: true });
    await service.jobs.wait(reviewJob.id, 1000);
    items.delete(projectId);
    setTaskRunServiceResolver(() => undefined);
  }
  const ai = {
    id: 'chat-ai',
    name: 'Chat AI',
    type: 'openai',
    isAi: true,
    apiUrl: 'https://example.test/v1',
    apiKey: 'test-secret',
    modelName: 'fixture',
    prompt: '${content}',
  };
  const mt = { id: 'mt', name: 'Google', type: 'google', isAi: false };
  const asr = {
    id: 'cloud-asr',
    name: 'ASR',
    type: 'openaiCompatible',
    apiUrl: 'https://example.test/v1',
    apiKey: 'test-secret',
    models: 'whisper-1',
  };
  configValues.set('translationProviders', [
    ai,
    mt,
    { ...ai, id: 'incomplete', apiKey: '' },
  ]);
  configValues.set('asrProviders', [asr]);
  configValues.set('userConfig', {
    transcriptionEngine: 'builtin',
    model: 'base',
    translateProvider: '-1',
    aiSegmentation: true,
    aiCorrection: true,
    speakerDiarization: true,
    dub: { engine: { kind: 'local', modelId: 'uninstalled' }, voice: 'bad' },
    compose: { subtitle: 'hard' },
    manuscriptPath: '/old-manuscript.txt',
    subtitleTranslationStyle: 'conversational',
  });
  handlers.set('getTranslationProviders', () =>
    configValues.get('translationProviders'),
  );
  handlers.set('getAsrProviders', () => configValues.get('asrProviders'));
  handlers.set('getTtsProviders', () => []);
  handlers.set('getSystemInfo', () => ({ modelsInstalled: ['base'] }));
  const providers = await service.call('providers.list', {});
  assert.equal(providers.translation[0].configured, true);
  assert.equal(providers.translation[2].configured, false);
  assert.equal(providers.asr[0].configured, true);
  assert.ok(!JSON.stringify(providers).includes('test-secret'));
  const inputAudio = path.join(root, 'voice.wav');
  const inputSubtitle = path.join(root, 'voice.srt');
  fs.writeFileSync(inputAudio, 'audio fixture');
  fs.writeFileSync(inputSubtitle, '1\n00:00:00,000 --> 00:00:01,000\nHello\n');
  const runPipeline = async (operation, args, options) => {
    const job = await service.call(operation, args, options);
    return service.jobs.wait(job.id, 1000);
  };
  const plain = await runPipeline('transcribe', { files: [inputAudio] });
  assert.equal(plain.status, 'completed', JSON.stringify(plain.error));
  const form = submissions.at(-1).formData;
  assert.equal(form.model, 'base');
  for (const key of ['aiSegmentation', 'aiCorrection', 'speakerDiarization'])
    assert.equal(form[key], false);
  for (const key of ['dub', 'compose', 'manuscriptPath'])
    assert.equal(form[key], undefined);
  assert.equal(form.subtitleTranslationStyle, 'neutral');
  assert.equal(
    form.translateContent,
    undefined,
    'a transcribe-only task is given no output style',
  );
  assert.equal(
    configValues.get('userConfig').aiSegmentation,
    true,
    'saved preferences are not mutated',
  );
  const refined = await runPipeline(
    'transcribe',
    {
      files: [inputAudio],
      config: { aiSegmentation: true, preserveSpeechPauses: true },
    },
    { assistantProviderId: ai.id },
  );
  assert.equal(refined.status, 'completed', JSON.stringify(refined.error));
  assert.equal(submissions.at(-1).formData.refineProvider, ai.id);
  assert.equal(validatedSubmission.formData.refineProvider, ai.id);
  const refinements = [
    { refineProvider: 'missing' },
    { refineProvider: 'mt' },
    { refineProvider: 'incomplete' },
    { refineProvider: 'follow-translation' },
  ];
  for (const config of refinements) {
    const result = await runPipeline(
      'transcribe',
      {
        files: [inputAudio],
        config: { ...config, aiCorrection: true },
      },
      { assistantProviderId: ai.id },
    );
    assert.equal(result.error.code, 'REFINE_PROVIDER_REQUIRED');
    assert.match(result.error.message, /config.refineProvider/);
    assert.equal(
      result.projectId,
      undefined,
      'must not enqueue failed validation',
    );
    assert.deepEqual(json(result.artifacts), []);
    assert.equal(
      fs.existsSync(path.join(root, 'automation/outputs', result.id)),
      false,
    );
  }
  const external = await runPipeline('transcribe', {
    files: [inputAudio],
    config: { aiSegmentation: true },
  });
  assert.equal(
    external.error.code,
    'REFINE_PROVIDER_REQUIRED',
    'external MCP never picks an arbitrary chat provider',
  );
  const paused = await runPipeline('transcribe', {
    files: [inputAudio],
    config: { preserveSpeechPauses: true },
  });
  assert.equal(paused.status, 'completed');
  const selected = await runPipeline('transcribe', {
    files: [inputAudio],
    config: { aiCorrection: true, refineProvider: ai.id },
  });
  assert.equal(selected.status, 'completed');
  const saved = configValues.get('userConfig');
  configValues.set('userConfig', { ...saved, refineProvider: ai.id });
  const preferred = await runPipeline(
    'transcribe',
    {
      files: [inputAudio],
      config: { aiSegmentation: true },
    },
    { assistantProviderId: 'not-a-provider' },
  );
  assert.equal(preferred.status, 'completed');
  assert.equal(submissions.at(-1).formData.refineProvider, ai.id);
  configValues.set('userConfig', { ...saved, refineProvider: 'stale' });
  const stale = await runPipeline(
    'transcribe',
    {
      files: [inputAudio],
      config: { aiSegmentation: true },
    },
    { assistantProviderId: ai.id },
  );
  assert.equal(stale.error.code, 'REFINE_PROVIDER_REQUIRED');
  configValues.set('userConfig', saved);
  const noTranslation = await runPipeline('translate', {
    files: [inputSubtitle],
    targetLanguage: 'zh',
  });
  assert.equal(noTranslation.error.code, 'TRANSLATION_PROVIDER_REQUIRED');
  const mediaTranslation = await runPipeline('translate', {
    files: [inputAudio],
    targetLanguage: 'zh',
    providerId: ai.id,
  });
  assert.equal(mediaTranslation.error.code, 'SUBTITLE_INPUT_REQUIRED');
  const noTarget = await runPipeline('translate', {
    files: [inputSubtitle],
    targetLanguage: 'auto',
    providerId: ai.id,
  });
  assert.equal(noTarget.error.code, 'TARGET_LANGUAGE_REQUIRED');
  const cloudTranscription = await runPipeline('transcribe', {
    files: [inputAudio],
    engine: 'cloud',
    model: 'whisper-1',
    providerId: asr.id,
  });
  assert.equal(cloudTranscription.status, 'completed');
  assert.equal(submissions.at(-1).formData.asrProviderId, asr.id);
  const cloud = await runPipeline('pipeline.run', {
    files: [inputAudio],
    engine: 'cloud',
    model: 'whisper-1',
    providerId: ai.id,
    targetLanguage: 'zh',
    config: { asrProviderId: asr.id, aiCorrection: true },
  });
  assert.equal(cloud.status, 'completed');
  assert.equal(submissions.at(-1).formData.asrProviderId, asr.id);
  assert.equal(submissions.at(-1).formData.translateProvider, ai.id);
  assert.equal(submissions.at(-1).formData.refineProvider, ai.id);
  assert.equal(
    submissions.at(-1).formData.translateContent,
    'onlyTranslate',
    'saved preferences without an output style still yield one for a translating task',
  );
  const mismatch = await runPipeline('transcribe', {
    files: [inputAudio],
    providerId: ai.id,
  });
  assert.equal(mismatch.error.code, 'PROVIDER_ROLE_MISMATCH');
  for (const [code, expected] of [
    ['DOWNLOAD_PIPELINE_ASR_REQUIRED', 'ASR_DEPENDENCY_REQUIRED'],
    ['DOWNLOAD_PIPELINE_SPEAKERS_REQUIRED', 'SPEAKER_MODEL_REQUIRED'],
    ['DOWNLOAD_PIPELINE_TTS_REQUIRED', 'TTS_DEPENDENCY_REQUIRED'],
    ['DOWNLOAD_PIPELINE_VOICE_REQUIRED', 'TTS_VOICE_REQUIRED'],
    ['DOWNLOAD_PIPELINE_TTS_LANGUAGE_REQUIRED', 'TTS_LANGUAGE_UNSUPPORTED'],
    [
      'DOWNLOAD_PIPELINE_TRANSLATION_STYLE_REQUIRED',
      'TRANSLATION_STYLE_PROVIDER_REQUIRED',
    ],
    ['DOWNLOAD_PIPELINE_COMPOSE_REQUIRED', 'COMPOSE_CONFIG_INVALID'],
  ]) {
    dependencyFailure = code;
    const prior = submissions.length;
    const failed = await runPipeline('transcribe', { files: [inputAudio] });
    assert.equal(failed.error.code, expected);
    assert.ok(failed.error.message.length > expected.length + 20);
    assert.equal(submissions.length, prior);
    assert.equal(
      fs.existsSync(path.join(root, 'automation/outputs', failed.id)),
      false,
    );
  }
  dependencyFailure = undefined;
  console.log(
    'PASS pipeline provider resolution, isolated defaults, dependency errors and provider discovery',
  );
  items.clear();
  assert.ok(
    !(await service.call('settings.get', {})).settings.proxyUrl.includes(
      'privatepass',
    ),
  );
  handlers.set('optimizeSubtitle', (_event, payload) => {
    assert.equal(payload.mode, 'transcript');
    return { success: true, text: sourceText };
  });
  const optimized = await service.call('subtitles.optimize', {
    sourceText,
    providerId: 'fixture',
    mode: 'source',
  });
  assert.equal(
    (await service.jobs.wait(optimized.id, 1000)).result.text,
    sourceText,
  );
  // Windows 对「已存在的卷根」（F:\）调用 mkdir 会抛 EPERM，即使带 recursive: true（issue #590）。
  // CLI / MCP 把输出写到盘符根目录时不能因此被拒绝：把一个已存在的目录当作卷根，
  // 让 fs.mkdirSync 对它抛同样的 EPERM，其余路径照常。
  const volumeRoot = fs.mkdtempSync(path.join(root, 'volume-root-'));
  const deniedDirectory = path.join(volumeRoot, 'denied');
  const realMkdirSync = fs.mkdirSync;
  fs.mkdirSync = (target, mkdirOptions) => {
    const directory = path.resolve(String(target));
    if (directory === volumeRoot || directory === deniedDirectory)
      throw Object.assign(
        new Error(`EPERM: operation not permitted, mkdir '${target}'`),
        { code: 'EPERM', syscall: 'mkdir', path: String(target) },
      );
    return realMkdirSync(target, mkdirOptions);
  };
  try {
    // 带 outputPath 的操作：assertOutput 要确保父目录存在，卷根本身已经存在
    let exportPayload;
    handlers.set('glossaries:export', (_event, payload) => {
      exportPayload = payload;
      return { success: true };
    });
    const exportTarget = path.join(volumeRoot, 'glossary.csv');
    await service.call('glossaries.export', {
      glossaryId: 'fixture',
      format: 'csv',
      outputPath: exportTarget,
    });
    assert.equal(exportPayload.outputPath, exportTarget);

    // subtitles.write 直接写到卷根；目录确实不存在时仍会被创建
    const cues = [{ startMs: 0, endMs: 1000, text: sourceText }];
    const atRoot = path.join(volumeRoot, 'edited.srt');
    await service.call('subtitles.write', { filePath: atRoot, cues });
    assert.ok(fs.readFileSync(atRoot, 'utf8').includes(sourceText));
    const nested = path.join(volumeRoot, 'new', 'folder', 'nested.srt');
    await service.call('subtitles.write', { filePath: nested, cues });
    assert.ok(fs.existsSync(nested));

    // Only an existing directory may bypass mkdir; keep genuine failures.
    const deniedTarget = path.join(deniedDirectory, 'denied.csv');
    await assert.rejects(
      service.call('glossaries.export', {
        glossaryId: 'fixture',
        format: 'csv',
        outputPath: deniedTarget,
      }),
      { code: 'EPERM', syscall: 'mkdir', path: deniedDirectory },
    );
    assert.equal(exportPayload.outputPath, exportTarget);
    assert.ok(!fs.existsSync(deniedDirectory));

    await assert.rejects(
      service.call('subtitles.write', {
        filePath: path.join(atRoot, 'blocked.srt'),
        cues,
      }),
      { code: 'EEXIST', syscall: 'mkdir', path: atRoot },
    );
    assert.ok(fs.readFileSync(atRoot, 'utf8').includes(sourceText));
  } finally {
    fs.mkdirSync = realMkdirSync;
  }
  console.log(
    'PASS outputs written directly in a drive root (Windows mkdir EPERM)',
  );
  handlers.set('dubbing:loadSubtitle', () => ({ success: true, data: {} }));
  const wave = path.join(root, 'retained.wav');
  fs.writeFileSync(wave, 'partial');
  handlers.set('dubbing:start', () => ({
    success: true,
    data: {
      doneCount: 1,
      failedIndexes: [1],
      cues: [{ wavPath: wave, text: sourceText }],
    },
  }));
  const dub = await service.call('dubbing.run', {
    sessionId: 'fixture',
    config: {
      engine: { kind: 'cloud', providerId: 'fixture' },
      voice: 'alloy',
    },
  });
  const failed = await service.jobs.wait(dub.id, 1000);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'DUBBING_CUES_FAILED');
  assert.equal(failed.result.data.doneCount, 1);
  assert.equal(failed.result.data.cues[0].text, sourceText);
  assert.ok(failed.artifacts.some((a) => a.path === wave));
  assert.equal(
    JSON.parse(
      fs.readFileSync(path.join(root, 'automation/jobs', dub.id + '.json')),
    ).result.data.doneCount,
    1,
  );
  for (let n = 1; n <= 5; n++)
    items.set(`history-${n}`, {
      id: `history-${n}`,
      type: 'proofread',
      status: 'done',
      createdAt: n,
      updatedAt: n,
    });
  assert.deepEqual(
    json(
      (await service.call('tasks.list', { limit: 2 })).desktop.map((t) => t.id),
    ),
    ['history-5', 'history-4'],
  );
  items.set('retry-project', {
    id: 'retry-project',
    type: 'generateOnly',
    status: 'interrupted',
    pipelineFiles: [],
    configSnapshot: {},
  });
  const retry = await service.call('tasks.retry', {
    id: 'retry-project',
    requestId: 'retry-key',
  });
  await until(() => runs.has('retry-project'));
  assert.equal(
    (
      await service.call('tasks.retry', {
        id: 'retry-project',
        requestId: 'retry-key',
      })
    ).id,
    retry.id,
  );
  await assert.rejects(
    service.call('tasks.retry', {
      id: 'different-project',
      requestId: 'retry-key',
    }),
    /REQUEST_CONFLICT/,
  );
  // Simulate the shared processor's controller being aborted by desktop IPC.
  runs.get('retry-project').abort();
  runs.delete('retry-project');
  assert.equal((await service.jobs.wait(retry.id, 1000)).status, 'cancelled');
  await deletedTasksTakeTheirAutomationDataAlong();
  const listeners = automationEvents.listenerCount('event');
  const media = [];
  for (const [operation, channel] of [
    ['media.trim', 'toolbox:trimProgress'],
    ['media.extract-audio', 'toolbox:audioProgress'],
    ['media.compress', 'toolbox:compressProgress'],
    ['media.gif', 'toolbox:gifProgress'],
  ]) {
    const gate = deferred();
    const job = service.jobs.submit(operation, {}, () => gate.promise);
    media.push({ gate, job, channel });
  }
  await until(() => media.every(({ job }) => job.status === 'running'));
  for (const { job, channel } of media) {
    automationEvents.emit('event', channel, { jobId: 'other', percent: 99 });
    assert.equal(job.progress, undefined);
    automationEvents.emit('event', channel, { jobId: job.id, percent: 42 });
    assert.equal(job.progress.data[0].percent, 42);
  }
  const downloadGate = deferred();
  handlers.set('downloadCt2Model', () => downloadGate.promise);
  const model = await service.call('models.install', {
    engine: 'fasterWhisper',
    model: 'tiny',
  });
  await until(() => model.status === 'running');
  automationEvents.emit('event', 'downloadProgress', 'ct2:other', 0.5);
  assert.equal(model.progress, undefined);
  automationEvents.emit('event', 'downloadProgress', 'ct2:tiny', 0.5);
  assert.equal(model.progress.data[1], 0.5);
  automationEvents.emit('event', 'modelDownloadDetail', 'ct2:tiny', {
    downloaded: 50,
    total: 100,
  });
  assert.equal(model.progress.data[1].downloaded, 50);
  const composeGate = deferred();
  handlers.set('subtitleMerge:startMerge', () => composeGate.promise);
  const compose = await service.call('compose.run', {
    videoPath: '/v.mp4',
    subtitlePath: '/s.srt',
  });
  await until(() => compose.status === 'running');
  automationEvents.emit('event', 'compose:queue', [
    { id: 'foreign', requestId: 'other' },
    { id: 'queue-id', requestId: compose.id, status: 'running' },
  ]);
  assert.equal(compose.progress.data[0].id, 'queue-id');
  automationEvents.emit('event', 'subtitleMerge:progress', {
    jobId: 'foreign',
    percent: 98,
  });
  assert.equal(compose.progress.channel, 'compose:queue');
  automationEvents.emit('event', 'subtitleMerge:progress', {
    jobId: 'queue-id',
    percent: 24,
  });
  assert.equal(compose.progress.data[0].percent, 24);
  for (const { gate } of media) gate.resolve({ success: true });
  downloadGate.resolve({ success: true });
  composeGate.resolve({ success: true });
  await Promise.all(
    [...media.map((m) => m.job), model, compose].map((j) =>
      service.jobs.wait(j.id, 1000),
    ),
  );
  assert.equal(automationEvents.listenerCount('event'), listeners);
  const errored = service.jobs.submit('media.trim', {}, async () => {
    throw new Error('fixture processing failure');
  });
  assert.equal((await service.jobs.wait(errored.id, 1000)).status, 'failed');
  assert.equal(automationEvents.listenerCount('event'), listeners);
  const cancelGate = deferred();
  const cancellable = service.jobs.submit('media.gif', {}, async (ctx) => {
    ctx.setCancel(() => cancelGate.resolve({ cancelled: true }));
    return cancelGate.promise;
  });
  await until(() => cancellable.status === 'running');
  await service.jobs.cancel(cancellable.id);
  assert.equal(
    (await service.jobs.wait(cancellable.id, 1000)).status,
    'cancelled',
  );
  assert.equal(automationEvents.listenerCount('event'), listeners);
  const before = JSON.stringify(model.progress);
  automationEvents.emit('event', 'downloadProgress', 'ct2:tiny', 1);
  assert.equal(JSON.stringify(model.progress), before);
  const downloader = load(
    definition('main/helpers/pythonRuntime/downloader.ts'),
  );
  const runtime = downloader.getPyEngineDownloader('faster-whisper');
  const server = load(definition('main/automation/server.ts'));
  await server.startAutomationServer();
  now += 6 * 60 * 1000;
  runtime.isOperating = true;
  tick();
  assert.equal(quitCount, 0);
  runtime.isOperating = false;
  for (const status of ['downloading', 'extracting', 'verifying']) {
    runtime.core.getProgress = () => ({ status });
    tick();
    assert.equal(quitCount, 0);
  }
  runtime.core.getProgress = () => ({ status: 'done' });
  tick();
  assert.equal(quitCount, 1);
  electronApp.emit('will-quit');
  console.log(
    'Automation review regressions passed: content/URL redaction, transcript mode, partial dubbing failure, shared cancellation, retry replay, newest history, progress isolation/cleanup and runtime idle guard.',
  );
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  electronApp.emit('will-quit');
});
