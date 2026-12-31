/**
 * 向导纯函数单元验证（配方 + 配对，无 electron/window 依赖）。
 * 运行：yarn test:recipes
 *
 * 覆盖：
 *  - recipeSlug/recipeTarget：纯字幕配方 → 任务页 slug；含配音/成片 → 向导 ?recipe=
 *  - recipeBlock：模型/翻译/TTS 就绪阻断优先级
 *  - recipeToWizardPrefill：gates 回填（缺省=字幕校对开、配音确认关）
 *  - recipeStageKeys：用户配方卡阶段链描述
 *  - 内置配方常量形状与 builtinCardKey 文案键映射
 *  - pairMediaWithSubtitles：同名配对（精确/语言后缀前缀/txt 排除/去重占用）
 */

import {
  BUILTIN_RECIPES,
  builtinCardKey,
  recipeBlock,
  recipeBlockHref,
  recipeHasExtraStages,
  recipeSlug,
  recipeStageKeys,
  recipeTarget,
  recipeToWizardPrefill,
} from '../../renderer/lib/recipes';
import {
  isManuscriptPath,
  pairMediaWithManuscripts,
  pairMediaWithManuscriptsManual,
  pairMediaWithSubtitles,
  pairMediaWithSubtitlesManual,
} from '../../renderer/lib/filePairing';
import type { TaskRecipe } from '../../types/recipe';

let failed = 0;

function eq(actual: unknown, expected: unknown, label: string) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  const ok = a === b;
  if (!ok) failed++;
  console.log(
    `${ok ? '✅' : '❌'} ${label}${ok ? '' : `\n   expected=${b}\n   actual  =${a}`}`,
  );
}

const recipe = (over: Partial<TaskRecipe>): TaskRecipe => ({
  id: 'r1',
  name: 'test',
  goals: { translate: false, dub: false, video: false },
  accepts: 'media',
  ...over,
});

const READY = { hasModels: true, hasProvider: true, ttsReady: true };

// ── recipeSlug / recipeTarget ───────────────────────────────────────────────

eq(
  recipeSlug(recipe({ goals: { translate: false, dub: false, video: false } })),
  'generate',
  'recipeSlug: 纯转写 → generate',
);
eq(
  recipeSlug(recipe({ goals: { translate: true, dub: false, video: false } })),
  'generate-translate',
  'recipeSlug: 转写+翻译 → generate-translate',
);
eq(
  recipeSlug(
    recipe({
      accepts: 'subtitle',
      goals: { translate: true, dub: false, video: false },
    }),
  ),
  'translate',
  'recipeSlug: 字幕输入 → translate',
);
eq(
  recipeSlug(recipe({ goals: { translate: true, dub: true, video: false } })),
  null,
  'recipeSlug: 含配音 → null（走向导）',
);
eq(
  recipeSlug(recipe({ goals: { translate: true, dub: false, video: true } })),
  null,
  'recipeSlug: 含成片 → null（走向导）',
);
eq(
  recipeHasExtraStages(
    recipe({ goals: { translate: true, dub: false, video: false } }),
  ),
  false,
  'recipeHasExtraStages: 纯字幕 → false',
);
eq(
  recipeTarget(
    recipe({ goals: { translate: true, dub: false, video: false } }),
    'zh',
  ),
  '/zh/tasks/generate-translate',
  'recipeTarget: 纯字幕 → 任务页路由',
);
eq(
  recipeTarget(
    recipe({ id: 'u 1', goals: { translate: true, dub: true, video: true } }),
    'en',
  ),
  '/en/tasks/new?recipe=u%201',
  'recipeTarget: 含附加阶段 → 向导 ?recipe=（id 转义）',
);

// ── recipeBlock ─────────────────────────────────────────────────────────────

eq(
  recipeBlock(
    recipe({ goals: { translate: true, dub: true, video: true } }),
    READY,
  ),
  null,
  'recipeBlock: 全就绪 → null',
);
eq(
  recipeBlock(recipe({ goals: { translate: true, dub: true, video: true } }), {
    ...READY,
    hasModels: false,
  }),
  'model',
  'recipeBlock: media 输入缺模型 → model（最高优先）',
);
eq(
  recipeBlock(
    recipe({
      accepts: 'subtitle',
      goals: { translate: true, dub: false, video: false },
    }),
    { ...READY, hasModels: false },
  ),
  null,
  'recipeBlock: 字幕输入不需要模型',
);
eq(
  recipeBlock(recipe({ goals: { translate: true, dub: true, video: false } }), {
    ...READY,
    hasProvider: false,
  }),
  'provider',
  'recipeBlock: 勾翻译缺服务商 → provider',
);
eq(
  recipeBlock(recipe({ goals: { translate: false, dub: true, video: true } }), {
    ...READY,
    hasProvider: false,
  }),
  null,
  'recipeBlock: 不翻译则不查服务商',
);
eq(
  recipeBlock(
    recipe({ goals: { translate: false, dub: true, video: false } }),
    { ...READY, ttsReady: false },
  ),
  'tts',
  'recipeBlock: 勾配音缺 TTS → tts',
);
eq(recipeBlockHref('zh', 'model'), '/zh/engines', 'recipeBlockHref: model');
eq(
  recipeBlockHref('zh', 'provider'),
  '/zh/translation',
  'recipeBlockHref: provider',
);
eq(recipeBlockHref('en', 'tts'), '/en/ttsServices', 'recipeBlockHref: tts');

// ── recipeToWizardPrefill ───────────────────────────────────────────────────

{
  const p = recipeToWizardPrefill(
    recipe({ goals: { translate: true, dub: true, video: true } }),
  );
  eq(
    [p.subtitleGateOn, p.dubbingGateOn, p.config],
    [true, false, null],
    'prefill: 无 config → 默认字幕校对开、配音确认关',
  );
}
{
  const p = recipeToWizardPrefill(
    recipe({
      goals: { translate: true, dub: true, video: true },
      config: {
        gates: { subtitle: 'auto', dubbing: 'manual' },
        sourceLanguage: 'en',
      },
    }),
  );
  eq(
    [p.subtitleGateOn, p.dubbingGateOn, p.goals.dub],
    [false, true, true],
    'prefill: gates 档位回填 + goals 拷贝',
  );
  eq(
    (p.config as Record<string, unknown>)?.sourceLanguage,
    'en',
    'prefill: 普通 config 浅合并字段保持不变',
  );
}
{
  const p = recipeToWizardPrefill(
    recipe({
      config: {
        sourceLanguage: 'en',
        speakerDiarization: true,
        speakerDiarizationCount: 3,
        speakerDiarizationEmbedInSubtitle: true,
      },
    }),
  );
  eq(
    p.config,
    {
      sourceLanguage: 'en',
      speakerDiarization: true,
      speakerDiarizationCount: 3,
      speakerDiarizationEmbedInSubtitle: true,
    },
    'prefill: 用户配方保留角色分离字段',
  );
}

// ── recipeStageKeys ─────────────────────────────────────────────────────────

eq(
  recipeStageKeys(
    recipe({ goals: { translate: true, dub: true, video: true } }),
  ),
  ['transcribe', 'translate', 'dubbing', 'compose'],
  'stageKeys: media 全链',
);
eq(
  recipeStageKeys(
    recipe({
      accepts: 'subtitle',
      goals: { translate: true, dub: true, video: false },
    }),
  ),
  ['translate', 'dubbing'],
  'stageKeys: 字幕输入无转写',
);

// ── 内置配方常量 ────────────────────────────────────────────────────────────

eq(BUILTIN_RECIPES.length, 4, 'builtin: 4 张内置配方');
eq(
  BUILTIN_RECIPES.map((r) => builtinCardKey(r.id)),
  ['pipeline', 'generateTranslate', 'generate', 'translate'],
  'builtin: 文案键映射沿用旧卡片',
);
eq(
  BUILTIN_RECIPES.map((r) => recipeSlug(r)),
  [null, 'generate-translate', 'generate', 'translate'],
  'builtin: 一条龙走向导，其余直达任务页（零回归）',
);
eq(
  BUILTIN_RECIPES[0].config?.gates,
  { subtitle: 'manual', dubbing: 'auto' },
  'builtin: 一条龙默认把关 = 字幕校对开、配音确认关',
);
eq(
  BUILTIN_RECIPES.every((r) => r.builtin === true),
  true,
  'builtin: 均标记 builtin',
);

// ── pairMediaWithSubtitles ──────────────────────────────────────────────────

const pf = (filePath: string) => ({
  filePath,
  fileName: filePath
    .split('/')
    .pop()!
    .replace(/\.[^.]+$/, ''),
});

{
  const r = pairMediaWithSubtitles(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/a.srt'), pf('/v/b.srt')],
  );
  eq(
    r.pairs.map((p) => [p.media.fileName, p.subtitle.fileName]),
    [
      ['a', 'a'],
      ['b', 'b'],
    ],
    'pair: 精确同名配对',
  );
  eq(
    [r.unpairedMedia.length, r.unpairedSubtitles.length],
    [0, 0],
    'pair: 全配对无剩余',
  );
}
{
  const r = pairMediaWithSubtitles(
    [pf('/v/a.mp4')],
    [pf('/v/a.zh.srt'), pf('/v/a.en.srt')],
  );
  eq(
    r.pairs[0]?.subtitle.fileName,
    'a.en',
    'pair: 语言后缀前缀匹配（多候选取排序首个）',
  );
  eq(
    r.unpairedSubtitles.map((s) => s.fileName),
    ['a.zh'],
    'pair: 未选中的候选归入未配对',
  );
}
{
  const r = pairMediaWithSubtitles(
    [pf('/v/a.mp4'), pf('/v/ab.mp4')],
    [pf('/v/ab.srt')],
  );
  eq(
    [
      r.pairs.map((p) => [p.media.fileName, p.subtitle.fileName]),
      r.unpairedMedia.map((m) => m.fileName),
    ],
    [[['ab', 'ab']], ['a']],
    'pair: 主干前缀不误配（a 不吃 ab.srt）',
  );
}
{
  const r = pairMediaWithSubtitles([pf('/v/a.mp4')], [pf('/v/a.txt')]);
  eq(
    [r.pairs.length, r.unpairedMedia.length, r.unpairedSubtitles.length],
    [0, 1, 1],
    'pair: txt 不参与配对',
  );
}
{
  // 同一字幕不被两个视频重复占用
  const r = pairMediaWithSubtitles(
    [pf('/v/a.mp4'), pf('/w/a.mkv')],
    [pf('/v/a.srt')],
  );
  eq(
    [r.pairs.length, r.unpairedMedia.map((m) => m.filePath)],
    [1, ['/w/a.mkv']],
    'pair: 字幕单次占用（先到先得）',
  );
}
{
  const r = pairMediaWithSubtitles(
    [pf('/v/Demo.mp4')],
    [pf('/v/demo.srt')],
  );
  eq(
    [r.pairs.length, r.pairs[0]?.subtitle.fileName],
    [1, 'demo'],
    'pair: 主干大小写不同仍配对',
  );
}
{
  const r = pairMediaWithSubtitles(
    [pf('/v/Clip.mp4')],
    [pf('/v/clip.zh.srt')],
  );
  eq(
    r.pairs[0]?.subtitle.fileName,
    'clip.zh',
    'pair: 语言后缀前缀忽略主干大小写',
  );
}
{
  const r = pairMediaWithSubtitles(
    [pf('/v/demo.mp4')],
    [pf('/v/DEMO.srt'), pf('/v/demo.srt')],
  );
  eq(
    r.pairs[0]?.subtitle.filePath,
    '/v/demo.srt',
    'pair: 完全同名优先于仅大小写不同的字幕',
  );
}

// ── pairMediaWithSubtitlesManual ────────────────────────────────────────────

{
  // 名字对不上（demo.mp4 ↔ demo_1.srt）：自动配不上，手动指派后配对成功
  const auto = pairMediaWithSubtitlesManual(
    [pf('/v/demo.mp4')],
    [pf('/v/demo_1.srt')],
    new Map(),
  );
  eq(
    [auto.pairs.length, auto.unpairedMedia.length],
    [0, 1],
    'manual: 无指派时 demo_1 不会误配 demo',
  );
  const r = pairMediaWithSubtitlesManual(
    [pf('/v/demo.mp4')],
    [pf('/v/demo_1.srt')],
    new Map([['/v/demo.mp4', '/v/demo_1.srt']]),
  );
  eq(
    [
      r.pairs.map((p) => [p.media.fileName, p.subtitle.fileName]),
      r.unpairedMedia.length,
    ],
    [[['demo', 'demo_1']], 0],
    'manual: 手动指派兼容文件名不一致',
  );
}
{
  // 手动抢走他人自动配对的字幕：被抢的视频回退自动池（无候选则未配对）
  const r = pairMediaWithSubtitlesManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/b.srt')],
    new Map([['/v/a.mp4', '/v/b.srt']]),
  );
  eq(
    [
      r.pairs.map((p) => [p.media.fileName, p.subtitle.fileName]),
      r.unpairedMedia.map((m) => m.fileName),
    ],
    [[['a', 'b']], ['b']],
    'manual: 指派优先于自动同名，被抢视频转未配对',
  );
}
{
  // 未被指派的媒体照常自动配对；失效指派（字幕已移除）回退自动
  const r = pairMediaWithSubtitlesManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/a.srt'), pf('/v/b.srt')],
    new Map([['/v/a.mp4', '/v/gone.srt']]),
  );
  eq(
    r.pairs.map((p) => [p.media.fileName, p.subtitle.fileName]),
    [
      ['a', 'a'],
      ['b', 'b'],
    ],
    'manual: 失效指派忽略，同名自动配对兜底',
  );
}
{
  // txt 手动指派拒绝（无时间轴）；重复指派同一字幕先到先得
  const txt = pairMediaWithSubtitlesManual(
    [pf('/v/a.mp4')],
    [pf('/v/x.txt')],
    new Map([['/v/a.mp4', '/v/x.txt']]),
  );
  eq(
    [txt.pairs.length, txt.unpairedSubtitles.map((s) => s.fileName)],
    [0, ['x']],
    'manual: txt 指派被拒绝',
  );
  const dup = pairMediaWithSubtitlesManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/s.srt')],
    new Map([
      ['/v/a.mp4', '/v/s.srt'],
      ['/v/b.mp4', '/v/s.srt'],
    ]),
  );
  eq(
    [
      dup.pairs.map((p) => p.media.fileName),
      dup.unpairedMedia.map((m) => m.fileName),
    ],
    [['a'], ['b']],
    'manual: 重复指派同一字幕按媒体顺序先到先得',
  );
}

// ── pairMediaWithManuscripts ────────────────────────────────────────────────

{
  eq(
    [
      isManuscriptPath('/docs/notes.txt'),
      isManuscriptPath('/docs/notes.md'),
      isManuscriptPath('/docs/notes.markdown'),
      isManuscriptPath('/docs/sub.srt'),
      isManuscriptPath('/docs/sub.vtt'),
    ],
    [true, true, true, false, false],
    'isManuscriptPath: 支持 txt/md/markdown，忽略 srt/vtt',
  );
}

{
  const r = pairMediaWithManuscripts(
    [pf('/v/a.mp4'), pf('/v/b.mkv')],
    [pf('/v/a.txt'), pf('/v/b.md')],
  );
  eq(
    r.pairs.map((p) => [p.media.fileName, p.manuscript.fileName]),
    [
      ['a', 'a'],
      ['b', 'b'],
    ],
    'pair-manuscript: 精确同名配对',
  );
  eq(
    [r.unpairedMedia.length, r.unpairedManuscripts.length],
    [0, 0],
    'pair-manuscript: 全配对无剩余',
  );
}

{
  const r = pairMediaWithManuscripts(
    [pf('/v/a.mp4')],
    [pf('/v/a.zh.md'), pf('/v/a.en.txt')],
  );
  eq(
    r.pairs[0]?.manuscript.fileName,
    'a.en',
    'pair-manuscript: 前缀匹配取字典序首位',
  );
  eq(
    r.unpairedManuscripts.map((s) => s.fileName),
    ['a.zh'],
    'pair-manuscript: 未选中的候选文稿归入未配对',
  );
}

{
  // 单视频 + 单文稿容错配对（即便文件名不同名）
  const r = pairMediaWithManuscripts(
    [pf('/v/lesson.mp4')],
    [pf('/v/notes.txt')],
  );
  eq(
    [
      r.pairs.length,
      r.pairs[0]?.media.fileName,
      r.pairs[0]?.manuscript.fileName,
    ],
    [1, 'lesson', 'notes'],
    'pair-manuscript: 单视频 + 单文稿宽容自动配对',
  );
}

{
  // 多视频存在但只有一个非同名文稿：不乱猜，归入未配对
  const r = pairMediaWithManuscripts(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/other.txt')],
  );
  eq(
    [r.pairs.length, r.unpairedMedia.length, r.unpairedManuscripts.length],
    [0, 2, 1],
    'pair-manuscript: 多视频非同名文稿不乱配',
  );
}

{
  // 非文稿文件（如 srt）不参与文稿配对
  const r = pairMediaWithManuscripts([pf('/v/a.mp4')], [pf('/v/a.srt')]);
  eq(
    [r.pairs.length, r.unpairedMedia.length, r.unpairedManuscripts.length],
    [0, 1, 1],
    'pair-manuscript: srt 不参与文稿配对',
  );
}
{
  // 两个文件时不会走单文件宽容配对，主干大小写仍须对上
  const r = pairMediaWithManuscripts(
    [pf('/v/Demo.mp4'), pf('/v/Other.mkv')],
    [pf('/v/demo.md'), pf('/v/other.txt')],
  );
  eq(
    r.pairs.map((p) => [p.media.fileName, p.manuscript.fileName]),
    [
      ['Demo', 'demo'],
      ['Other', 'other'],
    ],
    'pair-manuscript: 主干大小写不同仍配对',
  );
}

// ── pairMediaWithManuscriptsManual ──────────────────────────────────────────

{
  // 手动指派文稿（当剩余未指派媒体与文稿各为 1 个时，自动触发宽容配对）
  const r = pairMediaWithManuscriptsManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/s1.txt'), pf('/v/s2.txt')],
    new Map([['/v/a.mp4', '/v/s2.txt']]),
  );
  eq(
    r.pairs.map((p) => [p.media.fileName, p.manuscript.fileName]),
    [
      ['a', 's2'],
      ['b', 's1'],
    ],
    'manual-manuscript: 手动指派文稿生效且剩余单项宽容配对',
  );
}

{
  // 手动指派文稿（当剩余未指派媒体 > 1 时，非同名不乱配）
  const r = pairMediaWithManuscriptsManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4'), pf('/v/c.mp4')],
    [pf('/v/s1.txt'), pf('/v/s2.txt'), pf('/v/s3.txt')],
    new Map([['/v/a.mp4', '/v/s2.txt']]),
  );
  eq(
    r.pairs.map((p) => [p.media.fileName, p.manuscript.fileName]),
    [['a', 's2']],
    'manual-manuscript: 剩余多个媒体非同名不乱配',
  );
}

{
  // 显式禁用匹配 '__none__'
  const r = pairMediaWithManuscriptsManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/a.txt'), pf('/v/b.txt')],
    new Map([['/v/a.mp4', '__none__']]),
  );
  eq(
    [
      r.pairs.map((p) => [p.media.fileName, p.manuscript.fileName]),
      r.skippedMedia.map((m) => m.fileName),
    ],
    [[['b', 'b']], ['a']],
    'manual-manuscript: 显式跳过 __none__ 不参与匹配',
  );
}

{
  // 手动指派一个未在 manuscriptFiles 中的外部路径（自动合成对象）
  const r = pairMediaWithManuscriptsManual(
    [pf('/v/a.mp4')],
    [],
    new Map([['/v/a.mp4', '/external/path/script.md']]),
  );
  eq(
    [
      r.pairs.length,
      r.pairs[0]?.manuscript.filePath,
      r.pairs[0]?.manuscript.fileName,
    ],
    [1, '/external/path/script.md', 'script'],
    'manual-manuscript: 支持外部指定路径自动合成文稿条目',
  );
}

{
  // 剩余媒体和文稿各为 1 个时触发单文件宽容配对（即使总数 > 1）
  const r = pairMediaWithManuscriptsManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/notes.txt')],
    new Map([['/v/a.mp4', '__none__']]),
  );
  eq(
    [
      r.pairs.map((p) => [p.media.fileName, p.manuscript.fileName]),
      r.skippedMedia.map((m) => m.fileName),
    ],
    [[['b', 'notes']], ['a']],
    'manual-manuscript: 部分媒体跳过或手动绑定后，剩余单媒体与单文稿仍可宽容配对',
  );
}

// ── 汇总 ────────────────────────────────────────────────────────────────────

if (failed > 0) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log('\nAll recipe unit cases passed');
