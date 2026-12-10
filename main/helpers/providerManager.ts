import { Provider, PROVIDER_TYPES } from '../../types/provider';
import { store } from './store';
import { logMessage } from './logger';
import { assertProviderList } from '../../types/providerPersistence';
import {
  migrateProviders,
  normalizeFallbackProviderIds,
} from './providerMigration';

// v21：默认提示词升级为 src/tr 回显协议 + echoAnchoring 字段默认开启（openspec: ai-translation-alignment）
// v22：思考模式开关 enableThinking 默认关闭（= 主动禁用思考，openspec: ai-thinking-mode-control）
// v23：新增独立的 Qwen-MT 机器翻译服务商
// v24：同 type 服务实例与任务内回退链
// v25：AI 翻译默认批次与并发调优；AI 断句复用服务商并发配置
// v26：新增有道免费翻译 youdaoFree；autoFree 未自定义的旧默认回退链改为有道在前
// v27：Gemini 默认模型 gemini-2.0-flash 已下线，仍使用旧默认值的配置改为 gemini-3.6-flash
// v28：新增 OpenRouter 翻译服务商
const CURRENT_PROVIDER_VERSION = 28;

function ensureOpenRouterPreset(providers: Provider[]): Provider[] {
  if (providers.some((provider) => provider.type === 'openrouter')) {
    return providers;
  }
  const preset = PROVIDER_TYPES.find((type) => type.id === 'openrouter')!;
  const ids = new Set(providers.map((provider) => provider.id));
  let id = preset.id;
  for (let suffix = 1; ids.has(id); suffix++) id = `${preset.id}_${suffix}`;
  return [
    ...providers,
    {
      id,
      name: preset.name,
      type: preset.id,
      isAi: true,
      ...Object.fromEntries(
        preset.fields
          .filter((field) => field.defaultValue !== undefined)
          .map((field) => [field.key, field.defaultValue]),
      ),
    },
  ];
}

export async function getAndInitializeProviders(): Promise<Provider[]> {
  try {
    const stored = store.get('translationProviders');
    const savedProviders = stored === undefined ? [] : stored;
    assertProviderList(savedProviders);
    const savedVersion = store.get('providerVersion');
    // 如果是新安装或已经是最新版本，直接初始化
    if (savedProviders.length === 0) {
      logMessage('Initializing default providers', 'info');
      return initializeDefaultProviders();
    }

    // v28 only adds a preset. Do not rerun historical migrations for v27 data.
    if (savedVersion === 27 || savedVersion === CURRENT_PROVIDER_VERSION) {
      const normalizedProviders = normalizeFallbackProviderIds(savedProviders);
      const reconciledProviders = ensureOpenRouterPreset(normalizedProviders);
      if (reconciledProviders !== savedProviders) {
        store.set('translationProviders', reconciledProviders);
      }
      if (savedVersion !== CURRENT_PROVIDER_VERSION) {
        store.set('providerVersion', CURRENT_PROVIDER_VERSION);
      }
      return reconciledProviders;
    }

    // 需要迁移的情况
    logMessage('Migrating providers', 'info');
    const migratedProviders = ensureOpenRouterPreset(
      migrateProviders(savedProviders),
    );
    store.set('translationProviders', migratedProviders);
    store.set('providerVersion', CURRENT_PROVIDER_VERSION);

    return migratedProviders;
  } catch (error) {
    logMessage(`Error initializing providers: ${error.message}`, 'error');
    throw error;
  }
}

function initializeDefaultProviders(): Provider[] {
  const providers = PROVIDER_TYPES.filter((type) => type.isBuiltin).map(
    (type) => ({
      id: type.id,
      name: type.name,
      type: type.id,
      isAi: type.isAi || false,
      ...Object.fromEntries(
        type.fields
          .filter((field) => field.defaultValue !== undefined)
          .map((field) => [field.key, field.defaultValue]),
      ),
    }),
  );

  store.set('translationProviders', providers);
  store.set('providerVersion', CURRENT_PROVIDER_VERSION);
  return providers;
}
