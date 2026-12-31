import {
  Provider,
  PROVIDER_TYPES,
  TENCENT_DEFAULT_REQUEST_INTERVAL_SECONDS,
  defaultSystemPrompt,
  DEFAULT_AI_BATCH_SIZE,
  DEFAULT_AI_BATCH_CONCURRENCY,
  HISTORICAL_DEFAULT_PROMPTS,
  isProviderConfigured,
} from '../../types/provider';

const FREE_PROVIDER_IDS = [
  'autoFree',
  'youdaoFree',
  'bingFree',
  'googleFree',
  'deeplx',
];
// autoFree 回退链：只迁移仍等于旧默认值的链，用户自定义的链原样保留
const LEGACY_FREE_FALLBACK_CHAIN = 'bingFree,googleFree,deeplx';
const YOUDAO_FREE_FALLBACK_CHAIN = 'youdaoFree,bingFree,googleFree,deeplx';
const LEGACY_AI_BATCH_SIZE = 1;
const LEGACY_AI_BATCH_CONCURRENCY = 1;
const LEGACY_AI_BATCH_DEFAULTS: Record<string, number> = {
  ollama: 10,
  DeerAPI: 10,
  openai: 10,
};

function shouldUpdateSystemPrompt(currentPrompt: string | undefined): boolean {
  if (!currentPrompt) return true;
  const trimmed = currentPrompt.trim();
  if (trimmed === defaultSystemPrompt.trim()) return false;
  return HISTORICAL_DEFAULT_PROMPTS.some(
    (historical) => trimmed === historical.trim(),
  );
}

function withTencentRateLimitDefaults(provider: any): any {
  if (provider.type !== 'tencent') return provider;

  const currentInterval = Number(provider.requestInterval || 0);
  if (currentInterval > 0) return provider;

  return {
    ...provider,
    requestInterval: TENCENT_DEFAULT_REQUEST_INTERVAL_SECONDS,
  };
}

/** 未自定义的旧默认链（忽略空白）改为有道在前的新默认链，其余取值不动。 */
function withYoudaoFreeFallbackChain(provider: any): any {
  if (provider.type !== 'autoFree') return provider;
  if (typeof provider.fallbackChain !== 'string') return provider;
  if (
    provider.fallbackChain.replace(/\s+/g, '') !== LEGACY_FREE_FALLBACK_CHAIN
  ) {
    return provider;
  }
  return { ...provider, fallbackChain: YOUDAO_FREE_FALLBACK_CHAIN };
}

function withGeminiRetiredDefaultModel(provider: any): any {
  if (
    provider.type === 'Gemini' &&
    typeof provider.modelName === 'string' &&
    provider.modelName.trim() === 'gemini-2.0-flash'
  ) {
    return { ...provider, modelName: 'gemini-3.6-flash' };
  }
  return provider;
}

function withFreeRateLimitDefaults(provider: any): any {
  if (!FREE_PROVIDER_IDS.includes(provider.type)) return provider;

  const currentInterval = Number(provider.requestInterval || 0);
  if (currentInterval > 0) return provider;

  const template = PROVIDER_TYPES.find((type) => type.id === provider.type);
  const defaultInterval = template?.fields.find(
    (field) => field.key === 'requestInterval',
  )?.defaultValue;
  if (defaultInterval === undefined) return provider;

  return {
    ...provider,
    requestInterval: defaultInterval,
  };
}

/**
 * Upgrade only values that came from the old AI defaults. Providers do not
 * persist per-field dirty state, so non-legacy values are preserved as user
 * choices.
 */
function withAiPerformanceDefaults(provider: any, template: any): any {
  if (!template.isAi) return provider;

  const templateBatchSize = template.fields.find(
    (field: any) => field.key === 'batchSize',
  )?.defaultValue;
  const templateConcurrency = template.fields.find(
    (field: any) => field.key === 'batchConcurrency',
  )?.defaultValue;
  const batchSize = Number(provider.batchSize);
  const batchConcurrency = Number(provider.batchConcurrency);
  const legacyBatchSize =
    LEGACY_AI_BATCH_DEFAULTS[provider.type] ?? LEGACY_AI_BATCH_SIZE;

  return {
    ...provider,
    ...(templateBatchSize !== undefined &&
      (!Number.isFinite(batchSize) ||
        batchSize < 1 ||
        batchSize === legacyBatchSize) && {
        batchSize: templateBatchSize,
      }),
    ...(templateConcurrency !== undefined &&
      (!Number.isFinite(batchConcurrency) ||
        batchConcurrency < 1 ||
        batchConcurrency === LEGACY_AI_BATCH_CONCURRENCY) && {
        batchConcurrency: templateConcurrency,
      }),
  };
}

/** 预设使用类型名作为实例 ID；CLI/MCP 创建的其他类型实例可能已占用该 ID。 */
function getMissingBuiltinProviders(
  providers: Provider[],
  ids?: string[],
): Provider[] {
  const existingTypes = new Set(providers.map((provider) => provider.type));
  const existingIds = new Set(providers.map((provider) => provider.id));
  return PROVIDER_TYPES.filter(
    (type) =>
      type.isBuiltin &&
      (!ids || ids.includes(type.id)) &&
      !existingTypes.has(type.id) &&
      !existingIds.has(type.id),
  ).map((type) => ({
    id: type.id,
    name: type.name,
    type: type.id,
    isAi: type.isAi || false,
    ...Object.fromEntries(
      type.fields
        .filter((field) => field.defaultValue !== undefined)
        .map((field) => [field.key, field.defaultValue]),
    ),
  }));
}

/** 增量升级只在已有实例之后补入指定预设。 */
export function addMissingBuiltinProviders(
  providers: Provider[],
  ids?: string[],
): Provider[] {
  return [...providers, ...getMissingBuiltinProviders(providers, ids)];
}

/** 将旧服务配置升级为按 `type` 识别的独立实例，并保留同类型重复实例。 */
export function migrateProviders(oldProviders: any[]): Provider[] {
  const knownBuiltinTypeIds = new Set(
    PROVIDER_TYPES.filter((type) => type.isBuiltin).map((type) => type.id),
  );
  const normalized = oldProviders.map((provider) => {
    const legacyType =
      typeof provider?.type === 'string' && provider.type.trim()
        ? provider.type
        : provider?.id;
    return {
      ...provider,
      type: legacyType,
    };
  });

  const builtinProviders = normalized
    .filter((provider) => knownBuiltinTypeIds.has(provider.type))
    .map((provider) => {
      const template = PROVIDER_TYPES.find(
        (type) => type.id === provider.type,
      )!;
      const migrated = {
        ...provider,
        isAi: template.isAi || false,
        batchConcurrency: provider.batchConcurrency || 1,
        ...(provider.type === 'baidu' && { batchSize: 18 }),
        ...(provider.type === 'volc' && { batchSize: 16 }),
        ...(provider.type === 'azure' && { batchSize: 50 }),
        ...(template.isAi && {
          useBatchTranslation: false,
          batchTranslationSize: DEFAULT_AI_BATCH_SIZE,
          systemPrompt: shouldUpdateSystemPrompt(provider.systemPrompt)
            ? defaultSystemPrompt
            : provider.systemPrompt,
          structuredOutput:
            provider.structuredOutput ||
            template.fields.find((field) => field.key === 'structuredOutput')
              ?.defaultValue ||
            'json_object',
          echoAnchoring: provider.echoAnchoring !== false,
          enableThinking: provider.enableThinking === true,
          ...(provider.type === 'ollama' &&
            provider.structuredOutput !== 'disabled' && {
              structuredOutput: 'json_schema',
            }),
        }),
      };
      return withTencentRateLimitDefaults(
        withFreeRateLimitDefaults(
          withYoudaoFreeFallbackChain(
            withAiPerformanceDefaults(
              withGeminiRetiredDefaultModel(migrated),
              template,
            ),
          ),
        ),
      );
    });

  const customProviders = normalized
    .filter((provider) => provider.type === 'openai')
    .map((provider) => ({
      ...provider,
      isAi: true,
      useBatchTranslation: false,
      batchTranslationSize: DEFAULT_AI_BATCH_SIZE,
      batchSize:
        !Number.isFinite(Number(provider.batchSize)) ||
        Number(provider.batchSize) < 1 ||
        Number(provider.batchSize) ===
          (LEGACY_AI_BATCH_DEFAULTS[provider.type] ?? LEGACY_AI_BATCH_SIZE)
          ? DEFAULT_AI_BATCH_SIZE
          : provider.batchSize,
      batchConcurrency:
        !Number.isFinite(Number(provider.batchConcurrency)) ||
        Number(provider.batchConcurrency) < 1 ||
        Number(provider.batchConcurrency) === LEGACY_AI_BATCH_CONCURRENCY
          ? DEFAULT_AI_BATCH_CONCURRENCY
          : provider.batchConcurrency,
      systemPrompt: shouldUpdateSystemPrompt(provider.systemPrompt)
        ? defaultSystemPrompt
        : provider.systemPrompt,
      structuredOutput: provider.structuredOutput || 'json_object',
      echoAnchoring: provider.echoAnchoring !== false,
      enableThinking: provider.enableThinking === true,
    }));

  // 自定义实例虽排在新增预设后面，判重时也必须包含它们。
  return normalizeFallbackProviderIds([
    ...builtinProviders,
    ...getMissingBuiltinProviders(normalized),
    ...customProviders,
  ] as Provider[]);
}

/** 清理跨类型、自引用、重复和已删除实例形成的无效回退项。 */
export function normalizeFallbackProviderIds(
  providers: Provider[],
): Provider[] {
  const list = Array.isArray(providers) ? providers : [];
  let changed = !Array.isArray(providers);
  const typedProviders = list.map((provider) => {
    const legacyType =
      typeof provider?.type === 'string' && provider.type.trim()
        ? provider.type
        : provider?.id;
    if (provider.type === legacyType) return provider;
    changed = true;
    return { ...provider, type: legacyType };
  });
  const byId = new Map(
    typedProviders.map((provider) => [provider.id, provider]),
  );

  const normalized = typedProviders.map((provider) => {
    const raw = provider.fallbackProviderIds;
    if (raw === undefined) return provider;
    if (!Array.isArray(raw)) {
      changed = true;
      const copy = { ...provider };
      delete copy.fallbackProviderIds;
      return copy;
    }

    const seen = new Set<string>();
    const ids: string[] = [];
    for (const rawId of raw) {
      const candidate = byId.get(String(rawId));
      if (
        !candidate ||
        candidate.id === provider.id ||
        candidate.type !== provider.type ||
        seen.has(candidate.id)
      ) {
        continue;
      }
      seen.add(candidate.id);
      ids.push(candidate.id);
    }

    if (
      ids.length === raw.length &&
      ids.every((id, index) => id === raw[index])
    ) {
      return provider;
    }

    changed = true;
    if (ids.length > 0) return { ...provider, fallbackProviderIds: ids };
    const copy = { ...provider };
    delete copy.fallbackProviderIds;
    return copy;
  });

  return changed ? normalized : providers;
}

/** 解析主实例的有序同类型备用实例；备用实例自身的链不会递归展开。 */
export function resolveProviderFallbacks(
  providers: Provider[],
  primary: Provider | undefined,
): Provider[] {
  if (!primary || !Array.isArray(primary.fallbackProviderIds)) return [];
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const seen = new Set<string>();
  return primary.fallbackProviderIds
    .map((id) => byId.get(id))
    .filter((candidate): candidate is Provider => {
      if (
        !candidate ||
        candidate.id === primary.id ||
        !isProviderConfigured(candidate)
      )
        return false;
      if (candidate.type !== primary.type || seen.has(candidate.id)) {
        return false;
      }
      seen.add(candidate.id);
      return true;
    });
}
