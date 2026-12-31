import { AnimationAudioClip } from '../types/editor';

export const MAX_AUDIO_CLIPS = 32;
export const MAX_AUDIO_VOLUME = 2;
/** Absorbs rounding when seconds are converted to frames */
const EPSILON = 1e-6;

/** Frame position (possibly fractional) where the clip stops sounding. */
export function getAudioClipEnd(clip: AnimationAudioClip, fps: number): number {
  return clip.startFrame + clip.duration * fps;
}

/** Number of frames the timeline needs for the clip to be heard to its end. */
export function getFramesForAudioClip(clip: AnimationAudioClip, fps: number): number {
  return Math.ceil(getAudioClipEnd(clip, fps) - EPSILON);
}

export function moveAudioClip(
  clip: AnimationAudioClip,
  deltaFrames: number,
  totalFrames: number
): AnimationAudioClip {
  const startFrame = Math.max(0, Math.min(totalFrames - 1, clip.startFrame + deltaFrames));
  return startFrame === clip.startFrame ? clip : { ...clip, startFrame };
}

/**
 * Drags one edge by whole frames. The sound itself stays where it is on the timeline; the clip
 * can't grow past the ends of its file or get shorter than one frame.
 */
export function trimAudioClip(
  clip: AnimationAudioClip,
  edge: 'start' | 'end',
  deltaFrames: number,
  fps: number,
  fileDuration: number
): AnimationAudioClip {
  if (deltaFrames === 0) return clip;
  const end = getAudioClipEnd(clip, fps);
  if (edge === 'start') {
    const min = Math.max(0, clip.startFrame - Math.floor(clip.trimStart * fps + EPSILON));
    const max = Math.max(min, Math.ceil(end - EPSILON) - 1);
    const startFrame = Math.max(min, Math.min(max, clip.startFrame + deltaFrames));
    const shift = (startFrame - clip.startFrame) / fps;
    return {
      ...clip,
      startFrame,
      trimStart: Math.max(0, clip.trimStart + shift),
      duration: clip.duration - shift,
    };
  }
  const endFrame = Math.max(clip.startFrame + 1, Math.round(end + deltaFrames));
  const longest = Math.max(clip.duration, fileDuration - clip.trimStart);
  return { ...clip, duration: Math.min(longest, (endFrame - clip.startFrame) / fps) };
}

function finite(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.min(max, n));
}

/** Clips from a file or another person's computer. `undefined` when there is no list at all. */
export function sanitizeAudioClips(raw: unknown): AnimationAudioClip[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const clips: AnimationAudioClip[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    if (clips.length >= MAX_AUDIO_CLIPS) break;
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    const duration = finite(c.duration, 0, 24 * 3600, 0);
    if (
      typeof c.id !== 'string' ||
      !c.id ||
      c.id.length > 128 ||
      ids.has(c.id) ||
      typeof c.sourceId !== 'string' ||
      !/^audio:[\w-]{1,128}$/.test(c.sourceId) ||
      duration <= 0
    ) {
      continue;
    }
    ids.add(c.id);
    clips.push({
      id: c.id,
      sourceId: c.sourceId,
      name: typeof c.name === 'string' ? c.name.slice(0, 120) : '',
      startFrame: Math.round(finite(c.startFrame, 0, 100_000, 0)),
      trimStart: finite(c.trimStart, 0, 24 * 3600, 0),
      duration,
      volume: finite(c.volume, 0, MAX_AUDIO_VOLUME, 1),
      ...(c.muted === true ? { muted: true } : {}),
    });
  }
  return clips;
}
