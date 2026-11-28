import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { Provider, TranslationResult, TranslationResponseMeta } from './types';
import { clearThinkingParamRejection } from '../service/thinkingControl';
import { isThinkingActiveFromMeta } from '../helpers/thinkingModeDetector';
import { CONTENT_TEMPLATES } from './constants';
import { createOrClearFile, appendToFile } from './utils/file';
import {
  detectSubtitleFormatFromContent,
  parseSubtitleEntries,
} from '../helpers/subtitleFormats';
import {
  translateWithProvider,
  TRANSLATOR_MAP,
} from './services/translationProvider';
import { getSrtFileName, renderTemplate } from '../helpers/utils';
import { logMessage, store } from '../helpers/storeManager';
import { createExtendedProvider } from '../helpers/extendedProvider';
import { IFiles, IFormData } from '../../types';
import { shouldUseEpisodeSummary } from '../helpers/episodeSummaryCore';
import { ensureTempDir } from '../helpers/fileUtils';
import { getTaskContext, isTaskCancelledError } from '../helpers/taskContext';
import { assertOutputDoesNotOverwriteInput } from '../helpers/subtitleOutputGuard';
import type { ActivityObserver } from '../../types/taskActivity';
import {
  isTranslateContent,
  normalizeTranslateContent,
} from '../../types/translateContent';
import { assertValidTestTranslation } from './utils/error';
import { sanitizeFallbackReason } from './services/providerFallback';
import {
  getDesiredChineseScript,
  convertChineseText,
  removeChineseSubtitlePunctuation,
} from '../helpers/chineseConvert';

/**
 * 解析「中文标点去除」生效值：任务级单开关（issue #330）。
 */
function resolveRemoveChinesePunctuation(
  formData: IFormData | undefined,
): boolean {
  return formData?.removeChinesePunctuation === true;
}

export default async function translate(
  event,
  file: IFiles,
  formData: IFormData,
  provider: Provider,
  onProgress?: (progress: number) => void,
  maxRetries?: number,
  fallbackProviders?: Provider[],
  onActivity?: ActivityObserver,
): Promise<boolean> {
  const {
    targetSrtSaveOption,
    customTargetSrtFileName,
    sourceLanguage,
    targetLanguage,
    translateRetryTimes,
  } = formData || {};
  const requestedContent: unknown = formData?.translateContent;
  const { fileName, directory, srtFile } = file;
  file.translationFailures = [];

  // 如果参数中有指定重试次数，则使用参数值，否则使用表单中的值或默认为2
  const retryCount =
    maxRetries !== undefined
      ? maxRetries
      : translateRetryTimes
        ? parseInt(translateRetryTimes)
        : 0;
  // 样式缺失/未知时按默认（仅译文）交付，而不是让模板为 undefined 把译文写成空文件。
  const translateContent = normalizeTranslateContent(requestedContent);
  if (
    requestedContent != null &&
    requestedContent !== '' &&
    !isTranslateContent(requestedContent)
  ) {
    logMessage(
      `Unknown output style "${String(requestedContent)}", using ${translateContent}`,
      'warning',
    );
  }
  const renderContentTemplate = CONTENT_TEMPLATES[translateContent];

  // 译文后处理：
  // 1) 目标为中文时按简/繁做确定性归一，兜底 Ai 概率性输出繁体（issue #332）。
  // 2) 按「中文标点去除」生效值，把中文标点替换为空格（issue #330）。
  const desiredTargetScript = getDesiredChineseScript(targetLanguage);
  const isChineseTarget = desiredTargetScript !== null;
  const removePunctuation = resolveRemoveChinesePunctuation(formData);
  const postProcessTarget = (content: string): string => {
    if (!content) return content;
    let out = content;
    if (desiredTargetScript) {
      out = convertChineseText(out, desiredTargetScript).text;
    }
    if (removePunctuation && isChineseTarget) {
      out = removeChineseSubtitlePunctuation(out);
    }
    return out;
  };

  // 双语字幕内嵌「源文行」的标点后处理（issue #330）：
  // 仅当源为中文、开关开启、且源字幕由 ASR 生成（generateAndTranslate）时才去标点；
  // translateOnly 的源为用户导入字幕，保持原样。源字幕简繁归一已在 fileProcessor 完成，
  // 翻译输入仍保留标点（不影响断句质量），此处只清理写入双语文件的源文展示。
  const isChineseSource = getDesiredChineseScript(sourceLanguage) !== null;
  const isGeneratedSource = formData?.taskType === 'generateAndTranslate';
  const removeSourcePunctuation =
    removePunctuation && isChineseSource && isGeneratedSource;
  const postProcessBilingualSource = (content: string): string => {
    if (!content) return content;
    return removeSourcePunctuation
      ? removeChineseSubtitlePunctuation(content)
      : content;
  };

  try {
    const translator = TRANSLATOR_MAP[provider.type];
    if (!translator) {
      throw new Error(`Unknown translation provider: ${provider.type}`);
    }

    logMessage(
      `Translation started using ${provider.type}, max retries: ${retryCount}`,
      'info',
    );

    // 源字幕按扩展名+内容自动识别格式（srt/vtt/ass/lrc），统一解析为内部 Subtitle 结构
    const rawSourceContent = await fs.promises.readFile(srtFile, 'utf-8');
    const subtitles = parseSubtitleEntries(
      rawSourceContent,
      detectSubtitleFormatFromContent(srtFile, rawSourceContent),
    );
    if (subtitles.length === 0) {
      throw new Error(
        `无法读取字幕内容，请确认文件包含有效的字幕时间轴: ${srtFile}`,
      );
    }

    const templateData = {
      fileName,
      sourceLanguage,
      targetLanguage,
      model: '',
      translateProvider: provider.name,
    };
    const targetSrtFileName = getSrtFileName(
      targetSrtSaveOption,
      fileName,
      targetLanguage,
      customTargetSrtFileName,
      templateData,
    );

    const fileSave = path.join(directory, `${targetSrtFileName}.srt`);
    // 写入前会先清空目标文件：目标就是正在翻译的源字幕时必须先拒绝，避免抹掉用户的源文件。
    assertOutputDoesNotOverwriteInput(fileSave, [srtFile]);
    file.translatedSrtFile = fileSave;
    await createOrClearFile(fileSave);

    // 生成临时纯翻译文件，无论是否是双语字幕。
    // 任务阶段里写进本次尝试的工作区：随阶段产物一并捕获，成功、失败或取消后工作区被清理，
    // 不再在共享临时目录留下 <uuid>.srt；工具箱等没有阶段工作区的场景仍用共享临时目录。
    // 文件名保持随机：工作区里还有按用户模板命名的译文文件，固定名字可能与之重名。
    const tempDir = getTaskContext()?.stageOutputDirectory || ensureTempDir();
    const tempTranslatedFileName = `${uuidv4()}.srt`;
    const tempTranslatedFilePath = path.join(tempDir, tempTranslatedFileName);
    file.tempTranslatedSrtFile = tempTranslatedFilePath;
    await createOrClearFile(tempTranslatedFilePath);

    logMessage(
      `Created temporary pure translation file: ${tempTranslatedFilePath}`,
      'info',
    );

    const handleTranslationResult = async (results: TranslationResult[]) => {
      const failures = results.filter(
        (result) => result.translationStatus === 'failed',
      );
      if (failures.length > 0) {
        file.translationFailures = [
          ...(file.translationFailures || []),
          ...failures.map((result) => ({
            subtitleId: result.id,
            error: result.translationError,
          })),
        ];
      }
      let concatContent = '';
      let tempTranslatedContent = '';

      // 用普通循环而非 forEach(async)：后处理/渲染出错要沿调用链抛给任务，而不是被吞掉后留下空文件。
      for (const result of results) {
        // 目标译文后处理（简繁归一 + 可选中文标点去除）
        const targetContent = postProcessTarget(result.targetContent);
        // 双语内嵌源文行后处理（仅生成并翻译 + 中文源 + 开关开启时去标点）
        const sourceContent = postProcessBilingualSource(result.sourceContent);

        // 根据用户设置的模板生成目标文件内容
        const content = `${result.id}\n${result.startEndTime}\n${renderTemplate(
          renderContentTemplate,
          {
            sourceContent,
            targetContent,
          },
        )}`;
        concatContent += content;

        // 对临时文件，只添加纯翻译内容
        const pureTranslatedContent = `${result.id}\n${result.startEndTime}\n${targetContent}\n\n`;
        tempTranslatedContent += pureTranslatedContent;
      }

      // 保存到目标文件
      logMessage(`append to file ${fileSave}`);
      await appendToFile(fileSave, concatContent);

      // 保存到临时纯翻译文件
      logMessage(`append to temp file ${tempTranslatedFilePath}`);
      await appendToFile(tempTranslatedFilePath, tempTranslatedContent);
    };

    await translateWithProvider(
      provider,
      subtitles,
      sourceLanguage,
      targetLanguage,
      translator,
      onProgress,
      handleTranslationResult,
      retryCount,
      true,
      undefined,
      fallbackProviders,
      (fallback) => {
        const language = store.get('settings')?.language || 'zh';
        event.sender.send(
          'message',
          language === 'en'
            ? `${fallback.from.name} is temporarily unavailable. Continuing with ${fallback.to.name}`
            : `翻译服务「${fallback.from.name}」暂时不可用，已切换到「${fallback.to.name}」继续翻译`,
        );
      },
      formData.subtitleTranslationStyle,
      onActivity,
      {
        glossaryIds: formData?.glossaryIds,
        ...(shouldUseEpisodeSummary(formData, file)
          ? { episodeSummary: file.episodeSummary }
          : {}),
        ...(formData?.generateSummary === true
          ? { summarySkipReason: file.summarizeEpisodeError }
          : {}),
      },
    );

    logMessage('Translation completed', 'info');
    return !(file.translationFailures && file.translationFailures.length > 0);
  } catch (error) {
    if (!isTaskCancelledError(error)) {
      event.sender.send('message', error.message || error);
    }
    throw error;
  }
}

export async function testTranslation(
  provider: Provider,
  sourceLanguage: string,
  targetLanguage: string,
): Promise<{ translation: string; analysis?: any }> {
  // 样本文本跟随源语言，避免「中文源」却拿英文样本测试
  const sampleText = sourceLanguage?.startsWith('zh') ? '你好' : 'Hello';
  const testSubtitle = {
    id: '1',
    startEndTime: '00:00:01,000 --> 00:00:04,000',
    content: [sampleText],
  };

  try {
    const translator = TRANSLATOR_MAP[provider.type];
    if (!translator) {
      throw new Error(`Unknown translation provider: ${provider.type}`);
    }

    // 测试永远是新鲜探测（openspec: ai-thinking-mode-control D7）：
    // 用户可能已升级后端（如 Ollama），清除会话内的思考参数拒绝缓存
    clearThinkingParamRejection(provider);

    // 收集服务层回传的响应元数据，判定思考是否实际发生
    let responseMeta: TranslationResponseMeta | undefined;
    const collectMeta = (meta: TranslationResponseMeta) => {
      responseMeta = meta;
    };

    const startTime = Date.now();
    const extendedProvider = await createExtendedProvider(provider);
    const results = await translateWithProvider(
      extendedProvider,
      [testSubtitle],
      sourceLanguage,
      targetLanguage,
      translator,
      undefined,
      undefined,
      0,
      false,
      provider.isAi ? collectMeta : undefined,
    );

    const result = results[0];
    if (!result) throw new Error('empty translation result');

    let translation: string;
    if (typeof result === 'string') {
      translation = result;
    } else {
      if (result.translationStatus === 'failed') {
        throw new Error(
          sanitizeFallbackReason(
            result.translationError?.trim() || 'Translation failed',
            [provider],
          ),
        );
      }
      translation = result.targetContent;
    }

    assertValidTestTranslation(translation);

    // 思考状态判定（design D7）：仅 AI 服务商且拿到元数据时给出结论，
    // 元数据缺失（服务商未接入回调）时不下结论，UI 不展示徽标
    const thinkingEnabled =
      provider.isAi && responseMeta
        ? isThinkingActiveFromMeta(responseMeta)
        : undefined;

    return {
      translation,
      analysis: {
        response_time_ms: Date.now() - startTime,
        provider_name: provider.name,
        model_name: provider.modelName,
        test_completed: true,
        thinking_enabled: thinkingEnabled,
      },
    };
  } catch (error) {
    throw error;
  }
}
