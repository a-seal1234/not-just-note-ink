import { act, useRef, useState } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline } from '../../types/editor';
import { createDefaultAnimationTimeline } from '../animationEngine';

const clock = vi.hoisted(() => ({ now: 0, starts: [] as number[] }));
vi.mock('../../services/animationAudio', () => ({
  startPlayback: async ({ from }: { from: number }) => {
    clock.starts.push(from);
    const startedAt = clock.now;
    return {
      position: () => from + (clock.now - startedAt) / 1000,
      advance: () => {},
      stop: () => {},
    };
  },
}));

import { useTimelinePlayback } from '../../hooks/useTimelinePlayback';

const NO_CLIPS: never[] = [];

/** The component renders nothing, so React only needs something to attach its root to */
function createContainer(): HTMLElement {
  const doc = Object.assign(new EventTarget(), { nodeType: 9, nodeName: '#document' });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    nodeName: 'DIV',
    tagName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: doc,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: '',
  });
  Object.assign(doc, { documentElement: container, body: container, activeElement: null });
  return container as unknown as HTMLElement;
}

describe('useTimelinePlayback', () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = { window: globals.window, act: globals.IS_REACT_ACT_ENVIRONMENT };
  let root: Root;
  let latest: AnimationTimeline;
  let playing: boolean;
  let update: (patch: Partial<AnimationTimeline>) => void;

  function Harness({ initial }: { initial: AnimationTimeline }) {
    const [timeline, setTimeline] = useState(initial);
    const [isPlaying, setIsPlaying] = useState(true);
    const timelineRef = useRef(timeline);
    timelineRef.current = latest = timeline;
    playing = isPlaying;
    update = (patch) => setTimeline((tl) => ({ ...tl, ...patch }));
    useTimelinePlayback({
      isPlaying,
      timeline,
      timelineRef,
      audioClips: NO_CLIPS,
      audioSources: null,
      onFrame: (currentFrame) => setTimeline((tl) => ({ ...tl, currentFrame })),
      onEnd: () => setIsPlaying(false),
    });
    return null;
  }

  /** 20 frames at 10 fps: 100 ms per frame, 2 s in all */
  const play = (patch: Partial<AnimationTimeline> = {}) =>
    act(async () => {
      const initial = { ...createDefaultAnimationTimeline([]), fps: 10, totalFrames: 20, ...patch };
      root.render(<Harness initial={initial} />);
    });
  /** Time passes in steps, as it does while the app keeps up */
  const wait = async (ms: number, step = 10) => {
    for (let left = ms; left > 0; left -= step) {
      await act(async () => {
        clock.now += Math.min(step, left);
        await vi.advanceTimersByTimeAsync(Math.min(step, left));
      });
    }
  };

  beforeEach(() => {
    vi.useFakeTimers();
    globals.window = { event: undefined, HTMLIFrameElement: class {} };
    globals.IS_REACT_ACT_ENVIRONMENT = true;
    clock.now = 0;
    clock.starts.length = 0;
    root = createRoot(createContainer());
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    globals.window = previous.window;
    globals.IS_REACT_ACT_ENVIRONMENT = previous.act;
  });

  it('follows the clock and loops without restarting the sound', async () => {
    await play({ loop: true });
    await wait(730);
    expect(latest.currentFrame).toBe(7);
    await wait(1520);
    expect(latest.currentFrame).toBe(2);
    expect(clock.starts).toEqual([0]);
  });

  it('skips frames after a stall instead of playing slower', async () => {
    await play({ loop: true });
    await wait(1250, 1250);
    expect(latest.currentFrame).toBe(12);
  });

  it('stops on the last frame without a loop and starts over when played from there', async () => {
    await play({ loop: false, currentFrame: 19 });
    expect(latest.currentFrame).toBe(0);
    await wait(1950);
    expect([latest.currentFrame, playing]).toEqual([19, true]);
    await wait(100);
    expect([latest.currentFrame, playing]).toEqual([19, false]);
  });

  it('goes on from the frame the playhead was moved to', async () => {
    await play({ loop: true });
    await wait(300);
    await act(async () => update({ currentFrame: 12 }));
    await wait(110);
    expect(clock.starts).toEqual([0, 1.2]);
    await wait(200);
    expect(latest.currentFrame).toBeGreaterThanOrEqual(13);
    expect(latest.currentFrame).toBeLessThanOrEqual(15);
  });

  it('keeps its exact place when the frame count changes during playback', async () => {
    await play({ loop: true });
    await wait(350);
    await act(async () => update({ totalFrames: 40 }));
    expect(clock.starts[1]).toBeCloseTo(0.35, 5);
  });
});
