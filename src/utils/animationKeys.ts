import type { AnimationEasing } from '../types/editor';

export interface AnimationKey {
  frame: number;
  /** Movement towards the next key */
  easing: AnimationEasing;
}

/** Anything that moves from key to key. There is always at least one, and they are sorted. */
export interface KeyTrack<K extends AnimationKey = AnimationKey> {
  keys: K[];
}

export const ANIMATION_EASINGS: AnimationEasing[] = [
  'linear',
  'ease',
  'ease-in',
  'ease-out',
  'hold',
];
export const MAX_ANIMATION_KEYS = 2000;

export const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

export const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function ease(t: number, easing: AnimationEasing): number {
  switch (easing) {
    case 'hold':
      return 0;
    case 'ease':
      return t * t * (3 - 2 * t);
    case 'ease-in':
      return t * t;
    case 'ease-out':
      return t * (2 - t);
    default:
      return t;
  }
}

/** Index of the last key at or before `frame`, -1 before the first one. */
function findKeyIndex(keys: AnimationKey[], frame: number): number {
  let index = -1;
  while (index + 1 < keys.length && keys[index + 1].frame <= frame) index++;
  return index;
}

/** The keys around a frame and how far the movement between them is, from 0 to 1. */
export function getMovement<K extends AnimationKey>(
  { keys }: KeyTrack<K>,
  frame: number
): { from: K; to: K; t: number } {
  const index = findKeyIndex(keys, frame);
  const from = keys[Math.max(0, index)];
  const to = keys[index + 1];
  if (index < 0 || !to || from.frame === frame) return { from, to: from, t: 0 };
  return { from, to, t: ease((frame - from.frame) / (to.frame - from.frame), from.easing) };
}

export function hasKeyAt(track: KeyTrack, frame: number): boolean {
  return track.keys.some((key) => key.frame === frame);
}

/** Adds the key, in place of the one on its frame if there is one. */
export function putKey<K extends AnimationKey, T extends KeyTrack<K>>(track: T, key: K): T {
  const index = findKeyIndex(track.keys, key.frame);
  const existing = index >= 0 && track.keys[index].frame === key.frame;
  const keys = track.keys.slice();
  keys.splice(existing ? index : index + 1, existing ? 1 : 0, key);
  return keys.length > MAX_ANIMATION_KEYS ? track : { ...track, keys };
}

/** Easing of the movement that `frame` is part of. */
export function getEasing(track: KeyTrack, frame: number): AnimationEasing {
  return track.keys[Math.max(0, findKeyIndex(track.keys, frame))].easing;
}

export function setEasing<T extends KeyTrack>(track: T, frame: number, easing: AnimationEasing): T {
  const index = Math.max(0, findKeyIndex(track.keys, frame));
  if (track.keys[index].easing === easing) return track;
  return { ...track, keys: track.keys.map((key, i) => (i === index ? { ...key, easing } : key)) };
}

/** Where a key can be moved: between its neighbors, so that it never replaces another key. */
export function clampKeyFrame(
  { keys }: KeyTrack,
  from: number,
  to: number,
  totalFrames: number
): number {
  const index = keys.findIndex((key) => key.frame === from);
  if (index < 0) return from;
  const min = index > 0 ? keys[index - 1].frame + 1 : 0;
  const next = keys[index + 1];
  const max = Math.max(min, Math.min(totalFrames, next ? next.frame : totalFrames) - 1);
  return clamp(to, min, max);
}

export function moveKey<T extends KeyTrack>(
  track: T,
  from: number,
  to: number,
  totalFrames: number
): T {
  const frame = clampKeyFrame(track, from, to, totalFrames);
  if (frame === from) return track;
  return { ...track, keys: track.keys.map((key) => (key.frame === from ? { ...key, frame } : key)) };
}

/** The last key stays: whatever is animated has to be somewhere. */
export function removeKey<T extends KeyTrack>(track: T, frame: number): T {
  const keys = track.keys.filter((key) => key.frame !== frame);
  return keys.length === 0 || keys.length === track.keys.length ? track : { ...track, keys };
}

/** Keys from a file or another person's computer, sorted and one per frame. */
export function sanitizeKeys<K extends AnimationKey>(
  raw: unknown,
  read: (key: Record<string, unknown>) => Omit<K, keyof AnimationKey> | null
): K[] {
  const byFrame = new Map<number, K>();
  for (const item of Array.isArray(raw) ? raw.slice(0, MAX_ANIMATION_KEYS) : []) {
    if (!item || typeof item !== 'object') continue;
    const key = item as Record<string, unknown>;
    const pose = isNumber(key.frame) ? read(key) : null;
    if (!pose) continue;
    const frame = Math.round(clamp(key.frame as number, 0, 100_000));
    const easing = ANIMATION_EASINGS.find((e) => e === key.easing) ?? 'linear';
    byFrame.set(frame, { frame, ...pose, easing } as K);
  }
  return [...byFrame.values()].sort((a, b) => a.frame - b.frame);
}
