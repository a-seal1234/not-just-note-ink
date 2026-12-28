import { describe, expect, it } from 'vitest';
import type { AnimationAudioClip } from '../../types/editor';
import {
  getFramesForAudioClip,
  moveAudioClip,
  sanitizeAudioClips,
  trimAudioClip,
} from '../animationAudioClips';
import { sanitizeAnimationTimeline } from '../collabSyncUtils';
import {
  createDefaultAnimationTimeline,
  createDisabledAnimationTimelineMarker,
  parkLoadedAnimationTimeline,
  restoreParkedAnimationTimeline,
  sanitizeLoadedAnimationTimeline,
  setCelSpanDuration,
} from '../animationEngine';

/** 1 s of a 3 s file, starting 0.5 s in, on F13–F24 at 12 fps */
const clip: AnimationAudioClip = {
  id: 'a',
  sourceId: 'audio:abc',
  name: 'voice',
  startFrame: 12,
  trimStart: 0.5,
  duration: 1,
  volume: 1,
};

describe('audio clips', () => {
  it('moves within the timeline', () => {
    expect(moveAudioClip(clip, 5, 48).startFrame).toBe(17);
    expect(moveAudioClip(clip, -50, 48).startFrame).toBe(0);
    expect(moveAudioClip(clip, 90, 48).startFrame).toBe(47);
    expect(moveAudioClip(clip, 0, 48)).toBe(clip);
  });

  it('trims the start without shifting the sound, down to one frame and up to the file start', () => {
    expect(trimAudioClip(clip, 'start', 3, 12, 3)).toMatchObject({
      startFrame: 15,
      trimStart: 0.75,
      duration: 0.75,
    });
    expect(trimAudioClip(clip, 'start', -50, 12, 3)).toMatchObject({
      startFrame: 6,
      trimStart: 0,
      duration: 1.5,
    });
    const shortest = trimAudioClip(clip, 'start', 50, 12, 3);
    expect(shortest.startFrame).toBe(23);
    expect(shortest.duration).toBeCloseTo(1 / 12);
  });

  it('trims the end on frame boundaries, up to the end of the file', () => {
    expect(trimAudioClip(clip, 'end', -6, 12, 3).duration).toBeCloseTo(0.5);
    expect(trimAudioClip(clip, 'end', -50, 12, 3).duration).toBeCloseTo(1 / 12);
    expect(trimAudioClip(clip, 'end', 500, 12, 3).duration).toBe(2.5);
    // The file isn't loaded: the clip may get shorter but not longer
    expect(trimAudioClip(clip, 'end', 5, 12, 0).duration).toBe(1);
    expect(getFramesForAudioClip(clip, 12)).toBe(24);
    expect(getFramesForAudioClip({ ...clip, duration: 1.01 }, 12)).toBe(25);
  });

  it('keeps valid clips from a file and drops broken ones', () => {
    expect(
      sanitizeAudioClips([
        { ...clip, volume: 9, startFrame: -3.4, extra: 1 },
        { ...clip },
        { ...clip, id: 'b', sourceId: 'audio:../evil' },
        { ...clip, id: 'c', duration: 'x' },
        null,
      ])
    ).toEqual([{ ...clip, volume: 2, startFrame: 0 }]);
  });
});

describe('sounds on the timeline', () => {
  const timeline = {
    ...createDefaultAnimationTimeline([]),
    fps: 24,
    totalFrames: 60,
    cels: { 0: 'drawing', 5: 'gone' },
    audioClips: [clip],
  };

  it('survive opening a file and syncing with others', () => {
    expect(sanitizeLoadedAnimationTimeline(timeline)?.audioClips).toEqual([clip]);
    expect(sanitizeAnimationTimeline(timeline)?.audioClips).toEqual([clip]);
    // "All removed" and "that app version has no sound" are different things
    expect(sanitizeAnimationTimeline({ ...timeline, audioClips: [] })?.audioClips).toEqual([]);
    expect(sanitizeAnimationTimeline({ ...timeline, audioClips: undefined })).not.toHaveProperty(
      'audioClips'
    );
  });

  it('come back with the cel lengths when a file saved with the timeline off turns it on', () => {
    const held = setCelSpanDuration(timeline, 0, 4);
    const saved = JSON.parse(JSON.stringify(createDisabledAnimationTimelineMarker(held)));
    parkLoadedAnimationTimeline('doc', saved);
    const rebuilt = createDefaultAnimationTimeline([]);
    const restored = restoreParkedAnimationTimeline('doc', rebuilt, [{ id: 'drawing' }]);
    expect(restored).toMatchObject({
      fps: 24,
      audioClips: [clip],
      cels: { 0: 'drawing', 1: 'drawing', 2: 'drawing', 3: 'drawing' },
    });
    expect(Object.values(restored.cels)).not.toContain('gone');
    expect(restoreParkedAnimationTimeline('another doc', rebuilt, [])).toBe(rebuilt);
  });
});
