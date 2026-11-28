import { ipcMain } from '../automation/handlers';
/**
 * 字幕校对相关的 IPC 处理器
 */

import { app } from 'electron';
import path from 'path';
import { createProofreadDraftStore } from './proofreadDraftStore';
import { createQualityReviewStore } from './qualityReviewStore';
import { settleTaskDataReclaim } from './taskDataReclaim';
import {
  detectSubtitlesForVideo,
  matchSubtitlesByRules,
  scanDirectoryForSubtitles,
  smartScanDirectory,
  validateSubtitleFile,
} from './subtitleDetector';
import {
  getProofreadTasks,
  getProofreadTaskById,
  createProofreadTask,
  updateProofreadTask,
  deleteProofreadTask,
  clearProofreadTasks,
  updateProofreadItem,
  completeProofreadItem,
  addItemsToTask,
  removeItemFromTask,
  getTaskProgress,
  getProofreadHistories,
  clearProofreadHistories,
} from './proofreadStore';
import {
  detectLanguageFromFilename,
  getSupportedLanguages,
  detectLanguagePair,
} from './languageDetector';
import { logMessage, store } from './storeManager';
import { createExtendedProvider } from './extendedProvider';
import {
  loadProofreadWaveform,
  cancelProofreadWaveforms,
} from './proofreadWaveform';
import { ProofreadItem } from '../../types/proofread';
import {
  TRANSLATOR_MAP,
  translateWithProvider,
} from '../translate/services/translationProvider';
import {
  Provider,
  TranslationResult,
  TranslatorFunction,
} from '../translate/types';
import { runWithTaskContext, isTaskCancelledError } from './taskContext';
import { resolveProviderFallbacks } from './providerMigration';
import { runSubtitleCorrection } from './subtitleCorrectionService';
import {
  buildGlossaryPromptBlock,
  describeGlossaryContext,
  glossaryConflictFingerprint,
  injectGlossaryPromptBlock,
  matchGlossaryEntries,
  selectGlossaryPromptEntries,
} from '../glossary/core';
import {
  getTaskGlossaryResolution,
  logGlossaryConflicts,
  logGlossaryMatches,
} from './glossaryManager';
import { readProofreadDataFile } from './proofreadData';
import { setProofreadDataRoot } from './proofreadDataStorage';
import { loadSidecarGlossaryIds } from './sidecarGlossaryIds';

// 校对批量操作（批量 AI 优化 / 重翻失败）取消注册表
const batchAbortControllers = new Map<string, AbortController>();
const singleOptimizeConflictFingerprints = new WeakMap<object, string>();

/**
 * 从 sidecar 读任务词库；仅缺路径 / 缺键回落，读失败交给 IPC 错误边界。
 * 调用方在没有路径时不要 await 本函数，否则会多一次事件循环让出，
 * 取消/销毁无法在 handler 返回前看到已经开始的请求。
 */
async function readSidecarGlossaryIds(
  proofreadDataFile?: string,
): Promise<string[] | undefined> {
  try {
    return await loadSidecarGlossaryIds(
      proofreadDataFile,
      readProofreadDataFile,
    );
  } catch (error) {
    logMessage(
      `Failed to read sidecar glossaryIds from ${proofreadDataFile}: ${error}`,
      'warning',
    );
    throw error;
  }
}

/**
 * 设置字幕校对相关的 IPC 处理器
 */
export function setupProofreadHandlers(): void {
  // 新生成的校对 sidecar 放在应用数据目录，不再写进用户视频旁；
  // 位置固定，不跟随 storageRoot（见 openspec manage-proofread-data-storage）。
  setProofreadDataRoot(path.join(app.getPath('userData'), 'proofread-data'));
  const reviews = createQualityReviewStore(
    path.join(app.getPath('userData'), 'quality-reviews'),
  );
  ipcMain.handle('qualityReview:read', (_event, key: string) => {
    try {
      return { success: true, data: reviews.read(key) };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });
  ipcMain.handle('qualityReview:save', (_event, { key, state }) => {
    try {
      reviews.save(key, state);
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });
  const drafts = createProofreadDraftStore(
    path.join(app.getPath('userData'), 'proofread-drafts'),
  );
  ipcMain.on('proofread:draft-read', (event, key: string) => {
    try {
      event.returnValue = { success: true, raw: drafts.read(key) };
    } catch (error) {
      event.returnValue = { success: false, error: String(error) };
    }
  });
  ipcMain.on(
    'proofread:draft-write',
    (event, key: string, raw: string | null) => {
      try {
        drafts.write(key, raw);
        event.returnValue = { success: true, raw: null };
      } catch (error) {
        event.returnValue = { success: false, error: String(error) };
      }
    },
  );
  const waveformOwners = new Set<number>();
  ipcMain.handle(
    'proofread:waveform',
    async (event, { requestId, filePath }) => {
      const owner = event.sender.id;
      if (!waveformOwners.has(owner)) {
        waveformOwners.add(owner);
        event.sender.once('destroyed', () => {
          cancelProofreadWaveforms(owner);
          waveformOwners.delete(owner);
        });
      }
      try {
        return {
          success: true,
          data: await loadProofreadWaveform(owner, requestId, filePath),
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
  ipcMain.handle('proofread:cancel-waveform', (event, requestId: string) => {
    cancelProofreadWaveforms(event.sender.id, requestId);
  });
  // 取消进行中的校对批量操作
  ipcMain.handle(
    'cancelProofreadBatch',
    async (event, { batchId }: { batchId: string }) => {
      const controller = batchAbortControllers.get(
        `${event.sender.id}:${batchId}`,
      );
      if (controller) {
        controller.abort();
        logMessage(`Proofread batch cancelled: ${batchId}`, 'info');
        return { success: true };
      }
      return { success: false };
    },
  );

  // ============ 字幕检测相关 ============

  // 检测视频对应的字幕文件（不再需要语言参数）
  ipcMain.handle(
    'detectSubtitles',
    async (
      _event,
      { videoPath, strict }: { videoPath: string; strict?: boolean },
    ) => {
      try {
        logMessage(`Detecting subtitles for video: ${videoPath}`, 'info');
        // 使用空字符串让检测器自动从文件名推断
        const result = await detectSubtitlesForVideo(videoPath, '', '', {
          strict,
        });
        logMessage(
          `Found ${result.detectedSubtitles.length} subtitle files`,
          'info',
        );
        return { success: true, data: result };
      } catch (error) {
        logMessage(`Error detecting subtitles: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 根据规则匹配字幕文件（不再需要语言参数）
  ipcMain.handle(
    'matchSubtitleFiles',
    async (_event, { files }: { files: string[] }) => {
      try {
        logMessage(`Matching ${files.length} subtitle files`, 'info');
        const result = await matchSubtitlesByRules(files, '', '');
        logMessage(`Matched ${result.length} subtitle pairs`, 'info');
        return { success: true, data: result };
      } catch (error) {
        logMessage(`Error matching subtitles: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 扫描目录获取字幕文件
  ipcMain.handle(
    'scanDirectorySubtitles',
    async (
      _event,
      { directoryPath, strict }: { directoryPath: string; strict?: boolean },
    ) => {
      try {
        logMessage(
          `Scanning directory for subtitles: ${directoryPath}`,
          'info',
        );
        const files = await scanDirectoryForSubtitles(directoryPath, {
          strict,
        });
        logMessage(`Found ${files.length} subtitle files in directory`, 'info');
        return { success: true, data: files };
      } catch (error) {
        logMessage(`Error scanning directory: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 智能扫描目录（同时获取视频和字幕）
  ipcMain.handle(
    'smartScanDirectory',
    async (
      _event,
      { directoryPath, strict }: { directoryPath: string; strict?: boolean },
    ) => {
      try {
        logMessage(`Smart scanning directory: ${directoryPath}`, 'info');
        const result = await smartScanDirectory(directoryPath, { strict });
        logMessage(
          `Found ${result.videos.length} videos and ${result.subtitles.length} subtitles`,
          'info',
        );
        return { success: true, data: result };
      } catch (error) {
        logMessage(`Error smart scanning directory: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 验证字幕文件
  ipcMain.handle(
    'validateSubtitleFile',
    async (_event, { filePath }: { filePath: string }) => {
      try {
        const isValid = await validateSubtitleFile(filePath);
        return { success: true, data: isValid };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );

  // ============ 语言检测相关 ============

  // 从文件名检测语言
  ipcMain.handle(
    'detectLanguage',
    async (_event, { filePath }: { filePath: string }) => {
      try {
        const result = detectLanguageFromFilename(filePath);
        return { success: true, data: result };
      } catch (error) {
        logMessage(`Error detecting language: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 从多个字幕文件检测语言对
  ipcMain.handle(
    'detectLanguagePair',
    async (_event, { files }: { files: string[] }) => {
      try {
        const userConfig = store.get('userConfig') || {};
        const result = detectLanguagePair(
          files,
          userConfig.sourceLanguage,
          userConfig.targetLanguage,
        );
        return { success: true, data: result };
      } catch (error) {
        logMessage(`Error detecting language pair: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 获取支持的语言列表
  ipcMain.handle('getSupportedLanguages', async () => {
    try {
      const languages = getSupportedLanguages();
      return { success: true, data: languages };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  // ============ 任务管理相关 ============

  // 获取所有校对任务
  ipcMain.handle('getProofreadTasks', async () => {
    try {
      const tasks = getProofreadTasks();
      return { success: true, data: tasks };
    } catch (error) {
      logMessage(`Error getting proofread tasks: ${error}`, 'error');
      return { success: false, error: String(error) };
    }
  });

  // 根据 ID 获取单个任务
  ipcMain.handle(
    'getProofreadTaskById',
    async (_event, { id }: { id: string }) => {
      try {
        const task = getProofreadTaskById(id);
        return { success: true, data: task };
      } catch (error) {
        logMessage(`Error getting proofread task: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 创建新任务
  ipcMain.handle(
    'createProofreadTask',
    async (
      _event,
      {
        items,
        name,
      }: {
        items: (Omit<
          ProofreadItem,
          'id' | 'lastPosition' | 'totalCount' | 'modifiedCount'
        > & { status?: ProofreadItem['status'] })[];
        name?: string;
      },
    ) => {
      try {
        logMessage(
          `Creating proofread task with ${items.length} items`,
          'info',
        );
        const task = createProofreadTask(items, name);
        return { success: true, data: task };
      } catch (error) {
        logMessage(`Error creating proofread task: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 更新任务
  ipcMain.handle(
    'updateProofreadTask',
    async (
      _event,
      {
        taskId,
        updates,
      }: {
        taskId: string;
        updates: any;
      },
    ) => {
      try {
        const task = updateProofreadTask(taskId, updates);
        if (!task)
          return { success: false, error: 'Proofread task no longer exists' };
        return { success: true, data: task };
      } catch (error) {
        logMessage(`Error updating proofread task: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 删除任务
  ipcMain.handle(
    'deleteProofreadTask',
    async (_event, { taskId }: { taskId: string }) => {
      try {
        logMessage(`Deleting proofread task: ${taskId}`, 'info');
        const deleted = deleteProofreadTask(taskId);
        await settleTaskDataReclaim();
        return { success: true, data: deleted };
      } catch (error) {
        logMessage(`Error deleting proofread task: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 清空所有任务
  ipcMain.handle('clearProofreadTasks', async () => {
    try {
      logMessage('Clearing all proofread tasks', 'info');
      clearProofreadTasks();
      await settleTaskDataReclaim();
      return { success: true };
    } catch (error) {
      logMessage(`Error clearing proofread tasks: ${error}`, 'error');
      return { success: false, error: String(error) };
    }
  });

  // ============ 项目管理相关 ============

  // 更新任务中的单个项目
  ipcMain.handle(
    'updateProofreadItem',
    async (
      _event,
      {
        taskId,
        itemId,
        updates,
      }: {
        taskId: string;
        itemId: string;
        updates: Partial<Omit<ProofreadItem, 'id'>>;
      },
    ) => {
      try {
        const item = updateProofreadItem(taskId, itemId, updates);
        return { success: true, data: item };
      } catch (error) {
        logMessage(`Error updating proofread item: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 完成当前项目并移动到下一个
  ipcMain.handle(
    'completeProofreadItem',
    async (
      _event,
      {
        taskId,
        itemId,
      }: {
        taskId: string;
        itemId: string;
      },
    ) => {
      try {
        logMessage(
          `Completing proofread item: ${itemId} in task ${taskId}`,
          'info',
        );
        const result = completeProofreadItem(taskId, itemId);
        return { success: true, data: result };
      } catch (error) {
        logMessage(`Error completing proofread item: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 向任务添加新项目
  ipcMain.handle(
    'addItemsToTask',
    async (
      _event,
      {
        taskId,
        items,
      }: {
        taskId: string;
        items: Omit<
          ProofreadItem,
          'id' | 'status' | 'lastPosition' | 'totalCount' | 'modifiedCount'
        >[];
      },
    ) => {
      try {
        logMessage(`Adding ${items.length} items to task ${taskId}`, 'info');
        const task = addItemsToTask(taskId, items);
        return { success: true, data: task };
      } catch (error) {
        logMessage(`Error adding items to task: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 从任务中移除项目
  ipcMain.handle(
    'removeItemFromTask',
    async (
      _event,
      {
        taskId,
        itemId,
      }: {
        taskId: string;
        itemId: string;
      },
    ) => {
      try {
        logMessage(`Removing item ${itemId} from task ${taskId}`, 'info');
        const task = removeItemFromTask(taskId, itemId);
        // Taking out the last item deletes the task; wait for its data to go as well.
        if (!task) await settleTaskDataReclaim();
        return { success: true, data: task };
      } catch (error) {
        logMessage(`Error removing item from task: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // 获取任务进度
  ipcMain.handle(
    'getTaskProgress',
    async (_event, { taskId }: { taskId: string }) => {
      try {
        const task = getProofreadTaskById(taskId);
        if (!task) {
          return { success: false, error: 'Task not found' };
        }
        const progress = getTaskProgress(task);
        return { success: true, data: progress };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );

  // ============ 兼容旧版本 ============

  // 获取旧版历史记录（用于迁移）
  ipcMain.handle('getProofreadHistories', async () => {
    try {
      const histories = getProofreadHistories();
      return { success: true, data: histories };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  // 清空旧版历史记录
  ipcMain.handle('clearProofreadHistories', async () => {
    try {
      clearProofreadHistories();
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  // ============ AI 优化相关 ============

  // 获取可用的 AI 翻译服务商列表
  ipcMain.handle('getAiTranslationProviders', async () => {
    try {
      const providers = store.get('translationProviders') || [];
      const aiProviders = providers.filter((p: Provider) => p.isAi);
      return { success: true, data: aiProviders };
    } catch (error) {
      logMessage(`Error getting AI providers: ${error}`, 'error');
      return { success: false, error: String(error) };
    }
  });

  // 优化单条字幕翻译
  ipcMain.handle(
    'optimizeSubtitle',
    async (
      event,
      {
        sourceText,
        targetText,
        providerId,
        customPrompt,
        mode = 'translation',
        sourceLanguage: requestedSourceLanguage,
        targetLanguage: requestedTargetLanguage,
        batchId,
        projectId,
        intent = 'polish',
        proofreadDataFile,
      }: {
        sourceText: string;
        targetText: string;
        providerId?: string;
        customPrompt?: string;
        mode?: 'translation' | 'transcript';
        sourceLanguage?: string;
        targetLanguage?: string;
        batchId?: string;
        projectId?: string;
        intent?: 'polish' | 'shorten';
        proofreadDataFile?: string;
      },
    ) => {
      const abortController = new AbortController();
      const key = batchId ? `${event.sender.id}:${batchId}` : undefined;
      if (key) {
        batchAbortControllers.get(key)?.abort();
        batchAbortControllers.set(key, abortController);
      }
      const onDestroyed = () => abortController.abort();
      event.sender.once('destroyed', onDestroyed);
      try {
        logMessage(`Optimizing subtitle translation`, 'info');

        // 获取用户配置
        const userConfig = store.get('userConfig') || {};

        // 使用传入的 providerId 或用户配置中的默认服务商
        const translateProviderId = providerId || userConfig.translateProvider;

        if (!translateProviderId || translateProviderId === '-1') {
          return {
            success: false,
            error: '请先选择一个 AI 翻译服务',
          };
        }

        // 获取翻译提供商
        const providers = store.get('translationProviders') || [];
        const provider = providers.find(
          (p: Provider) => p.id === translateProviderId,
        );

        if (!provider) {
          return {
            success: false,
            error: '未找到选择的翻译服务',
          };
        }

        // 检查是否为 AI 翻译服务
        if (!provider.isAi) {
          return {
            success: false,
            error: 'AI 优化功能仅支持 AI 翻译服务（如 OpenAI、Ollama 等）',
          };
        }

        // 获取翻译器
        const translator =
          TRANSLATOR_MAP[provider.type as keyof typeof TRANSLATOR_MAP];
        if (!translator) {
          return {
            success: false,
            error: `不支持的翻译服务类型: ${provider.type}`,
          };
        }

        // 获取源语言和目标语言
        const sourceLanguage =
          requestedSourceLanguage || userConfig.sourceLanguage || 'en';
        const targetLanguage =
          requestedTargetLanguage || userConfig.targetLanguage || 'zh';
        const ids = proofreadDataFile
          ? await readSidecarGlossaryIds(proofreadDataFile)
          : undefined;
        const glossaryContext = describeGlossaryContext(
          '校对页单条 AI 优化',
          ids,
        );
        const glossaryResolution =
          mode === 'translation'
            ? getTaskGlossaryResolution(ids, projectId)
            : undefined;
        if (glossaryResolution) {
          const fingerprint = glossaryConflictFingerprint(
            glossaryResolution.conflicts,
          );
          if (
            singleOptimizeConflictFingerprints.get(event.sender) !== fingerprint
          ) {
            logGlossaryConflicts(glossaryResolution.conflicts, glossaryContext);
            singleOptimizeConflictFingerprints.set(event.sender, fingerprint);
          }
        }
        const glossaryMatches = glossaryResolution
          ? matchGlossaryEntries(glossaryResolution.entries, [sourceText])
          : [];
        const glossarySelection = selectGlossaryPromptEntries(glossaryMatches);
        const glossaryBlock = buildGlossaryPromptBlock(
          glossarySelection.included,
        );
        logGlossaryMatches(
          glossarySelection.included,
          glossaryContext,
          glossarySelection.omittedCount,
        );

        // 根据是否有翻译内容选择不同的默认提示词
        const hasTranslation = targetText && targetText.trim();
        const defaultPrompt =
          mode === 'transcript'
            ? `Correct transcription errors and punctuation in this ${sourceLanguage} subtitle. Preserve meaning. Do not translate. Return only the corrected subtitle:\n${sourceText}`
            : hasTranslation
              ? `You are a professional subtitle translator and proofreader. Your task is to improve the translation of the following subtitle.

Original text (${sourceLanguage}):
${sourceText}

Current translation (${targetLanguage}):
${targetText}

Please provide an improved translation that:
1. More accurately conveys the meaning of the original
2. Uses natural and fluent ${targetLanguage} expressions
3. Is appropriate for subtitle display (concise but complete)
4. Maintains the tone and style of the original

Only respond with the improved translation, nothing else.`
              : `You are a professional subtitle translator. Your task is to translate the following subtitle.

Original text (${sourceLanguage}):
${sourceText}

Please translate to ${targetLanguage}:
1. Accurately convey the meaning of the original
2. Use natural and fluent ${targetLanguage} expressions
3. Be appropriate for subtitle display (concise but complete)
4. Maintain the tone and style of the original

Only respond with the translation, nothing else.`;

        // 如果有自定义提示词，替换变量
        let optimizePrompt = defaultPrompt;
        if (customPrompt && customPrompt.trim()) {
          // 处理简单的条件模板 {{#if targetText}}...{{else}}...{{/if}}
          let processedPrompt = customPrompt;
          if (hasTranslation) {
            // 有翻译内容：保留 if 块，移除 else 块
            processedPrompt = processedPrompt.replace(
              /\{\{#if\s+targetText\}\}([\s\S]*?)\{\{else\}\}[\s\S]*?\{\{\/if\}\}/g,
              '$1',
            );
          } else {
            // 无翻译内容：移除 if 块，保留 else 块
            processedPrompt = processedPrompt.replace(
              /\{\{#if\s+targetText\}\}[\s\S]*?\{\{else\}\}([\s\S]*?)\{\{\/if\}\}/g,
              '$1',
            );
          }

          optimizePrompt = processedPrompt.replace(
            /\{\{(sourceLanguage|targetLanguage|sourceText|targetText)\}\}/g,
            (_, key: string) =>
              ({
                sourceLanguage,
                targetLanguage,
                sourceText,
                targetText: targetText || '',
              })[key],
          );
        }

        // 调用翻译服务
        const optimizedProvider = {
          ...(await createExtendedProvider(provider)),
          systemPrompt: injectGlossaryPromptBlock(
            intent === 'shorten'
              ? 'Shorten subtitle text in its original language. Preserve names, facts, meaning, and tone. Do not translate or add information. Return only shorter text, without explanations.'
              : mode === 'transcript'
                ? 'You are a subtitle proofreader. Correct transcription in the original language. Do not translate. No explanations.'
                : 'You are a professional subtitle translation optimizer. Provide improved translations only, no explanations.',
            glossaryBlock,
          ),
          useJsonMode: false,
          structuredOutput: 'disabled' as const,
        };

        const result = await translator(
          optimizePrompt,
          optimizedProvider,
          sourceLanguage,
          targetLanguage,
          { signal: abortController.signal },
        );

        if (abortController.signal.aborted)
          return { success: false, cancelled: true };

        if (result) {
          // 清理结果，移除可能的引号或多余空白
          const resultText = Array.isArray(result) ? result.join('\n') : result;
          const cleanedResult = resultText
            .trim()
            .replace(/^["']|["']$/g, '')
            .trim();
          if (!cleanedResult)
            return { success: false, error: 'AI 优化返回空结果' };
          logMessage(`Subtitle optimization successful`, 'info');
          return { success: true, data: cleanedResult };
        } else {
          return {
            success: false,
            error: 'AI 优化返回空结果',
          };
        }
      } catch (error) {
        logMessage(`Error optimizing subtitle: ${error}`, 'error');
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        event.sender.removeListener('destroyed', onDestroyed);
        if (key && batchAbortControllers.get(key) === abortController)
          batchAbortControllers.delete(key);
      }
    },
  );

  // 批量优化字幕
  ipcMain.handle(
    'batchOptimizeSubtitles',
    async (
      event,
      {
        subtitles,
        providerId,
        customPrompt,
        batchSize = 5,
        maxRetries = 2,
        batchId,
        mode = 'translation',
        sourceLanguage: requestedSourceLanguage,
        targetLanguage: requestedTargetLanguage,
        projectId,
        proofreadDataFile,
      }: {
        subtitles: Array<{
          id: string;
          index: number;
          sourceContent: string;
          targetContent: string;
        }>;
        providerId?: string;
        customPrompt?: string;
        batchSize?: number;
        maxRetries?: number;
        batchId?: string;
        mode?: 'translation' | 'transcript';
        sourceLanguage?: string;
        targetLanguage?: string;
        projectId?: string;
        proofreadDataFile?: string;
      },
    ) => {
      const abortController = new AbortController();
      const key = batchId ? `${event.sender.id}:${batchId}` : undefined;
      if (key) {
        batchAbortControllers.get(key)?.abort();
        batchAbortControllers.set(key, abortController);
      }
      const onDestroyed = () => abortController.abort();
      event.sender.once('destroyed', onDestroyed);
      try {
        if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 50)
          return { success: false, error: 'Invalid batch size' };
        logMessage(
          `Starting batch optimization: ${subtitles.length} subtitles in batches of ${batchSize}`,
          'info',
        );

        // 获取用户配置
        const userConfig = store.get('userConfig') || {};
        const translateProviderId = providerId || userConfig.translateProvider;

        if (!translateProviderId || translateProviderId === '-1') {
          return {
            success: false,
            error: '请先选择一个 AI 翻译服务',
          };
        }

        // 获取翻译提供商
        const providers = store.get('translationProviders') || [];
        const provider = providers.find(
          (p: Provider) => p.id === translateProviderId,
        );

        if (!provider) {
          return {
            success: false,
            error: '未找到选择的翻译服务',
          };
        }

        if (!provider.isAi) {
          return {
            success: false,
            error: 'AI 优化功能仅支持 AI 翻译服务',
          };
        }

        const translator =
          TRANSLATOR_MAP[provider.type as keyof typeof TRANSLATOR_MAP];
        if (!translator) {
          return {
            success: false,
            error: `不支持的翻译服务类型: ${provider.type}`,
          };
        }

        const sourceLanguage =
          requestedSourceLanguage || userConfig.sourceLanguage || 'en';
        const targetLanguage =
          requestedTargetLanguage || userConfig.targetLanguage || 'zh';
        const ids = proofreadDataFile
          ? await readSidecarGlossaryIds(proofreadDataFile)
          : undefined;

        // 批处理循环已抽取到共享校正服务（openspec: add-ai-subtitle-refine D7）：
        // legacyMap 协议保持既有请求/响应格式、默认提示词与逐项提取规则，
        // 校对台交互与用户缓存的自定义提示词行为不变；管线遍 B 走同一服务的
        // anchored 协议，消除两套批处理逻辑漂移。
        const totalBatches = Math.ceil(subtitles.length / batchSize);
        const run = await runSubtitleCorrection({
          projectId,
          items: subtitles.map((sub) => ({
            id: sub.id,
            index: sub.index,
            source: sub.sourceContent,
            target: sub.targetContent,
          })),
          provider: await createExtendedProvider(provider),
          translator: translator as unknown as TranslatorFunction,
          mode,
          protocol: 'legacyMap',
          customPrompt,
          sourceLanguage,
          targetLanguage,
          batchSize,
          maxRetries,
          signal: abortController.signal,
          useGlossary: mode === 'translation',
          glossaryIds: ids,
          glossaryLabel: '校对页批量 AI 优化',
          onResult: (result) => {
            if (!event.sender.isDestroyed())
              event.sender.send('batchOptimizeResult', {
                batchId,
                index: result.index,
                status: result.status,
                optimizedTarget: result.corrected,
                error: result.error,
              });
          },
          onBatchProgress: (info) => {
            if (event.sender.isDestroyed()) return;
            event.sender.send('batchOptimizeProgress', {
              batchId,
              progress: Math.round(
                (info.processedCount / info.totalCount) * 100,
              ),
              currentBatch: info.currentBatch,
              totalBatches: info.totalBatches,
              processedCount: info.processedCount,
              totalCount: info.totalCount,
            });
          },
        });
        const cancelled = run.cancelled;
        const processedCount = run.processedCount;
        const results = run.results.map((r) => ({
          id: r.id,
          index: r.index ?? 0,
          sourceContent: r.source,
          originalTarget: r.originalTarget,
          optimizedTarget: r.corrected,
          status: r.status,
          ...(r.error ? { error: r.error } : {}),
        }));

        // 发送完成进度
        if (!event.sender.isDestroyed())
          event.sender.send('batchOptimizeProgress', {
            batchId,
            progress: cancelled
              ? Math.round((processedCount / subtitles.length) * 100)
              : 100,
            currentBatch: totalBatches,
            totalBatches,
            processedCount: cancelled ? processedCount : subtitles.length,
            totalCount: subtitles.length,
            completed: true,
          });

        logMessage(
          `Batch optimization ${cancelled ? 'cancelled' : 'completed'}: ${results.filter((r) => r.status === 'success').length}/${subtitles.length} successful`,
          'info',
        );

        return {
          success: true,
          cancelled,
          data: {
            results,
            summary: {
              total: subtitles.length,
              success: results.filter((r) => r.status === 'success').length,
              error: results.filter((r) => r.status === 'error').length,
              skipped: results.filter((r) => r.status === 'skipped').length,
            },
          },
        };
      } catch (error) {
        logMessage(`Error in batch optimization: ${error}`, 'error');
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        event.sender.removeListener('destroyed', onDestroyed);
        if (key && batchAbortControllers.get(key) === abortController)
          batchAbortControllers.delete(key);
      }
    },
  );

  // 重翻字幕（失败集中处理）：复用正式任务翻译链路，支持取消与部分结果
  ipcMain.handle(
    'retranslateSubtitles',
    async (
      event,
      {
        subtitles,
        providerId,
        sourceLanguage,
        targetLanguage,
        batchId,
        projectId,
        proofreadDataFile,
      }: {
        subtitles: Array<{
          id: string;
          startEndTime: string;
          content: string[];
        }>;
        providerId?: string;
        sourceLanguage?: string;
        targetLanguage?: string;
        batchId?: string;
        projectId?: string;
        proofreadDataFile?: string;
      },
    ) => {
      const abortController = new AbortController();
      const key = batchId ? `${event.sender.id}:${batchId}` : undefined;
      if (key) {
        batchAbortControllers.get(key)?.abort();
        batchAbortControllers.set(key, abortController);
      }
      const onDestroyed = () => abortController.abort();
      event.sender.once('destroyed', onDestroyed);
      const collected: TranslationResult[] = [];
      try {
        const userConfig: any = store.get('userConfig') || {};
        const translateProviderId = providerId || userConfig.translateProvider;
        if (!translateProviderId || translateProviderId === '-1') {
          return { success: false, error: 'NO_DEFAULT_PROVIDER' };
        }

        const providers = store.get('translationProviders') || [];
        const provider = providers.find(
          (p: Provider) => p.id === translateProviderId,
        );
        if (!provider) {
          return { success: false, error: 'NO_DEFAULT_PROVIDER' };
        }

        const translator = TRANSLATOR_MAP[
          provider.type as keyof typeof TRANSLATOR_MAP
        ] as unknown as TranslatorFunction;
        if (!translator) {
          return {
            success: false,
            error: `不支持的翻译服务类型: ${provider.type}`,
          };
        }
        const fallbackProviders = resolveProviderFallbacks(providers, provider);

        const from = sourceLanguage || userConfig.sourceLanguage || 'en';
        const to = targetLanguage || userConfig.targetLanguage || 'zh';
        const ids = proofreadDataFile
          ? await readSidecarGlossaryIds(proofreadDataFile)
          : undefined;

        logMessage(
          `Retranslating ${subtitles.length} subtitles with ${provider.name} (${from} -> ${to})`,
          'info',
        );

        // 跑在任务上下文中：翻译链路批次边界的取消检查可感知 signal
        await runWithTaskContext(
          { signal: abortController.signal, projectId },
          async () => {
            const extendedProviders = await Promise.all(
              [provider, ...fallbackProviders].map(createExtendedProvider),
            );
            await translateWithProvider(
              extendedProviders[0],
              subtitles,
              from,
              to,
              translator,
              undefined,
              async (batchResults) => {
                collected.push(...batchResults);
                if (!event.sender.isDestroyed())
                  event.sender.send('retranslateProgress', {
                    batchId,
                    done: collected.length,
                    total: subtitles.length,
                  });
              },
              1,
              true,
              undefined,
              extendedProviders.slice(1),
              (fallback) => {
                if (!event.sender.isDestroyed())
                  event.sender.send('retranslateProgress', {
                    batchId,
                    fallback: {
                      fromName: fallback.from.name,
                      toName: fallback.to.name,
                    },
                  });
              },
              undefined,
              undefined,
              { glossaryIds: ids },
            );
          },
        );

        logMessage(
          `Retranslate completed: ${collected.length}/${subtitles.length}`,
          'info',
        );
        return { success: true, cancelled: false, data: collected };
      } catch (error) {
        if (isTaskCancelledError(error)) {
          logMessage(
            `Retranslate cancelled with ${collected.length}/${subtitles.length} done`,
            'info',
          );
          return { success: true, cancelled: true, data: collected };
        }
        logMessage(`Error in retranslate: ${error}`, 'error');
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
          data: collected,
        };
      } finally {
        event.sender.removeListener('destroyed', onDestroyed);
        if (key && batchAbortControllers.get(key) === abortController)
          batchAbortControllers.delete(key);
      }
    },
  );

  logMessage('Proofread IPC handlers initialized', 'info');
}
