import {
  cloneProviderForFallback,
  isProviderConfigured,
  nextProviderInstanceName,
  PROVIDER_TYPES,
  type Provider,
  type ProviderType,
} from '../types/provider';
import {
  migrateProviders,
  normalizeFallbackProviderIds,
  resolveProviderFallbacks,
} from '../main/helpers/providerMigration';
import {
  ProviderFallbackExhaustedError,
  ProviderFallbackRunner,
} from '../main/translate/services/providerFallback';
import { isFallbackEligibleError } from '../main/translate/utils/error';
import { isFallbackProviderInstance } from '../renderer/lib/providerUtils';
import { ParameterProcessor } from '../main/helpers/parameterProcessor';
import fs from 'fs';
import path from 'path';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function provider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'primary',
    name: 'Primary',
    type: 'openai',
    isAi: true,
    apiKey: 'primary-key',
    apiUrl: 'https://example.test/v1',
    modelName: 'test-model',
    ...overrides,
  };
}

async function testRunnerSwitchesAndSticks() {
  const primary = provider();
  const backup = provider({
    id: 'backup',
    name: 'Backup',
    apiKey: 'backup-key',
  });
  const otherType = provider({ id: 'gemini', type: 'Gemini', name: 'Gemini' });
  const calls: string[] = [];
  let primaryCalls = 0;
  const runner = new ProviderFallbackRunner({
    primary,
    fallbacks: [backup, otherType],
    resolveTranslator: (candidate) => async () => {
      calls.push(candidate.id);
      if (candidate.id === primary.id && primaryCalls++ === 0) {
        throw new Error('HTTP 429 quota exceeded');
      }
      return `ok:${candidate.id}`;
    },
    log: () => undefined,
  });

  const first = await runner.run((candidate, translator) =>
    translator('text', candidate, 'en', 'zh'),
  );
  const second = await runner.run((candidate, translator) =>
    translator('text', candidate, 'en', 'zh'),
  );

  assert(first === 'ok:backup', 'first request should use backup');
  assert(second === 'ok:backup', 'runner should stick to successful backup');
  assert(
    JSON.stringify(calls) === JSON.stringify(['primary', 'backup', 'backup']),
    'unexpected call order',
  );
}

async function testRunnerDoesNotSwitchForBadRequest() {
  const primary = provider();
  const backup = provider({ id: 'backup', name: 'Backup' });
  let backupCalled = false;
  const runner = new ProviderFallbackRunner({
    primary,
    fallbacks: [backup],
    resolveTranslator: (candidate) => async () => {
      if (candidate.id === backup.id) backupCalled = true;
      throw new Error('HTTP 400 unsupported language');
    },
    log: () => undefined,
  });

  let failed = false;
  try {
    await runner.run((candidate, translator) =>
      translator('text', candidate, 'en', 'xx'),
    );
  } catch {
    failed = true;
  }
  assert(failed, 'bad request should fail');
  assert(!backupCalled, 'bad request must not switch provider');
}

async function testConcurrentFailuresNotifyOnce() {
  const primary = provider();
  const backup = provider({ id: 'backup', name: 'Backup' });
  let fallbackEvents = 0;
  const runner = new ProviderFallbackRunner({
    primary,
    fallbacks: [backup],
    resolveTranslator: (candidate) => async () => {
      await Promise.resolve();
      if (candidate.id === primary.id) throw new Error('HTTP 429 rate limit');
      return 'ok';
    },
    onFallback: () => {
      fallbackEvents += 1;
    },
    log: () => undefined,
  });

  const results = await Promise.all([
    runner.run((candidate, translator) =>
      translator('first', candidate, 'en', 'zh'),
    ),
    runner.run((candidate, translator) =>
      translator('second', candidate, 'en', 'zh'),
    ),
  ]);
  assert(
    results.every((result) => result === 'ok'),
    'backup should succeed',
  );
  assert(fallbackEvents === 1, 'concurrent failures should notify only once');
}

async function testExhaustionPreservesLastError() {
  const primary = provider();
  const backup = provider({ id: 'backup', name: 'Backup' });
  const runner = new ProviderFallbackRunner({
    primary,
    fallbacks: [backup],
    resolveTranslator: (candidate) => async () => {
      throw new Error(`HTTP 429 ${candidate.id}`);
    },
    log: () => undefined,
  });

  let firstError: unknown;
  let secondError: unknown;
  try {
    await runner.run((candidate, translator) =>
      translator('text', candidate, 'en', 'zh'),
    );
  } catch (error) {
    firstError = error;
  }
  try {
    await runner.run((candidate, translator) =>
      translator('text', candidate, 'en', 'zh'),
    );
  } catch (error) {
    secondError = error;
  }

  assert(
    firstError instanceof ProviderFallbackExhaustedError,
    'all failed providers should produce an exhausted error',
  );
  assert(
    secondError === firstError,
    'later calls should preserve terminal error',
  );
  assert(
    firstError.causeError instanceof Error &&
      firstError.causeError.message === 'HTTP 429 backup',
    'exhausted error should preserve the final provider error',
  );
}

function testErrorClassifier() {
  assert(
    isFallbackEligibleError(new Error('HTTP 429 quota exceeded')),
    '429 should fallback',
  );
  assert(
    isFallbackEligibleError(new Error('fetch failed')),
    'network failure should fallback',
  );
  for (const status of [401, 403, 408, 500, 503]) {
    assert(
      isFallbackEligibleError(new Error(`HTTP ${status}`)),
      `HTTP ${status} should fallback`,
    );
  }
  assert(
    isFallbackEligibleError(new Error('Access denied')),
    'access denied should fallback when a service strips its HTTP status',
  );
  assert(
    isFallbackEligibleError(new Error('网络连接失败')),
    'localized network failure should fallback',
  );
  assert(
    isFallbackEligibleError(new Error('APIKEY余额不足')),
    'localized balance failure should fallback',
  );
  assert(
    !isFallbackEligibleError(new Error('unsupported language')),
    'language failure should not fallback',
  );
  assert(
    !isFallbackEligibleError(new Error('TASK_CANCELLED')),
    'cancel should not fallback',
  );
  assert(
    !isFallbackEligibleError(new Error('OpenAI API key is required')),
    'missing credentials should not fallback',
  );
  assert(
    !isFallbackEligibleError(new Error('HTTP 400 invalid model')),
    'invalid models should not fallback',
  );
}

async function testFallbackReasonIsSanitized() {
  const secret = 'sk-primary-secret-123456';
  const primary = provider({ apiKey: secret });
  const backup = provider({ id: 'backup', name: 'Backup' });
  let observedReason = '';
  let observedLog = '';
  const runner = new ProviderFallbackRunner({
    primary,
    fallbacks: [backup],
    resolveTranslator: (candidate) => async () => {
      if (candidate.id === primary.id) {
        throw new Error(`HTTP 401 Incorrect API key: ${secret}`);
      }
      return 'ok';
    },
    onFallback: ({ reason }) => {
      observedReason = reason;
    },
    log: (message) => {
      observedLog = message;
    },
  });

  await runner.run((candidate, translator) =>
    translator('text', candidate, 'en', 'zh'),
  );
  assert(
    !observedReason.includes(secret) && observedReason.includes('[redacted]'),
    'fallback event reason should redact credentials',
  );
  assert(
    !observedLog.includes(secret),
    'fallback logs should redact credentials',
  );
}

function testFallbackConfigNormalization() {
  const primary = provider({
    fallbackProviderIds: [
      'primary',
      'missing',
      'other-type',
      'backup',
      'backup',
    ],
  });
  const backup = provider({ id: 'backup', name: 'Backup' });
  const otherType = provider({
    id: 'other-type',
    name: 'Other type',
    type: 'deepseek',
  });
  const malformed = provider({
    id: 'malformed',
    fallbackProviderIds: 'backup' as any,
  });
  const normalized = normalizeFallbackProviderIds([
    primary,
    backup,
    otherType,
    malformed,
  ]);
  const normalizedPrimary = normalized.find(
    (candidate) => candidate.id === primary.id,
  )!;

  assert(
    JSON.stringify(normalizedPrimary.fallbackProviderIds) ===
      JSON.stringify(['backup']),
    'normalization should remove invalid and duplicate fallback ids',
  );
  assert(
    normalized.find((candidate) => candidate.id === malformed.id)
      ?.fallbackProviderIds === undefined,
    'malformed fallback config should be removed',
  );
  assert(
    JSON.stringify(
      resolveProviderFallbacks(normalized, normalizedPrimary).map(
        (candidate) => candidate.id,
      ),
    ) === JSON.stringify(['backup']),
    'runtime resolution should preserve valid same-type order',
  );
}

function testMigrationPreservesProviderInstances() {
  const oldProviders: Provider[] = [
    provider({
      id: 'deepseek',
      name: 'DeepSeek',
      type: 'deepseek',
      fallbackProviderIds: ['deepseek-backup'],
    }),
    provider({
      id: 'deepseek-backup',
      name: 'DeepSeek Backup',
      type: 'deepseek',
    }),
    provider({ id: 'openai-a', name: 'OpenAI A', type: 'openai' }),
    provider({ id: 'openai-b', name: 'OpenAI B', type: 'openai' }),
  ];
  const migrated = migrateProviders(oldProviders);
  const ids = migrated.map((candidate) => candidate.id);

  assert(
    ids.filter((id) => id === 'deepseek').length === 1 &&
      ids.filter((id) => id === 'deepseek-backup').length === 1,
    'migration should preserve duplicate built-in instances exactly once',
  );
  assert(
    ids.filter((id) => id === 'openai-a').length === 1 &&
      ids.filter((id) => id === 'openai-b').length === 1,
    'migration should preserve custom OpenAI instances exactly once',
  );
  assert(
    JSON.stringify(
      migrated.find((candidate) => candidate.id === 'deepseek')
        ?.fallbackProviderIds,
    ) === JSON.stringify(['deepseek-backup']),
    'migration should preserve a valid built-in fallback chain',
  );
}

function testOpenRouterPresetMigration() {
  const original = provider({ id: 'custom-openai', name: 'Custom' });
  const migrated = migrateProviders([original]);
  const openrouter = migrated.find(
    (candidate) => candidate.id === 'openrouter',
  );
  assert(openrouter, 'migration should add the OpenRouter preset');
  assert(
    openrouter.type === 'openrouter' &&
      openrouter.apiUrl === 'https://openrouter.ai/api/v1' &&
      !isProviderConfigured(openrouter),
    'OpenRouter should have its endpoint but require a key and model',
  );
  assert(
    isProviderConfigured({
      ...openrouter,
      apiKey: 'openrouter-key',
      modelName: 'openai/gpt-4.1-mini',
    }),
    'OpenRouter should be configured after a key and model are provided',
  );
  const preserved = migrated.find((candidate) => candidate.id === original.id);
  assert(
    preserved?.apiUrl === original.apiUrl &&
      preserved?.apiKey === original.apiKey &&
      preserved?.modelName === original.modelName,
    'migration must preserve existing custom provider credentials and model',
  );
}

function testDeepLXGetsConservativeRateLimitDefault() {
  const migrated = migrateProviders([
    provider({
      id: 'deeplx',
      name: 'DeepLX',
      type: 'deeplx',
      isAi: false,
      apiUrl: 'http://localhost:1188/translate',
    }),
  ]);
  const deeplx = migrated.find((candidate) => candidate.type === 'deeplx');
  assert(
    deeplx?.requestInterval === 1,
    'DeepLX should get a one-second default request interval',
  );
}

const LEGACY_FREE_CHAIN = 'bingFree,googleFree,deeplx';
const YOUDAO_FIRST_CHAIN = 'youdaoFree,bingFree,googleFree,deeplx';

function templateDefault(typeId: string, key: string): unknown {
  return PROVIDER_TYPES.find((type) => type.id === typeId)?.fields.find(
    (field) => field.key === key,
  )?.defaultValue;
}

async function testGeminiDefaultModelMigration() {
  const retiredModel = 'gemini-2.0-flash';
  const currentModel = 'gemini-3.6-flash';
  const migrated = migrateProviders([
    provider({ id: 'Gemini', type: 'Gemini', modelName: retiredModel }),
    provider({
      id: 'gemini-custom',
      type: 'Gemini',
      modelName: 'gemini-2.5-pro',
    }),
    provider({ id: 'custom-openai', type: 'openai', modelName: retiredModel }),
  ]);
  const gemini = migrated.find((candidate) => candidate.id === 'Gemini');
  assert(gemini, 'migration should retain the Gemini provider');

  const runner = new ProviderFallbackRunner({
    primary: gemini,
    fallbacks: [],
    resolveTranslator: () => async (_text, candidate) => {
      assert(
        candidate.modelName === currentModel,
        `translation should use the supported Gemini model, got ${candidate.modelName}`,
      );
      return 'translated';
    },
    log: () => undefined,
  });
  await runner.run((candidate, translator) =>
    translator('text', candidate, 'en', 'zh'),
  );

  assert(
    templateDefault('Gemini', 'modelName') === currentModel,
    'new Gemini providers should use the supported default model',
  );
  assert(
    migrated.find((candidate) => candidate.id === 'gemini-custom')
      ?.modelName === 'gemini-2.5-pro',
    'migration should preserve other Gemini model selections',
  );
  assert(
    migrated.find((candidate) => candidate.id === 'custom-openai')
      ?.modelName === retiredModel,
    'migration should leave custom OpenAI providers alone',
  );
  assert(
    migrateProviders(migrated).find((candidate) => candidate.id === 'Gemini')
      ?.modelName === currentModel,
    'repeated migration should preserve the replacement model',
  );
}

function testYoudaoFreeProviderDefinition() {
  const youdao = PROVIDER_TYPES.find((type) => type.id === 'youdaoFree');
  assert(youdao, 'youdaoFree should be a provider type');
  assert(
    youdao.isBuiltin === true &&
      youdao.isAi === false &&
      youdao.group === 'free',
    'youdaoFree should be a built-in free machine-translation provider',
  );
  assert(
    youdao.fields.every((field) => !field.required) &&
      !youdao.fields.some((field) =>
        ['apiKey', 'apiSecret', 'appId', 'apiUrl'].includes(field.key),
      ),
    'youdaoFree should need no credentials',
  );
  assert(
    isProviderConfigured({
      id: 'youdaoFree',
      name: 'youdaoFree',
      type: 'youdaoFree',
      isAi: false,
    }),
    'a bare youdaoFree provider counts as configured',
  );
  assert(
    templateDefault('youdaoFree', 'batchSize') === 30 &&
      templateDefault('youdaoFree', 'batchConcurrency') === 2 &&
      templateDefault('youdaoFree', 'requestInterval') === 0.2 &&
      templateDefault('youdaoFree', 'windowMaxRequests') === 0,
    'youdaoFree should default to batch 30, concurrency 2, interval 0.2 s, no window cap',
  );

  assert(
    templateDefault('autoFree', 'fallbackChain') === YOUDAO_FIRST_CHAIN,
    'autoFree should default to Youdao first',
  );
  assert(
    templateDefault('autoFree', 'batchSize') === 10 &&
      templateDefault('autoFree', 'batchConcurrency') === 1 &&
      templateDefault('autoFree', 'requestInterval') === 0.3 &&
      templateDefault('autoFree', 'windowMaxRequests') === 0,
    'autoFree performance defaults must not change',
  );
  assert(
    templateDefault('bingFree', 'batchSize') === 10 &&
      templateDefault('bingFree', 'batchConcurrency') === 1 &&
      templateDefault('bingFree', 'requestInterval') === 0.2 &&
      templateDefault('googleFree', 'batchSize') === 5 &&
      templateDefault('googleFree', 'batchConcurrency') === 1 &&
      templateDefault('googleFree', 'requestInterval') === 0.5,
    'the other free sources keep their request shape',
  );

  for (const language of ['zh', 'en']) {
    const strings = JSON.parse(
      fs.readFileSync(
        path.join(
          process.cwd(),
          'renderer/public/locales',
          language,
          'translateControl.json',
        ),
        'utf8',
      ),
    );
    assert(
      strings.phFallbackChain === YOUDAO_FIRST_CHAIN,
      `${language} fallback chain placeholder should show the default order`,
    );
  }
}

function testProviderBrandIcons() {
  // Every provider is listed with its brand image, and the file really ships
  // in renderer/public (a missing one silently falls back to an emoji).
  const publicDir = path.join(process.cwd(), 'renderer/public');
  for (const type of PROVIDER_TYPES) {
    assert(type.iconImg, `${type.id} should use a brand icon image`);
    assert(
      fs.existsSync(path.join(publicDir, type.iconImg)),
      `${type.id} icon ${type.iconImg} should exist under renderer/public`,
    );
  }
}

function testYoudaoFreeMigration() {
  const autoFree = (overrides: Partial<Provider> = {}): Provider => ({
    id: 'autoFree',
    name: 'autoFree',
    type: 'autoFree',
    isAi: false,
    fallbackChain: LEGACY_FREE_CHAIN,
    batchSize: 10,
    batchConcurrency: 1,
    requestInterval: 0.3,
    windowMaxRequests: 0,
    ...overrides,
  });
  const migratedAutoFree = (overrides: Partial<Provider> = {}) =>
    migrateProviders([autoFree(overrides)]).find(
      (item) => item.type === 'autoFree',
    )!;

  // the untouched legacy default follows the new default, whitespace aside
  assert(
    migratedAutoFree().fallbackChain === YOUDAO_FIRST_CHAIN,
    'the legacy default chain should move to the new default',
  );
  assert(
    migratedAutoFree({ fallbackChain: ' bingFree , googleFree,\tdeeplx ' })
      .fallbackChain === YOUDAO_FIRST_CHAIN,
    'whitespace must not stop the legacy default from migrating',
  );

  // any other chain is the user's choice and stays exactly as it was
  for (const chain of [
    'googleFree,bingFree',
    'bingFree,googleFree',
    'deeplx,googleFree,bingFree',
    'bingFree,googleFree,deeplx,youdaoFree',
    'bingFree',
    YOUDAO_FIRST_CHAIN,
  ]) {
    assert(
      migratedAutoFree({ fallbackChain: chain }).fallbackChain === chain,
      `custom chain "${chain}" should be kept`,
    );
  }
  assert(
    migratedAutoFree({ fallbackChain: undefined }).fallbackChain === undefined,
    'a missing chain is left to the runtime default',
  );

  // performance fields are never touched
  const tuned = migratedAutoFree({
    batchSize: 25,
    batchConcurrency: 3,
    requestInterval: 1.5,
    windowMaxRequests: 20,
  });
  assert(
    tuned.batchSize === 25 &&
      tuned.batchConcurrency === 3 &&
      tuned.requestInterval === 1.5 &&
      tuned.windowMaxRequests === 20,
    'autoFree performance fields should keep the user values',
  );

  // youdaoFree is added with its defaults and nothing else moves
  const bing: Provider = {
    id: 'bingFree',
    name: 'bingFree',
    type: 'bingFree',
    isAi: false,
    batchSize: 7,
    batchConcurrency: 1,
    requestInterval: 0.2,
    windowMaxRequests: 0,
  };
  const input = [autoFree({ fallbackChain: 'googleFree,bingFree' }), bing];
  const migrated = migrateProviders(input);
  const added = migrated.filter((item) => item.type === 'youdaoFree');
  assert(added.length === 1, 'youdaoFree should be added exactly once');
  assert(
    added[0].id === 'youdaoFree' &&
      added[0].isAi === false &&
      added[0].batchSize === 30 &&
      added[0].batchConcurrency === 2 &&
      added[0].requestInterval === 0.2 &&
      added[0].windowMaxRequests === 0,
    'the added youdaoFree should use the template defaults',
  );
  assert(
    migrated.find((item) => item.type === 'bingFree')?.batchSize === 7,
    'other providers keep their settings',
  );

  // an existing youdaoFree keeps its settings; like the other free sources a
  // zero request interval is backfilled with the template default
  const existing = migrateProviders([
    {
      id: 'youdaoFree',
      name: 'youdaoFree',
      type: 'youdaoFree',
      isAi: false,
      batchSize: 12,
      batchConcurrency: 3,
      requestInterval: 0,
      windowMaxRequests: 0,
    },
  ]).find((item) => item.type === 'youdaoFree')!;
  assert(
    existing.batchSize === 12 &&
      existing.batchConcurrency === 3 &&
      existing.requestInterval === 0.2,
    'youdaoFree should join the free request-interval backfill and keep other values',
  );

  // fresh installs are built from the templates
  assert(
    migrateProviders([]).find((item) => item.type === 'autoFree')
      ?.fallbackChain === YOUDAO_FIRST_CHAIN,
    'fresh providers should start with the new default chain',
  );

  // Running the migration again leaves the free sources alone. (Other
  // providers are not stable across runs: Volc and Azure reset their batch
  // size every time, which predates this change.)
  const again = migrateProviders(migrated);
  for (const type of ['autoFree', 'youdaoFree', 'bingFree', 'googleFree']) {
    assert(
      JSON.stringify(again.find((item) => item.type === type)) ===
        JSON.stringify(migrated.find((item) => item.type === type)),
      `${type} should be stable when the migration runs again`,
    );
  }
}

function testAiPerformanceDefaults() {
  const migrated = migrateProviders([
    provider({
      id: 'deepseek',
      name: 'DeepSeek',
      type: 'deepseek',
      batchSize: 1,
      batchConcurrency: 1,
    }),
    provider({
      id: 'ollama',
      name: 'Ollama',
      type: 'ollama',
      batchSize: 10,
      batchConcurrency: 1,
    }),
    provider({
      id: 'deer',
      name: 'DeerAPI',
      type: 'DeerAPI',
      batchSize: 10,
      batchConcurrency: 1,
    }),
    provider({
      id: 'custom',
      name: 'Custom',
      type: 'openai',
      batchSize: 10,
      batchConcurrency: 1,
    }),
    provider({
      id: 'tuned',
      name: 'Tuned',
      type: 'deepseek',
      batchSize: 8,
      batchConcurrency: 3,
    }),
  ]);
  const find = (id: string) => migrated.find((item) => item.id === id)!;

  assert(
    find('deepseek').batchSize === 20 &&
      find('deepseek').batchConcurrency === 2,
    'legacy cloud AI defaults should migrate to 20 lines and concurrency 2',
  );
  assert(
    find('ollama').batchSize === 10 && find('ollama').batchConcurrency === 1,
    'Ollama should keep conservative local-model defaults',
  );
  assert(
    find('deer').batchSize === 20 && find('deer').batchConcurrency === 2,
    'legacy DeerAPI defaults should migrate to cloud AI defaults',
  );
  assert(
    find('custom').batchSize === 20 && find('custom').batchConcurrency === 2,
    'legacy custom OpenAI defaults should migrate to cloud AI defaults',
  );
  assert(
    find('tuned').batchSize === 8 && find('tuned').batchConcurrency === 3,
    'non-default AI performance settings should remain unchanged',
  );

  const deepseekTemplate = PROVIDER_TYPES.find(
    (item) => item.id === 'deepseek',
  )!;
  assert(
    deepseekTemplate.fields.find((field) => field.key === 'batchSize')
      ?.defaultValue === 20,
    'DeepSeek template should expose the optimized batch size',
  );

  const expectedDefaults: Record<string, [number, number]> = {
    ollama: [10, 1],
    deepseek: [20, 2],
    azureopenai: [20, 2],
    DeerAPI: [20, 2],
    Gemini: [20, 1],
    siliconflow: [20, 1],
    qwen: [20, 2],
  };
  for (const [typeId, [batchSize, batchConcurrency]] of Object.entries(
    expectedDefaults,
  )) {
    const type = PROVIDER_TYPES.find((item) => item.id === typeId)!;
    assert(
      type.fields.find((field) => field.key === 'batchSize')?.defaultValue ===
        batchSize &&
        type.fields.find((field) => field.key === 'batchConcurrency')
          ?.defaultValue === batchConcurrency,
      `${typeId} should expose batch defaults ${batchSize}x${batchConcurrency}`,
    );
  }
}

async function testDraftFallbackIsSkipped() {
  const primary = provider({ fallbackProviderIds: ['draft', 'backup'] });
  const draft = provider({ id: 'draft', apiKey: '  ' });
  const backup = provider({ id: 'backup' });
  const providers = [primary, draft, backup];
  assert(
    JSON.stringify(
      resolveProviderFallbacks(providers, primary).map((item) => item.id),
    ) === JSON.stringify(['backup']),
    'runtime resolution should skip draft credentials',
  );
  assert(
    primary.fallbackProviderIds?.includes('draft'),
    'draft should remain editable in the saved chain',
  );
  const calls: string[] = [];
  const runner = new ProviderFallbackRunner({
    primary,
    fallbacks: [
      draft,
      provider({ id: 'missing-url', apiUrl: '' }),
      provider({ id: 'missing-model', modelName: '' }),
      backup,
    ],
    resolveTranslator: (candidate) => async () => {
      calls.push(candidate.id);
      if (candidate.id === primary.id) throw new Error('HTTP 429');
      return 'ok';
    },
    log: () => {},
  });
  await runner.run((candidate, translator) =>
    translator('text', candidate, 'en', 'zh'),
  );
  assert(
    JSON.stringify(calls) === JSON.stringify(['primary', 'backup']),
    'drafts must not block configured fallbacks',
  );
}

function testLocalizedInstanceNames() {
  const existing = [
    { name: 'DeepSeek' },
    { name: 'DeepSeek Backup 1' },
    { name: 'DeepSeek Backup 2' },
  ];
  assert(
    nextProviderInstanceName(existing, 'DeepSeek Backup 1', 'Backup') ===
      'DeepSeek Backup 3',
    'localized suffix should produce a stable root name',
  );
  assert(
    nextProviderInstanceName(
      [{ name: 'baidu' }],
      '\u767e\u5ea6\u7ffb\u8bd1',
      '\u5907\u7528',
    ) === '\u767e\u5ea6\u7ffb\u8bd1 \u5907\u7528 1',
    'localized built-in copies must always have a numbered suffix',
  );
  assert(
    nextProviderInstanceName(
      [{ name: 'DeepSeek Backup 1' }],
      'DeepSeek',
      'Backup',
    ) === 'DeepSeek Backup 2',
    'suffix must remain unique even without a matching root name',
  );
}

function testFallbackBrowsing() {
  const primary = provider({ fallbackProviderIds: ['existing-custom'] });
  const existing = provider({ id: 'existing-custom' });
  const detachedClone = provider({ id: 'provider_openai_detached' });
  const builtinClone = provider({ id: 'qwen-backup', type: 'qwen' });
  const independent = provider({ id: 'openai_123' });
  const providers = [
    primary,
    existing,
    detachedClone,
    builtinClone,
    independent,
  ];
  for (const backup of [existing, detachedClone, builtinClone]) {
    assert(
      isFallbackProviderInstance(providers, backup.id),
      'all fallback browsing entries must preserve the default provider',
    );
  }
  assert(
    !isFallbackProviderInstance(providers, primary.id),
    'primary selection should retain its existing behavior',
  );
  assert(
    !isFallbackProviderInstance(providers, independent.id),
    'independent custom providers should remain selectable as default',
  );
}

function testParameterCompatibilityUsesType() {
  const qwen = provider({ id: 'provider_qwen_copy', type: 'qwen' });
  assert(
    ParameterProcessor.validateParameter('top_k', 10, qwen).isValid,
    'Qwen clones must accept top_k',
  );
  assert(
    ParameterProcessor.validateParameter('enable_thinking', true, qwen).isValid,
    'Qwen clones must accept enable_thinking',
  );
  assert(
    !ParameterProcessor.validateParameter(
      'top_k',
      10,
      provider({ id: 'qwen', type: 'openai' }),
    ).isValid,
    'instance IDs must not grant capabilities of another type',
  );
  assert(
    ParameterProcessor.getSupportedParameters(qwen.type).some(
      (item) => item.key === 'top_k',
    ),
    'supported parameters should use the resolved type',
  );
}

function testCloneClearsCredentials() {
  const source = provider({
    appId: 'app',
    apiSecret: 'secret',
    apiUrl: 'https://example.test/v1',
    modelName: 'model-a',
    fallbackProviderIds: ['old'],
  });
  const typeDefinition: ProviderType = {
    id: 'openai_template',
    name: 'OpenAI API',
    isAi: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', required: true },
      { key: 'appId', label: 'APPID', type: 'password', required: true },
      { key: 'apiSecret', label: 'Secret', type: 'password', required: true },
      { key: 'apiUrl', label: 'URL', type: 'url', required: true },
    ],
  };
  const clone = cloneProviderForFallback(
    source,
    typeDefinition,
    () => 'backup',
  );
  assert(clone.id === 'backup', 'clone should use generated id');
  assert(clone.apiKey === '', 'api key should be cleared');
  assert(clone.appId === '', 'appid should be cleared');
  assert(clone.apiSecret === '', 'api secret should be cleared');
  assert(clone.apiUrl === source.apiUrl, 'endpoint should be copied');
  assert(
    clone.fallbackProviderIds === undefined,
    'fallback chain should not be copied',
  );
}

export async function runProviderFallbackTests() {
  await testRunnerSwitchesAndSticks();
  await testRunnerDoesNotSwitchForBadRequest();
  await testConcurrentFailuresNotifyOnce();
  await testExhaustionPreservesLastError();
  await testFallbackReasonIsSanitized();
  testErrorClassifier();
  testCloneClearsCredentials();
  testFallbackConfigNormalization();
  testMigrationPreservesProviderInstances();
  testOpenRouterPresetMigration();
  await testGeminiDefaultModelMigration();
  testDeepLXGetsConservativeRateLimitDefault();
  testYoudaoFreeProviderDefinition();
  testProviderBrandIcons();
  testYoudaoFreeMigration();
  testAiPerformanceDefaults();
  await testDraftFallbackIsSkipped();
  testLocalizedInstanceNames();
  testFallbackBrowsing();
  testParameterCompatibilityUsesType();
  console.log('provider fallback tests passed');
}

if (require.main === module) {
  runProviderFallbackTests().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
