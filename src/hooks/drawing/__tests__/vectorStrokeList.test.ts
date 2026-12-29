import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem, PenPathSession, VectorStroke } from '../../../types/editor';

// The hooks are called as plain functions: state keeps its first value
const state = vi.hoisted(() => ({ penSession: null as PenPathSession | null }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const overrides = {
    useState: (init: unknown) => [init ?? state.penSession, () => {}],
    useRef: (current: unknown) => ({ current }),
    useCallback: (fn: unknown) => fn,
    useEffect: () => {},
  };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

const peers = vi.hoisted(() => ({ connected: false, sendLayerUpdate: vi.fn() }));
vi.mock('../../../services/multiplayerService', () => ({
  multiplayerService: {
    isConnected: () => peers.connected,
    getLocalRole: () => 'editor',
    sendLayerUpdate: peers.sendLayerUpdate,
  },
}));

const bridge = vi.hoisted(() => ({
  undo: vi.fn(),
  rasterize: vi.fn(async () => null),
  clear: vi.fn(async () => ({ history: { entries: [], index: 0, canUndo: true, canRedo: false } })),
}));
vi.mock('../../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/nativeEngineBridge')>()),
  nativeRasterizeVectorLayer: bridge.rasterize,
  clearNativeLayer: bridge.clear,
  nativeUndo: bridge.undo,
  requestNativeThumbnails: async () => {},
}));

import { strokeListChange, type StrokeListChange } from '../../../utils/vectorEngine';
import { useDrawingHistory } from '../useDrawingHistory';
import { usePenTool } from '../usePenTool';
import { commitVectorStrokeOrErase } from '../useVectorDrawing';

const dims = { width: 200, height: 200, dpi: 300 };

function stroke(_id: string, y: number): VectorStroke {
  const knot = (x: number) => ({ x, y, pressure: 1, width: 4, timestamp: 0 });
  return {
    vecNum: 0,
    layerId: 'v',
    name: _id,
    tool: 'brush',
    knots: [knot(10), knot(100)],
    color: '#000000',
    baseWidth: 4,
    opacity: 1,
    bounds: { minX: 10, minY: y, maxX: 100, maxY: y },
  } as VectorStroke;
}

function vectorLayer(vectorStrokes?: VectorStroke[]): LayerItem {
  return { id: 'v', name: 'V', type: 'vector', visible: true, vectorStrokes } as LayerItem;
}

/** The change handed to Rust in the only call. */
function sentChange(): StrokeListChange {
  expect(bridge.rasterize).toHaveBeenCalledTimes(1);
  const edit = (bridge.rasterize.mock.calls[0] as unknown[])[4];
  const { before, after } = edit as { before: VectorStroke[]; after: VectorStroke[] };
  return strokeListChange(before, after);
}

describe('stroke list of vector layers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.penSession = null;
    peers.connected = false;
    // Desktop runtime: stroke-list changes go to Rust (the test verifies this).
    (globalThis as unknown as Record<string, unknown>).window = { __TAURI_INTERNALS__: {} };
  });
  afterEach(() => {
    delete (globalThis as unknown as Record<string, unknown>).window;
  });

  function history(layers: LayerItem[], layersRef = { current: layers }) {
    const ref = <T,>(current: T) => ({ current });
    return useDrawingHistory({
      activeSessionId: 'doc',
      activeLayerId: 'v',
      activeLayerLocked: false,
      dimensions: dims,
      dimensionsRef: ref(dims),
      activeLayerIdRef: ref('v'),
      layersRef,
      isDrawingRef: ref(false),
      lastStrokeEndRef: ref(null),
      abortActiveStrokeRef: ref(() => {}),
    } as never);
  }

  /** Undo of an edit from `before` to `after`; `meanwhile` runs before the result arrives. */
  function undoOf(before: VectorStroke[], after: VectorStroke[], meanwhile?: () => void) {
    bridge.undo.mockImplementation(async () => {
      meanwhile?.();
      return {
        doc: {
          id: 'doc',
          dimensions: dims,
          layers: [{ ...vectorLayer(before), name: 'Rust' }],
          history: { entries: [], index: 0, canUndo: false, canRedo: true },
        },
        layersChanged: false,
        dimensionsChanged: false,
        changedLayerIds: ['v'],
        changedTiles: {},
        strokeChanges: [{ layerId: 'v', change: strokeListChange(after, before) }],
      };
    });
  }

  function commit(layer: LayerItem, isEraser: boolean, y: number) {
    commitVectorStrokeOrErase({
      activeLayer: layer,
      currentLayerId: 'v',
      allPoints: [10, 50, 100].map((x) => ({ x, y, pressure: 1 })) as never,
      bs: { size: 4, opacity: 1 } as never,
      isEraser,
      isPencil: false,
      isMonochrome: false,
      strokeColor: '#000000',
      dims,
      mergedDirty: null,
      strokeId: 'new',
      pushHistoryStep: vi.fn(),
    });
  }

  it('goes to Rust with a new stroke', () => {
    const layer = vectorLayer([stroke('old', 50)]);
    commit(layer, false, 120);
    expect(sentChange()).toEqual({
      removed: [],
      added: [{ index: 1, key: ['new', 0], stroke: layer.vectorStrokes![1] }],
    });
  });

  it('goes to Rust after erasing', () => {
    const layer = vectorLayer([stroke('old', 50), stroke('far', 180)]);
    commit(layer, true, 50);
    expect(sentChange().removed).toEqual([{ index: 0, key: ['old', 0], stroke: stroke('old', 50) }]);
    expect(layer.vectorStrokes).toContainEqual(stroke('far', 180));
  });

  it('goes to Rust with a pen path', () => {
    state.penSession = {
      editingStrokeId: null,
      knots: stroke('p', 30).knots,
      closed: false,
      selectedAnchorIndex: null,
      hoverPoint: null,
    };
    const layer = vectorLayer([stroke('old', 50)]);
    usePenTool({
      activeLayer: layer,
      activeLayerId: 'v',
      dimensions: dims,
      zoomRef: { current: 1 },
      isLayerEffectivelyVisible: () => true,
      updateLayerThumbnail: vi.fn(),
      pushHistoryStep: vi.fn(),
    } as never).handleCommitPenPath();
    expect(sentChange().removed).toEqual([]);
    expect(sentChange().added.map((s) => s.stroke)).toEqual([layer.vectorStrokes![1]]);
  });

  it('is emptied when the canvas is cleared from the menu', async () => {
    const layer = vectorLayer([stroke('old', 50)]);
    history([layer]).clearCanvas();
    await vi.waitFor(() => expect(layer.vectorStrokes).toEqual([]));
  });

  it('follows an undo without replacing the layer', async () => {
    const [old, added] = [stroke('old', 50), stroke('new', 120)];
    const layer = vectorLayer([old, added]);
    undoOf([old], [old, added]);
    history([layer]).undo();
    await vi.waitFor(() => expect(layer.vectorStrokes).toEqual([old]));
    expect(layer.name).toBe('V');
    expect(bridge.rasterize).not.toHaveBeenCalled();
  });

  it('keeps strokes added and removed during an undo', async () => {
    peers.connected = true;
    const [old, erased, mine, late] = ['old', 'erased', 'mine', 'late'].map((id) => stroke(id, 50));
    const layer = vectorLayer([old, erased, mine]);
    undoOf([old, erased], [old, erased, mine], () => {
      layer.vectorStrokes = [old, mine, late];
    });
    history([layer]).undo();
    await vi.waitFor(() => expect(layer.vectorStrokes).toEqual([old, late]));
    // The late stroke was drawn together with the undone one
    expect(bridge.rasterize).toHaveBeenCalledTimes(1);
    const [layerId, paths, recordHistory] = bridge.rasterize.mock.calls[0] as unknown[];
    expect([layerId, (paths as { id: string }[]).map((p) => p.id), recordHistory]).toEqual(
      ['v', ['old', 'late'], false]
    );
    // Peers get the exact tiles: a list would make them wipe pixels that no stroke describes
    expect(peers.sendLayerUpdate).not.toHaveBeenCalled();
  });

  it('keeps edits of other layers made during an undo that replaces the layers', async () => {
    const [old, late] = [stroke('old', 50), stroke('late', 120)];
    const text = (id: string, words: string) =>
      ({ id, name: words, type: 'text', visible: true, textData: { text: words } }) as LayerItem;
    const layers = [vectorLayer([old]), text('t', 'new'), text('other', 'other')];
    const layersRef = { current: layers };
    bridge.undo.mockImplementation(async () => {
      layersRef.current = [vectorLayer([old, late]), layers[1], text('other', 'edited')];
      return {
        doc: {
          id: 'doc',
          dimensions: dims,
          layers: [vectorLayer([old]), text('t', 'old'), text('other', 'other')],
          history: { entries: [], index: 0, canUndo: false, canRedo: true },
        },
        layersChanged: true,
        dimensionsChanged: false,
        changedLayerIds: ['t'],
        changedTiles: {},
      };
    });
    history(layers, layersRef).undo();
    await vi.waitFor(() => expect(layersRef.current[1].name).toBe('old'));
    expect(layersRef.current[0].vectorStrokes).toEqual([old, late]);
    expect(layersRef.current[2]).toMatchObject({ name: 'edited', textData: { text: 'edited' } });
  });

  it('moves back the strokes under a stroke drawn while a canvas resize is undone', async () => {
    const [old, moved, late] = [stroke('old', 50), stroke('old', 150), stroke('late', 120)];
    const layersRef = { current: [vectorLayer([moved])] };
    undoOf([old], [moved], () => {
      layersRef.current = [vectorLayer([moved, late])];
    });
    const undone = bridge.undo.getMockImplementation()!;
    bridge.undo.mockImplementation(async () => ({ ...(await undone()), layersChanged: true }));
    history(layersRef.current, layersRef).undo();
    await vi.waitFor(() => expect(layersRef.current[0].vectorStrokes).toEqual([old, late]));
    const paths = (bridge.rasterize.mock.calls[0] as unknown[])[1] as { id: string }[];
    expect(paths.map((p) => p.id)).toEqual(['old', 'late']);
  });

  it('keeps a stroke drawn while the canvas is being cleared, and all strokes if that fails', async () => {
    const layer = vectorLayer([stroke('old', 50)]);
    history([layer]).clearCanvas();
    layer.vectorStrokes = [...layer.vectorStrokes!, stroke('new', 120)];
    await new Promise((done) => setTimeout(done));
    expect(layer.vectorStrokes).toEqual([stroke('new', 120)]);

    vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
    bridge.clear.mockRejectedValueOnce(new Error('failed'));
    history([layer]).clearCanvas();
    expect(layer.vectorStrokes).toEqual([]);
    await vi.waitFor(() => expect(layer.vectorStrokes).toEqual([stroke('new', 120)]));
  });
});
