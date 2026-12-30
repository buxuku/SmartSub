import OpenAI from 'openai';
import http from 'http';
import https from 'https';
import { zodResponseFormat } from 'openai/helpers/zod';
import { TranslationResultSchema } from '../translate/constants/schema';
import { ParameterProcessor } from '../helpers/parameterProcessor';
import { ExtendedProvider } from '../../types/provider';
import {
  TaskCancelledError,
  throwIfSignalCancelled,
} from '../helpers/taskContext';
import type { TranslationRequestOptions } from '../translate/types';
import { toSdkRequestOptions } from './sdkRequestOptions';
import {
  isStructuredOutputUnsupportedError,
  resolveStructuredOutputMode,
  runWithStructuredOutputFallback,
  type StructuredOutputMode,
} from './structuredOutputFallback';
import {
  resolveThinkingParams,
  runWithThinkingParamFallback,
  appendNoThinkSoftSwitch,
  extractOpenAIResponseMeta,
} from './thinkingControl';

type OpenAIProvider = {
  apiUrl: string;
  apiKey: string;
  modelName?: string;
  prompt?: string;
  systemPrompt?: string;
  useJsonMode?: boolean; // 保留向后兼容
  structuredOutput?: StructuredOutputMode;
  strictStructuredOutput?: boolean;
  providerType?: string;
  id?: string;
  enableThinking?: boolean;
};

/**
 * OpenAI 兼容服务的健壮性增强：Base URL 规范化 + 结构化输出失败自动回退
 * （回退链已收敛到 structuredOutputFallback.ts，源自 @nightt5879 的 PR #328）。
 */

/**
 * 规范化 OpenAI 兼容服务的 Base URL：
 * - 去除误粘的 /chat/completions 后缀（SDK 会自动拼接）
 * - 对模型详情页 / 模型端点（/models、/models/xxx）给出可读报错
 */
export function normalizeOpenAIBaseURL(apiUrl?: string): string {
  const trimmedUrl = apiUrl?.trim();
  if (!trimmedUrl) {
    throw new Error('OpenAI-compatible API base URL is required');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmedUrl);
  } catch {
    throw new Error(
      'OpenAI-compatible API base URL must start with http:// or https://',
    );
  }

  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new Error(
      'OpenAI-compatible API base URL must start with http:// or https://',
    );
  }

  const normalizedPath = parsedUrl.pathname.replace(/\/+$/, '');
  if (/\/models(\/[^/]+)?$/i.test(normalizedPath)) {
    throw new Error(
      'OpenAI-compatible API base URL looks like a model page or model endpoint. Use the provider API base URL, usually ending in /v1, and put the model id in Model Name.',
    );
  }

  if (/\/chat\/completions$/i.test(normalizedPath)) {
    parsedUrl.pathname =
      normalizedPath.replace(/\/chat\/completions$/i, '') || '/';
  } else {
    parsedUrl.pathname = normalizedPath || '/';
  }
  parsedUrl.hash = '';
  parsedUrl.search = '';

  return parsedUrl.toString().replace(/\/$/, '');
}

/**
 * Convert OpenAIProvider to ExtendedProvider for parameter processing
 */
function toExtendedProvider(provider: OpenAIProvider): ExtendedProvider {
  return {
    id: provider.id || 'unknown',
    name: provider.id || 'Unknown Provider',
    type: provider.providerType || 'openai',
    isAi: true,
    apiKey: provider.apiKey,
    apiUrl: provider.apiUrl,
    modelName: provider.modelName,
    // Include any additional properties from the original provider
    ...provider,
  } as ExtendedProvider;
}

/**
 * 获取特定provider的额外参数 (Enhanced with Parameter Processor)
 */
function getProviderSpecificParams(
  provider: OpenAIProvider,
): Record<string, any> {
  // Convert to ExtendedProvider for parameter processing
  const extendedProvider = toExtendedProvider(provider);

  // 思考模式开关派生参数（openspec: ai-thinking-mode-control D2/D3）：
  // 作为基础参数先注入，自定义参数处理在其上合并（用户显式配置覆盖开关派生值）
  const baseParams: Record<string, any> = {
    ...(resolveThinkingParams(provider) || {}),
  };

  // Process custom parameters if available
  if (extendedProvider.customParameters) {
    console.log('Processing custom parameters for provider:', provider.id);
    const processed = ParameterProcessor.processCustomParameters(
      extendedProvider,
      baseParams,
    );

    // Log parameter processing results
    if (processed.appliedParameters.length > 0) {
      console.log('Applied parameters:', processed.appliedParameters);
    }
    if (processed.skippedParameters.length > 0) {
      console.log('Skipped parameters:', processed.skippedParameters);
    }
    if (processed.validationErrors.length > 0) {
      console.warn('Parameter validation errors:', processed.validationErrors);
    }

    // Return the processed body parameters (headers will be handled separately)
    return processed.body;
  }

  // Fallback to base parameters if no custom parameters
  return baseParams;
}

/**
 * 获取结构化输出配置（未显式配置时按 provider 类型给默认值，保持向后兼容）
 */
function getStructuredOutputMode(
  provider: OpenAIProvider,
): StructuredOutputMode {
  const isGemini =
    provider.providerType === 'gemini' ||
    provider.id === 'Gemini' ||
    provider.apiUrl?.includes('generativelanguage.googleapis.com');
  return resolveStructuredOutputMode(
    provider,
    isGemini ? 'json_schema' : 'json_object',
  );
}

/**
 * 获取自定义HTTP头部参数
 */
function getCustomHeaders(provider: OpenAIProvider): Record<string, string> {
  const extendedProvider = toExtendedProvider(provider);

  if (extendedProvider.customParameters) {
    const processed = ParameterProcessor.processCustomParameters(
      extendedProvider,
      {},
    );

    // Convert header values to strings for HTTP headers
    const headers: Record<string, string> = {};
    Object.entries(processed.headers).forEach(([key, value]) => {
      headers[key] = String(value);
    });

    return headers;
  }

  return {};
}

/**
 * 创建基础请求参数 (Enhanced with Parameter Processor)
 */
function createBaseParams(text: string | string[], provider: OpenAIProvider) {
  // L2 软开关（openspec: ai-thinking-mode-control D5）：
  // 参数路径不可用（未命中映射/已缓存拒绝）且型号为 qwen3 时追加 /no_think
  const sysPrompt = appendNoThinkSoftSwitch(
    provider.systemPrompt || 'You are a professional subtitle translation tool',
    provider,
  );
  const userPrompt = Array.isArray(text) ? text.join('\n') : text;

  const baseParams = {
    model: provider.modelName,
    messages: [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: userPrompt },
    ] as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
    temperature: 0.3,
    stream: false,
    ...getProviderSpecificParams(provider),
  };

  return baseParams;
}

/**
 * 使用JSON Schema方式调用API（支持结构化解析）；失败由共享回退链降级
 *
 * 传入动态批次 schema 时走原生 response_format（zod 无法表达运行时生成的
 * 键集合，design D3）；未传时保持 zodResponseFormat 旧行为。
 */
async function callWithJsonSchema(
  openai: OpenAI,
  baseParams: any,
  options?: TranslationRequestOptions,
): Promise<string | undefined> {
  const dynamicSchema = options?.responseJsonSchema;
  if (dynamicSchema) {
    console.log('Using JSON Schema API with dynamic batch schema');
    await options?.beforeRequest?.();
    throwIfSignalCancelled(options?.signal);
    const completion = (await openai.chat.completions.create(
      {
        ...baseParams,
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'subtitle_translation',
            strict: true,
            schema: dynamicSchema,
          },
        },
      },
      toSdkRequestOptions(options),
    )) as OpenAI.Chat.Completions.ChatCompletion;
    throwIfSignalCancelled(options?.signal);
    options?.onResponseMeta?.(extractOpenAIResponseMeta(completion));
    return completion?.choices?.[0]?.message?.content?.trim();
  }

  console.log('Using JSON Schema API with zod schema');
  await options?.beforeRequest?.();
  throwIfSignalCancelled(options?.signal);
  const completion = await openai.beta.chat.completions.parse(
    {
      ...baseParams,
      response_format: zodResponseFormat(
        TranslationResultSchema,
        'translation',
      ),
    },
    toSdkRequestOptions(options),
  );

  console.log('JSON Schema completion:', completion?.choices);
  throwIfSignalCancelled(options?.signal);
  options?.onResponseMeta?.(extractOpenAIResponseMeta(completion));
  const parsed = completion?.choices?.[0]?.message?.parsed;
  if (parsed && typeof parsed === 'object') {
    return JSON.stringify(parsed);
  }
  return parsed ? String(parsed) : undefined;
}

/**
 * 使用标准OpenAI API（json_object和disabled模式）；失败由共享回退链降级
 */
async function callWithStandardAPI(
  openai: OpenAI,
  baseParams: any,
  structuredOutputMode: StructuredOutputMode,
  options?: TranslationRequestOptions,
): Promise<string | undefined> {
  console.log(
    `Using standard OpenAI-compatible API with mode: ${structuredOutputMode}`,
  );

  const requestParams: any = { ...baseParams };
  if (structuredOutputMode === 'json_object') {
    requestParams.response_format = { type: 'json_object' };
  }

  await options?.beforeRequest?.();
  throwIfSignalCancelled(options?.signal);
  const completion = (await openai.chat.completions.create(
    requestParams,
    toSdkRequestOptions(options),
  )) as OpenAI.Chat.Completions.ChatCompletion;
  console.log('Standard completion:', completion?.choices);
  throwIfSignalCancelled(options?.signal);
  options?.onResponseMeta?.(extractOpenAIResponseMeta(completion));
  return completion?.choices?.[0]?.message?.content?.trim();
}

/**
 * 主要的翻译函数 (Enhanced with Parameter Processor)
 */
export async function translateWithOpenAI(
  text: string | string[],
  provider: OpenAIProvider,
  _sourceLanguage?: string,
  _targetLanguage?: string,
  options?: TranslationRequestOptions,
): Promise<string | undefined> {
  if (!provider.apiKey) {
    throw new Error('OpenAI API key is required');
  }
  // 不回退到内置默认型号：默认型号会被服务商下线，且自定义端点未必提供它
  if (!provider.modelName?.trim()) {
    throw new Error(
      'Missing configuration: model name is required, set Model Name for this translation service',
    );
  }
  const normalizedApiUrl = normalizeOpenAIBaseURL(provider.apiUrl);
  try {
    throwIfSignalCancelled(options?.signal);
    console.log('Provider config:', {
      id: provider.id,
      apiUrl: normalizedApiUrl,
      modelName: provider.modelName,
    });

    // Get custom headers for the request
    const customHeaders = getCustomHeaders(provider);

    const openai = new OpenAI({
      // Fallback requests are retried/switched by the task scheduler.
      ...(options?.beforeRequest ? { maxRetries: 0 } : {}),
      baseURL: normalizedApiUrl,
      apiKey: provider.apiKey,
      // The SDK's own default agent bypasses the application's proxy settings.
      httpAgent: normalizedApiUrl.startsWith('https:')
        ? https.globalAgent
        : http.globalAgent,
      defaultHeaders: {
        ...customHeaders, // Apply custom headers from parameter processor
      },
    });

    // Get detailed parameter processing information
    const extendedProvider = toExtendedProvider(provider);
    const processedParams = extendedProvider.customParameters
      ? ParameterProcessor.processCustomParameters(extendedProvider, {})
      : null;

    // Enhanced logging for custom parameters
    if (processedParams) {
      console.log('Custom parameter processing results:', {
        appliedParameters: processedParams.appliedParameters,
        skippedParameters: processedParams.skippedParameters,
        validationErrors:
          processedParams.validationErrors.length > 0
            ? processedParams.validationErrors
            : 'none',
        bodyParameterKeys: Object.keys(processedParams.body),
      });
    } else {
      console.log('No custom parameters configured for this provider');
    }

    const runTranslation = () =>
      // 根据结构化输出配置选择调用方式，失败时按共享回退链降级：
      // 每个模式先完成思考参数去参探测，再决定是否降级结构化输出。
      runWithStructuredOutputFallback({
        startMode: getStructuredOutputMode(provider),
        strict: provider.strictStructuredOutput === true,
        signal: options?.signal,
        shouldFallback: (from, error) =>
          from === 'json_schema' || isStructuredOutputUnsupportedError(error),
        onFallback: (from, to, error) =>
          console.warn(
            `Structured output ${from} failed, falling back to ${to}:`,
            error,
          ),
        attempt: (mode) =>
          runWithThinkingParamFallback({
            provider,
            explicitBodyParams:
              extendedProvider.customParameters?.bodyParameters,
            signal: options?.signal,
            onFallback: (error) =>
              console.warn(
                `Automatic thinking control param rejected by ${provider.id || provider.apiUrl}; retrying the same request mode without it:`,
                error,
              ),
            attempt: () => {
              // 拒绝缓存可能刚在首次失败后写入，每次尝试都必须重新构造参数。
              const baseParams = createBaseParams(text, provider);
              console.log('Request params:', {
                model: baseParams.model,
                temperature: baseParams.temperature,
                structuredOutputMode: mode,
                customHeaderNames: Object.keys(customHeaders),
              });
              return mode === 'json_schema'
                ? callWithJsonSchema(openai, baseParams, options)
                : callWithStandardAPI(openai, baseParams, mode, options);
            },
          }),
      });

    return await runTranslation();
  } catch (error) {
    if (options?.signal?.aborted) throw new TaskCancelledError();
    console.error('OpenAI translation error:', error);
    throw new Error(
      `OpenAI translation failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
    );
  }
}

export default translateWithOpenAI;
