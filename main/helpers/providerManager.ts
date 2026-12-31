import { Provider, PROVIDER_TYPES } from '../../types/provider';
import { store } from './store';
import { logMessage } from './logger';
import { assertProviderList } from '../../types/providerPersistence';
import {
  addMissingBuiltinProviders,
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
// v28：新增 Index-Translate 本地翻译服务商（llama.cpp OpenAI 兼容端点）
// v29：新增 Voight 翻译服务商（OpenAI 兼容端点）
const CURRENT_PROVIDER_VERSION = 29;
// v27 起的升级只补新增预设，不重跑早期版本的历史迁移
const PRESETS_ADDED_AFTER_VERSION: Record<number, string[]> = {
  27: ['indexTranslate', 'voight'],
  28: ['voight'],
};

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

    if (savedVersion === CURRENT_PROVIDER_VERSION) {
      const normalizedProviders = normalizeFallbackProviderIds(savedProviders);
      if (normalizedProviders !== savedProviders) {
        store.set('translationProviders', normalizedProviders);
      }
      return normalizedProviders;
    }

    // v27 / v28：只补入之后新增的预设，保留用户已有配置
    const addedPresets = PRESETS_ADDED_AFTER_VERSION[savedVersion];
    if (addedPresets) {
      logMessage(`Migrating providers to v${CURRENT_PROVIDER_VERSION}`, 'info');
      const upgradedProviders = normalizeFallbackProviderIds(
        addMissingBuiltinProviders(savedProviders, addedPresets),
      );
      assertProviderList(upgradedProviders);
      store.set('translationProviders', upgradedProviders);
      store.set('providerVersion', CURRENT_PROVIDER_VERSION);
      return upgradedProviders;
    }

    // 更早版本仍走完整历史迁移
    logMessage('Migrating providers', 'info');
    const migratedProviders = migrateProviders(savedProviders);
    assertProviderList(migratedProviders);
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
