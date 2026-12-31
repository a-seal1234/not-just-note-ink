/**
 * Sounds of the animation timeline: importing files, decoding, playback and the final mix.
 *
 * The original file is stored natively and embedded into the `.ink` project; the timeline keeps
 * only clips that refer to it (`AnimationAudioClip`). Decoded sound lives here while it is in use.
 */

import { useEffect, useSyncExternalStore } from 'react';
import { t } from '../i18n';
import type { AnimationAudioClip } from '../types/editor';
import {
  isTauriDesktopRuntime,
  readNativeAudioSource,
  storeNativeAudioSource,
} from '../utils/nativeEngineBridge';

export const AUDIO_SAMPLE_RATE = 48000;
/** The extensions are listed because some systems don't report all of them as `audio/*`. */
export const AUDIO_FILE_ACCEPT = 'audio/*,.mp3,.wav,.ogg,.oga,.opus,.flac,.m4a,.aac';
const MAX_FILE_BYTES = 200 * 1024 * 1024;
/** Decoded sound takes about 23 MB per minute */
const MAX_FILE_SECONDS = 15 * 60;
/** Samples summed up in one step of a zoomed-out waveform */
const PEAK_BLOCK = 256;
/** Cutting a sound in the middle clicks without a short fade */
const FADE_SEC = 0.003;

export type AudioSourceState =
  | { status: 'loading' }
  /** The file isn't on this computer (e.g. it was added by someone else in a shared session) */
  | { status: 'missing' }
  | { status: 'ready'; buffer: AudioBuffer; peaks: Float32Array };

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Outside the desktop app there is no native storage: files last until the page is closed. */
const browserFiles = new Map<string, ArrayBuffer>();

async function storeFile(bytes: ArrayBuffer): Promise<string> {
  if (isTauriDesktopRuntime()) return storeNativeAudioSource(new Uint8Array(bytes));
  const id = `audio:${crypto.randomUUID()}`;
  browserFiles.set(id, bytes);
  return id;
}

async function readFile(sourceId: string): Promise<ArrayBuffer | null> {
  if (isTauriDesktopRuntime()) return readNativeAudioSource(sourceId);
  return browserFiles.get(sourceId)?.slice(0) ?? null;
}

/** Length from the file header, so an hour-long recording is refused before it fills the memory. */
function probeDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = document.createElement('audio');
    const finish = (seconds: number | null) => {
      clearTimeout(timer);
      audio.onloadedmetadata = audio.onerror = null;
      audio.removeAttribute('src');
      URL.revokeObjectURL(url);
      resolve(seconds);
    };
    const timer = setTimeout(() => finish(null), 3000);
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => finish(null);
    audio.src = url;
  });
}

/** Detaches `bytes`. */
function decode(bytes: ArrayBuffer): Promise<AudioBuffer> {
  return new OfflineAudioContext(2, 1, AUDIO_SAMPLE_RATE).decodeAudioData(bytes);
}

/** Lowest and highest sample of every block, over all channels: `[min0, max0, min1, max1, …]`. */
export function computePeaks(buffer: AudioBuffer): Float32Array {
  const blocks = Math.ceil(buffer.length / PEAK_BLOCK);
  const peaks = new Float32Array(blocks * 2);
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const data = buffer.getChannelData(channel);
    for (let b = 0; b < blocks; b++) {
      let min = peaks[b * 2];
      let max = peaks[b * 2 + 1];
      const end = Math.min(data.length, (b + 1) * PEAK_BLOCK);
      for (let i = b * PEAK_BLOCK; i < end; i++) {
        if (data[i] < min) min = data[i];
        else if (data[i] > max) max = data[i];
      }
      peaks[b * 2] = min;
      peaks[b * 2 + 1] = max;
    }
  }
  return peaks;
}

/** Lowest and highest sample between two moments of a sound, for one column of the waveform. */
export function getPeak(
  source: { buffer: AudioBuffer; peaks: Float32Array },
  fromSec: number,
  toSec: number
): [min: number, max: number] {
  const { buffer, peaks } = source;
  const from = Math.max(0, Math.floor(fromSec * buffer.sampleRate));
  const to = Math.min(buffer.length, Math.max(from + 1, Math.ceil(toSec * buffer.sampleRate)));
  let min = 0;
  let max = 0;
  if (to - from >= PEAK_BLOCK) {
    const last = Math.min(peaks.length / 2, Math.ceil(to / PEAK_BLOCK));
    for (let b = Math.floor(from / PEAK_BLOCK); b < last; b++) {
      if (peaks[b * 2] < min) min = peaks[b * 2];
      if (peaks[b * 2 + 1] > max) max = peaks[b * 2 + 1];
    }
  } else {
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const data = buffer.getChannelData(channel);
      for (let i = from; i < to; i++) {
        if (data[i] < min) min = data[i];
        else if (data[i] > max) max = data[i];
      }
    }
  }
  return [min, max];
}

// ---------------------------------------------------------------------------
// Decoded sources
// ---------------------------------------------------------------------------

let sources: ReadonlyMap<string, AudioSourceState> = new Map();
const listeners = new Set<() => void>();
const loads = new Map<string, Promise<AudioSourceState>>();

function setSources(next: ReadonlyMap<string, AudioSourceState>): void {
  sources = next;
  listeners.forEach((listener) => listener());
}

function ready(buffer: AudioBuffer): AudioSourceState {
  return { status: 'ready', buffer, peaks: computePeaks(buffer) };
}

function loadSource(sourceId: string): Promise<AudioSourceState> {
  const known = sources.get(sourceId);
  if (known && known.status !== 'loading') return Promise.resolve(known);
  let load = loads.get(sourceId);
  if (!load) {
    load = readFile(sourceId)
      .then(async (bytes): Promise<AudioSourceState> =>
        bytes ? ready(await decode(bytes)) : { status: 'missing' }
      )
      .catch((err): AudioSourceState => {
        console.warn('[audio] Could not load a timeline sound:', err);
        return { status: 'missing' };
      })
      .then((state) => {
        loads.delete(sourceId);
        setSources(new Map(sources).set(sourceId, state));
        return state;
      });
    loads.set(sourceId, load);
    setSources(new Map(sources).set(sourceId, { status: 'loading' }));
  }
  return load;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Decoded sounds of the open timeline. Loads what is missing and frees what is no longer used. */
export function useAudioSources(
  clips: readonly AnimationAudioClip[]
): ReadonlyMap<string, AudioSourceState> {
  useEffect(() => {
    const used = new Set(clips.map((c) => c.sourceId));
    const kept = [...sources].filter(([id]) => used.has(id));
    if (kept.length < sources.size) setSources(new Map(kept));
    used.forEach((id) => {
      if (!sources.has(id)) void loadSource(id);
    });
  }, [clips]);
  return useSyncExternalStore(
    subscribe,
    () => sources,
    () => sources
  );
}

export async function importAudioFile(
  file: File
): Promise<Pick<AnimationAudioClip, 'sourceId' | 'name' | 'duration'>> {
  if (file.size > MAX_FILE_BYTES) throw new Error(t('The audio file is larger than 200 MB'));
  const tooLong = () => new Error(t('The audio is longer than 15 minutes'));
  if (((await probeDuration(file)) ?? 0) > MAX_FILE_SECONDS) throw tooLong();

  const bytes = await file.arrayBuffer();
  let buffer: AudioBuffer;
  try {
    buffer = await decode(bytes.slice(0));
  } catch {
    throw new Error(t('This audio format is not supported. Try MP3 or WAV.'));
  }
  if (buffer.duration > MAX_FILE_SECONDS) throw tooLong();
  const sourceId = await storeFile(bytes);
  setSources(new Map(sources).set(sourceId, ready(buffer)));
  return {
    sourceId,
    name: file.name.replace(/\.[^.]+$/, '').slice(0, 120),
    duration: buffer.duration,
  };
}

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------

interface ScheduledSound {
  source: AudioBufferSourceNode;
  gain: GainNode;
}

export function isAudible(clip: AnimationAudioClip): boolean {
  return !clip.muted && clip.volume > 0;
}

/** Schedules what is heard between two moments of the timeline (seconds), starting at `when`. */
function scheduleClips(
  ctx: BaseAudioContext,
  clips: readonly AnimationAudioClip[],
  fps: number,
  from: number,
  to: number,
  when: number
): ScheduledSound[] {
  const sounds: ScheduledSound[] = [];
  for (const clip of clips) {
    const state = sources.get(clip.sourceId);
    if (!isAudible(clip) || state?.status !== 'ready') continue;
    const clipStart = clip.startFrame / fps;
    const start = Math.max(from, clipStart);
    const offset = clip.trimStart + start - clipStart;
    const end = Math.min(to, clipStart + Math.min(clip.duration, state.buffer.duration - clip.trimStart));
    if (end - start < 0.001) continue;

    const source = ctx.createBufferSource();
    source.buffer = state.buffer;
    const gain = ctx.createGain();
    const startsAt = when + start - from;
    const endsAt = startsAt + end - start;
    const fade = Math.min(FADE_SEC, (end - start) / 2);
    // A sound that begins with its file needs no fade, and one would soften its attack
    if (offset > 0) {
      gain.gain.setValueAtTime(0, startsAt);
      gain.gain.linearRampToValueAtTime(clip.volume, startsAt + fade);
    } else {
      gain.gain.setValueAtTime(clip.volume, startsAt);
    }
    gain.gain.setValueAtTime(clip.volume, endsAt - fade);
    gain.gain.linearRampToValueAtTime(0, endsAt);
    source.connect(gain).connect(ctx.destination);
    source.start(startsAt, offset, end - start);
    sounds.push({ source, gain });
  }
  return sounds;
}

let context: AudioContext | null = null;
let suspendTimer: ReturnType<typeof setTimeout> | undefined;
/** Playback scheduled ahead, so a busy or minimized window doesn't leave gaps */
const LOOKAHEAD_SEC = 1.5;
const SCRUB_MIN_SEC = 0.08;

/** The running output device, or `null` when this system can't play sound right now. */
async function openContext(): Promise<AudioContext | null> {
  if (typeof AudioContext === 'undefined') return null;
  clearTimeout(suspendTimer);
  try {
    context ??= new AudioContext({ sampleRate: AUDIO_SAMPLE_RATE, latencyHint: 'interactive' });
    if (context.state !== 'running') {
      await Promise.race([context.resume(), new Promise((resolve) => setTimeout(resolve, 500))]);
    }
    return (context.state as AudioContextState) === 'running' ? context : null;
  } catch (err) {
    console.warn('[audio] No sound output:', err);
    return null;
  }
}

/** Lets the sound device sleep once nothing has played for a while. */
function releaseContext(): void {
  clearTimeout(suspendTimer);
  suspendTimer = setTimeout(() => void context?.suspend().catch(() => {}), 5000);
}

function stopSounds(sounds: Iterable<ScheduledSound>): void {
  if (!context) return;
  const now = context.currentTime;
  for (const { source, gain } of sounds) {
    gain.gain.cancelScheduledValues(now);
    gain.gain.setTargetAtTime(0, now, FADE_SEC);
    source.stop(now + FADE_SEC * 6);
  }
}

export interface PlaybackPlan {
  clips: readonly AnimationAudioClip[];
  fps: number;
  totalFrames: number;
  loop: boolean;
  /** Seconds from the beginning of the timeline */
  from: number;
}

export interface PlaybackClock {
  /** What is heard right now: seconds from the beginning, growing past the end when looped */
  position(): number;
  /** Schedules the sound of upcoming loops; call it at least once a second. */
  advance(): void;
  stop(): void;
}

/** Starts playing. Time is taken from the sound device, so pictures can't drift away from it. */
export async function startPlayback(plan: PlaybackPlan): Promise<PlaybackClock> {
  const { clips, fps, totalFrames, loop, from } = plan;
  const ctx = clips.some(isAudible) ? await openContext() : null;
  if (!ctx) {
    const startedAt = performance.now();
    return {
      position: () => from + (performance.now() - startedAt) / 1000,
      advance: () => {},
      stop: () => {},
    };
  }

  const length = totalFrames / fps;
  const startedAt = ctx.currentTime + 0.05;
  const sounds = new Set<ScheduledSound>();
  const schedule = (start: number, end: number, at: number) => {
    for (const sound of scheduleClips(ctx, clips, fps, start, end, at)) {
      sounds.add(sound);
      sound.source.onended = () => sounds.delete(sound);
    }
  };
  schedule(from, length, startedAt);
  let scheduledTo = length;
  let heard = from;

  return {
    position: () => {
      const latency = ctx.outputLatency || ctx.baseLatency || 0;
      // The reported latency jitters a little; time must not run backwards
      heard = Math.max(heard, from + ctx.currentTime - latency - startedAt);
      return heard;
    },
    advance: () => {
      while (loop && startedAt + scheduledTo - from < ctx.currentTime + LOOKAHEAD_SEC) {
        schedule(0, length, startedAt + scheduledTo - from);
        scheduledTo += length;
      }
    },
    stop: () => {
      stopSounds(sounds);
      releaseContext();
    },
  };
}

let scrubSounds: ScheduledSound[] = [];
let scrubRequest = 0;

/** Plays the sound of a single frame while the playhead is moved by hand. */
export async function scrubAudio(
  clips: readonly AnimationAudioClip[],
  fps: number,
  frame: number
): Promise<void> {
  if (!clips.some(isAudible)) return;
  const request = ++scrubRequest;
  const ctx = await openContext();
  if (!ctx || request !== scrubRequest) return;
  stopSounds(scrubSounds);
  const from = frame / fps;
  scrubSounds = scheduleClips(ctx, clips, fps, from, from + Math.max(1 / fps, SCRUB_MIN_SEC), ctx.currentTime);
  releaseContext();
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** All audible clips mixed into one stereo track exactly as long as the animation. */
export async function renderAudioMix(
  clips: readonly AnimationAudioClip[] | undefined,
  fps: number,
  totalFrames: number
): Promise<AudioBuffer | null> {
  const audible = (clips ?? []).filter((c) => isAudible(c) && c.startFrame < totalFrames);
  if (audible.length === 0) return null;
  for (const clip of audible) {
    if ((await loadSource(clip.sourceId)).status !== 'ready') {
      throw new Error(t('The audio file "{name}" is not on this computer', { name: clip.name }));
    }
  }
  const length = totalFrames / fps;
  const ctx = new OfflineAudioContext(
    2,
    Math.max(1, Math.round(length * AUDIO_SAMPLE_RATE)),
    AUDIO_SAMPLE_RATE
  );
  scheduleClips(ctx, audible, fps, 0, length, 0);
  return ctx.startRendering();
}
