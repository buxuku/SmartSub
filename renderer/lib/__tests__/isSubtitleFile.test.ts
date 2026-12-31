/** @jest-environment node */
import { isSubtitleFile } from '../utils';

describe('isSubtitleFile', () => {
  it('recognizes subtitle extensions regardless of case', () => {
    expect(isSubtitleFile('/clip.srt')).toBe(true);
    expect(isSubtitleFile('/clip.SRT')).toBe(true);
    expect(isSubtitleFile('/clip.Vtt')).toBe(true);
    expect(isSubtitleFile('/clip.ASS')).toBe(true);
    expect(isSubtitleFile('/clip.ssa')).toBe(true);
    expect(isSubtitleFile('/clip.LRC')).toBe(true);
    expect(isSubtitleFile('/clip.TXT')).toBe(true);
  });

  it('rejects media and empty paths', () => {
    expect(isSubtitleFile('/clip.mp4')).toBe(false);
    expect(isSubtitleFile('/clip.MP4')).toBe(false);
    expect(isSubtitleFile('')).toBe(false);
    expect(isSubtitleFile(undefined)).toBe(false);
  });
});
