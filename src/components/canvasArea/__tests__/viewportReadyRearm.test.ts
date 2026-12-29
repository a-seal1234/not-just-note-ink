/**
 * Regression — "blank document renders completely white" (stuck camera).
 *
 * Root-cause chain (Wave 0 audit):
 *  1. The default camera is zoom 1.0 / pan {0,0} (useCanvasNavigation) — at
 *     100% an A4 page covers the viewport, so the visible region is blank.
 *  2. The adaptive-fit consumer (DocumentLifecycleManager.handleViewportReady)
 *     early-returns while the viewport is 0×0 and stays armed.
 *  3. The viewport-ready notification used to fire only ONCE per mount
 *     (immediate + 1 rAF). During a home→workspace transition the viewport
 *     element mounts at 0×0, so both fires were dropped and the fit never
 *     re-ran → the document stayed on the default camera ("all white").
 *
 * The fix (scheduleViewportReadyNotifications) re-arms the notification until
 * the viewport reports a real size: ResizeObserver + bounded rAF backstop.
 * These tests pin that contract.
 *
 * jsdom is NOT installed in this repo (vitest runs in the node environment);
 * the DOM surfaces used here (requestAnimationFrame, ResizeObserver,
 * clientWidth/clientHeight) are simulated with fakes — no jsdom needed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { scheduleViewportReadyNotifications } from '../useCompositorViewport';

// --- fake DOM surfaces -----------------------------------------------------

type RafCb = (time: number) => void;
let rafQueue: RafCb[] = [];
let rafId = 0;
const originalRaf = globalThis.requestAnimationFrame;
const originalCaf = globalThis.cancelAnimationFrame;
const originalRO = globalThis.ResizeObserver;

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  callback: (entries: unknown[], observer: unknown) => void;
  observed: unknown[] = [];
  disconnected = false;
  constructor(callback: (entries: unknown[], observer: unknown) => void) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }
  observe(el: unknown): void {
    this.observed.push(el);
  }
  unobserve(_el: unknown): void {}
  disconnect(): void {
    this.disconnected = true;
  }
  /** Simulate the browser firing an observation (e.g. after a resize). */
  trigger(): void {
    this.callback([], this);
  }
}

/** Drain the fake rAF queue for up to `maxRounds` rounds. */
function flushRaf(maxRounds = 50): void {
  for (let i = 0; i < maxRounds; i++) {
    if (rafQueue.length === 0) return;
    const cbs = rafQueue;
    rafQueue = [];
    for (const cb of cbs) cb(performance.now());
  }
}

interface FakeViewport {
  clientWidth: number;
  clientHeight: number;
}

function makeViewport(w: number, h: number): FakeViewport {
  return { clientWidth: w, clientHeight: h };
}

beforeEach(() => {
  rafQueue = [];
  rafId = 0;
  FakeResizeObserver.instances = [];
  globalThis.requestAnimationFrame = ((cb: RafCb) => {
    rafQueue.push(cb);
    return ++rafId;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
});

afterEach(() => {
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCaf;
  globalThis.ResizeObserver = originalRO;
});

describe('scheduleViewportReadyNotifications — re-arm contract', () => {
  it('RED-TEST repro: a 0×0 viewport at mount re-fires when the viewport gains a real size', () => {
    const vp = makeViewport(0, 0);
    const viewportRef = { current: vp as unknown as HTMLDivElement };
    const onViewportReady = vi.fn();

    const cleanup = scheduleViewportReadyNotifications(viewportRef, onViewportReady);

    // Legacy fires: immediate + one next-frame fire, both at 0×0. The
    // consumer (handleViewportReady) early-returns on these — without
    // re-arming, the adaptive fit would NEVER run ("all white").
    flushRaf(2);
    expect(onViewportReady.mock.calls.length).toBeGreaterThanOrEqual(2);

    // The fix: a ResizeObserver is armed while the viewport is still 0×0.
    expect(FakeResizeObserver.instances.length).toBe(1);
    expect(FakeResizeObserver.instances[0].observed).toContain(vp);

    // Viewport gains a real size (layout settles after the view switch).
    vp.clientWidth = 1280;
    vp.clientHeight = 720;
    FakeResizeObserver.instances[0].trigger();

    // The notification re-fired with the real-size viewport → the consumer
    // can now run the adaptive fit.
    const lastCall = onViewportReady.mock.calls[onViewportReady.mock.calls.length - 1][0];
    expect(lastCall).toBe(vp);
    expect((lastCall as HTMLDivElement).clientWidth).toBe(1280);

    // Success → observer disconnected and no further notifications.
    expect(FakeResizeObserver.instances[0].disconnected).toBe(true);
    const countAfterSuccess = onViewportReady.mock.calls.length;
    flushRaf(100);
    expect(onViewportReady.mock.calls.length).toBe(countAfterSuccess);
    cleanup();
  });

  it('already-sized viewport: fires immediately + next frame, no re-arm loop', () => {
    const vp = makeViewport(800, 600);
    const viewportRef = { current: vp as unknown as HTMLDivElement };
    const onViewportReady = vi.fn();

    const cleanup = scheduleViewportReadyNotifications(viewportRef, onViewportReady);
    flushRaf(10);

    expect(onViewportReady.mock.calls.length).toBe(2);
    expect(FakeResizeObserver.instances.length).toBe(0); // no re-arm needed
    cleanup();
  });

  it('bounded backstop: a permanently-0×0 viewport stops retrying (no infinite loop)', () => {
    const vp = makeViewport(0, 0);
    const viewportRef = { current: vp as unknown as HTMLDivElement };
    const onViewportReady = vi.fn();

    const cleanup = scheduleViewportReadyNotifications(viewportRef, onViewportReady, 5);
    flushRaf(100);

    // immediate + rAF-notify + 5 bounded ticks, then it stops.
    expect(onViewportReady.mock.calls.length).toBe(7);
    const count = onViewportReady.mock.calls.length;
    flushRaf(100);
    expect(onViewportReady.mock.calls.length).toBe(count); // stable — no spin
    cleanup();
  });

  it('cleanup disposes pending retries and disconnects the observer', () => {
    const vp = makeViewport(0, 0);
    const viewportRef = { current: vp as unknown as HTMLDivElement };
    const onViewportReady = vi.fn();

    const cleanup = scheduleViewportReadyNotifications(viewportRef, onViewportReady);
    flushRaf(2); // re-arm started (RO created + tick scheduled)
    cleanup();

    const count = onViewportReady.mock.calls.length;
    flushRaf(100);
    expect(onViewportReady.mock.calls.length).toBe(count);
    expect(FakeResizeObserver.instances[0]?.disconnected).toBe(true);
  });

  it('a not-yet-attached ref (null at schedule time) does not crash and stays quiet', () => {
    const viewportRef = { current: null as HTMLDivElement | null };
    const onViewportReady = vi.fn();

    const cleanup = scheduleViewportReadyNotifications(viewportRef, onViewportReady);
    flushRaf(10);
    expect(onViewportReady).not.toHaveBeenCalled();

    // Ref attaches later with a real size → the rAF backstop picks it up.
    viewportRef.current = makeViewport(640, 480) as unknown as HTMLDivElement;
    flushRaf(10);
    expect(onViewportReady).toHaveBeenCalled();
    cleanup();
  });
});