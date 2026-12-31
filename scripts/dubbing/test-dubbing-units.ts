/**
 * 配音对齐引擎纯逻辑单元测试（无 Electron / 无模型依赖）。
 *
 * 覆盖 main/helpers/dubbing 的可单测部分：
 *  - alignment: 槽位计算（间隙借用/末条/重叠/零长/空文件）、时长预估与校准、
 *    ratio 四档决策树、复测决策（重合成 vs atempo vs 过长零漏报）、
 *    最终规划 cursor 走查（顺延/截断/补静音）、mix 模式轨道分配、顺延字幕时间轴
 *  - audioPipeline: buildAtempoChain 链分解、writePcmAsWav 包头往返
 *  - service/tts 纯工具: azureUtils（SSML 构造/转义/rate 折算/端点拼接）、
 *    elevenlabsTtsUtils（base 规范化/speed clamp/body 构造）、
 *    volcengineTtsUtils（速率折算/body 构造/流解析/错误分类）
 *
 * 运行：npm run test:dubbing
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  computeSlots,
  estimateDurationMs,
  createCalibration,
  updateCalibration,
  calibratedEstimate,
  decideSpeedAction,
  recheckAfterSynthesis,
  buildAlignmentPlan,
  shiftedTimeline,
  DEFAULT_SPEECH_RATES,
  DEFAULT_TAIL_PADDING_MS,
  type AlignCue,
} from '../../main/helpers/dubbing/alignment';
import {
  buildAtempoChain,
  writePcmAsWav,
  readWavInfo,
} from '../../main/helpers/dubbing/audioPipeline';
import {
  escapeXml,
  azureLangFromVoice,
  speedToAzureProsodyRate,
  buildAzureSsml,
  buildAzureEndpoint,
  buildAzureVoicesListURL,
  mapAzureVoices,
  normalizeAzureHost,
} from '../../main/service/tts/azureUtils';
import {
  normalizeElevenLabsTtsBaseURL,
  buildElevenLabsTtsURL,
  buildElevenLabsVoicesURL,
  mapElevenLabsVoices,
  clampElevenLabsSpeed,
  buildElevenLabsBody,
} from '../../main/service/tts/elevenlabsTtsUtils';
import {
  buildVolcTtsHeaders,
  buildVolcTtsBody,
  speedToVolcSpeechRate,
  parseVolcTtsStream,
  volcTtsErrorHint,
} from '../../main/service/tts/volcengineTtsUtils';
import {
  ALIGN_ONESHOT_THRESHOLD,
  ALIGN_OVERLONG_THRESHOLD,
  DUBBING_GLOBAL_VOICE_ID,
  cueInheritsSpeaker,
  dubbingVoiceNeedsUpdate,
  missingDubbingSpeakerVoiceIds,
  primaryDubbingSpeakerId,
  resolveDubbingVoiceId,
  withDubbingGlobalSpeakerFallback,
  type DubbingSessionMeta,
} from '../../types/dubbing';
import {
  setDubbingSessionsRoot,
  getSessionDir,
  hashSubtitleContent,
  flushSessionMeta,
  readSessionMeta,
  deleteSessionData,
  resolvePersistedCue,
} from '../../main/helpers/dubbing/sessionStore';
import {
  parseTtsVoiceLabels,
  resolveTtsVoiceLabel,
} from '../../types/ttsProvider';
import {
  findDubbingProofreadDataFile,
  loadDubbingSpeakerMetadata,
} from '../../main/helpers/dubbing/speakerMetadata';
import {
  LEGACY_PROOFREAD_DIR,
  setProofreadDataRoot,
} from '../../main/helpers/proofreadDataStorage';
import { resolveTtsModelRequestForVoice } from '../../main/helpers/dubbing/ttsLanguageRules';
import {
  detectDubbingLanguage,
  dubbingSubtitleLanguage,
} from '../../main/helpers/dubbing/language';
import {
  normalizeTtsLanguage,
  resolveTtsLanguage,
  localTtsLanguageError,
} from '../../types/ttsLanguage';
import {
  dubbingInputKey,
  dubbingInputNeedsUpdate,
} from '../../main/helpers/dubbing/synthesisIdentity';
import { pipelineDubLanguage } from '../../main/helpers/pipeline/dubTextSource';
import {
  bilingualContentType,
  composeDisplayText,
  resolveDubbingScript,
} from '../../main/helpers/dubbing/bilingualScript';
import {
  layoutSubtitleColumns,
  renderBilingualCueText,
} from '../../main/helpers/subtitleLayout';
import { renderTemplate } from '../../main/helpers/template';
import { CONTENT_TEMPLATES } from '../../main/translate/constants';
import { prefixTextWithSpeakerNames } from '../../types/proofreadData';
import type { DubbingConfig } from '../../types/dubbing';
import type { ProofreadDataFileV2 } from '../../types/proofreadData';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
  } else {
    failed++;
    console.error(`✗ ${name}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

function ok(cond: boolean, name: string): void {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error(`✗ ${name}`);
  }
}

// Language provenance, conservative detection and artifact compatibility.
{
  eq(normalizeTtsLanguage('en_GB'), 'en-GB', 'locale: preserve region');
  eq(normalizeTtsLanguage('zh-hant'), 'zh-Hant', 'locale: preserve script');
  eq(normalizeTtsLanguage('auto'), undefined, 'locale: auto is not a language');
  eq(normalizeTtsLanguage(' AUTO '), undefined, 'locale: trim auto');
  eq(
    normalizeTtsLanguage('not valid'),
    undefined,
    'locale: reject malformed tags',
  );
  eq(
    resolveTtsLanguage({
      language: 'en-GB',
      subtitleLanguage: 'zh',
      voiceLanguage: 'zh',
    }),
    'en-GB',
    'language: explicit wins',
  );
  eq(
    resolveTtsLanguage({
      language: 'auto',
      subtitleLanguage: 'zh',
      detectedLanguage: 'en',
      voiceLanguage: 'en',
    }),
    'zh',
    'language: subtitle metadata wins',
  );
  eq(
    resolveTtsLanguage({ detectedLanguage: 'fr', voiceLanguage: 'en' }),
    'fr',
    'language: foreign text is not English',
  );
  eq(
    resolveTtsLanguage({ voiceLanguage: 'zh' }),
    'zh',
    'language: numeric-only subtitle uses voice fallback',
  );
  eq(resolveTtsLanguage({}), undefined, 'language: unknown remains unknown');
  eq(
    detectDubbingLanguage('90%\n2026\n12345'),
    undefined,
    'detection: numbers have no language',
  );
  eq(detectDubbingLanguage('Hi'), undefined, 'detection: too short');
  eq(
    detectDubbingLanguage('The project is 90% complete, 小明.'),
    'en',
    'detection: Chinese name does not change English sentence',
  );
  eq(
    detectDubbingLanguage('这是一个中文字幕，我们已经完成了整个项目。'),
    'zh',
    'detection: Chinese',
  );
  eq(
    detectDubbingLanguage('これは日本語の字幕です。価格は1500円です。'),
    'ja',
    'detection: Japanese is not Chinese',
  );
  eq(
    detectDubbingLanguage(
      'Bonjour, nous avons terminé le travail et nous reviendrons demain pour continuer le projet.',
    ),
    'fr',
    'detection: French is not English',
  );
  eq(
    pipelineDubLanguage({
      taskType: 'generateAndTranslate',
      translateProvider: 'p',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hant',
    }),
    'zh-Hant',
    'pipeline: translated text inherits target',
  );
  eq(
    pipelineDubLanguage({
      taskType: 'generateOnly',
      sourceLanguage: 'en-GB',
      targetLanguage: 'zh',
    }),
    'en-GB',
    'pipeline: original text ignores target',
  );
  eq(
    pipelineDubLanguage({
      taskType: 'translateOnly',
      translateProvider: '-1',
      sourceLanguage: 'auto',
      targetLanguage: 'zh',
    }),
    undefined,
    'pipeline: disabled translation and auto source need detection',
  );
  eq(
    localTtsLanguageError('vits-zh-aishell3', 'en'),
    'en',
    'VITS: reject unsupported language',
  );
  eq(
    localTtsLanguageError('kokoro-multi-lang-v1_1', 'ja'),
    'ja',
    'Kokoro: reject unsupported language',
  );
  eq(
    localTtsLanguageError('zipvoice-distill-zh-en', 'en-GB'),
    undefined,
    'ZipVoice: accept English regional locale',
  );

  const config: DubbingConfig = {
    engine: { kind: 'local', modelId: 'kokoro-multi-lang-v1_1' },
    voice: '0',
    globalSpeed: 1,
    background: 'mute',
    output: 'audioOnly',
  };
  const key = dubbingInputKey(config, '0', '90%', 'en-GB');
  eq(
    dubbingInputKey({ ...config, cloneQuality: 'high' }, '0', '90%', 'en-GB'),
    key,
    'identity: irrelevant clone quality does not invalidate Kokoro',
  );
  eq(
    dubbingInputKey(config, '0', '90%', 'en_GB'),
    key,
    'identity: canonical locales reuse audio',
  );
  ok(
    key !== dubbingInputKey(config, '0', '90%', 'zh'),
    'identity: same text/voice changed language invalidates',
  );
  ok(
    key !== dubbingInputKey(config, '0', '80%', 'en-GB'),
    'identity: edited text invalidates',
  );
  eq(
    dubbingInputNeedsUpdate(key, key, config),
    false,
    'identity: unchanged input reuses',
  );
  eq(
    dubbingInputNeedsUpdate(undefined, key, config),
    true,
    'identity: legacy local audio requires regeneration',
  );
  eq(
    dubbingInputNeedsUpdate('old-rule-key', key, config),
    true,
    'identity: rule changes invalidate',
  );
  const cloud: DubbingConfig = {
    ...config,
    engine: { kind: 'cloud', providerId: 'p' },
  };
  eq(
    dubbingInputNeedsUpdate(undefined, key, cloud),
    true,
    'identity: legacy cloud alignment must be regenerated without deleting the WAV',
  );
  eq(
    dubbingInputNeedsUpdate(undefined, key, { ...cloud, language: 'zh' }),
    true,
    'identity: explicit language invalidates legacy cloud audio',
  );

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dubbing-language-'));
  try {
    const sidecar = path.join(temp, 'meta.json');
    const source = path.join(temp, 'source.srt');
    const target = path.join(temp, 'target.srt');
    fs.writeFileSync(
      sidecar,
      JSON.stringify({
        version: 2,
        speakers: [],
        cues: [],
        meta: {
          sourceFile: source,
          targetFile: target,
          sourceLanguage: 'en-GB',
          targetLanguage: 'zh-Hant',
        },
      }),
    );
    eq(
      dubbingSubtitleLanguage(source, sidecar),
      'en-GB',
      'metadata: source path selects source language',
    );
    eq(
      dubbingSubtitleLanguage(target, sidecar),
      'zh-Hant',
      'metadata: target path selects target language',
    );
    eq(
      dubbingSubtitleLanguage(path.join(temp, 'unrelated.srt'), sidecar),
      undefined,
      'metadata: explicit sidecar does not assign unrelated text its target language',
    );
    eq(
      dubbingSubtitleLanguage(path.join(temp, 'movie.pt-BR.srt')),
      'pt-BR',
      'metadata: filename preserves region',
    );
    eq(
      dubbingSubtitleLanguage(path.join(temp, 'movie.foo.srt')),
      undefined,
      'metadata: ordinary filename suffix is not a language',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// ── Kokoro 多语音色：英文 sid 不加载中文数字 FST（issue #426）──────────────

{
  const kokoro = {
    id: 'kokoro-multi-lang-v1_1',
    defaultVoiceId: '10',
    voices: [
      { id: '0', lang: 'en' as const },
      { id: '1', lang: 'en' as const },
      { id: '2', lang: 'en' as const },
      { id: '10', lang: 'zh' as const },
    ],
  };
  const baseModel = {
    modelType: 'kokoro',
    ruleFsts:
      '/models/kokoro/phone-zh.fst,/models/kokoro/date-zh.fst,/models/kokoro/number-zh.fst',
  };

  for (const voiceId of ['0', '1', '2']) {
    const englishModel = resolveTtsModelRequestForVoice(
      kokoro,
      baseModel,
      voiceId,
    );
    eq(
      englishModel.ruleFsts,
      undefined,
      `kokoro: 英文音色 ${voiceId} 不加载中文数字 FST`,
    );
  }

  eq(
    resolveTtsModelRequestForVoice(kokoro, baseModel, '10').ruleFsts,
    baseModel.ruleFsts,
    'kokoro: 中文音色继续加载中文数字 FST',
  );
  eq(
    resolveTtsModelRequestForVoice(kokoro, baseModel, 'missing').ruleFsts,
    baseModel.ruleFsts,
    'kokoro: 未知音色按默认中文音色回退',
  );
  ok(Boolean(baseModel.ruleFsts), 'kokoro: 语言适配不修改基础模型请求');

  const vits = {
    id: 'vits-zh-aishell3',
    defaultVoiceId: '0',
    voices: [{ id: '0', lang: 'zh' as const }],
  };
  eq(
    resolveTtsModelRequestForVoice(kokoro, baseModel, '10', 'en-GB').ruleFsts,
    undefined,
    'Kokoro: speech language overrides voice language',
  );
  eq(
    resolveTtsModelRequestForVoice(kokoro, baseModel, '0', 'zh-Hant').ruleFsts,
    baseModel.ruleFsts,
    'Kokoro: Chinese text keeps Chinese FST with English voice',
  );
  const vitsModel = { modelType: 'vits', ruleFsts: '/models/vits/number.fst' };
  eq(
    resolveTtsModelRequestForVoice(vits, vitsModel, '0').ruleFsts,
    vitsModel.ruleFsts,
    'vits: 非 Kokoro 模型不受影响',
  );
}

function cue(
  index: number,
  startMs: number,
  endMs: number,
  text = 'x',
): AlignCue {
  return { index, startMs, endMs, text };
}

// ── computeSlots：间隙借用 / 末条 / 重叠 / 零长 / 空文件 ─────────────────────

{
  // 间隙借用：A 1000–3000，B start 5000 → A 槽位 4000（2s 字幕 + 2s 间隙）
  const slots = computeSlots([cue(0, 1000, 3000), cue(1, 5000, 7000)], {
    mediaDurationMs: 10000,
  });
  eq(slots[0].slotMs, 2000, 'slots: 原字幕区间不自动借用空白');
  eq(slots[0].availableGapMs, 2000, 'slots: 显式借用可用的空白');
  eq(slots[0].overlapNext, false, 'slots: 无重叠不标记');
  // 末条：媒体总长 10000 − start 5000 = 5000
  eq(slots[1].slotMs, 2000, 'slots: 末条仍使用原字幕时间窗');
  eq(slots[1].availableGapMs, 3000, 'slots: 已知媒体尾部可显式借用');
}

{
  // 末条无媒体时长：自身时长 + 尾部余量
  const slots = computeSlots([cue(0, 0, 2000)]);
  eq(
    slots[0].slotMs,
    2000 + DEFAULT_TAIL_PADDING_MS,
    'slots: 未知媒体尾部不增加假定空白',
  );
}

{
  // 重叠：A 0–5000，B 3000–8000 → A 不被挤压（槽位=自身 5000），标记 overlapNext
  const slots = computeSlots([cue(0, 0, 5000), cue(1, 3000, 8000)], {
    mediaDurationMs: 10000,
  });
  eq(slots[0].slotMs, 5000, 'slots: 重叠时本条槽位回落自身时长(不挤压)');
  eq(slots[0].overlapNext, true, 'slots: 重叠标记在前条');
  eq(slots[1].slotMs, 5000, 'slots: 重叠后条保留原时间窗');
}

{
  // 零长 cue：槽位 = 到下条 start 的窗口
  const slots = computeSlots([cue(0, 1000, 1000), cue(1, 2000, 3000)], {
    mediaDurationMs: 5000,
  });
  eq(slots[0].slotMs, 0, 'slots: 零长 cue 不自动借用后续窗口');
  // 完全同刻零长 + 有长下条:窗口为 0,回落自身 0
  const slots2 = computeSlots([cue(0, 1000, 1000), cue(1, 1000, 3000)], {
    mediaDurationMs: 5000,
  });
  eq(slots2[0].slotMs, 0, 'slots: 同刻零长槽位为 0(交由决策树判过长)');
}

{
  // 空文件与乱序输入
  eq(computeSlots([]), [], 'slots: 空输入产出空规划');
  const slots = computeSlots([cue(1, 5000, 6000), cue(0, 1000, 2000)], {
    mediaDurationMs: 8000,
  });
  eq(
    slots.map((s) => s.index),
    [0, 1],
    'slots: 输出按 startMs 排序',
  );
}

// ── estimateDurationMs / 校准 ────────────────────────────────────────────────

{
  // 30 个 CJK 字 ≈ 30/4.1 s;60 拉丁字符 ≈ 60/17.3 s;混排相加
  const zh = '你'.repeat(30);
  const en = 'a'.repeat(60);
  eq(
    estimateDurationMs(zh),
    Math.round((30 / 4.1) * 1000),
    'estimate: 纯中文按 cjk 基准',
  );
  eq(
    estimateDurationMs(en),
    Math.round((60 / 17.3) * 1000),
    'estimate: 纯英文按 latin 基准',
  );
  eq(
    estimateDurationMs(zh + ' ' + en),
    Math.round((30 / 4.1 + 60 / 17.3) * 1000),
    'estimate: 混排分开折算相加(空白不计)',
  );
  eq(estimateDurationMs(''), 0, 'estimate: 空文本为 0');
  ok(
    DEFAULT_SPEECH_RATES.cjkCharsPerSec === 4.1,
    'estimate: zh 基准来自实测 4.1 字/s',
  );
}

{
  // 校准:样本不足原样;足量后按 Σ实测/Σ预估 修正
  let cal = createCalibration();
  eq(calibratedEstimate(1000, cal), 1000, 'calibration: 无样本原样返回');
  cal = updateCalibration(cal, 4000, 5000); // 实测比预估长 25%
  eq(calibratedEstimate(1000, cal), 1250, 'calibration: 足量样本后放大 25%');
  cal = updateCalibration(cal, 4000, 3000);
  eq(calibratedEstimate(1000, cal), 1000, 'calibration: 双向样本回归 1.0');
}

// Estimates never change the requested speech speed, including native/SSML.

{
  // ≤1.0:原速
  eq(
    decideSpeedAction(900, 1000, 'native'),
    { preSpeed: 1, needsRecheck: true, estimatedOverlong: false, ratio: 0.9 },
    'decide: 即使估计可用仍需实测',
  );
  // (1.0, 1.15]:预控制一次到位
  const d2 = decideSpeedAction(1100, 1000, 'native');
  eq(
    [d2.preSpeed, d2.needsRecheck, d2.estimatedOverlong],
    [1, true, false],
    'decide: ratio≤1.15 保持用户语速等待实测',
  );
  // (1.15, 1.5]:预控制 + 复测
  const d3 = decideSpeedAction(1400, 1000, 'native');
  eq(
    [d3.preSpeed, d3.needsRecheck, d3.estimatedOverlong],
    [1, true, true],
    'decide: ratio=1.4 超限候选但不自动提速',
  );
  // >1.5:过长候选,预控制封顶红线
  const d4 = decideSpeedAction(2000, 1000, 'native');
  eq(
    [d4.preSpeed, d4.needsRecheck, d4.estimatedOverlong],
    [1, true, true],
    'decide: 大幅超限仍不自动提速',
  );
  // 边界值恰在阈值上
  eq(
    decideSpeedAction(1150, 1000, 'native').needsRecheck,
    true,
    'decide: ratio=1.15 必须实测',
  );
  eq(
    decideSpeedAction(1500, 1000, 'native').estimatedOverlong,
    true,
    'decide: ratio=1.5 是过长候选',
  );
}

{
  // speedControl='none':无预控制,超槽一律原速+复测
  const d = decideSpeedAction(1300, 1000, 'none');
  eq(
    [d.preSpeed, d.needsRecheck],
    [1, true],
    'decide: none 引擎原速合成走复测 atempo',
  );
  // 零槽位(同刻零长):判过长
  ok(
    decideSpeedAction(500, 0, 'native').estimatedOverlong,
    'decide: 零槽位判过长(零漏报)',
  );
  // 空文本:静音行,无动作
  eq(
    decideSpeedAction(0, 1000, 'native').ratio,
    0,
    'decide: 空文本 ratio=0 原速',
  );
  ok(ALIGN_ONESHOT_THRESHOLD === 1.15, 'decide: 一次到位阈值 1.15');
}

// ── recheckAfterSynthesis:复测决策 ─────────────────────────────────────────

{
  // 落槽:补静音
  eq(
    recheckAfterSynthesis(900, 1000, 1, { canResynthesize: true }),
    { type: 'fit', padMs: 100 },
    'recheck: 落槽补静音',
  );
  const r = recheckAfterSynthesis(1150, 1000, 1, { canResynthesize: true });
  eq(r, { type: 'atempo', factor: 1.15 }, 'recheck: 恰好15%使用保持音高压缩');
  // 已重合成过仍超:不再迭代,转 atempo(保证终止)
  eq(
    recheckAfterSynthesis(1100, 1000, 1, {
      canResynthesize: true,
      alreadyResynthesized: true,
    }),
    { type: 'atempo', factor: 1.1 },
    'recheck: 重合成一次后仍超转 atempo',
  );
  // 云端:atempo 残余倍率
  eq(
    recheckAfterSynthesis(1100, 1000, 1, { canResynthesize: false }),
    { type: 'atempo', factor: 1.1 },
    'recheck: 云端超槽走 atempo',
  );
  // 综合倍率超红线:过长(零漏报)——1.4(已用)×1.2(残余)=1.68>1.5
  const o = recheckAfterSynthesis(1200, 1000, 1.4, { canResynthesize: true });
  ok(
    o.type === 'overlong' && Math.abs((o as any).requiredFactor - 1.68) < 1e-9,
    'recheck: 综合倍率超红线判过长',
  );
  // 零槽位:过长
  ok(
    recheckAfterSynthesis(500, 0, 1, { canResynthesize: true }).type ===
      'overlong',
    'recheck: 零槽位判过长',
  );
  // 静音行:fit
  eq(
    recheckAfterSynthesis(0, 1000, 1, { canResynthesize: true }),
    { type: 'fit', padMs: 1000 },
    'recheck: 空音频视为落槽',
  );
  eq(ALIGN_OVERLONG_THRESHOLD, 1.15, 'recheck: 自动压缩硬上限15%');
  eq(
    recheckAfterSynthesis(1151, 1000, 1, { canResynthesize: true }).type,
    'overlong',
    'recheck: 超过边界1ms不自动压缩',
  );
  eq(
    recheckAfterSynthesis(1001, 1000, 1, { canResynthesize: false }).type,
    'atempo',
    'recheck: 小幅超限也不能静默截断',
  );
}

{
  const list = [
    cue(0, 0, 5000),
    cue(1, 1000, 2000),
    cue(2, 3000, 4000),
    cue(3, 8000, 9000),
  ];
  const slots = computeSlots(list.reverse());
  eq(
    slots.map((slot) => slot.availableGapMs),
    [3000, 0, 0, 0],
    'gap: 无序嵌套区间不把其他角色讲话当空白',
  );
  const borrowed = computeSlots([
    { ...cue(0, 0, 2000), borrowedMs: 800 },
    cue(1, 4000, 5000),
  ]);
  eq(borrowed[0].slotMs, 2800, 'gap: 只有显式借用增加时间窗');
  eq(
    computeSlots([
      { ...cue(0, 0, 2000), borrowedMs: 2500 },
      cue(1, 4000, 5000),
    ])[0].slotMs,
    2000,
    'gap: 失效借用不延伸到后文',
  );
  eq(
    computeSlots([cue(0, 0, 2000), cue(1, 2000, 3000)])[0].availableGapMs,
    0,
    'gap: 相邻行无空白',
  );
  eq(
    computeSlots([cue(0, 0, 2000)], { mediaDurationMs: 1800 })[0].slotMs,
    1800,
    'gap: 不越过媒体结尾',
  );
}

// ── buildAlignmentPlan:cursor 走查 ─────────────────────────────────────────

{
  // 正常两条:锚定原 start,短于槽位补静音
  const cues = [cue(0, 1000, 3000), cue(1, 5000, 7000)];
  const slots = computeSlots(cues, { mediaDurationMs: 10000 });
  const plan = buildAlignmentPlan(
    [
      {
        index: 0,
        startMs: 1000,
        durationMs: 1500,
        action: { type: 'none' },
        overlong: false,
      },
      {
        index: 1,
        startMs: 5000,
        durationMs: 2000,
        action: { type: 'none' },
        overlong: false,
      },
    ],
    slots,
    { overflow: 'truncate' },
  );
  eq(
    plan.items.map((i) => [i.targetStartMs, i.durationMs, i.padMs]),
    [
      [1000, 1500, 500],
      [5000, 2000, 0],
    ],
    'plan: 正常行锚定原 start,补静音=槽位-时长',
  );
  eq(plan.overlongIndexes, [], 'plan: 无过长清单');
  eq(plan.overlapIndexes, [], 'plan: 无重叠清单');
}

{
  // truncate:超槽截断,时间轴不漂移
  const cues = [cue(0, 0, 2000), cue(1, 2000, 4000)];
  const slots = computeSlots(cues, { mediaDurationMs: 6000 });
  const plan = buildAlignmentPlan(
    [
      {
        index: 0,
        startMs: 0,
        durationMs: 2500,
        action: { type: 'none' },
        overlong: true,
      },
      {
        index: 1,
        startMs: 2000,
        durationMs: 1000,
        action: { type: 'none' },
        overlong: false,
      },
    ],
    slots,
    { overflow: 'truncate' },
  );
  eq(
    plan.items.map((i) => [i.targetStartMs, i.durationMs]),
    [
      [0, 2000],
      [2000, 1000],
    ],
    'plan: truncate 截断到槽位,后条不受影响',
  );
  eq(plan.overlongIndexes, [0], 'plan: 过长行进清单(用户未接受)');
}

{
  // shift:超槽顺延后条,重叠标记
  const cues = [cue(0, 0, 2000), cue(1, 2000, 4000)];
  const slots = computeSlots(cues, { mediaDurationMs: 6000 });
  const plan = buildAlignmentPlan(
    [
      {
        index: 0,
        startMs: 0,
        durationMs: 2500,
        action: { type: 'none' },
        overlong: false,
      },
      {
        index: 1,
        startMs: 2000,
        durationMs: 1000,
        action: { type: 'none' },
        overlong: false,
      },
    ],
    slots,
    { overflow: 'shift' },
  );
  eq(
    plan.items.map((i) => [i.targetStartMs, i.durationMs]),
    [
      [0, 2500],
      [2500, 1000],
    ],
    'plan: shift 模式后条顺延',
  );
  eq(plan.overlapIndexes, [1], 'plan: 被顺延行进重叠清单');
  // 顺延字幕时间轴
  eq(
    shiftedTimeline(plan),
    [
      { index: 0, startMs: 0, endMs: 2500 },
      { index: 1, startMs: 2500, endMs: 3500 },
    ],
    'plan: 顺延字幕时间轴反映实际占用',
  );
}

{
  // 重叠 cue:A 0–5000 与 B 3000–8000,B 按 A 实际结束顺延
  const cues = [cue(0, 0, 5000), cue(1, 3000, 8000)];
  const slots = computeSlots(cues, { mediaDurationMs: 10000 });
  const plan = buildAlignmentPlan(
    [
      {
        index: 0,
        startMs: 0,
        durationMs: 4800,
        action: { type: 'none' },
        overlong: false,
      },
      {
        index: 1,
        startMs: 3000,
        durationMs: 4000,
        action: { type: 'none' },
        overlong: false,
      },
    ],
    slots,
    { overflow: 'truncate' },
  );
  eq(
    plan.items.map((i) => [i.targetStartMs, i.durationMs]),
    [
      [0, 4800],
      [4800, 4000],
    ],
    'plan: 重叠后条顺延到前条实际结束,不撞车',
  );
  eq(
    plan.overlapIndexes,
    [0, 1],
    'plan: 重叠双方都进清单(前条标记+后条被顺延)',
  );
}

{
  // 空输入
  const plan = buildAlignmentPlan([], [], { overflow: 'truncate' });
  eq(
    plan,
    { items: [], overlongIndexes: [], overlapIndexes: [] },
    'plan: 空文件产出空规划',
  );
}

// ── buildAlignmentPlan:mix 模式轨道分配 ─────────────────────────────────────

{
  // 两两重叠:A 0–5000 与 B 3000–8000,mix 下各占一轨、锚定原 start
  const cues = [cue(0, 0, 5000), cue(1, 3000, 8000)];
  const slots = computeSlots(cues, { mediaDurationMs: 10000 });
  const finals = [
    {
      index: 0,
      startMs: 0,
      durationMs: 4800,
      action: { type: 'none' as const },
      overlong: false,
    },
    {
      index: 1,
      startMs: 3000,
      durationMs: 4000,
      action: { type: 'none' as const },
      overlong: false,
    },
  ];
  const plan = buildAlignmentPlan(finals, slots, {
    overflow: 'truncate',
    overlapMode: 'mix',
  });
  eq(
    plan.items.map((i) => [i.targetStartMs, i.lane]),
    [
      [0, 0],
      [3000, 1],
    ],
    'mix: 重叠行分轨锚定原 start,互不顺延',
  );
  eq(plan.overlapIndexes, [0], 'mix: 重叠告警仍在(前条 overlapNext)');
  // 同输入 shift 模式:后条顺延、单轨(回归)
  const shiftPlan = buildAlignmentPlan(finals, slots, {
    overflow: 'truncate',
    overlapMode: 'shift',
  });
  eq(
    shiftPlan.items.map((i) => [i.targetStartMs, i.lane]),
    [
      [0, 0],
      [4800, 0],
    ],
    'mix 回归: shift 模式仍按 start 顺延且恒轨 0',
  );
}

{
  // 三行互叠:各占一轨;后续无重叠行回落轨 0
  const cues = [
    cue(0, 0, 6000),
    cue(1, 1000, 7000),
    cue(2, 2000, 8000),
    cue(3, 9000, 10000),
  ];
  const slots = computeSlots(cues, { mediaDurationMs: 12000 });
  const finals = cues.map((c) => ({
    index: c.index,
    startMs: c.startMs,
    durationMs: 800,
    action: { type: 'none' as const },
    overlong: false,
  }));
  const plan = buildAlignmentPlan(finals, slots, {
    overflow: 'truncate',
    overlapMode: 'mix',
  });
  eq(
    plan.items.map((i) => i.lane),
    [0, 1, 2, 0],
    'mix: 三行互叠占三轨,错开后回落轨 0(贪心最小编号)',
  );
  eq(
    plan.items.map((i) => i.targetStartMs),
    [0, 1000, 2000, 9000],
    'mix: 全部锚定原 start',
  );
}

{
  // 无重叠字幕:mix 与 shift 产出等价(含 overflow shift 溢出仍走轨内顺延)
  const cues = [cue(0, 0, 2000), cue(1, 2000, 4000)];
  const slots = computeSlots(cues, { mediaDurationMs: 6000 });
  const finals = [
    {
      index: 0,
      startMs: 0,
      durationMs: 2500, // 溢出槽位(2000)
      action: { type: 'none' as const },
      overlong: false,
    },
    {
      index: 1,
      startMs: 2000,
      durationMs: 1000,
      action: { type: 'none' as const },
      overlong: false,
    },
  ];
  const mixPlan = buildAlignmentPlan(finals, slots, {
    overflow: 'shift',
    overlapMode: 'mix',
  });
  const shiftPlan = buildAlignmentPlan(finals, slots, {
    overflow: 'shift',
    overlapMode: 'shift',
  });
  eq(mixPlan, shiftPlan, 'mix: 无重叠字幕两模式规划完全等价(溢出顺延同轨消解)');
  eq(
    mixPlan.items.map((i) => [i.targetStartMs, i.lane]),
    [
      [0, 0],
      [2500, 0],
    ],
    'mix: 合成溢出不开新轨(轨道分配按原字幕区间)',
  );
}

// ── buildAtempoChain(audioPipeline 纯函数部分)──────────────────────────────

{
  eq(buildAtempoChain(1.3), [1.3], 'atempo: 区间内单级');
  eq(buildAtempoChain(3), [2, 1.5], 'atempo: 3x 链式 2.0×1.5');
  eq(buildAtempoChain(5), [2, 2, 1.25], 'atempo: 5x 链式 2×2×1.25');
  eq(buildAtempoChain(0.4), [0.5, 0.8], 'atempo: 慢放 0.4 链式 0.5×0.8');
  eq(buildAtempoChain(1), [1], 'atempo: 1.0 保留单级(显式无变速)');
  let threw = false;
  try {
    buildAtempoChain(0);
  } catch {
    threw = true;
  }
  ok(threw, 'atempo: 非法倍率抛错');
}

// ── writePcmAsWav:裸 PCM 包头往返(ElevenLabs 零转码落盘)────────────────────

{
  const tmp = path.join(os.tmpdir(), `smartsub-test-pcm-${Date.now()}.wav`);
  try {
    // 1 秒 24kHz 16-bit 单声道 = 48000 字节
    const pcm = Buffer.alloc(48000);
    const durationMs = writePcmAsWav(pcm, 24000, tmp);
    eq(durationMs, 1000, 'pcmWav: 返回时长按字节折算');
    const info = readWavInfo(tmp);
    eq(
      [info.sampleRate, info.channels, info.bitsPerSample, info.durationMs],
      [24000, 1, 16, 1000],
      'pcmWav: readWavInfo 往返一致',
    );
    // 奇数字节:截齐 16-bit 对齐
    const odd = writePcmAsWav(Buffer.alloc(3), 24000, tmp);
    eq(readWavInfo(tmp).dataBytes, 2, 'pcmWav: 奇数字节截齐对齐');
    ok(odd === 0, 'pcmWav: 不足 1ms 时长取整为 0');
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

// ── azureUtils:SSML 构造 / 转义 / rate 折算 / 端点拼接 ──────────────────────

{
  eq(
    escapeXml(`a&b<c>"d'`),
    'a&amp;b&lt;c&gt;&quot;d&apos;',
    'azure: XML 五字符转义',
  );
  eq(
    azureLangFromVoice('zh-CN-XiaoxiaoNeural'),
    'zh-CN',
    'azure: voice 名推导 lang',
  );
  eq(
    azureLangFromVoice('yue-CN-XiaoMinNeural'),
    'yue-CN',
    'azure: 三字母语种前缀',
  );
  eq(azureLangFromVoice('weird'), 'en-US', 'azure: 非常规命名回落 en-US');

  eq(speedToAzureProsodyRate(1), null, 'azure: speed=1 省略 prosody');
  eq(speedToAzureProsodyRate(undefined), null, 'azure: 缺省 speed 省略');
  eq(speedToAzureProsodyRate(1.004), null, 'azure: 折算 0% 省略');
  eq(speedToAzureProsodyRate(1.3), '+30%', 'azure: 加速折算正百分比');
  eq(speedToAzureProsodyRate(0.8), '-20%', 'azure: 减速折算负百分比');
  eq(speedToAzureProsodyRate(3), '+100%', 'azure: clamp 上界 2.0');
  eq(speedToAzureProsodyRate(0.2), '-50%', 'azure: clamp 下界 0.5');

  const ssml = buildAzureSsml('Hi & bye', 'en-US-AriaNeural', 1.2);
  ok(
    ssml.includes('<prosody rate="+20%">Hi &amp; bye</prosody>') &&
      ssml.includes('xml:lang="en-US"') &&
      ssml.includes('<voice name="en-US-AriaNeural">'),
    'azure: SSML 含转义文本与 prosody 包裹',
  );
  ok(
    !buildAzureSsml('你好', 'zh-CN-XiaoxiaoNeural', 1).includes('<prosody'),
    'azure: 原速 SSML 无 prosody 元素(省计费字符)',
  );

  eq(
    buildAzureEndpoint('eastasia'),
    'https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1',
    'azure: region 拼接默认端点',
  );
  eq(
    buildAzureEndpoint('eastasia', 'https://chinaeast2.tts.speech.azure.cn'),
    'https://chinaeast2.tts.speech.azure.cn/cognitiveservices/v1',
    'azure: endpoint 覆盖并补全路径',
  );
  eq(
    buildAzureEndpoint(undefined, 'https://x.azure.cn/cognitiveservices/v1/'),
    'https://x.azure.cn/cognitiveservices/v1',
    'azure: endpoint 已含路径不重复追加',
  );
  // 门户「终结点」域名（认知服务通用域）自动改写到 TTS 域名
  eq(
    normalizeAzureHost('eastus.api.cognitive.microsoft.com'),
    'eastus.tts.speech.microsoft.com',
    'azure: 门户终结点域名改写(国际云)',
  );
  eq(
    normalizeAzureHost('chinaeast2.api.cognitive.azure.cn'),
    'chinaeast2.tts.speech.azure.cn',
    'azure: 门户终结点域名改写(21V 主权云)',
  );
  eq(
    normalizeAzureHost('eastus.tts.speech.microsoft.com'),
    'eastus.tts.speech.microsoft.com',
    'azure: TTS 域名原样保留',
  );
  eq(
    buildAzureEndpoint(
      undefined,
      'https://eastus.api.cognitive.microsoft.com/',
    ),
    'https://eastus.tts.speech.microsoft.com/cognitiveservices/v1',
    'azure: 照抄门户终结点也能拼出正确合成端点',
  );
  let threw = false;
  try {
    buildAzureEndpoint(undefined, undefined);
  } catch {
    threw = true;
  }
  ok(threw, 'azure: 无 region 且无 endpoint 抛错');

  // voices/list 端点与响应映射
  eq(
    buildAzureVoicesListURL('eastus'),
    'https://eastus.tts.speech.microsoft.com/cognitiveservices/voices/list',
    'azure: voices/list 端点与合成同源',
  );
  eq(
    mapAzureVoices([
      {
        ShortName: 'zh-CN-XiaoxiaoNeural',
        LocalName: '晓晓',
        Locale: 'zh-CN',
      },
      { ShortName: 'en-US-GuyNeural', DisplayName: 'Guy' },
      { LocalName: 'NoId' },
    ]),
    [
      { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓 (zh-CN)', lang: 'zh-CN' },
      { id: 'en-US-GuyNeural', name: 'Guy' },
    ],
    'azure: voices/list 映射(LocalName+locale、DisplayName 回落、缺 id 跳过)',
  );
  eq(mapAzureVoices({}), [], 'azure: 非数组响应返回空');
  eq(
    mapAzureVoices([
      {
        ShortName: 'declared',
        Gender: 'Female',
        Locale: 'en_US',
        StyleList: ['newscast', 'narration-professional'],
      },
    ]),
    [
      {
        id: 'declared',
        name: 'declared',
        lang: 'en-US',
        gender: 'female',
        styles: ['news', 'story'],
      },
    ],
    'azure: declared voice metadata is normalized and retained',
  );
}

// ── elevenlabsTtsUtils:base 规范化 / speed clamp / body 构造 ────────────────

{
  eq(
    normalizeElevenLabsTtsBaseURL(undefined),
    'https://api.elevenlabs.io/v1',
    'eleven: 空 base 回落官方端点',
  );
  eq(
    normalizeElevenLabsTtsBaseURL('https://proxy.example.com/v1/'),
    'https://proxy.example.com/v1',
    'eleven: 去尾斜杠',
  );
  eq(
    normalizeElevenLabsTtsBaseURL(
      'https://proxy.example.com/v1/text-to-speech/abc',
    ),
    'https://proxy.example.com/v1',
    'eleven: 去误粘的 text-to-speech 后缀',
  );
  eq(
    buildElevenLabsTtsURL('https://api.elevenlabs.io/v1', 'voice id'),
    'https://api.elevenlabs.io/v1/text-to-speech/voice%20id?output_format=pcm_24000',
    'eleven: 端点拼接 + voiceId 编码 + pcm_24000',
  );

  eq(clampElevenLabsSpeed(1.4), 1.2, 'eleven: speed clamp 上界 1.2');
  eq(clampElevenLabsSpeed(0.5), 0.7, 'eleven: speed clamp 下界 0.7');
  eq(clampElevenLabsSpeed(undefined), 1, 'eleven: 无效 speed 回落 1');

  eq(
    buildElevenLabsBody('hi', 'eleven_multilingual_v2', 1),
    { text: 'hi', model_id: 'eleven_multilingual_v2' },
    'eleven: 原速省略 voice_settings',
  );
  eq(
    buildElevenLabsBody('hi', 'eleven_multilingual_v2', 1.4),
    {
      text: 'hi',
      model_id: 'eleven_multilingual_v2',
      voice_settings: { speed: 1.2 },
    },
    'eleven: 超界 speed clamp 进 voice_settings',
  );

  // 音色清单拉取与名称映射
  eq(
    buildElevenLabsVoicesURL('https://api.elevenlabs.io/v1'),
    'https://api.elevenlabs.io/v1/voices',
    'eleven: voices 端点拼接',
  );
  eq(
    mapElevenLabsVoices({
      voices: [
        { voice_id: 'a1', name: 'Sarah' },
        { voice_id: 'b2', name: '' },
        { voice_id: '', name: 'Ghost' },
        'garbage',
      ],
    }),
    [
      { id: 'a1', name: 'Sarah' },
      { id: 'b2', name: 'b2' },
    ],
    'eleven: voices 响应宽容解析(空名回落 id、坏条目跳过)',
  );
  eq(mapElevenLabsVoices({}), [], 'eleven: 无 voices 字段返回空');
  eq(
    mapElevenLabsVoices({
      voices: [
        {
          voice_id: 'child',
          labels: {
            age: 'child',
            gender: 'female',
            language: 'zh-CN',
            use_case: 'animation',
          },
        },
      ],
    }),
    [
      {
        id: 'child',
        name: 'child',
        lang: 'zh-CN',
        gender: 'child',
        styles: ['anime'],
      },
    ],
    'eleven: declared child/language/style metadata is retained',
  );

  const labeled = {
    type: 'elevenlabs',
    voiceLabels: '{"a1":"Sarah","bad":""}',
  };
  eq(
    parseTtsVoiceLabels(labeled),
    { a1: 'Sarah' },
    'labels: JSON 字符串解析且剔除空值',
  );
  eq(parseTtsVoiceLabels({ voiceLabels: '{oops' }), {}, 'labels: 坏 JSON 回空');
  eq(resolveTtsVoiceLabel(labeled, 'a1'), 'Sarah', 'labels: 实例映射优先');
  eq(
    resolveTtsVoiceLabel(labeled, 'EXAVITQu4vr4xnSDxMaL'),
    'Sarah',
    'labels: 未拉取时回落内置 premade 映射',
  );
  eq(
    resolveTtsVoiceLabel(labeled, 'cgSgspJ2msm6clMCkdW9'),
    'Jessica',
    'labels: 内置 premade 映射名称与官方一致',
  );
  eq(
    resolveTtsVoiceLabel(labeled, 'unknown-id'),
    'unknown-id',
    'labels: 无映射原样展示 id',
  );
  eq(
    resolveTtsVoiceLabel(
      { type: 'volcengine' },
      'zh_female_shuangkuaisisi_uranus_bigtts',
    ),
    '爽快思思 2.0',
    'labels: volcengine 内置中文名映射',
  );
}

// ── volcengineTtsUtils:速率折算 / body 构造 / 流解析 / 错误分类 ─────────────

{
  // speech_rate 线性折算：(speed - 1) × 100，clamp [-50, 100]，≈1/无效 → null
  eq(speedToVolcSpeechRate(0.5), -50, 'volc: speed 0.5 → -50');
  eq(speedToVolcSpeechRate(1), null, 'volc: 原速省略字段');
  eq(speedToVolcSpeechRate(1.3), 30, 'volc: speed 1.3 → 30');
  eq(speedToVolcSpeechRate(2), 100, 'volc: speed 2.0 → 100');
  eq(speedToVolcSpeechRate(2.5), 100, 'volc: 超上界 clamp 100');
  eq(speedToVolcSpeechRate(0.3), -50, 'volc: 超下界 clamp -50');
  eq(speedToVolcSpeechRate(undefined), null, 'volc: 无效 speed → null');
  eq(speedToVolcSpeechRate(1.004), null, 'volc: 折算后 ≈0 省略字段');

  eq(
    buildVolcTtsBody('你好', 'zh_female_xiaohe_uranus_bigtts', 1),
    {
      user: { uid: 'video-subtitle-master' },
      req_params: {
        text: '你好',
        speaker: 'zh_female_xiaohe_uranus_bigtts',
        audio_params: { format: 'pcm', sample_rate: 24000 },
      },
    },
    'volc: body 原速省略 speech_rate、固定 pcm 24000',
  );
  eq(
    (
      buildVolcTtsBody('你好', 'v', 1.3) as {
        req_params: { audio_params: Record<string, unknown> };
      }
    ).req_params.audio_params,
    { format: 'pcm', sample_rate: 24000, speech_rate: 30 },
    'volc: body 带 speech_rate',
  );

  const headers = buildVolcTtsHeaders(' key ', undefined, 'req-1');
  eq(headers['X-Api-Key'], 'key', 'volc: header key trim');
  eq(
    headers['X-Api-Resource-Id'],
    'seed-tts-2.0',
    'volc: resourceId 缺省回落 seed-tts-2.0',
  );
  eq(headers['X-Api-Request-Id'], 'req-1', 'volc: header 请求 id');

  // 流解析：分片按行分隔（官方 demo 语义）
  const pcmA = Buffer.from([1, 2, 3, 4]).toString('base64');
  const pcmB = Buffer.from([5, 6]).toString('base64');
  const okStream = [
    `{"code":0,"message":"","data":"${pcmA}"}`,
    '',
    `{"code":0,"message":"","data":"${pcmB}"}`,
    '{"code":20000000,"message":"ok","data":null,"usage":{"text_words":2}}',
  ].join('\n');
  const parsedOk = parseVolcTtsStream(okStream);
  eq(
    Array.from(parsedOk.pcm),
    [1, 2, 3, 4, 5, 6],
    'volc: 多分片 base64 按序拼 PCM(容空行)',
  );
  eq(parsedOk.endCode, 20000000, 'volc: 终止分片 code 提取');
  eq(parsedOk.errorCode, null, 'volc: 成功流无错误码');

  // 无换行直拼形态（brace 扫描兜底）
  const glued = parseVolcTtsStream(
    `{"code":0,"data":"${pcmA}"}{"code":20000000,"message":"ok","data":null}`,
  );
  eq(Array.from(glued.pcm), [1, 2, 3, 4], 'volc: 无换行直拼分片可解析');
  eq(glued.endCode, 20000000, 'volc: 直拼形态终止码提取');

  const errStream = [
    `{"code":0,"message":"","data":"${pcmA}"}`,
    '{"code":55000000,"message":"resource ID is mismatched with speaker related resource","data":null}',
    `{"code":0,"message":"","data":"${pcmB}"}`,
  ].join('\n');
  const parsedErr = parseVolcTtsStream(errStream);
  eq(parsedErr.errorCode, 55000000, 'volc: 错误分片 code 提取并停止消费');
  eq(Array.from(parsedErr.pcm), [1, 2, 3, 4], 'volc: 错误后分片不再消费');
  ok(/mismatched/.test(parsedErr.message), 'volc: 错误 message 提取');

  eq(
    parseVolcTtsStream('garbage not json\n{"oops').pcm.length,
    0,
    'volc: 非 JSON 内容容错为空结果',
  );
  // 实测（2026-07）：HTTP 401 的错误 body 是 header 包裹形态
  const headerErr = parseVolcTtsStream(
    '{"header":{"reqid":"1b2a2d10","code":45000010,"message":"Invalid X-Api-Key"}}',
  );
  eq(headerErr.errorCode, 45000010, 'volc: header.code 错误形态可提取');
  eq(headerErr.message, 'Invalid X-Api-Key', 'volc: header.message 提取');
  // message 字符串内的花括号不干扰 brace 扫描
  eq(
    parseVolcTtsStream('{"code":20000000,"message":"a{b}c\\"d","data":null}')
      .endCode,
    20000000,
    'volc: 字符串内花括号/转义不干扰分片提取',
  );

  // 错误分类四类定向 + 未知回落
  ok(
    /豆包语音|方舟/.test(volcTtsErrorHint(401, null, 'Invalid X-Api-Key')),
    'volc: 401 指向 API Key 来源',
  );
  ok(
    /并发|配额/.test(
      volcTtsErrorHint(200, 45000000, 'quota exceeded for types: concurrency'),
    ),
    'volc: 并发限流引导(quota 关键词优先于 45000000)',
  );
  ok(
    /音色/.test(
      volcTtsErrorHint(
        200,
        45000000,
        'speaker permission denied: get resource id: access denied',
      ),
    ),
    'volc: 45000000 speaker 指向音色',
  );
  ok(
    /seed-tts-2\.0/.test(
      volcTtsErrorHint(
        200,
        55000000,
        'resource ID is mismatched with speaker related resource',
      ),
    ),
    'volc: 55000000 mismatch 指向资源版本对应关系',
  );
  ok(
    /拆分/.test(volcTtsErrorHint(200, 40402003, 'exceed max limit')),
    'volc: 40402003 指向文本超长',
  );
  ok(
    /HTTP 500.*code 55000001/.test(volcTtsErrorHint(500, 55000001, 'boom')),
    'volc: 未知错误透出 HTTP 状态与 code',
  );
}

// ── 角色音色：解析优先级 / 配置门禁 / sidecar 对齐 ─────────────────────────
{
  const cue = {
    speakerIds: [2, 1],
    primarySpeakerId: 1,
  };
  eq(primaryDubbingSpeakerId(cue), 1, 'speaker voice: 显式主要角色优先');
  eq(
    resolveDubbingVoiceId(cue, { '1': 'host-voice' }, 'global-voice'),
    'host-voice',
    'speaker voice: 无单句覆盖时继承主要角色',
  );
  eq(
    resolveDubbingVoiceId(
      { ...cue, voiceId: 'override-voice' },
      { '1': 'host-voice' },
      'global-voice',
    ),
    'override-voice',
    'speaker voice: 单句覆盖优先于角色',
  );
  eq(
    resolveDubbingVoiceId(
      cue,
      { '1': DUBBING_GLOBAL_VOICE_ID },
      'global-voice',
    ),
    'global-voice',
    'speaker voice: 显式跟随全局不与未配置混淆',
  );
  ok(cueInheritsSpeaker(cue, 1), 'speaker voice: 主要角色 cue 继承该角色');
  ok(
    !cueInheritsSpeaker({ ...cue, voiceId: 'override' }, 1),
    'speaker voice: 单句覆盖不受角色批量修改影响',
  );
  ok(
    dubbingVoiceNeedsUpdate(
      cue,
      { '1': 'guest-voice' },
      'global-voice',
      'host-voice',
    ),
    'speaker voice: 角色音色变化后已生成 cue 标记过期',
  );
  ok(
    !dubbingVoiceNeedsUpdate(
      { ...cue, voiceId: 'override-voice' },
      { '1': 'guest-voice' },
      'global-voice',
      'override-voice',
    ),
    'speaker voice: 角色音色变化不影响显式单句覆盖',
  );
  ok(
    !dubbingVoiceNeedsUpdate(
      cue,
      { '1': 'host-voice' },
      'global-voice',
      'host-voice',
    ),
    'speaker voice: 映射恢复后旧音频不再过期',
  );

  const speakers = [
    { id: 1, cueCount: 2 },
    { id: 2, cueCount: 1 },
  ];
  eq(
    missingDubbingSpeakerVoiceIds(speakers, {}, new Set(['a'])),
    [1, 2],
    'speaker voice: 多角色均需明确配置',
  );
  eq(
    missingDubbingSpeakerVoiceIds(
      speakers,
      { '1': DUBBING_GLOBAL_VOICE_ID, '2': 'missing' },
      new Set(['a']),
    ),
    [2],
    'speaker voice: 引擎切换后不可用音色回到待选择',
  );
  eq(
    missingDubbingSpeakerVoiceIds([{ id: 1, cueCount: 3 }], {}, new Set()),
    [],
    'speaker voice: 单角色保持原全局音色流程',
  );
  eq(
    withDubbingGlobalSpeakerFallback(speakers, { '1': 'host-voice' }),
    { '1': 'host-voice', '2': DUBBING_GLOBAL_VOICE_ID },
    'speaker voice: headless 流水线保留已有映射并让未配置角色显式跟随全局',
  );
  eq(
    withDubbingGlobalSpeakerFallback(speakers, {}, new Set([2])),
    { '1': DUBBING_GLOBAL_VOICE_ID },
    'speaker voice: headless 流水线不覆盖仍需确认的角色合并冲突',
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dub-speaker-test-'));
  const subtitlePath = path.join(root, 'episode.srt');
  fs.writeFileSync(subtitlePath, 'fixture');
  const sidecarDir = path.join(root, '.smartsub-proofread');
  fs.mkdirSync(sidecarDir);
  fs.writeFileSync(
    path.join(sidecarDir, 'episode.json'),
    JSON.stringify({
      version: 2,
      meta: {
        createdAt: '2026-08-05T00:00:00.000Z',
        updatedAt: '2026-08-05T00:00:00.000Z',
        targetFile: subtitlePath,
      },
      speakers: [
        { id: 1, displayName: '主持人', color: '#2563eb' },
        { id: 2, displayName: '嘉宾', color: '#dc2626' },
      ],
      cues: [
        {
          id: '1',
          startMs: 0,
          endMs: 1000,
          source: '',
          target: '你好',
          speakerIds: [1],
          primarySpeakerId: 1,
        },
        {
          id: '2',
          startMs: 1000,
          endMs: 3000,
          source: '',
          target: '欢迎',
          speakerIds: [2, 1],
          primarySpeakerId: 2,
        },
      ],
    }),
  );
  const metadata = loadDubbingSpeakerMetadata(subtitlePath, [
    { startMs: 0, endMs: 1000, text: '你好' },
    { startMs: 1000, endMs: 3000, text: '欢迎' },
  ]);
  eq(
    metadata.speakers.map((speaker) => speaker.name),
    ['主持人', '嘉宾'],
    'speaker voice: 自动发现同源 sidecar 并按首次出现排序',
  );
  eq(
    metadata.assignments[1],
    { speakerIds: [2, 1], primarySpeakerId: 2 },
    'speaker voice: 多角色归属与主要角色完整保留',
  );
  eq(metadata.speakers[0].cueCount, 2, 'speaker voice: 重叠 cue 计入角色句数');
  eq(
    metadata.speakers[1].totalDurationMs,
    2000,
    'speaker voice: 角色预计总时长按 cue 累计',
  );
  fs.rmSync(root, { recursive: true, force: true });
}

// ── sidecar 自动发现：显式路径 → 托管目录 → 字幕旁旧目录；同一位置多个命中取最近修改 ──
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dub-sidecar-order-'));
  const managedRoot = path.join(root, 'userData', 'proofread-data');
  const videoDir = path.join(root, 'videos');
  const legacyDir = path.join(videoDir, LEGACY_PROOFREAD_DIR);
  fs.mkdirSync(managedRoot, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });
  const subtitlePath = path.join(videoDir, 'episode.srt');
  const otherSubtitlePath = path.join(videoDir, 'other.srt');
  fs.writeFileSync(subtitlePath, 'fixture');

  const sidecarJson = (targetFile: string) =>
    JSON.stringify({
      version: 2,
      meta: {
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
        targetFile,
      },
      speakers: [{ id: 1, displayName: '主持人', color: '#2563eb' }],
      cues: [
        {
          id: '1',
          startMs: 0,
          endMs: 1000,
          source: '',
          target: '你好',
          speakerIds: [1],
          primarySpeakerId: 1,
        },
      ],
    });
  const baseSeconds = Math.floor(Date.now() / 1000) - 3600;
  const touch = (filePath: string, age: number) => {
    const seconds = baseSeconds + age;
    fs.utimesSync(filePath, seconds, seconds);
  };
  const put = (dir: string, name: string, targetFile: string, age: number) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, sidecarJson(targetFile));
    touch(filePath, age);
    return filePath;
  };
  const found = (explicitPath?: string) =>
    findDubbingProofreadDataFile(subtitlePath, explicitPath)?.filePath ?? null;

  try {
    setProofreadDataRoot(undefined);
    const legacyOld = put(legacyDir, 'a-old.json', subtitlePath, 10);
    const legacyNew = put(legacyDir, 'b-new.json', subtitlePath, 20);
    eq(
      found(),
      legacyNew,
      'sidecar discovery: 旧目录有多个命中时取最近修改，而不是目录遍历的第一个',
    );

    setProofreadDataRoot(managedRoot);
    eq(
      found(),
      legacyNew,
      'sidecar discovery: 托管目录没有匹配项时回落字幕旁的旧目录',
    );

    const managedA = put(managedRoot, 'a.json', subtitlePath, 5);
    eq(
      found(),
      managedA,
      'sidecar discovery: 托管目录优先于旧目录，即使旧目录的更新',
    );

    const managedB = put(managedRoot, 'b.json', subtitlePath, 30);
    eq(found(), managedB, 'sidecar discovery: 托管目录有多个命中时取最近修改');

    touch(managedA, 40);
    eq(
      found(),
      managedA,
      'sidecar discovery: 修改时间变化后重新选择最近修改的一份',
    );

    put(managedRoot, 'unrelated.json', otherSubtitlePath, 100);
    const broken = path.join(managedRoot, 'broken.json');
    fs.writeFileSync(broken, '{ not json');
    touch(broken, 110);
    eq(
      found(),
      managedA,
      'sidecar discovery: 属于其他字幕或无法解析的文件即使最新也被忽略',
    );

    eq(
      found(legacyOld),
      legacyOld,
      'sidecar discovery: 显式给定且可解析的路径优先于托管目录',
    );
    eq(
      found(path.join(root, 'missing.json')),
      managedA,
      'sidecar discovery: 显式路径不存在时继续按托管目录查找',
    );
    eq(
      found(broken),
      managedA,
      'sidecar discovery: 显式路径无法解析时继续按托管目录查找',
    );

    const metadata = loadDubbingSpeakerMetadata(subtitlePath, [
      { startMs: 0, endMs: 1000, text: '你好' },
    ]);
    eq(
      metadata.proofreadDataFile,
      managedA,
      'sidecar discovery: 角色信息读取的是托管目录里的那份',
    );
    eq(
      metadata.speakers.map((speaker) => speaker.name),
      ['主持人'],
      'sidecar discovery: 托管目录里的角色名称照常带入配音',
    );

    // 同一份 sidecar 被改写成不再匹配：缓存的路径摘要必须随之失效
    fs.writeFileSync(managedA, sidecarJson(otherSubtitlePath));
    touch(managedA, 200);
    eq(
      found(),
      managedB,
      'sidecar discovery: 改写后不再匹配的 sidecar 不会被缓存继续命中',
    );

    fs.rmSync(managedB);
    eq(
      found(),
      legacyNew,
      'sidecar discovery: 被删除的 sidecar 不会被缓存继续命中，回落旧目录',
    );

    setProofreadDataRoot(undefined);
    put(managedRoot, 'c.json', subtitlePath, 300);
    eq(
      found(),
      legacyNew,
      'sidecar discovery: 宿主没有注入托管目录时只在旧目录里找',
    );
  } finally {
    setProofreadDataRoot(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// ── sessionStore：会话持久化（元数据往返 / hash 校验 / 产物缺失降级 / 删除）──
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dub-session-test-'));
  setDubbingSessionsRoot(root);

  // hash 确定性与内容敏感
  eq(
    hashSubtitleContent('hello'),
    hashSubtitleContent('hello'),
    'session: 同内容 hash 一致',
  );
  ok(
    hashSubtitleContent('hello') !== hashSubtitleContent('hello!'),
    'session: 内容变化 hash 不同',
  );

  const sessionId = 'test-session-1';
  const dir = getSessionDir(sessionId);
  fs.mkdirSync(dir, { recursive: true });
  // 行级 wav：0 号存在、1 号缺失
  fs.writeFileSync(path.join(dir, 'cue-0.wav'), Buffer.alloc(64));

  const meta: DubbingSessionMeta = {
    version: 1,
    sessionId,
    subtitlePath: '/tmp/a.srt',
    subtitleHash: hashSubtitleContent('1\n00:00:00,000 --> 00:00:01,000\nhi\n'),
    videoPath: undefined,
    mediaDurationMs: 60000,
    updatedAt: Date.now(),
    proofreadDataFile: '/tmp/proofread.json',
    speakers: [
      {
        id: 1,
        name: 'Host',
        color: '#2563eb',
        cueCount: 2,
        totalDurationMs: 2000,
      },
    ],
    speakerVoiceMap: { '1': 'host-voice' },
    cues: [
      {
        index: 0,
        startMs: 0,
        endMs: 1000,
        text: 'hi',
        speakerIds: [1],
        primarySpeakerId: 1,
        synthesizedVoiceId: 'host-voice',
        needsUpdate: false,
        status: 'done',
        overlap: false,
        finalMs: 900,
        appliedSpeed: 1,
        wavFile: 'cue-0.wav',
        action: { type: 'none' },
      },
      {
        index: 1,
        startMs: 1000,
        endMs: 2000,
        text: 'yo',
        voiceId: 'voice-x',
        status: 'done',
        overlap: false,
        finalMs: 800,
        appliedSpeed: 1.1,
        wavFile: 'cue-1.wav',
        action: { type: 'preSpeed', speed: 1.1 },
      },
      {
        index: 2,
        startMs: 2000,
        endMs: 3000,
        text: 'err',
        status: 'failed',
        overlap: false,
        error: 'boom',
        action: { type: 'none' },
      },
    ],
  };

  // 元数据往返
  flushSessionMeta(meta);
  const readBack = readSessionMeta(sessionId);
  ok(readBack !== null, 'session: 元数据可读回');
  eq(readBack?.cues.length, 3, 'session: 行数往返一致');
  eq(readBack?.subtitleHash, meta.subtitleHash, 'session: hash 往返一致');
  eq(readBack?.cues[1].voiceId, 'voice-x', 'session: 行级 voice 覆盖往返');
  eq(
    readBack?.speakerVoiceMap,
    { '1': 'host-voice' },
    'session: 角色音色映射往返',
  );
  eq(readBack?.speakers?.[0].name, 'Host', 'session: 角色名册往返');
  eq(
    readBack?.cues[0].synthesizedVoiceId,
    'host-voice',
    'session: 实际合成音色往返',
  );

  // 产物解析：存在 → 绝对路径；缺失 → 降级待合成（保留文本与 voice）
  const resolved0 = resolvePersistedCue(sessionId, readBack!.cues[0]);
  eq(
    resolved0.wavPath,
    path.join(dir, 'cue-0.wav'),
    'session: 产物存在解析为绝对路径',
  );
  eq(resolved0.status, 'done', 'session: 产物存在保持完成态');
  const resolved1 = resolvePersistedCue(sessionId, readBack!.cues[1]);
  eq(resolved1.status, 'pending', 'session: 产物缺失降级待合成');
  eq(resolved1.wavPath, undefined, 'session: 缺失行清空产物路径');
  eq(resolved1.voiceId, 'voice-x', 'session: 降级保留行级 voice');
  const resolved2 = resolvePersistedCue(sessionId, readBack!.cues[2]);
  eq(resolved2.status, 'failed', 'session: 失败行保持失败态（可重试）');

  // 损坏元数据 → null
  fs.writeFileSync(path.join(dir, 'session.json'), '{broken');
  eq(readSessionMeta(sessionId), null, 'session: 损坏元数据返回 null');

  // 删除联动
  deleteSessionData(sessionId);
  ok(!fs.existsSync(dir), 'session: 删除清理会话目录');

  fs.rmSync(root, { recursive: true, force: true });
}

// ── 双语交付物（issue #537）：配音只念译文，展示层保留双语 ──────────────────
{
  const dir = path.join(os.tmpdir(), 'bilingual-script-paths');
  const delivered = path.join(dir, 'episode.zh-en.srt');
  const sidecarOf = (
    translateContent: string | undefined,
    cues: Array<{
      source: string;
      target: string;
      startMs?: number;
      endMs?: number;
    }>,
    meta: Partial<ProofreadDataFileV2['meta']> = {},
  ): ProofreadDataFileV2 => ({
    version: 2,
    meta: {
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
      sourceLanguage: 'en',
      targetLanguage: 'zh-hant',
      translateContent,
      sourceFile: path.join(dir, 'episode.srt'),
      targetFile: path.join(dir, 'episode.zh.srt'),
      finalTargetFile: delivered,
      translatedSubtitleFiles: [delivered],
      ...meta,
    },
    speakers: [],
    cues: cues.map((cue, index) => ({
      id: String(index + 1),
      startMs: cue.startMs ?? index * 1000,
      endMs: cue.endMs ?? index * 1000 + 900,
      source: cue.source,
      target: cue.target,
    })),
  });
  const parsed = (texts: string[]) =>
    texts.map((text, index) => ({
      startMs: index * 1000,
      endMs: index * 1000 + 900,
      text,
    }));
  const flatten = (text: string) => text.replace(/\n+/g, ' ').trim();

  // 原文在前：译文是最后一行
  {
    const script = resolveDubbingScript(
      delivered,
      parsed(['Hello there.\n你好。', 'How are you?\n你好吗？']),
      sidecarOf('sourceAndTranslate', [
        { source: 'Hello there.', target: '你好。' },
        { source: 'How are you?', target: '你好吗？' },
      ]),
    );
    eq(
      script.bilingual,
      'sourceAndTranslate',
      'bilingual script: 识别原文在前的双语交付物',
    );
    eq(
      script.cues.map((cue) => cue.text),
      ['你好。', '你好吗？'],
      'bilingual script: 配音文本只含译文',
    );
    eq(
      script.cues[0].display,
      { lines: ['Hello there.', '你好。'], from: 1, to: 2 },
      'bilingual script: 展示结构记录译文所在的行',
    );
    eq(script.unresolved, [], 'bilingual script: 全部定位成功时没有遗漏');
    eq(
      script.targetLanguage,
      'zh-Hant',
      'bilingual script: 译文语言取 sidecar 的目标语言并规范化',
    );
  }

  // 译文在前：译文是第一行
  {
    const script = resolveDubbingScript(
      delivered,
      parsed(['你好。\nHello there.', '你好吗？\nHow are you?']),
      sidecarOf('translateAndSource', [
        { source: 'Hello there.', target: '你好。' },
        { source: 'How are you?', target: '你好吗？' },
      ]),
    );
    eq(
      script.bilingual,
      'translateAndSource',
      'bilingual script: 识别译文在前的双语交付物',
    );
    eq(
      script.cues.map((cue) => cue.text),
      ['你好。', '你好吗？'],
      'bilingual script: 译文在前时同样只念译文',
    );
    eq(
      script.cues[1].display,
      { lines: ['你好吗？', 'How are you?'], from: 0, to: 1 },
      'bilingual script: 译文在前时区间从第一行开始',
    );
  }

  // 版面折叠：sidecar 里的多行在交付物中被折成一行（CJK 之间不补空格）
  {
    const script = resolveDubbingScript(
      delivered,
      parsed(['Hello, how are you?\n你好，你好吗？']),
      sidecarOf('sourceAndTranslate', [
        { source: 'Hello,\nhow are you?', target: '你好，\n你好吗？' },
      ]),
    );
    eq(
      script.cues[0].text,
      '你好，你好吗？',
      'bilingual script: 折叠后的译文照样能与 sidecar 对上（忽略空白差异）',
    );
    eq(
      script.cues[0].display,
      { lines: ['Hello, how are you?', '你好，你好吗？'], from: 1, to: 2 },
      'bilingual script: 折叠后的展示结构',
    );
  }

  // 旧式模板：原文、译文各自保留多行
  {
    const script = resolveDubbingScript(
      delivered,
      parsed(['Line one,\nline two.\n你好，\n你好吗？']),
      sidecarOf('sourceAndTranslate', [
        { source: 'Line one,\nline two.', target: '你好，\n你好吗？' },
      ]),
    );
    eq(
      script.cues[0].text,
      '你好， 你好吗？',
      'bilingual script: 多行译文按空格连成一句，与纯译文字幕的处理一致',
    );
    eq(
      script.cues[0].display,
      {
        lines: ['Line one,', 'line two.', '你好，', '你好吗？'],
        from: 2,
        to: 4,
      },
      'bilingual script: 多行译文的区间覆盖全部译文行',
    );
  }

  // 手工改过的交付物：以文件为准，只要有一列还对得上就能定位
  {
    const script = resolveDubbingScript(
      delivered,
      parsed([
        'Hello there.\n改过的译文',
        'How are you (edited)?\n你好吗？',
        'Bye (edited).\n再见（改）。',
      ]),
      sidecarOf('sourceAndTranslate', [
        { source: 'Hello there.', target: '旧译文' },
        { source: 'How are you?', target: '你好吗？' },
        { source: 'Bye.', target: '再见。' },
      ]),
    );
    eq(
      script.cues.map((cue) => cue.text),
      ['改过的译文', '你好吗？', 'Bye (edited). 再见（改）。'],
      'bilingual script: 改了译文用原文列定位，改了原文用译文列定位，两列都改则保持整行',
    );
    eq(
      script.cues.map((cue) => cue.display?.to),
      [2, 2, undefined],
      'bilingual script: 只有定位成功的行带展示结构',
    );
    eq(script.unresolved, [2], 'bilingual script: 无法定位的行被记录下来');
    eq(
      script.bilingual,
      'sourceAndTranslate',
      'bilingual script: 个别行无法定位不影响整体识别',
    );
  }

  // 只有一行的 cue
  {
    const script = resolveDubbingScript(
      delivered,
      parsed(['你好。', 'Hello']),
      sidecarOf('sourceAndTranslate', [
        { source: '', target: '你好。' },
        { source: 'Hello', target: '' },
      ]),
    );
    eq(
      script.cues[0].display,
      { lines: ['你好。'], from: 0, to: 1 },
      'bilingual script: 原文为空时整行就是译文',
    );
    eq(
      script.cues.map((cue) => cue.text),
      ['你好。', 'Hello'],
      'bilingual script: 缺译文的行保持原样，不把原文当译文猜',
    );
    eq(script.unresolved, [1], 'bilingual script: 缺译文的行记入未定位');
  }

  // 原文与译文相同（专有名词、数字）：按交付顺序取，不会取错行
  {
    const forward = resolveDubbingScript(
      delivered,
      parsed(['OK\nOK']),
      sidecarOf('sourceAndTranslate', [{ source: 'OK', target: 'OK' }]),
    );
    eq(
      forward.cues[0].display,
      { lines: ['OK', 'OK'], from: 1, to: 2 },
      'bilingual script: 原文在前时取最后一行',
    );
    const backward = resolveDubbingScript(
      delivered,
      parsed(['OK\nOK']),
      sidecarOf('translateAndSource', [{ source: 'OK', target: 'OK' }]),
    );
    eq(
      backward.cues[0].display,
      { lines: ['OK', 'OK'], from: 0, to: 1 },
      'bilingual script: 译文在前时取第一行',
    );
  }

  // 与 sidecar 的对齐沿用角色元数据的规则：起止时间优先，条数相同按下标，其余不猜
  {
    const sidecar = sidecarOf('sourceAndTranslate', [
      { source: 'A', target: '甲', startMs: 0, endMs: 900 },
      { source: 'B', target: '乙', startMs: 1000, endMs: 1900 },
      { source: 'C', target: '丙', startMs: 2000, endMs: 2900 },
    ]);
    const byTime = resolveDubbingScript(
      delivered,
      [
        { startMs: 1000, endMs: 1900, text: 'B\n乙' },
        { startMs: 2000, endMs: 2900, text: 'C\n丙' },
      ],
      sidecar,
    );
    eq(
      byTime.cues.map((cue) => cue.text),
      ['乙', '丙'],
      'bilingual script: 条数不同但起止时间一致时按时间对齐',
    );
    const unmatched = resolveDubbingScript(
      delivered,
      [
        { startMs: 5000, endMs: 5900, text: 'B\n乙' },
        { startMs: 6000, endMs: 6900, text: 'C\n丙' },
      ],
      sidecar,
    );
    eq(
      unmatched.cues.map((cue) => cue.text),
      ['B 乙', 'C 丙'],
      'bilingual script: 时间对不上且条数也不同则不猜，保持整行',
    );
    eq(unmatched.unresolved, [0, 1], 'bilingual script: 对不上的行全部记录');
    const retimed = resolveDubbingScript(
      delivered,
      [
        { startMs: 100, endMs: 1000, text: 'A\n甲' },
        { startMs: 1100, endMs: 2000, text: 'B\n乙' },
        { startMs: 2100, endMs: 3000, text: 'C\n丙' },
      ],
      sidecar,
    );
    eq(
      retimed.cues.map((cue) => cue.text),
      ['甲', '乙', '丙'],
      'bilingual script: 条数相同但时间轴被外部调整时按下标对齐',
    );
  }

  // 不是双语交付物就原样返回（行为与改动前完全一致）
  {
    const twoLine = parsed(['第一行\n第二行', '单行']);
    const legacy = twoLine.map((cue) => flatten(cue.text));
    const cues = [
      { source: 'x', target: '第一行' },
      { source: 'y', target: '单行' },
    ];
    const bilingualSidecar = sidecarOf('sourceAndTranslate', cues);
    const cases: Array<[string, string, ProofreadDataFileV2 | null]> = [
      ['纯译文文件', bilingualSidecar.meta.targetFile!, bilingualSidecar],
      ['源语言文件', bilingualSidecar.meta.sourceFile!, bilingualSidecar],
      ['无关文件', path.join(dir, 'other.srt'), bilingualSidecar],
      ['没有 sidecar', delivered, null],
      ['纯译文交付', delivered, sidecarOf('onlyTranslate', cues)],
      ['交付内容未知', delivered, sidecarOf(undefined, cues)],
    ];
    for (const [name, subtitlePath, sidecar] of cases) {
      const script = resolveDubbingScript(subtitlePath, twoLine, sidecar);
      eq(
        script.cues.map((cue) => cue.text),
        legacy,
        `bilingual script: ${name}保持整行配音`,
      );
      eq(
        script.cues.some((cue) => cue.display),
        false,
        `bilingual script: ${name}没有展示结构`,
      );
      eq(
        script.bilingual,
        undefined,
        `bilingual script: ${name}不算双语交付物`,
      );
      eq(script.unresolved, [], `bilingual script: ${name}没有未定位的行`);
    }
  }

  // 归属：所有交付路径（含第二格式与 tempFinalSubtitleFile）才算双语交付物
  {
    const vtt = path.join(dir, 'episode.zh-en.vtt');
    const tempFinal = path.join(dir, 'tmp', 'episode.final.srt');
    const tempSource = path.join(dir, 'tmp', 'episode.source.srt');
    const sourceDelivery = path.join(dir, 'episode.en.srt');
    const { meta } = sidecarOf('translateAndSource', [], {
      translatedSubtitleFiles: [delivered, vtt],
      tempFinalSubtitleFile: tempFinal,
      tempSrtFile: tempSource,
      sourceSubtitleFiles: [sourceDelivery],
    });
    for (const file of [delivered, vtt, tempFinal]) {
      eq(
        bilingualContentType(meta, file),
        'translateAndSource',
        `bilingual script: ${path.basename(file)} 是双语交付物`,
      );
    }
    for (const file of [
      meta.targetFile!,
      meta.sourceFile!,
      tempSource,
      sourceDelivery,
      path.join(dir, 'other.srt'),
    ]) {
      eq(
        bilingualContentType(meta, file),
        undefined,
        `bilingual script: ${path.basename(file)} 不是双语交付物`,
      );
    }
    eq(
      bilingualContentType(
        { ...meta, translateContent: 'onlyTranslate' },
        delivered,
      ),
      undefined,
      'bilingual script: 纯译文交付不是双语',
    );
    eq(
      bilingualContentType({ ...meta, translateContent: undefined }, delivered),
      undefined,
      'bilingual script: 交付内容未知时不猜',
    );
  }

  // 生产环境的排版函数写出的交付字幕（组合方式与 ipcHandlers 的
  // buildSubtitleFileContent 一致）：两种顺序 × 模板/两行布局 × 有无说话人名。
  // 不管怎么折行、有没有名字前缀，都要定位到译文，导出时还能原样还原。
  {
    const pairs: Array<[string, string, string]> = [
      ['en-zh', 'Hello there.', '你好。'],
      [
        'en-zh 长句',
        'Hello there, welcome to our show, we have a lot to cover today.',
        '你好，欢迎来到我们的节目，今天我们有很多内容要讲。',
      ],
      ['ja-en', 'こんにちは、元気ですか。', 'Hello, how are you?'],
      ['de-fr', 'Guten Morgen, wie geht es dir?', 'Bonjour, comment vas-tu ?'],
      [
        'zh-ja',
        '你好，欢迎收看。',
        'こんにちは、ご覧いただきありがとうございます。',
      ],
      [
        '多行双列',
        'Hello there,\nwelcome to the show.',
        '你好，\n欢迎来到节目。',
      ],
      ['多行原文', 'Hello there,\nwelcome.', '你好，欢迎。'],
      ['原文译文相同', 'OK', 'OK'],
      ['纯括号内容', '[Music]', '[音乐]'],
    ];
    const speakers = [{ id: 1, displayName: 'Alice', color: '#2563eb' }];
    const failures: string[] = [];
    let combinations = 0;
    for (const content of [
      'sourceAndTranslate',
      'translateAndSource',
    ] as const) {
      for (const layout of ['template', 'two-line'] as const) {
        for (const named of [false, true]) {
          for (const [name, source, target] of pairs) {
            combinations++;
            const cue = { speakerIds: named ? [1] : [] };
            const label = named
              ? `${prefixTextWithSpeakerNames('', cue, speakers)} `
              : '';
            const text =
              layout === 'two-line'
                ? layoutSubtitleColumns(
                    source,
                    target,
                    content,
                    { subtitleLayout: 'two-line', subtitleLineWidth: 42 },
                    label,
                  )
                : prefixTextWithSpeakerNames(
                    renderTemplate(CONTENT_TEMPLATES[content], {
                      sourceContent: source,
                      targetContent: target,
                    }).replace(/\n+$/, ''),
                    cue,
                    speakers,
                  );
            const script = resolveDubbingScript(
              delivered,
              parsed([text]),
              sidecarOf(content, [{ source, target }]),
            );
            const spoken = script.cues[0].text;
            // 说话人名写在整段文本之前：译文在前时它属于译文行，否则不属于。
            const expected =
              (content === 'translateAndSource' ? label : '') + target;
            const restored = composeDisplayText({
              text: spoken,
              display: script.cues[0].display,
            });
            if (
              script.unresolved.length ||
              spoken.replace(/\s+/g, '') !== expected.replace(/\s+/g, '') ||
              restored !== text
            )
              failures.push(
                `${content} / ${layout} / ${named ? '带说话人名' : '无说话人名'} / ${name}`,
              );
          }
        }
      }
    }
    eq(combinations, 72, 'bilingual script: 生产排版的组合数');
    eq(
      failures,
      [],
      'bilingual script: 生产排版写出的双语字幕都能定位译文并原样还原',
    );
  }

  // 去重后仅余带前缀的译文；覆盖当前常规输出和译文自身折成两行的排版。
  for (const order of ['sourceAndTranslate', 'translateAndSource'] as const) {
    const label = '[Alice] ';
    const long = 'Welcome to the show, everyone.';
    const original = label + renderBilingualCueText('OK!', 'ok', order);
    const wrapped = layoutSubtitleColumns(
      long,
      long,
      order,
      { subtitleLayout: 'two-line', subtitleLineWidth: 16 },
      label,
    );
    eq(original, '[Alice] ok', `${order}: 常规排版去重后保留译文和前缀`);
    ok(wrapped.includes('\n'), `${order}: 去重后的长译文实际折行`);
    const script = resolveDubbingScript(
      delivered,
      parsed([original, wrapped, '[Alice] Edited', '[Music] OK']),
      sidecarOf(order, [
        { source: 'OK!', target: 'ok' },
        { source: long, target: long },
        { source: 'OK', target: 'OK' },
        { source: 'Hello', target: 'OK' },
      ]),
    );
    eq(script.unresolved, [2, 3], `${order}: 不猜测已改动或非去重的括号文本`);
    const prefix = order === 'translateAndSource' ? label : '';
    for (const [i, text] of [original, wrapped].entries()) {
      const cue = script.cues[i];
      const name = `${order} / ${i}: 去重译文`;
      eq(cue.text, prefix + (i ? long : 'ok'), `${name}遵守语序的前缀约定`);
      eq(cue.display?.from, 0, `${name}从首行开始`);
      eq(cue.display?.to, text.split('\n').length, `${name}覆盖全部折行`);
      eq(composeDisplayText(cue), text, `${name}未编辑时原样还原`);
      for (const edit of ['Edited', '[Alice] Edited']) {
        eq(
          composeDisplayText({ ...cue, text: edit }),
          '[Alice] Edited',
          `${name}编辑后保留且只保留一次说话人名：${edit}`,
        );
      }
    }
  }

  // 顺延字幕展示文本：没改过原样还原，改过只替换译文行
  {
    const display = { lines: ['Hello there.', '你好。'], from: 1, to: 2 };
    eq(
      composeDisplayText({ text: '你好。', display }),
      'Hello there.\n你好。',
      'display: 未编辑时还原交付字幕的双语',
    );
    eq(
      composeDisplayText({ text: '您好。', display }),
      'Hello there.\n您好。',
      'display: 编辑后只替换译文行，原文行保留',
    );
    eq(
      composeDisplayText({ text: '  ', display }),
      'Hello there.',
      'display: 译文被清空时只剩原文行',
    );
    eq(
      composeDisplayText({ text: '你好。' }),
      '你好。',
      'display: 没有展示结构时取会话文本',
    );
    const multi = {
      lines: ['Line one,', 'line two.', '你好，', '你好吗？'],
      from: 2,
      to: 4,
    };
    eq(
      composeDisplayText({ text: '你好， 你好吗？', display: multi }),
      'Line one,\nline two.\n你好，\n你好吗？',
      'display: 多行译文未编辑时逐行原样还原',
    );
    eq(
      composeDisplayText({ text: '新的译文', display: multi }),
      'Line one,\nline two.\n新的译文',
      'display: 多行译文编辑后合并成一行',
    );
    eq(
      composeDisplayText({
        text: '改',
        display: { lines: ['你好。', 'Hello there.'], from: 0, to: 1 },
      }),
      '改\nHello there.',
      'display: 译文在前时替换第一行',
    );
  }
}

// ── 双语交付物的 sidecar 归属：第二交付格式与 tempFinalSubtitleFile 也能认领 ──
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dub-bilingual-owner-'));
  const managedRoot = path.join(root, 'proofread-data');
  fs.mkdirSync(managedRoot, { recursive: true });
  const files = {
    primarySrt: path.join(root, 'episode.srt'),
    secondVtt: path.join(root, 'episode.vtt'),
    tempFinal: path.join(root, 'tmp', 'episode.final.srt'),
    tempSource: path.join(root, 'tmp', 'episode.source.srt'),
    sourceVtt: path.join(root, 'episode.en.vtt'),
    pureTranslation: path.join(root, 'tmp', 'episode.zh.srt'),
  };
  const sidecarFile = path.join(managedRoot, 'episode.json');
  fs.writeFileSync(
    sidecarFile,
    JSON.stringify({
      version: 2,
      speakers: [],
      meta: {
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
        translateContent: 'sourceAndTranslate',
        sourceFile: path.join(root, 'episode.en.srt'),
        targetFile: files.pureTranslation,
        finalTargetFile: files.primarySrt,
        translatedSubtitleFiles: [files.primarySrt, files.secondVtt],
        sourceSubtitleFiles: [
          path.join(root, 'episode.en.srt'),
          files.sourceVtt,
        ],
        tempSrtFile: files.tempSource,
        tempFinalSubtitleFile: files.tempFinal,
      },
      cues: [
        { id: '1', startMs: 0, endMs: 900, source: 'Hello', target: '你好' },
      ],
    }),
  );
  try {
    setProofreadDataRoot(managedRoot);
    for (const [name, file] of Object.entries(files)) {
      eq(
        findDubbingProofreadDataFile(file)?.filePath ?? null,
        sidecarFile,
        `sidecar discovery: ${name} 属于记录它的 sidecar`,
      );
    }
    eq(
      findDubbingProofreadDataFile(path.join(root, 'unrelated.srt')),
      null,
      'sidecar discovery: 无关字幕不被认领',
    );
  } finally {
    setProofreadDataRoot(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
