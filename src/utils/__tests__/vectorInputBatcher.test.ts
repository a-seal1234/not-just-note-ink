import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  begin: vi.fn().mockResolvedValue(undefined),
  push: vi.fn().mockResolvedValue(undefined),
  end: vi.fn().mockResolvedValue({ tempId: 'tmp-1', vecNum: 1, pending: false, bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, rev: 0 }),
  cancel: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../nativeEngineBridge', () => ({
  vectorStrokeBegin: mocks.begin,
  vectorStrokePushPoints: mocks.push,
  vectorStrokeEnd: mocks.end,
  vectorStrokeCancel: mocks.cancel,
}));

import {
  VectorInputBatcher,
  extractCoalescedSamples,
  pointerEventToRawSample,
} from '../vectorInputBatcher';
import type { ActiveVectorToolStyle } from '../nativeEngineBridge';

const rect = {
  left: 240,
  top: 64,
  right: 1240,
  bottom: 864,
  width: 1000,
  height: 800,
  x: 240,
  y: 64,
  toJSON: () => ({}),
} as DOMRectReadOnly;

const style: ActiveVectorToolStyle = {
  tool: 'brush',
  curveType: 'catmull-rom',
  color: '#112233',
  baseWidth: 6,
  opacity: 1,
  capStyle: 'round',
  joinStyle: 'round',
};

function fakePointerEvent(overrides: Partial<PointerEvent> & { coalesced?: PointerEvent[] } = {}): PointerEvent {
  const { coalesced, ...rest } = overrides;
  return {
    clientX: 340,
    clientY: 164,
    pressure: 0.75,
    buttons: 1,
    tiltX: 12,
    tiltY: -8,
    twist: 45,
    timeStamp: 123.5,
    ...(coalesced ? { getCoalescedEvents: () => coalesced } : {}),
    ...rest,
  } as PointerEvent;
}

describe('vectorInputBatcher', () => {
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  let rafQueue: Array<() => void> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    rafQueue = [];
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(16));
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn() as typeof cancelAnimationFrame;
  });

  afterEach(() => {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
  });

  it('converts client coordinates to canvas-local CSS pixels with stylus fields', () => {
    const sample = pointerEventToRawSample(fakePointerEvent(), rect);
    expect(sample).toEqual({
      screenX: 100, // 340 - 240
      screenY: 100, // 164 - 64
      pressure: 0.75,
      tiltX: 12,
      tiltY: -8,
      twist: 45,
      timestampMs: 123.5,
    });
  });

  it('extracts getCoalescedEvents when available and falls back otherwise', () => {
    const c1 = fakePointerEvent({ clientX: 250, clientY: 74, timeStamp: 1 });
    const c2 = fakePointerEvent({ clientX: 260, clientY: 84, timeStamp: 2 });
    const expanded = extractCoalescedSamples(fakePointerEvent({ coalesced: [c1, c2] }), rect);
    expect(expanded.map((s) => [s.screenX, s.screenY])).toEqual([
      [10, 10],
      [20, 20],
    ]);

    const single = extractCoalescedSamples(fakePointerEvent(), rect);
    expect(single).toHaveLength(1);
    expect(single[0].screenX).toBe(100);
  });

  it('batches multiple pushEvent calls into a single pushPoints per rAF', async () => {
    const batcher = new VectorInputBatcher();
    await batcher.begin('doc-1', 'vec-1', 'tmp-1', style, fakePointerEvent(), rect);
    expect(mocks.begin).toHaveBeenCalledTimes(1);

    batcher.pushEvent(fakePointerEvent({ clientX: 250, clientY: 74 }), rect);
    batcher.pushEvent(
      fakePointerEvent({
        coalesced: [
          fakePointerEvent({ clientX: 260, clientY: 84 }),
          fakePointerEvent({ clientX: 270, clientY: 94 }),
        ],
      }),
      rect
    );
    expect(mocks.push).not.toHaveBeenCalled();

    rafQueue.shift()?.();
    // The chained pushPoints runs in a microtask after the rAF flush.
    await Promise.resolve();
    expect(mocks.push).toHaveBeenCalledTimes(1);
    expect(mocks.push.mock.calls[0][0].samples).toHaveLength(3);

    await batcher.end(true);
    expect(mocks.end).toHaveBeenCalledWith({
      docId: 'doc-1',
      layerId: 'vec-1',
      tempId: 'tmp-1',
      deferToHost: true,
    });
  });

  it('flushes remaining queued samples on end and discards on cancel', async () => {
    const batcher = new VectorInputBatcher();
    await batcher.begin('doc-1', 'vec-1', 'tmp-2', style, fakePointerEvent(), rect);
    batcher.pushEvent(fakePointerEvent({ clientX: 280, clientY: 104 }), rect);
    await batcher.end(false);
    expect(mocks.push).toHaveBeenCalledTimes(1);
    expect(mocks.end).toHaveBeenCalledWith({
      docId: 'doc-1',
      layerId: 'vec-1',
      tempId: 'tmp-2',
      deferToHost: false,
    });

    mocks.push.mockClear();
    await batcher.begin('doc-1', 'vec-1', 'tmp-3', style, fakePointerEvent(), rect);
    batcher.pushEvent(fakePointerEvent({ clientX: 290, clientY: 114 }), rect);
    batcher.cancel();
    // The chained cancel runs in a microtask after any in-flight pushes.
    await Promise.resolve();
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.cancel).toHaveBeenCalledWith({
      docId: 'doc-1',
      layerId: 'vec-1',
      tempId: 'tmp-3',
    });
  });

  it('orders begin → pushPoints → end even when begin resolves late (FIFO)', async () => {
    let resolveBegin!: () => void;
    const beginGate = new Promise<void>((res) => {
      resolveBegin = res;
    });
    mocks.begin.mockImplementationOnce(() => beginGate);

    const batcher = new VectorInputBatcher();
    const beginPromise = batcher.begin('doc-1', 'vec-1', 'tmp-4', style, fakePointerEvent(), rect);
    batcher.pushEvent(fakePointerEvent({ clientX: 250, clientY: 74 }), rect);
    rafQueue.shift()?.();
    const endPromise = batcher.end(false);

    resolveBegin();
    await beginPromise;
    await endPromise;

    expect(mocks.begin).toHaveBeenCalledTimes(1);
    expect(mocks.push).toHaveBeenCalledTimes(1);
    expect(mocks.end).toHaveBeenCalledTimes(1);
    // Rust must see begin → pushPoints → end in strict call order.
    const order = [
      mocks.begin.mock.invocationCallOrder[0],
      mocks.push.mock.invocationCallOrder[0],
      mocks.end.mock.invocationCallOrder[0],
    ];
    expect(order[0]).toBeLessThan(order[1]);
    expect(order[1]).toBeLessThan(order[2]);
  });

  it('gaps mouse pointer at fixed 0.8 pressure', () => {
    const sample = pointerEventToRawSample(
      fakePointerEvent({ pointerType: 'mouse', pressure: 0 }),
      rect
    );
    expect(sample.pressure).toBe(0.8);
  });
});
