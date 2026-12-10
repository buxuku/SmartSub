/// <reference path="./test-globals.d.ts" />
/**
 * 思考模式控制单元测试（openspec: ai-thinking-mode-control）。
 *
 * 覆盖：
 * - resolveThinkingParams 映射表各分支（id/URL/型号嗅探）与未知服务商返回空
 * - GPT-5.6 使用 none，且用户自定义 reasoning_effort 仍可覆盖自动值
 * - 纯思考模型跳过发参、开关为开不干预
 * - 思考参数拒绝判定与自动去参重试边界（含不透明 400/422）
 * - 会话级拒绝缓存写入/命中/清除
 * - appendNoThinkSoftSwitch 仅命中 qwen3 且 L1 不可用时注入
 * - v21 → v22 迁移的 enableThinking 写入语义（displayed via provider defaults）
 * - extractOpenAIResponseMeta / extractOllamaResponseMeta 记录 prompt tokens，缺省不估算
 */
import {
  resolveThinkingParams,
  isThinkingParamRejectedError,
  markThinkingParamRejected,
  hasThinkingParamRejection,
  clearThinkingParamRejection,
  appendNoThinkSoftSwitch,
  isThinkingOnlyModelName,
  shouldRetryWithoutAutomaticThinkingParams,
  runWithThinkingParamFallback,
  extractOpenAIResponseMeta,
  extractOllamaResponseMeta,
} from '../main/service/thinkingControl';
import { isThinkingActiveFromMeta } from '../main/helpers/thinkingModeDetector';
import { ParameterProcessor } from '../main/helpers/parameterProcessor';
import { runWithStructuredOutputFallback } from '../main/service/structuredOutputFallback';
import { PROVIDER_TYPES, CONFIG_TEMPLATES } from '../types/provider';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson === expectedJson) {
    passed++;
  } else {
    failed++;
    console.error(
      `✗ ${name}\n    expected: ${expectedJson}\n    actual:   ${actualJson}`,
    );
  }
}

async function run(): Promise<void> {
  // ==========================================================
  // resolveThinkingParams：映射表分支（design D2）
  // ==========================================================
  eq(
    resolveThinkingParams({ id: 'qwen', modelName: 'qwen-plus' }),
    { enable_thinking: false },
    'map: qwen by id → enable_thinking false',
  );
  eq(
    resolveThinkingParams({
      id: 'openai_123',
      apiUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      modelName: 'qwen-plus',
    }),
    { enable_thinking: false },
    'map: dashscope by url → enable_thinking false',
  );
  eq(
    resolveThinkingParams({ id: 'siliconflow', modelName: 'Qwen/Qwen3-8B' }),
    { enable_thinking: false },
    'map: siliconflow by id → enable_thinking false',
  );
  eq(
    resolveThinkingParams({ id: 'atlascloud', modelName: 'zai-org/glm-5' }),
    { enable_thinking: false },
    'map: atlascloud by id → enable_thinking false',
  );
  eq(
    resolveThinkingParams({
      id: 'openai_789',
      apiUrl: 'https://api.atlascloud.ai/v1',
      modelName: 'qwen/qwen3.5-35b-a3b',
    }),
    { enable_thinking: false },
    'map: atlascloud by url → enable_thinking false',
  );
  eq(
    resolveThinkingParams({ id: 'atlascloud', modelName: 'openai/gpt-5.4' }),
    undefined,
    'map: atlascloud passthrough of an OpenAI model → no thinking param',
  );
  eq(
    resolveThinkingParams({ id: 'atlascloud', modelName: 'deepseek-ai/deepseek-v4-flash' }),
    { enable_thinking: false },
    'map: atlascloud-hosted DeepSeek V4 → enable_thinking false (not the official-API thinking param)',
  );
  eq(
    resolveThinkingParams({
      id: 'openai_456',
      apiUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      modelName: 'doubao-seed-1-6-250615',
    }),
    { thinking: { type: 'disabled' } },
    'map: volces by url → thinking object',
  );
  eq(
    resolveThinkingParams({ id: 'ollama', modelName: 'qwen3:8b' }),
    { think: false },
    'map: ollama by id → top-level think false',
  );
  eq(
    resolveThinkingParams({
      id: 'Gemini',
      apiUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      modelName: 'gemini-2.5-flash',
    }),
    { reasoning_effort: 'none' },
    'map: gemini → reasoning_effort none',
  );
  eq(
    resolveThinkingParams({
      id: 'Gemini',
      modelName: 'gemini-3.5-flash-lite',
    }),
    undefined,
    'map: gemini-3.5-flash-lite skips unsupported none',
  );
  eq(
    resolveThinkingParams({
      id: 'openai_gemini',
      apiUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      modelName: 'gemini-3.6-flash',
    }),
    undefined,
    'map: gemini-3.6-flash URL sniff skips unsupported none',
  );
  eq(
    resolveThinkingParams({
      id: 'Gemini',
      modelName: 'gemini-3.6-flash-lite:latest',
    }),
    undefined,
    'map: gemini-3.6-flash-lite provider suffix skips unsupported none',
  );
  eq(
    resolveThinkingParams({ id: 'openai_789', modelName: 'gpt-5-mini' }),
    { reasoning_effort: 'minimal' },
    'map: gpt-5 model sniff → reasoning_effort minimal',
  );
  eq(
    resolveThinkingParams({ id: 'openai_789', modelName: 'gpt-5.6-sol' }),
    { reasoning_effort: 'none' },
    'map: gpt-5.6-sol → reasoning_effort none',
  );
  eq(
    resolveThinkingParams({ id: 'openai_789', modelName: 'GPT-5.6' }),
    { reasoning_effort: 'none' },
    'map: gpt-5.6 alias is case-insensitive',
  );
  eq(
    resolveThinkingParams({ id: 'openai_789', modelName: 'gpt-5.6:latest' }),
    { reasoning_effort: 'none' },
    'map: gpt-5.6 provider suffix → reasoning_effort none',
  );
  eq(
    resolveThinkingParams({ id: 'openai_789', modelName: 'gpt-5.60-sol' }),
    { reasoning_effort: 'minimal' },
    'map: non-gpt-5.6 prefix keeps legacy gpt-5 fallback',
  );
  const gpt56CustomProvider = {
    id: 'openai_789',
    name: 'OpenAI Compatible',
    type: 'openai',
    isAi: true,
    modelName: 'gpt-5.6-sol',
    customParameters: {
      headerParameters: {},
      bodyParameters: { reasoning_effort: 'low' },
      configVersion: '1',
      lastModified: 0,
    },
  };
  eq(
    ParameterProcessor.processCustomParameters(
      gpt56CustomProvider,
      resolveThinkingParams(gpt56CustomProvider) || {},
    ).body,
    { reasoning_effort: 'low' },
    'map: custom reasoning_effort overrides gpt-5.6 automatic none',
  );
  eq(
    resolveThinkingParams({ id: 'azureopenai', modelName: 'o3-mini' }),
    { reasoning_effort: 'low' },
    'map: o-series model sniff → reasoning_effort low',
  );
  eq(
    resolveThinkingParams({ id: 'openai_1', modelName: 'gpt-4o' }),
    undefined,
    'map: gpt-4o not treated as o-series (anchor check)',
  );
  eq(
    resolveThinkingParams({ id: 'deepseek', modelName: 'deepseek-chat' }),
    undefined,
    'map: deepseek → no param (model-choice based)',
  );
  const deepseekProvider = {
    id: 'deepseek',
    apiUrl: 'https://api.deepseek.com/v1',
    modelName: 'deepseek-v4-pro',
  };
  for (const modelName of [
    'deepseek-v4-pro',
    'deepseek-flash',
    'deepseek-v4-flash',
    'deepseek-v4-flash-vision-exp',
  ]) {
    eq(
      resolveThinkingParams({ ...deepseekProvider, modelName }),
      { thinking: { type: 'disabled' } },
      `map: official DeepSeek ${modelName} disables thinking`,
    );
  }
  eq(
    resolveThinkingParams({ ...deepseekProvider, id: 'openai_custom' }),
    { thinking: { type: 'disabled' } },
    'map: custom provider pointing to the official DeepSeek host',
  );
  eq(
    resolveThinkingParams({ ...deepseekProvider, enableThinking: true }),
    undefined,
    'map: explicit on uses the official DeepSeek model default',
  );
  const deepseekWithExplicitEffort = {
    ...deepseekProvider,
    customParameters: {
      bodyParameters: { reasoning_effort: 'low' },
      headerParameters: {},
      configVersion: '1',
      lastModified: 0,
    },
  };
  eq(
    resolveThinkingParams(deepseekWithExplicitEffort),
    undefined,
    'map: explicit DeepSeek reasoning_effort is not superseded by thinking',
  );
  for (const apiUrl of [
    'https://proxy.example/api.deepseek.com/v1',
    'https://api.deepseek.com.example/v1',
  ]) {
    eq(
      resolveThinkingParams({ ...deepseekProvider, apiUrl }),
      undefined,
      'map: DeepSeek configuration does not send native parameters to proxies',
    );
  }
  eq(
    resolveThinkingParams({
      ...deepseekProvider,
      modelName: 'deepseek-reasoner',
    }),
    undefined,
    'map: legacy DeepSeek reasoner preserves model selection',
  );
  eq(
    resolveThinkingParams({
      ...deepseekProvider,
      modelName: 'deepseek-chat',
    }),
    undefined,
    'map: legacy DeepSeek chat preserves model selection',
  );
  eq(
    resolveThinkingParams({
      id: 'DeerAPI',
      apiUrl: 'https://api.deerapi.com/v1',
      modelName: 'gpt-4o-mini',
    }),
    undefined,
    'map: unknown aggregator → no param',
  );
  eq(
    resolveThinkingParams({
      id: 'openai_999',
      apiUrl: 'https://api.example.com/v1',
      modelName: 'some-model',
    }),
    undefined,
    'map: unknown custom provider → no param',
  );

  // 开关为开 = 不干预
  eq(
    resolveThinkingParams({
      id: 'qwen',
      modelName: 'qwen-plus',
      enableThinking: true,
    }),
    undefined,
    'switch on → no params for any provider',
  );

  // 纯思考模型跳过 L1（design D6）
  eq(
    resolveThinkingParams({
      id: 'qwen',
      modelName: 'qwen3-235b-a22b-thinking-2507',
    }),
    undefined,
    'thinking-only model → skip params',
  );
  eq(
    isThinkingOnlyModelName('deepseek-reasoner'),
    true,
    'thinking-only: deepseek-reasoner',
  );
  eq(
    isThinkingOnlyModelName('some-model-reasoning'),
    true,
    'thinking-only: -reasoning suffix',
  );
  eq(isThinkingOnlyModelName('qwen-plus'), false, 'thinking-only: negative');
  eq(isThinkingOnlyModelName(undefined), false, 'thinking-only: undefined');

  // ==========================================================
  // isThinkingParamRejectedError（design D4）
  // ==========================================================
  eq(
    isThinkingParamRejectedError(
      new Error('400 Unrecognized request argument supplied: enable_thinking'),
    ),
    true,
    'reject: openai unrecognized argument',
  );
  eq(
    isThinkingParamRejectedError(
      new Error(
        'parameter.enable_thinking must be set to true for model qwen3-thinking',
      ),
    ),
    true,
    'reject: dashscope thinking-only model error form',
  );
  eq(
    isThinkingParamRejectedError(
      new Error('enable_thinking works normally in this request'),
    ),
    false,
    'reject: mentions param without rejection keyword → not matched',
  );
  eq(
    isThinkingParamRejectedError({
      message: 'Request failed with status code 400',
      response: { data: { error: 'json: unknown field "think"' } },
    }),
    true,
    'reject: ollama unknown field via axios response body',
  );
  eq(
    isThinkingParamRejectedError(
      new Error('reasoning_effort is not supported with this model'),
    ),
    true,
    'reject: reasoning_effort not supported',
  );
  eq(
    isThinkingParamRejectedError(
      new Error(
        'Unable to submit request because thinking budget 0 is invalid for this model',
      ),
    ),
    true,
    'reject: gemini pro budget-0 error form',
  );
  eq(
    isThinkingParamRejectedError(new Error('401 Unauthorized')),
    false,
    'reject: auth error not matched',
  );
  eq(
    isThinkingParamRejectedError(new Error('response_format is unsupported')),
    false,
    'reject: structured output error not matched',
  );

  // ==========================================================
  // 不透明兼容错误与受控去参重试
  // ==========================================================
  eq(
    shouldRetryWithoutAutomaticThinkingParams({
      status: 400,
      message: '400 status code (no body)',
    }),
    true,
    'fallback: opaque OpenAI-compatible 400 is retryable',
  );
  eq(
    shouldRetryWithoutAutomaticThinkingParams({
      response: {
        status: 422,
        data: [
          {
            error: {
              message: 'Request contains an invalid argument.',
            },
          },
        ],
      },
    }),
    true,
    'fallback: array-shaped invalid-argument 422 is retryable',
  );
  eq(
    shouldRetryWithoutAutomaticThinkingParams({
      status: 401,
      message: 'reasoning_effort is not supported',
    }),
    false,
    'fallback: authentication status wins over parameter-like text',
  );
  eq(
    shouldRetryWithoutAutomaticThinkingParams({
      status: 401,
      message: '401 Unauthorized',
    }),
    false,
    'fallback: authentication error is not retryable',
  );
  eq(
    shouldRetryWithoutAutomaticThinkingParams({
      status: 429,
      message: '429 rate limit exceeded',
    }),
    false,
    'fallback: rate limit is not retryable',
  );
  eq(
    shouldRetryWithoutAutomaticThinkingParams(new Error('Connection error.')),
    false,
    'fallback: network error is not retryable',
  );
  eq(
    shouldRetryWithoutAutomaticThinkingParams({
      status: 400,
      message: '400 malformed subtitle payload',
    }),
    false,
    'fallback: unrelated transparent 400 is not retryable',
  );

  const adaptiveProvider = {
    id: 'adaptive_gpt56',
    modelName: 'gpt-5.6-sol',
  };
  const adaptiveParams: Array<Record<string, any> | undefined> = [];
  let adaptiveAttempts = 0;
  const adaptiveResult = await runWithThinkingParamFallback({
    provider: adaptiveProvider,
    attempt: async () => {
      adaptiveAttempts += 1;
      adaptiveParams.push(resolveThinkingParams(adaptiveProvider));
      if (adaptiveAttempts === 1) {
        throw { status: 400, message: '400 status code (no body)' };
      }
      return 'ok';
    },
  });
  eq(adaptiveResult, 'ok', 'fallback runner: returns second attempt result');
  eq(adaptiveAttempts, 2, 'fallback runner: retries automatic param once');
  eq(
    adaptiveParams,
    [{ reasoning_effort: 'none' }, undefined],
    'fallback runner: second attempt observes rejection cache and removes param',
  );
  clearThinkingParamRejection(adaptiveProvider);

  const nestedProvider = {
    id: 'nested_gpt56',
    modelName: 'gpt-5.6-sol',
  };
  const nestedModes: string[] = [];
  const nestedResult = await runWithStructuredOutputFallback({
    startMode: 'json_schema',
    shouldFallback: () => true,
    attempt: (mode) =>
      runWithThinkingParamFallback({
        provider: nestedProvider,
        attempt: async () => {
          nestedModes.push(mode);
          if (resolveThinkingParams(nestedProvider)) {
            throw { status: 400, message: '400 status code (no body)' };
          }
          return 'ok';
        },
      }),
  });
  eq(nestedResult, 'ok', 'fallback order: same-mode retry succeeds');
  eq(
    nestedModes,
    ['json_schema', 'json_schema'],
    'fallback order: removes thinking param before structured-output downgrade',
  );
  clearThinkingParamRejection(nestedProvider);

  const explicitProvider = {
    id: 'explicit_gpt56',
    modelName: 'gpt-5.6-sol',
  };
  let explicitAttempts = 0;
  let explicitError = '';
  try {
    await runWithThinkingParamFallback({
      provider: explicitProvider,
      explicitBodyParams: { reasoning_effort: 'low' },
      attempt: async () => {
        explicitAttempts += 1;
        throw { status: 400, message: '400 status code (no body)' };
      },
    });
  } catch (error) {
    explicitError = (error as { message?: string })?.message || '';
  }
  eq(
    explicitAttempts,
    1,
    'fallback runner: never removes user-explicit thinking param',
  );
  eq(
    explicitError,
    '400 status code (no body)',
    'fallback runner: preserves explicit-param error',
  );
  eq(
    hasThinkingParamRejection(explicitProvider),
    false,
    'fallback runner: explicit-param failure is not cached as automatic rejection',
  );

  const boundedProvider = {
    id: 'bounded_qwen',
    apiUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelName: 'qwen-plus',
  };
  let boundedAttempts = 0;
  try {
    await runWithThinkingParamFallback({
      provider: boundedProvider,
      attempt: async () => {
        boundedAttempts += 1;
        throw new Error('enable_thinking is not supported');
      },
    });
  } catch {
    // 第二次错误应原样透传，不能形成重试循环。
  }
  eq(boundedAttempts, 2, 'fallback runner: retries at most once');
  eq(
    hasThinkingParamRejection(boundedProvider),
    true,
    'fallback runner: explicit rejection remains cached after second error',
  );
  clearThinkingParamRejection(boundedProvider);

  const opaqueProvider = {
    id: 'opaque_gpt56',
    modelName: 'gpt-5.6-sol',
  };
  let opaqueAttempts = 0;
  try {
    await runWithThinkingParamFallback({
      provider: opaqueProvider,
      attempt: async () => {
        opaqueAttempts += 1;
        throw { status: 400, message: '400 status code (no body)' };
      },
    });
  } catch {
    // 两次不透明错误无法证明 reasoning_effort 是根因。
  }
  eq(opaqueAttempts, 2, 'fallback runner: probes opaque 400 once');
  eq(
    hasThinkingParamRejection(opaqueProvider),
    false,
    'fallback runner: failed opaque probe rolls back rejection cache',
  );

  // ==========================================================
  // 会话级拒绝缓存（design D4）
  // ==========================================================
  const cachedProvider = { id: 'openai_777', modelName: 'qwen3:4b' };
  eq(
    hasThinkingParamRejection(cachedProvider),
    false,
    'cache: initially empty',
  );
  markThinkingParamRejected(cachedProvider);
  eq(hasThinkingParamRejection(cachedProvider), true, 'cache: hit after mark');
  eq(
    resolveThinkingParams({
      ...cachedProvider,
      apiUrl: 'https://dashscope.aliyuncs.com',
    }),
    undefined,
    'cache: resolve skips params after rejection',
  );
  eq(
    hasThinkingParamRejection({ id: 'openai_777', modelName: 'other-model' }),
    false,
    'cache: keyed by provider+model',
  );
  clearThinkingParamRejection(cachedProvider);
  eq(
    hasThinkingParamRejection(cachedProvider),
    false,
    'cache: cleared by provider prefix',
  );

  // ==========================================================
  // appendNoThinkSoftSwitch（design D5）
  // ==========================================================
  eq(
    appendNoThinkSoftSwitch('SYS', {
      id: 'openai_888',
      apiUrl: 'https://api.example.com/v1',
      modelName: 'qwen3:8b',
    }),
    'SYS\n/no_think',
    'no_think: unknown provider + qwen3 → appended',
  );
  eq(
    appendNoThinkSoftSwitch('SYS', {
      id: 'openai_888',
      apiUrl: 'https://api.example.com/v1',
      modelName: 'llama3:8b',
    }),
    'SYS',
    'no_think: non-qwen3 model → untouched',
  );
  eq(
    appendNoThinkSoftSwitch('SYS', { id: 'ollama', modelName: 'qwen3:8b' }),
    'SYS',
    'no_think: L1 param available → not appended',
  );
  const rejectedOllama = { id: 'ollama', modelName: 'qwen3:8b' };
  markThinkingParamRejected(rejectedOllama);
  eq(
    appendNoThinkSoftSwitch('SYS', rejectedOllama),
    'SYS\n/no_think',
    'no_think: appended after param rejection cached',
  );
  clearThinkingParamRejection(rejectedOllama);
  eq(
    appendNoThinkSoftSwitch('SYS', {
      id: 'openai_888',
      modelName: 'qwen3:8b',
      enableThinking: true,
    }),
    'SYS',
    'no_think: switch on → untouched',
  );
  eq(
    appendNoThinkSoftSwitch('SYS\n/no_think', {
      id: 'openai_888',
      modelName: 'qwen3:8b',
    }),
    'SYS\n/no_think',
    'no_think: idempotent',
  );
  eq(
    appendNoThinkSoftSwitch('SYS', {
      id: 'openai_888',
      modelName: 'qwen3-235b-a22b-thinking-2507',
    }),
    'SYS',
    'no_think: thinking-only qwen3 variant → untouched',
  );

  // ==========================================================
  // isThinkingActiveFromMeta（design D7）
  // ==========================================================
  eq(
    isThinkingActiveFromMeta({ reasoningContentPresent: true }),
    true,
    'meta: reasoning_content present → active',
  );
  eq(
    isThinkingActiveFromMeta({ reasoningTokens: 128 }),
    true,
    'meta: reasoning tokens → active',
  );
  eq(
    isThinkingActiveFromMeta({ contentThinkTagPresent: true }),
    true,
    'meta: inline <think> → active',
  );
  eq(
    isThinkingActiveFromMeta({
      reasoningContentPresent: false,
      reasoningTokens: 0,
      contentThinkTagPresent: false,
    }),
    false,
    'meta: nothing detected → inactive',
  );

  // ==========================================================
  // 字段定义与迁移语义（design D1/D8）
  // ==========================================================
  const aiTypes = PROVIDER_TYPES.filter((t) => t.isAi);
  eq(
    aiTypes.length > 0 &&
      aiTypes.every((t) =>
        t.fields.some(
          (f) =>
            f.key === 'enableThinking' &&
            f.type === 'switch' &&
            f.defaultValue === false,
        ),
      ),
    true,
    'field: every builtin AI provider has enableThinking switch (default false)',
  );
  eq(
    CONFIG_TEMPLATES.openai.fields.some(
      (f) => f.key === 'enableThinking' && f.defaultValue === false,
    ),
    true,
    'field: custom openai template has enableThinking switch',
  );
  eq(
    PROVIDER_TYPES.filter((t) => !t.isAi).every(
      (t) => !t.fields.some((f) => f.key === 'enableThinking'),
    ),
    true,
    'field: non-AI providers have no enableThinking field',
  );

  // v22 迁移写入语义：p.enableThinking === true 保留，其余（undefined/false）落 false
  const migrationSemantics = (stored: unknown) => stored === true;
  eq(migrationSemantics(undefined), false, 'migrate: undefined → false');
  eq(migrationSemantics(false), false, 'migrate: false → false');
  eq(migrationSemantics(true), true, 'migrate: explicit true preserved');

  // ==========================================================
  // 响应元数据里的 prompt tokens（摘要 usage 要原样记下，不估算）
  // ==========================================================
  eq(
    extractOpenAIResponseMeta({
      choices: [
        {
          message: {
            content: '答案 <think>内部',
            reasoning_content: ' 内部 ',
          },
        },
      ],
      usage: {
        prompt_tokens: 128,
        completion_tokens: 40,
        completion_tokens_details: { reasoning_tokens: 7 },
      },
    }),
    {
      reasoningContentPresent: true,
      reasoningTokens: 7,
      completionTokens: 40,
      contentThinkTagPresent: true,
      promptTokens: 128,
    },
    'openai meta: prompt_tokens is recorded and existing fields stay',
  );
  const missingUsage = extractOpenAIResponseMeta({
    choices: [{ message: { content: 'plain' } }],
  });
  eq(
    missingUsage,
    {
      reasoningContentPresent: false,
      reasoningTokens: 0,
      completionTokens: 0,
      contentThinkTagPresent: false,
    },
    'openai meta: missing usage keeps completion and reasoning defaults',
  );
  eq(
    missingUsage.promptTokens,
    undefined,
    'openai meta: missing usage leaves promptTokens undefined',
  );
  eq(
    extractOpenAIResponseMeta({
      choices: [{ message: { content: '' } }],
      usage: { prompt_tokens: Number.NaN, completion_tokens: 3 },
    }).promptTokens,
    undefined,
    'openai meta: NaN prompt_tokens stays undefined',
  );
  eq(
    extractOpenAIResponseMeta({
      choices: [{ message: { content: '' } }],
      usage: { prompt_tokens: Number.POSITIVE_INFINITY, completion_tokens: 3 },
    }).promptTokens,
    undefined,
    'openai meta: infinite prompt_tokens stays undefined',
  );
  eq(
    extractOpenAIResponseMeta({
      choices: [{ message: { content: '' } }],
      usage: { prompt_tokens: '128', completion_tokens: 3 },
    }).promptTokens,
    undefined,
    'openai meta: non-number prompt_tokens stays undefined',
  );
  eq(
    extractOpenAIResponseMeta({
      choices: [{ message: { content: '' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    }).promptTokens,
    0,
    'openai meta: zero prompt_tokens is kept',
  );
  eq(
    extractOllamaResponseMeta({
      message: {
        content: '  答案 <think>内部  ',
        thinking: '  想过  ',
      },
      prompt_eval_count: 50,
      eval_count: 9,
    }),
    {
      reasoningContentPresent: true,
      contentThinkTagPresent: true,
      promptTokens: 50,
      completionTokens: 9,
    },
    'ollama meta: prompt_eval_count and eval_count are recorded',
  );
  const ollamaBare = extractOllamaResponseMeta({
    message: { content: 'plain', thinking: '   ' },
  });
  eq(
    ollamaBare,
    {
      reasoningContentPresent: false,
      contentThinkTagPresent: false,
    },
    'ollama meta: blank thinking and no think tag stay inactive',
  );
  eq(
    ollamaBare.promptTokens,
    undefined,
    'ollama meta: missing prompt_eval_count stays undefined',
  );
  eq(
    ollamaBare.completionTokens,
    undefined,
    'ollama meta: missing eval_count stays undefined',
  );
  eq(
    extractOllamaResponseMeta({
      message: { content: 'plain' },
      prompt_eval_count: Number.NaN,
      eval_count: '4',
    }).promptTokens,
    undefined,
    'ollama meta: non-finite prompt_eval_count stays undefined',
  );
  eq(
    extractOllamaResponseMeta({
      message: { content: 'plain' },
      prompt_eval_count: Number.NaN,
      eval_count: '4',
    }).completionTokens,
    undefined,
    'ollama meta: non-number eval_count stays undefined',
  );
  eq(
    extractOllamaResponseMeta({
      message: { content: '' },
      prompt_eval_count: 0,
      eval_count: 0,
    }),
    {
      reasoningContentPresent: false,
      contentThinkTagPresent: false,
      promptTokens: 0,
      completionTokens: 0,
    },
    'ollama meta: zero eval counts are kept',
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void run().catch((error) => {
  console.error(error);
  process.exit(1);
});
