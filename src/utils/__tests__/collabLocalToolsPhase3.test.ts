import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../types/editor';
import type { WireLayerItem } from '../../types/multiplayer';

/** One shared, ordered log of everything that would reach the wire. */
const wire = vi.hoisted(() => ({ log: [] as string[] }));

const mockMp = vi.hoisted(() => ({
  connected: true,
  role: 'editor' as string,
}));

vi.mock('../../services/multiplayerService', () => ({
  multiplayerService: {
    isConnected: () => mockMp.connected,
    getLocalRole: () => mockMp.role,
    streamNativeLayerTiles: (layerId: string, opts?: { coords?: unknown[] }) =>
      wire.log.push(`tiles:${layerId}:${opts?.coords ? opts.coords.length : 'all'}`),
    sendNativeLayerMask: (layerId: string) => wire.log.push(`mask:${layerId}`),
  },
}));

import { routeCollabLocalPixels } from '../collabLocalPixelsRouter';
import type { CollabLocalPixelsRouteContext } from '../collabLocalPixelsRouter';
import type { NativeCollabLocalPixelsEvent } from '../nativeEngineBridge';
import { registerLayerTreeFlusher } from '../collabLayerTreeFlush';
import { runLayerTreeDiffStep, type LayerTreeDiffSender } from '../collabLayerTreeDiff';
import { serializeLayerForWire } from '../collabSyncUtils';
import { syncNativeHistoryResultToPeers } from '../../hooks/drawing/useDrawingHistory';
import type { NativeHistoryMutationResult } from '../nativeEngineBridge';
import {
  checkCollabEdit,
  createCollabSessionEditChecker,
  guardCollabEdit,
  registerCollabEditGuard,
} from '../collabEditGuard';

function layer(partial: Partial<LayerItem> & { id: string }): LayerItem {
  return {
    name: partial.id,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
    ...partial,
  } as LayerItem;
}

function ev(partial: Partial<NativeCollabLocalPixelsEvent>): NativeCollabLocalPixelsEvent {
  return { docId: 'doc-1', changedTiles: {}, changedMaskLayerIds: [], ...partial };
}

/** A fake sender that logs every call in wire order. */
function fakeSender(): LayerTreeDiffSender {
  const log = (s: string) => () => {
    wire.log.push(s);
  };
  return {
    sendLayerRename: (id: string) => log(`rename:${id}`)(),
    sendLayerVisibility: (id: string) => log(`visibility:${id}`)(),
    sendLayerOpacity: (id: string) => log(`opacity:${id}`)(),
    sendLayerUpdate: (id: string) => log(`update:${id}`)(),
    sendLayerAdd: (item: { id: string }) => log(`add:${item.id}`)(),
    sendLayerTreeSync: (items: unknown[], opts?: { removedLayerIds?: string[] }) =>
      log(`tree:${items.length}:removed=${(opts?.removedLayerIds ?? []).join(',')}`)(),
    sendNativeLayerMask: (id: string) => log(`mask:${id}`)(),
    streamNativeLayerTiles: (id: string, opts?: { coords?: unknown[] }) =>
      log(`tiles:${id}:${opts?.coords ? opts.coords.length : 'all'}`)(),
  } as unknown as LayerTreeDiffSender;
}

/** A collab session's tree-diff state, primed with `baseline` (what peers already have). */
function treeSession(baseline: LayerItem[]) {
  const sourceRef = { current: baseline };
  const wireRef = { current: baseline.map(serializeLayerForWire) as WireLayerItem[] };
  const sender = fakeSender();
  const ctx = {
    isLive: () => true,
    canMutate: () => true,
    sourceRef,
    wireRef,
  };
  const run = (next: LayerItem[], options?: { skipTileStreamLayerIds?: Iterable<string> }) =>
    runLayerTreeDiffStep(next, ctx, sender, options);
  return { run, sourceRef, wireRef };
}

beforeEach(() => {
  wire.log.length = 0;
  mockMp.connected = true;
  mockMp.role = 'editor';
});

afterEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// EVENT_COLLAB_LOCAL_PIXELS routing
// ---------------------------------------------------------------------------

describe('native-engine://collab-local-pixels routing', () => {
  function ctx(
    layers: LayerItem[],
    over: Partial<CollabLocalPixelsRouteContext> = {}
  ): CollabLocalPixelsRouteContext & {
    streamTiles: ReturnType<typeof vi.fn>;
    sendMask: ReturnType<typeof vi.fn>;
    flushLayerTree: ReturnType<typeof vi.fn>;
  } {
    const known = new Set(layers.map((l) => l.id));
    return {
      isConnected: () => true,
      role: 'editor',
      activeDocumentId: 'doc-1',
      getLayers: () => layers,
      getKnownLayerIds: () => known,
      flushLayerTree: vi.fn(),
      streamTiles: vi.fn(),
      sendMask: vi.fn(),
      ...over,
    } as never;
  }

  it('streams exactly the reported coords with the capture id and doc id, plus changed masks', () => {
    const layers = [layer({ id: 'A' }), layer({ id: 'B', hasMask: true })];
    const c = ctx(layers);
    const coords = [
      { tx: 0, ty: 0 },
      { tx: 3, ty: 1 },
    ];
    const res = routeCollabLocalPixels(
      ev({ changedTiles: { A: coords }, changedMaskLayerIds: ['B'], collabCaptureId: 42 }),
      c
    );
    expect(c.streamTiles).toHaveBeenCalledTimes(1);
    expect(c.streamTiles).toHaveBeenCalledWith('A', { coords, docId: 'doc-1', captureId: 42 });
    expect(c.sendMask).toHaveBeenCalledTimes(1);
    expect(c.sendMask).toHaveBeenCalledWith('B', 'doc-1');
    expect(c.flushLayerTree).not.toHaveBeenCalled();
    expect(res).toEqual({ streamedLayerIds: ['A'], maskLayerIds: ['B'] });
  });

  it('omits captureId when Rust took no capture (solo / older engine)', () => {
    const c = ctx([layer({ id: 'A' })]);
    routeCollabLocalPixels(ev({ changedTiles: { A: [{ tx: 1, ty: 1 }] } }), c);
    expect(c.streamTiles).toHaveBeenCalledWith('A', { coords: [{ tx: 1, ty: 1 }], docId: 'doc-1' });
  });

  it('never sends a mask for a layer that no longer has one', () => {
    const c = ctx([layer({ id: 'A', hasMask: false })]);
    routeCollabLocalPixels(ev({ changedMaskLayerIds: ['A'] }), c);
    expect(c.sendMask).not.toHaveBeenCalled();
  });

  it('ignores viewers, disconnected sessions and other documents', () => {
    const layers = [layer({ id: 'A' })];
    const payload = ev({ changedTiles: { A: [{ tx: 0, ty: 0 }] } });
    for (const over of [
      { role: 'viewer' as const },
      { isConnected: () => false },
      { activeDocumentId: 'doc-OTHER' },
    ]) {
      const c = ctx(layers, over);
      routeCollabLocalPixels(payload, c);
      expect(c.streamTiles).not.toHaveBeenCalled();
      expect(c.sendMask).not.toHaveBeenCalled();
    }
  });

  it('skips text and vector layers (they sync as their own data)', () => {
    const c = ctx([layer({ id: 'T', type: 'text' }), layer({ id: 'V', type: 'vector', vectorStrokes: [] })]);
    routeCollabLocalPixels(
      ev({ changedTiles: { T: [{ tx: 0, ty: 0 }], V: [{ tx: 0, ty: 0 }] } }),
      c
    );
    expect(c.streamTiles).not.toHaveBeenCalled();
  });

  it('streams a vector layer that has only pixels, such as an imported speech balloon', () => {
    const c = ctx([layer({ id: 'B', type: 'vector' })]);
    const coords = [{ tx: 2, ty: 1 }];
    routeCollabLocalPixels(ev({ changedTiles: { B: coords } }), c);
    expect(c.streamTiles).toHaveBeenCalledWith('B', { coords, docId: 'doc-1' });
  });

  it('flushes the layer tree first for an unknown layer and skips it if peers still do not know it', () => {
    const layers = [layer({ id: 'A' }), layer({ id: 'NEW' })];
    const known = new Set(['A']);
    const order: string[] = [];
    const c = ctx(layers, {
      getKnownLayerIds: () => known,
      flushLayerTree: vi.fn(() => order.push('flush')),
      streamTiles: vi.fn((id: string) => order.push(`tiles:${id}`)),
    });
    routeCollabLocalPixels(
      ev({ changedTiles: { A: [{ tx: 0, ty: 0 }], NEW: [{ tx: 0, ty: 0 }] } }),
      c
    );
    // The flush runs BEFORE any tile; NEW is still unknown (not in React yet): the tree diff
    // that later announces it streams all of its tiles, so it is not streamed here.
    expect(order).toEqual(['flush', 'tiles:A']);
    expect(c.flushLayerTree).toHaveBeenCalledWith(['A', 'NEW']);
  });

  it('a layer the flush made known is streamed after the flush', () => {
    const layers = [layer({ id: 'NEW' })];
    const known = new Set<string>();
    const order: string[] = [];
    const c = ctx(layers, {
      getKnownLayerIds: () => new Set(known),
      flushLayerTree: vi.fn(() => {
        order.push('flush');
        known.add('NEW');
      }),
      streamTiles: vi.fn((id: string) => order.push(`tiles:${id}`)),
    });
    routeCollabLocalPixels(ev({ changedTiles: { NEW: [{ tx: 2, ty: 2 }] } }), c);
    // The flush announces NEW without a full stream; its exact tile follows once.
    expect(order).toEqual(['flush', 'tiles:NEW']);
    expect(c.flushLayerTree).toHaveBeenCalledWith(['NEW']);
  });
});

// ---------------------------------------------------------------------------
// Ordering: LAYER_TREE_SYNC / LAYER_ADD strictly before BINARY_TILE
// ---------------------------------------------------------------------------

function historyResult(partial: Partial<NativeHistoryMutationResult>): NativeHistoryMutationResult {
  return {
    doc: { id: 'doc-1', layers: [] },
    layersChanged: false,
    dimensionsChanged: false,
    changedLayerIds: [],
    ...partial,
  } as unknown as NativeHistoryMutationResult;
}

describe('layer tree flush ordering', () => {
  let uninstall: (() => void) | null = null;
  afterEach(() => {
    uninstall?.();
    uninstall = null;
  });

  it('selective undo of a layer delete: LAYER_ADD goes out before its tiles, nothing is sent twice', () => {
    const base = [layer({ id: 'A' })];
    const session = treeSession(base);
    uninstall = registerLayerTreeFlusher((next, options) => session.run(next, options));

    // The undo restores layer R above A; Rust reports R's exact tiles.
    const restored = [layer({ id: 'R' }), ...base];
    const res = historyResult({
      layersChanged: true,
      changedLayerIds: ['R'],
      changedTiles: { R: [{ tx: 0, ty: 0 }, { tx: 1, ty: 0 }] },
      collabCaptureId: 7,
    } as Partial<NativeHistoryMutationResult>);
    expect(syncNativeHistoryResultToPeers(res, 'doc-1', restored).synced).toBe(true);

    expect(wire.log).toEqual(['add:R', 'tiles:R:2']);

    // React then commits `restored` and the reactive effect runs the same diff: a no-op.
    const again = session.run(restored);
    expect(again.sent).toBe(false);
    expect(wire.log).toEqual(['add:R', 'tiles:R:2']);
  });

  it('merge down: LAYER_TREE_SYNC (removing the source) precedes the destination tiles', () => {
    const base = [layer({ id: 'TOP' }), layer({ id: 'LOW' })];
    const session = treeSession(base);
    uninstall = registerLayerTreeFlusher((next, options) => session.run(next, options));

    const merged = [layer({ id: 'LOW' })];
    const res = historyResult({
      layersChanged: true,
      changedLayerIds: ['LOW'],
      changedTiles: { LOW: [{ tx: 1, ty: 1 }] },
    } as Partial<NativeHistoryMutationResult>);
    syncNativeHistoryResultToPeers(res, 'doc-1', merged);

    expect(wire.log[0]).toBe('tree:1:removed=TOP');
    expect(wire.log.slice(1)).toEqual(['tiles:LOW:1']);
    expect(session.run(merged).sent).toBe(false);
    expect(wire.log).toHaveLength(2);
  });

  it('a pure pixel history step does not touch the tree', () => {
    const session = treeSession([layer({ id: 'A' })]);
    uninstall = registerLayerTreeFlusher((next, options) => session.run(next, options));
    syncNativeHistoryResultToPeers(
      historyResult({ changedLayerIds: ['A'], changedTiles: { A: [{ tx: 0, ty: 0 }] } } as never),
      'doc-1'
    );
    expect(wire.log).toEqual(['tiles:A:1']);
  });

  it('without a skip list a newly added layer is full-streamed by the flush itself', () => {
    const session = treeSession([layer({ id: 'A' })]);
    const res = session.run([layer({ id: 'A' }), layer({ id: 'P' })]);
    expect(res.addedLayerIds).toEqual(['P']);
    expect(res.streamedLayerIds).toEqual(['P']);
    expect(wire.log).toEqual(['add:P', 'tiles:P:all']);
  });
});

// ---------------------------------------------------------------------------
// Edit guard (viewer / reserved layer)
// ---------------------------------------------------------------------------

describe('collab edit guard', () => {
  let uninstall: (() => void) | null = null;
  afterEach(() => {
    uninstall?.();
    uninstall = null;
  });

  const layers = [
    layer({ id: 'mine' }),
    layer({ id: 'held', reservedByPeerId: 'other', reservedByPeerName: 'Other' }),
  ];

  it('allows everything outside a session and without a checker', () => {
    expect(checkCollabEdit('held').allowed).toBe(true);
    uninstall = registerCollabEditGuard(
      createCollabSessionEditChecker(() => ({
        isSessionActive: false,
        peerId: 'me',
        role: 'viewer',
        layers,
      }))
    );
    expect(checkCollabEdit('held').allowed).toBe(true);
  });

  it('refuses viewers (role-only check with no layer) and reserved layers, with a toast', () => {
    const toasts: string[] = [];
    let role: 'viewer' | 'editor' = 'viewer';
    uninstall = registerCollabEditGuard(
      createCollabSessionEditChecker(() => ({ isSessionActive: true, peerId: 'me', role, layers })),
      (m) => toasts.push(m)
    );
    expect(guardCollabEdit([])).toBe(false);
    expect(guardCollabEdit('mine')).toBe(false);
    expect(toasts).toHaveLength(2);

    role = 'editor';
    expect(guardCollabEdit('mine')).toBe(true);
    expect(guardCollabEdit(['mine', 'held'])).toBe(false);
    expect(checkCollabEdit(['mine', 'held'])).toMatchObject({
      allowed: false,
      blockedLayerId: 'held',
    });
    expect(toasts).toHaveLength(3);
    expect(guardCollabEdit('held', { silent: true })).toBe(false);
    expect(toasts).toHaveLength(3);
  });
});
