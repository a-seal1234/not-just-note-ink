/**
 * Phase 2 collaboration: live remote strokes.
 *  - author: `useBrushStrokeSession` turns the engine's live-stroke events into
 *    STROKE_START / STROKE_CHUNK / cancel-FINISH, and the commit does not re-announce;
 *  - receiver: `RemoteDraftController` (brush params, tip, order, timeouts, cleanup) and the
 *    `NativeTileApplyPipeline` handoff that drops a draft in the same native call as its tiles.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrushSettings, LayerItem, Point, ToolType } from '../../types/editor';
import type { StrokeStartMessage } from '../../types/multiplayer';

// Run the hook as a plain function: refs are plain objects, effects run immediately.
const effectCleanups = vi.hoisted(() => [] as Array<() => void>);
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef: <T>(v: T) => ({ current: v }),
    useCallback: <T>(fn: T) => fn,
    useEffect: (fn: () => void | (() => void)) => {
      const c = fn();
      if (typeof c === 'function') effectCleanups.push(c);
    },
  };
});

const mockMp = vi.hoisted(() => ({
  connected: true,
  streamNativeLayerTiles: vi.fn(),
  streamNativeDirtyRectTiles: vi.fn(),
  sendNativeLayerMask: vi.fn(),
  markStrokeTileCommit: vi.fn(),
  sendCursorHide: vi.fn(),
}));

vi.mock('../../services/multiplayerService', () => ({
  multiplayerService: {
    isConnected: () => mockMp.connected,
    streamNativeLayerTiles: (...a: unknown[]) => mockMp.streamNativeLayerTiles(...a),
    streamNativeDirtyRectTiles: (...a: unknown[]) => mockMp.streamNativeDirtyRectTiles(...a),
    sendNativeLayerMask: (...a: unknown[]) => mockMp.sendNativeLayerMask(...a),
    markStrokeTileCommit: (...a: unknown[]) => mockMp.markStrokeTileCommit(...a),
    sendCursorHide: (...a: unknown[]) => mockMp.sendCursorHide(...a),
  },
}));

const listeners = vi.hoisted(() => ({
  committed: new Set<(ev: any) => void>(),
  liveStart: new Set<(ev: any) => void>(),
  liveChunk: new Set<(ev: any) => void>(),
  liveCancel: new Set<(ev: any) => void>(),
}));

vi.mock('../nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../nativeEngineBridge')>();
  const sub = (set: Set<(ev: any) => void>) => (cb: (ev: any) => void) => {
    set.add(cb);
    return () => set.delete(cb);
  };
  return {
    ...actual,
    subscribeNativeStrokeCommitted: sub(listeners.committed),
    subscribeNativeCollabLiveStrokeStart: sub(listeners.liveStart),
    subscribeNativeCollabLiveStrokeChunk: sub(listeners.liveChunk),
    subscribeNativeCollabLiveStrokeCancel: sub(listeners.liveCancel),
  };
});

import { useBrushStrokeSession } from '../../hooks/drawing/useBrushStrokeSession';
import {
  NativeTileApplyPipeline,
  REMOTE_DRAFT_FINISHED_TIMEOUT_MS,
  REMOTE_DRAFT_IDLE_TIMEOUT_MS,
  RemoteDraftController,
  RemoteDraftNative,
  draftParamsFromBrush,
} from '../collabRemoteDrafts';

const emit = (set: Set<(ev: any) => void>, ev: unknown) => {
  for (const cb of [...set]) cb(ev);
};

const nPt = (x: number, y: number, extra: Record<string, unknown> = {}) => ({
  x,
  y,
  pressure: 0.8,
  width: 12,
  tiltX: 0,
  tiltY: 0,
  twist: 0,
  timestampMs: 1,
  ...extra,
});

const BRUSH: BrushSettings = {
  size: 20,
  minSizeFactor: 0.2,
  color: '#112233',
  opacity: 0.8,
  flow: 0.6,
  spacing: 0.12,
  usePressure: true,
  smoothing: true,
  stabilization: 0,
  hardness: 0.7,
} as BrushSettings;

function makeSession(opts: { tool?: ToolType; layers?: LayerItem[] } = {}) {
  const onStart = vi.fn();
  const onChunk = vi.fn();
  const onFinish = vi.fn();
  const ref = <T>(v: T) => ({ current: v });
  const params: any = {
    disabled: false,
    activeSessionId: 'doc-1',
    viewportRef: ref({
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200 }),
    }),
    interactionRef: ref({ setPointerCapture: vi.fn(), hasPointerCapture: () => false }),
    isDrawingRef: ref(false),
    lastStrokeEndRef: ref(null),
    panRef: ref({ x: 100, y: 100 }),
    zoomRef: ref(1),
    rotationRef: ref(0),
    flipXRef: ref(false),
    flipYRef: ref(false),
    toolOverrideRef: ref(opts.tool ?? 'brush'),
    brushSettingsOverrideRef: ref(BRUSH),
    colorModeRef: ref('color'),
    activeLayerIdRef: ref('layer-v'),
    activeLayerLockedRef: ref(false),
    activeLayerVisibleRef: ref(true),
    dimensionsRef: ref({ width: 200, height: 200 }),
    selectionRef: ref(null),
    isMaskModeRef: ref(false),
    layersRef: ref(opts.layers ?? []),
    rulerRef: ref(null),
    onActiveConstraintAxisChangeRef: ref(undefined),
    onUpdateLayerThumbnail: vi.fn(),
    onUpdateMaskThumbnailRef: ref(undefined),
    onCollabStrokeStartRef: ref(onStart),
    onCollabStrokeChunkRef: ref(onChunk),
    onCollabStrokeFinishRef: ref(onFinish),
    onCollabCursorMoveRef: ref(undefined),
    pushHistoryStep: vi.fn(),
    flushPendingHistoryTasks: vi.fn(),
    enqueueHistoryTask: vi.fn(),
  };
  const api = useBrushStrokeSession(params);
  return { api, onStart, onChunk, onFinish, params };
}

const committedEv = (strokeId: string, extra: Record<string, unknown> = {}) => ({
  docId: 'doc-1',
  layerId: 'layer-1',
  entryId: 'e1',
  strokeId,
  dirtyRect: { x: 0, y: 0, width: 64, height: 64 },
  history: {},
  points: [nPt(10, 10), nPt(90, 10)],
  touchedCoords: [{ tx: 0, ty: 0 }],
  collabCaptureId: 7,
  ...extra,
});

describe('author: live native strokes', () => {
  beforeEach(() => {
    (globalThis as any).window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    };
    mockMp.connected = true;
    vi.clearAllMocks();
  });
  afterEach(() => {
    while (effectCleanups.length) effectCleanups.pop()!();
    delete (globalThis as any).window;
  });

  it('streams START (with symmetry) and CHUNKs, and the commit does not announce again', () => {
    const { onStart, onChunk, onFinish } = makeSession();
    const symmetry = { enabled: true, visible: true, mode: 'vertical', centerX: 100, centerY: 50, angleDeg: 0, radialCount: 2 };
    emit(listeners.liveStart, {
      docId: 'doc-1',
      layerId: 'layer-1',
      strokeId: 'stroke-42',
      firstPoint: nPt(10, 10, { isCorner: true }),
      symmetryRuler: symmetry,
    });
    expect(onStart).toHaveBeenCalledTimes(1);
    const [sid, lid, bs, tool, first, extras] = onStart.mock.calls[0];
    expect([sid, lid, tool]).toEqual(['stroke-42', 'layer-1', 'brush']);
    expect(bs).toBe(BRUSH);
    expect(first).toMatchObject({ x: 10, y: 10, pressure: 0.8, width: 12, isCorner: true });
    expect(extras).toEqual({ symmetryRuler: symmetry });

    emit(listeners.liveChunk, { docId: 'doc-1', layerId: 'layer-1', strokeId: 'stroke-42', points: [nPt(20, 10), nPt(30, 10)] });
    emit(listeners.liveChunk, { docId: 'doc-1', layerId: 'layer-1', strokeId: 'stroke-unknown', points: [nPt(1, 1)] });
    expect(onChunk).toHaveBeenCalledTimes(1);
    expect(onChunk.mock.calls[0][0]).toBe('stroke-42');
    expect(onChunk.mock.calls[0][1].map((p: Point) => p.x)).toEqual([20, 30]);

    emit(listeners.committed, committedEv('stroke-42'));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(mockMp.streamNativeLayerTiles).toHaveBeenCalledTimes(1);
    const [layerId, opts] = mockMp.streamNativeLayerTiles.mock.calls[0];
    expect(layerId).toBe('layer-1');
    expect(opts).toMatchObject({ coords: [{ tx: 0, ty: 0 }], strokeId: 'stroke-42', captureId: 7 });
    // STROKE_FINISH only once the tiles are queued (it follows them on the wire).
    expect(onFinish).not.toHaveBeenCalled();
    opts.onQueued();
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(onFinish.mock.calls[0].slice(0, 2)).toEqual(['stroke-42', 'layer-1']);
    expect(onFinish.mock.calls[0][2]).toMatchObject({ x: 90, y: 10 });
    expect(onFinish.mock.calls[0][5]).toBeUndefined();
  });

  it('a cancelled live stroke tells peers to drop the draft (no tiles)', () => {
    const { onStart, onFinish } = makeSession();
    emit(listeners.liveStart, { docId: 'doc-1', layerId: 'layer-1', strokeId: 'stroke-7', firstPoint: nPt(5, 5) });
    emit(listeners.liveChunk, { docId: 'doc-1', layerId: 'layer-1', strokeId: 'stroke-7', points: [nPt(25, 5)] });
    emit(listeners.liveCancel, { docId: 'doc-1', layerId: 'layer-1', strokeId: 'stroke-7' });
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onFinish).toHaveBeenCalledTimes(1);
    const call = onFinish.mock.calls[0];
    expect(call[0]).toBe('stroke-7');
    expect(call[2]).toMatchObject({ x: 25, y: 5 });
    expect(call[5]).toEqual({ expectedTileCount: 0, cancelled: true });
    emit(listeners.liveCancel, { docId: 'doc-1', layerId: 'layer-1', strokeId: 'stroke-7' });
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it('strokes not announced live are announced at commit without a draft; offline sends nothing', () => {
    const { onStart } = makeSession();
    emit(listeners.committed, committedEv('stroke-9', { isMask: true }));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][5]).toEqual({ noDraft: true });
    expect(mockMp.sendNativeLayerMask).toHaveBeenCalledTimes(1);

    mockMp.connected = false;
    emit(listeners.liveStart, { docId: 'doc-1', layerId: 'layer-1', strokeId: 'stroke-10', firstPoint: nPt(1, 1) });
    emit(listeners.liveStart, { docId: 'doc-other', layerId: 'layer-1', strokeId: 'stroke-11', firstPoint: nPt(1, 1) });
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('starts no stroke on a vector layer that has only pixels, which a stroke would replace', () => {
    const layers = [{ id: 'layer-v', type: 'vector' } as unknown as LayerItem];
    const { api, onStart } = makeSession({ layers });
    const preventDefault = vi.fn();
    api.handlePointerDown({ button: 0, pointerId: 3, clientX: 10, clientY: 50, preventDefault } as any);
    expect(onStart).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('vector layers: START on pointer-down, ~30 ms CHUNKs, cancel on abort', () => {
    const layers = [{ id: 'layer-v', type: 'vector', vectorStrokes: [] } as unknown as LayerItem];
    const { api, onStart, onChunk, onFinish } = makeSession({ layers });
    let now = 1000;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const ev = (x: number, extra: Record<string, unknown> = {}) =>
      ({
        button: 0,
        pointerId: 3,
        pointerType: 'pen',
        pressure: 0.5,
        clientX: x,
        clientY: 50,
        tiltX: 0,
        tiltY: 0,
        twist: 0,
        timeStamp: now,
        preventDefault: () => {},
        ...extra,
      }) as any;
    api.handlePointerDown(ev(10));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][1]).toBe('layer-v');
    const vecId = onStart.mock.calls[0][0];

    now += 10;
    api.handlePointerMove(ev(20));
    expect(onChunk).not.toHaveBeenCalled();
    now += 25;
    api.handlePointerMove(ev(30));
    expect(onChunk).toHaveBeenCalledTimes(1);
    expect(onChunk.mock.calls[0][0]).toBe(vecId);
    expect(onChunk.mock.calls[0][1]).toHaveLength(2);

    api.abortActiveStroke();
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(onFinish.mock.calls[0][0]).toBe(vecId);
    expect(onFinish.mock.calls[0][5]).toEqual({ expectedTileCount: 0, cancelled: true });
    spy.mockRestore();
  });
});

// ---------------------------------------------------------------------------------------------
// Receiver
// ---------------------------------------------------------------------------------------------

function makeNative(tip: (h: string) => Promise<string | null> = async () => null) {
  const log: string[] = [];
  const native: RemoteDraftNative & { calls: Record<string, unknown[][]> } = {
    calls: {},
    start: vi.fn((p) => {
      log.push(`start:${p.strokeId}`);
    }),
    chunk: vi.fn((_peer, stroke, pts) => {
      log.push(`chunk:${stroke}:${pts.length}`);
    }),
    finish: vi.fn((_p, s) => {
      log.push(`finish:${s}`);
    }),
    disposeStroke: vi.fn((_p, s) => {
      log.push(`dispose:${s}`);
    }),
    disposePeer: vi.fn((p) => {
      log.push(`peer:${p}`);
    }),
    disposeLayer: vi.fn((l) => {
      log.push(`layer:${l}`);
    }),
    clearAll: vi.fn(() => {
      log.push('clear');
    }),
    resolveTip: vi.fn(tip),
  };
  return { native, log };
}

const startMsg = (strokeId: string, extra: Partial<StrokeStartMessage> = {}): StrokeStartMessage =>
  ({
    type: 'STROKE_START',
    strokeId,
    peerId: 'alice',
    peerName: 'Alice',
    peerColor: '#f00',
    layerId: 'layer-2',
    brushSettings: BRUSH,
    tool: 'brush',
    startPoint: { x: 5, y: 6, pressure: 0.5, width: 9, tiltX: 0, tiltY: 0, twist: 0, timestamp: 0 },
    ...extra,
  }) as StrokeStartMessage;

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('receiver: remote drafts', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('maps the author brush (eraser, ellipse, pressure opacity, tip, symmetry)', () => {
    const symmetry = { enabled: true, visible: true, mode: 'radial' as const, centerX: 10, centerY: 10, angleDeg: 0, radialCount: 6 };
    const p = draftParamsFromBrush(
      'alice',
      's1',
      'layer-2',
      { ...BRUSH, thickness: 4, customTipAngle: 15, isTransparentInk: true, opacitySensor: { usePressure: true } },
      'brush',
      'tip:abcd',
      symmetry
    );
    expect(p).toMatchObject({
      color: '#112233',
      size: 20,
      opacity: 0.8,
      flow: 0.6,
      hardness: 0.7,
      spacing: 0.12,
      isEraser: true,
      usePressureSize: true,
      usePressureOpacity: true,
      minSizeFactor: 0.2,
      tipHash: 'tip:abcd',
      symmetry,
    });
    expect(p.roundness).toBeCloseTo(0.25);
    expect(p.angleDeg).toBe(105);
    expect(draftParamsFromBrush('a', 's', 'l', BRUSH, 'eraser', null, null).isEraser).toBe(true);
    expect(draftParamsFromBrush('a', 's', 'l', { size: NaN } as any, 'brush', null, null).size).toBe(10);
  });

  it('START stamps the first point at once; CHUNKs keep their order behind a slow tip', async () => {
    let resolveTip!: (k: string | null) => void;
    const { native, log } = makeNative(
      () => new Promise<string | null>((r) => (resolveTip = r))
    );
    const c = new RemoteDraftController(native);
    c.start(startMsg('s1', { brushAssetRefs: { tipHash: 'a'.repeat(32) } }));
    c.chunk({ type: 'STROKE_CHUNK', strokeId: 's1', peerId: 'alice', points: [{ x: 7, y: 7, pressure: 1, width: 3 } as Point] });
    c.chunk({ type: 'STROKE_CHUNK', strokeId: 'nope', peerId: 'alice', points: [{ x: 7, y: 7, pressure: 1, width: 3 } as Point] });
    await flush();
    expect(log).toEqual([]);
    resolveTip('tip:1234');
    await flush();
    expect(log).toEqual(['start:s1', 'chunk:s1:1', 'chunk:s1:1']);
    expect((native.start as any).mock.calls[0][0].tipHash).toBe('tip:1234');
    expect((native.chunk as any).mock.calls[0][2][0]).toMatchObject({ x: 5, y: 6, pressure: 0.5, width: 9 });

    // The tip is cached for the next stroke.
    c.start(startMsg('s2', { brushAssetRefs: { tipHash: 'a'.repeat(32) } }));
    await flush();
    expect(native.resolveTip).toHaveBeenCalledTimes(1);
    expect(log.slice(-2)).toEqual(['start:s2', 'chunk:s2:1']);
  });

  it('noDraft starts draw nothing', async () => {
    const { native, log } = makeNative();
    const c = new RemoteDraftController(native);
    c.start(startMsg('s1', { noDraft: true }));
    await flush();
    expect(log).toEqual([]);
    expect(c.finish('alice', 's1')).toBe(false);
  });

  it('a handoff queued before the start ran skips the start entirely', async () => {
    let resolveTip!: (k: string | null) => void;
    const { native, log } = makeNative(() => new Promise((r) => (resolveTip = r)));
    const c = new RemoteDraftController(native);
    c.start(startMsg('s1', { brushAssetRefs: { tipHash: 'b'.repeat(32) } }));
    expect(c.finish('alice', 's1')).toBe(true);
    c.forget('alice', 's1');
    expect(c.size).toBe(0);
    resolveTip('tip:x');
    await flush();
    expect(log).toEqual(['finish:s1']);
  });

  it('drops drafts 10 s after FINISH and 30 s after the last activity', async () => {
    vi.useFakeTimers();
    const { native, log } = makeNative();
    const c = new RemoteDraftController(native);
    c.start(startMsg('s1'));
    c.start(startMsg('s2'));
    await vi.advanceTimersByTimeAsync(300);
    c.finish('alice', 's1');
    await vi.advanceTimersByTimeAsync(REMOTE_DRAFT_FINISHED_TIMEOUT_MS + 10);
    expect(log).toContain('dispose:s1');
    expect(log).not.toContain('dispose:s2');
    c.chunk({ type: 'STROKE_CHUNK', strokeId: 's2', peerId: 'alice', points: [{ x: 1, y: 1, pressure: 1, width: 1 } as Point] });
    await vi.advanceTimersByTimeAsync(REMOTE_DRAFT_IDLE_TIMEOUT_MS - 1000);
    expect(log).not.toContain('dispose:s2');
    await vi.advanceTimersByTimeAsync(2000);
    expect(log).toContain('dispose:s2');
    expect(c.size).toBe(0);
  });

  it('cleans up per layer, per peer and on document sync / disconnect', async () => {
    const { native, log } = makeNative();
    const c = new RemoteDraftController(native);
    c.start(startMsg('a1'));
    c.start(startMsg('a2', { layerId: 'layer-3' }));
    c.start(startMsg('b1', { peerId: 'bob' }));
    c.disposeLayer('layer-3');
    await flush();
    expect(c.has('alice', 'a2')).toBe(false);
    expect(c.has('alice', 'a1')).toBe(true);
    expect(log).toContain('layer:layer-3');
    c.disposePeer('bob');
    await flush();
    expect(c.has('bob', 'b1')).toBe(false);
    expect(log).toContain('peer:bob');
    c.clearAll();
    await flush();
    expect(c.size).toBe(0);
    expect(log[log.length - 1]).toBe('clear');
  });
});

describe('receiver: atomic tile handoff', () => {
  const pkt = (n: number) => new Uint8Array([n]);

  it('the draft goes in the same native call as the stroke tiles queued before it', async () => {
    const calls: Array<{ tiles: number[]; dispose: Array<[string, string]> }> = [];
    const pipe = new NativeTileApplyPipeline(async (batch, dispose) => {
      calls.push({ tiles: batch.map((b) => b.packet[0]), dispose });
    });
    pipe.enqueueTile('layer-1', pkt(1));
    pipe.enqueueTile('layer-1', pkt(2));
    pipe.enqueueHandoff('alice', 'stroke-1');
    pipe.pump();
    await flush();
    expect(calls).toEqual([{ tiles: [1, 2], dispose: [['alice', 'stroke-1']] }]);
  });

  it('never drops a draft before tiles that are still in flight', async () => {
    const calls: Array<{ tiles: number[]; dispose: Array<[string, string]> }> = [];
    let release!: () => void;
    const pipe = new NativeTileApplyPipeline((batch, dispose) => {
      calls.push({ tiles: batch.map((b) => b.packet[0]), dispose });
      return calls.length === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve();
    });
    pipe.enqueueTile('layer-1', pkt(1));
    pipe.pump();
    expect(pipe.isInFlight).toBe(true);
    // FINISH of the stroke arrives while its tiles are being applied.
    pipe.enqueueHandoff('alice', 'stroke-1');
    pipe.pump();
    expect(calls).toHaveLength(1);
    release();
    await flush();
    expect(calls).toEqual([
      { tiles: [1], dispose: [] },
      { tiles: [], dispose: [['alice', 'stroke-1']] },
    ]);
  });

  it('a cancelled stroke (no tiles) is handed off on its own; a failed batch does not stall', async () => {
    const calls: Array<{ tiles: number; dispose: number }> = [];
    const errors: unknown[] = [];
    const pipe = new NativeTileApplyPipeline(
      async (batch, dispose) => {
        calls.push({ tiles: batch.length, dispose: dispose.length });
        if (calls.length === 1) throw new Error('boom');
      },
      (e) => errors.push(e)
    );
    pipe.enqueueTile('layer-1', pkt(1));
    pipe.pump();
    pipe.enqueueHandoff('bob', 'stroke-2');
    pipe.pump();
    await flush();
    expect(errors).toHaveLength(1);
    expect(calls).toEqual([
      { tiles: 1, dispose: 0 },
      { tiles: 0, dispose: 1 },
    ]);
    // Resync drops queued tiles but keeps handoffs.
    pipe.enqueueTile('layer-1', pkt(3));
    pipe.enqueueHandoff('bob', 'stroke-3');
    pipe.clearTiles();
    expect(pipe.pendingTileCount).toBe(0);
    expect(pipe.pendingHandoffCount).toBe(1);
  });
});
