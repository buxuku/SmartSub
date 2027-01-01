/**
 * 任务字幕输入识别：LRC 与其它字幕格式一样，不应触发转写预热。
 * 运行：tsx scripts/test-task-subtitle-input.ts
 */
import assert from 'node:assert/strict';
import { isTaskSubtitleInput } from '../types/taskStages';

for (const filePath of [
  'clip.srt',
  'clip.vtt',
  'clip.ass',
  'clip.ssa',
  'clip.txt',
  'clip.lrc',
  'clip.LRC',
  'D:\\media\\Clip.Lrc',
]) {
  assert.equal(isTaskSubtitleInput(filePath), true, filePath);
}

for (const filePath of ['clip.mp4', 'clip.wav', 'clip.lrc.bak', '', undefined]) {
  assert.equal(isTaskSubtitleInput(filePath), false, String(filePath));
}

console.log('task subtitle input checks passed');
