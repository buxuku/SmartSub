import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import {
  DEFAULT_DOWNLOAD_ENDPOINTS,
  type DownloadEndpointConfig,
} from '../../types/downloadConfig';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export interface ModelInfo {
  name: string;
  size: string;
  releasedAt?: string;
  needsCoreML: boolean;
  isQuantized?: boolean;
  isEnglishOnly?: boolean;
}

export interface ModelCategory {
  id: string;
  speed: number;
  quality: number;
  minRAM: number;
  models: ModelInfo[];
}

export const modelCategories: ModelCategory[] = [
  {
    id: 'tiny',
    speed: 5,
    quality: 2,
    minRAM: 2,
    models: [
      { name: 'tiny', size: '75 MB', releasedAt: '2022-09', needsCoreML: true },
      {
        name: 'tiny-q5_1',
        size: '32.2 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'tiny-q8_0',
        size: '43.5 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'tiny.en',
        size: '77.7 MB',
        releasedAt: '2022-09',
        needsCoreML: true,
        isEnglishOnly: true,
      },
      {
        name: 'tiny.en-q5_1',
        size: '32.2 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
      {
        name: 'tiny.en-q8_0',
        size: '43.6 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
    ],
  },
  {
    id: 'base',
    speed: 4,
    quality: 3,
    minRAM: 4,
    models: [
      { name: 'base', size: '148 MB', releasedAt: '2022-09', needsCoreML: true },
      {
        name: 'base-q5_1',
        size: '59.7 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'base-q8_0',
        size: '81.8 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'base.en',
        size: '148 MB',
        releasedAt: '2022-09',
        needsCoreML: true,
        isEnglishOnly: true,
      },
      {
        name: 'base.en-q5_1',
        size: '59.7 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
      {
        name: 'base.en-q8_0',
        size: '81.8 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
    ],
  },
  {
    id: 'small',
    speed: 3,
    quality: 4,
    minRAM: 6,
    models: [
      { name: 'small', size: '488 MB', releasedAt: '2022-09', needsCoreML: true },
      {
        name: 'small-q5_1',
        size: '190 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'small-q8_0',
        size: '264 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'small.en',
        size: '488 MB',
        releasedAt: '2022-09',
        needsCoreML: true,
        isEnglishOnly: true,
      },
      {
        name: 'small.en-q5_1',
        size: '190 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
      {
        name: 'small.en-q8_0',
        size: '264 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
    ],
  },
  {
    id: 'medium',
    speed: 2,
    quality: 5,
    minRAM: 10,
    models: [
      { name: 'medium', size: '1.53 GB', releasedAt: '2022-09', needsCoreML: true },
      {
        name: 'medium-q5_0',
        size: '539 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'medium-q8_0',
        size: '823 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'medium.en',
        size: '1.53 GB',
        releasedAt: '2022-09',
        needsCoreML: true,
        isEnglishOnly: true,
      },
      {
        name: 'medium.en-q5_0',
        size: '539 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
      {
        name: 'medium.en-q8_0',
        size: '823 MB',
        releasedAt: '2022-09',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
    ],
  },
  {
    id: 'largeTurbo',
    speed: 3,
    quality: 5,
    minRAM: 10,
    models: [
      {
        name: 'large-v3-turbo',
        size: '1.62 GB',
        releasedAt: '2024-10',
        needsCoreML: true,
      },
      {
        name: 'large-v3-turbo-q5_0',
        size: '574 MB',
        releasedAt: '2024-10',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'large-v3-turbo-q8_0',
        size: '874 MB',
        releasedAt: '2024-10',
        needsCoreML: false,
        isQuantized: true,
      },
    ],
  },
  {
    id: 'large',
    speed: 1,
    quality: 5,
    minRAM: 16,
    models: [
      { name: 'large-v3', size: '3.1 GB', releasedAt: '2023-11', needsCoreML: true },
      {
        name: 'large-v3-q5_0',
        size: '1.08 GB',
        releasedAt: '2023-11',
        needsCoreML: false,
        isQuantized: true,
      },
      { name: 'large-v2', size: '3.09 GB', releasedAt: '2022-12', needsCoreML: true },
      {
        name: 'large-v2-q5_0',
        size: '1.08 GB',
        releasedAt: '2022-12',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'large-v2-q8_0',
        size: '1.66 GB',
        releasedAt: '2022-12',
        needsCoreML: false,
        isQuantized: true,
      },
      { name: 'large-v1', size: '3.09 GB', releasedAt: '2022-09', needsCoreML: true },
    ],
  },
];

export const models = modelCategories.flatMap((cat) => cat.models);

export function getRecommendedCategory(totalMemoryGB: number): string {
  if (totalMemoryGB >= 16) return 'largeTurbo';
  if (totalMemoryGB >= 10) return 'small';
  if (totalMemoryGB >= 6) return 'small';
  if (totalMemoryGB >= 4) return 'base';
  return 'tiny';
}

export const needsCoreML = (model: string) => {
  const modelInfo = models.find((m) => m.name === model);
  return modelInfo ? modelInfo.needsCoreML : false;
};

/**
 * 支持的语言列表（前端使用）
 * 优化结构：默认使用 value 作为各平台的语言代码
 * 只有当某平台的代码与 value 不同时才显式定义，不支持则定义为 null
 */
export const supportedLanguage = [
  // 最常用语言
  { name: '中文', value: 'zh' },
  { name: '英语', value: 'en' },
  { name: '日语', value: 'ja', baidu: 'jp' },
  { name: '韩语', value: 'ko', baidu: 'kor' },
  { name: '法语', value: 'fr', baidu: 'fra' },
  { name: '德语', value: 'de' },
  { name: '西班牙语', value: 'es', baidu: 'spa' },
  { name: '俄语', value: 'ru' },
  { name: '葡萄牙语', value: 'pt' },
  { name: '意大利语', value: 'it' },

  // 其他欧洲语言
  { name: '荷兰语', value: 'nl' },
  { name: '波兰语', value: 'pl' },
  { name: '土耳其语', value: 'tr', baidu: null },
  { name: '瑞典语', value: 'sv', baidu: 'swe' },
  { name: '捷克语', value: 'cs' },
  { name: '丹麦语', value: 'da', baidu: 'dan' },
  { name: '芬兰语', value: 'fi', baidu: 'fin' },
  { name: '希腊语', value: 'el' },
  { name: '匈牙利语', value: 'hu' },
  { name: '挪威语', value: 'no', baidu: null },
  { name: '罗马尼亚语', value: 'ro', baidu: 'rom' },
  { name: '斯洛伐克语', value: 'sk', baidu: null },
  { name: '克罗地亚语', value: 'hr', baidu: null },
  { name: '塞尔维亚语', value: 'sr', baidu: null },
  { name: '斯洛文尼亚语', value: 'sl', baidu: 'slo' },
  { name: '保加利亚语', value: 'bg', baidu: 'bul' },
  { name: '乌克兰语', value: 'uk', baidu: null },
  { name: '爱沙尼亚语', value: 'et', baidu: 'est' },
  { name: '拉脱维亚语', value: 'lv', baidu: null },
  { name: '立陶宛语', value: 'lt', baidu: null },

  // 亚洲语言
  { name: '印地语', value: 'hi', baidu: null },
  { name: '泰语', value: 'th' },
  { name: '越南语', value: 'vi', baidu: 'vie' },
  { name: '印度尼西亚语', value: 'id', baidu: null },
  { name: '马来语', value: 'ms', baidu: null },
  { name: '泰米尔语', value: 'ta', baidu: null },
  { name: '乌尔都语', value: 'ur', baidu: null },
  { name: '马拉地语', value: 'mr', baidu: null },

  // 中东语言
  { name: '阿拉伯语', value: 'ar', baidu: 'ara' },
  { name: '希伯来语', value: 'he', baidu: null },
  { name: '波斯语', value: 'fa', baidu: null },

  // 其他语言
  { name: '阿非利堪斯语', value: 'af', baidu: null },
  { name: '加泰罗尼亚语', value: 'ca', baidu: null },
  { name: '加利西亚语', value: 'gl', baidu: null },
  { name: '塔加洛语', value: 'tl', baidu: null },
  { name: '斯瓦希里语', value: 'sw', baidu: null },
  { name: '威尔士语', value: 'cy', baidu: null },
  { name: '蒙古语', value: 'mn', baidu: null, volc: null },
  {
    name: '繁体中文',
    value: 'zh-Hant',
    baidu: 'cht',
    aliyun: 'zh-tw',
    google: 'zh-TW',
  },
  // 粤语：主要用于 Whisper 语音识别源语言；Google 翻译无粤语，标记为不支持
  { name: '粤语', value: 'yue', google: null },
];

// 翻译平台类型
type TranslateProvider = 'baidu' | 'volc' | 'aliyun' | 'google' | 'doubao';

/**
 * 语言代码转换函数
 * 优化逻辑：如果平台有显式定义则使用定义值（包括 null 表示不支持），否则使用 value 作为默认值
 */
export const convertLanguageCode = (
  code: string,
  target: TranslateProvider,
): string | null => {
  const lang = supportedLanguage.find((lang) => lang.value === code);
  if (!lang) return code;

  // 检查是否有显式定义该平台的映射（包括 null）
  if (target in lang) {
    return lang[target] as string | null;
  }

  // 没有显式定义，使用 value 作为默认值
  return lang.value;
};

export const openUrl = (url) => {
  window?.ipc?.send('openUrl', url);
};

export const gitCloneSteps = {
  'Compressing objects': '打包文件',
  'Receiving objects': '下载文件',
  'Resolving deltas': '解压文件',
  'Updating workdir': '更新文件',
};

export const isSubtitleFile = (filePath) => {
  const lower = typeof filePath === 'string' ? filePath.toLowerCase() : '';
  return (
    lower.endsWith('.srt') ||
    lower.endsWith('.ass') ||
    lower.endsWith('.ssa') ||
    lower.endsWith('.vtt') ||
    lower.endsWith('.lrc') ||
    lower.endsWith('.txt')
  );
};

// 纯音频扩展名：校对界面据此渲染紧凑音频播放器，避免空的视频黑框占位
const AUDIO_FILE_EXTENSIONS = [
  'mp3',
  'wav',
  'ogg',
  'aac',
  'wma',
  'flac',
  'm4a',
  'aiff',
  'ape',
  'opus',
  'ac3',
  'amr',
  'au',
];

export const isAudioPath = (filePath?: string): boolean => {
  if (!filePath) return false;
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  return AUDIO_FILE_EXTENSIONS.includes(ext);
};

export const getModelDownloadUrl = (
  modelName: string,
  source: 'hf-mirror' | 'huggingface',
  endpoints: Pick<
    DownloadEndpointConfig,
    'huggingFaceMirror' | 'huggingFaceOfficial'
  > = DEFAULT_DOWNLOAD_ENDPOINTS,
) => {
  // base 已含协议（如 https://hf-mirror.com），与用户在设置页配置的镜像保持一致。
  const base =
    source === 'hf-mirror'
      ? endpoints.huggingFaceMirror
      : endpoints.huggingFaceOfficial;
  return `${base}/ggerganov/whisper.cpp/resolve/main/ggml-${modelName.toLowerCase()}.bin?download=true`;
};

// 添加支持的文件扩展名常量
export const SUPPORTED_FILE_EXTENSIONS = [
  // 视频格式
  'mp4',
  'avi',
  'mov',
  'mkv',
  'flv',
  'wmv',
  'webm',
  // 音频格式
  'mp3',
  'wav',
  'ogg',
  'aac',
  'wma',
  'flac',
  'm4a',
  'aiff',
  'ape',
  'opus',
  'ac3',
  'amr',
  'au',
  'mid',
  // 其他常见格式
  '3gp',
  'asf',
  'rm',
  'rmvb',
  'vob',
  'ts',
  'mts',
  'm2ts',
  // 字幕格式
  'srt',
  'vtt',
  'ass',
  'ssa',
  'lrc',
  'txt',
] as const;

// 添加文件过滤方法
export const filterSupportedFiles = (files: File[]) => {
  return Array.from(files).filter((file) => {
    const ext = file.name.toLowerCase().split('.').pop();
    return SUPPORTED_FILE_EXTENSIONS.includes(
      ext as (typeof SUPPORTED_FILE_EXTENSIONS)[number],
    );
  });
};
