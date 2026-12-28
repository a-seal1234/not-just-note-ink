import { RefObject, useEffect, useRef } from 'react';
import { PlaybackClock, startPlayback } from '../services/animationAudio';
import type { AnimationAudioClip, AnimationTimeline } from '../types/editor';

/** Longest sleep between ticks: upcoming loops of the sound are scheduled on ticks */
const MAX_TICK_MS = 250;

interface UseTimelinePlaybackParams {
  isPlaying: boolean;
  timeline: AnimationTimeline;
  timelineRef: RefObject<AnimationTimeline>;
  /** Stable while the sound stays the same */
  audioClips: readonly AnimationAudioClip[];
  /** Changes when a sound has finished loading */
  audioSources: unknown;
  onFrame: (frame: number, isPlaying: boolean) => void;
  onEnd: () => void;
}

/**
 * Moves the playhead by the clock (the sound device's, when there is sound), so the animation runs
 * at its real speed: frames that can't be drawn in time are skipped instead of slowing it down.
 */
export function useTimelinePlayback({
  isPlaying,
  timeline,
  timelineRef,
  audioClips,
  audioSources,
  onFrame,
  onEnd,
}: UseTimelinePlaybackParams): void {
  const { fps, totalFrames } = timeline;
  const loop = timeline.loop === true;
  const callbacks = useRef({ onFrame, onEnd });
  callbacks.current = { onFrame, onEnd };
  /** Exact position to go on from when only the settings changed during playback */
  const resumeAt = useRef<{ frame: number; exact: number } | null>(null);

  useEffect(() => {
    if (!isPlaying) {
      resumeAt.current = null;
      return;
    }
    let clock: PlaybackClock | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    let shownFrame = timelineRef.current.currentFrame;
    /** Frames sent out that the timeline hasn't taken over yet */
    let unconfirmed: number[] = [];
    let confirmedFrame = shownFrame;

    const start = async (fromFrame: number) => {
      clock?.stop();
      clock = null;
      const next = await startPlayback({
        clips: audioClips,
        fps,
        totalFrames,
        loop,
        from: Math.min(totalFrames, fromFrame) / fps,
      });
      if (!active) {
        next.stop();
        return;
      }
      clock = next;
      tick();
    };

    const show = (frame: number, playing: boolean) => {
      shownFrame = frame;
      unconfirmed.push(frame);
      callbacks.current.onFrame(frame, playing);
    };

    const tick = () => {
      if (!clock) return;
      const current = timelineRef.current.currentFrame;
      const known = unconfirmed.indexOf(current);
      if (known >= 0) {
        unconfirmed = unconfirmed.slice(known + 1);
      } else if (current !== confirmedFrame) {
        // The playhead was moved by hand: go on from there
        unconfirmed = [];
        confirmedFrame = shownFrame = current;
        void start(current);
        return;
      }
      confirmedFrame = current;

      clock.advance();
      const exact = clock.position() * fps;
      const passed = Math.floor(exact + 1e-6);
      if (!loop && passed >= totalFrames) {
        show(totalFrames - 1, false);
        callbacks.current.onEnd();
        return;
      }
      const frame = passed % totalFrames;
      if (frame !== shownFrame) show(frame, true);
      timer = setTimeout(tick, Math.max(1, Math.min(MAX_TICK_MS, ((passed + 1 - exact) * 1000) / fps)));
    };

    const resume = resumeAt.current;
    if (resume && resume.frame === shownFrame) {
      void start(resume.exact);
    } else if (!loop && shownFrame >= totalFrames - 1) {
      // Pressing Play at the end starts over
      show(0, true);
      void start(0);
    } else {
      void start(shownFrame);
    }

    return () => {
      active = false;
      clearTimeout(timer);
      if (clock) {
        const exact = (clock.position() * fps) % totalFrames;
        resumeAt.current = { frame: shownFrame, exact };
        clock.stop();
      }
    };
  }, [isPlaying, fps, totalFrames, loop, audioClips, audioSources, timelineRef]);
}
