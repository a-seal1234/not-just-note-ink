import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type React from 'react';
import type { ComicFrame, LayerItem, Point2D } from '../../../types/editor';

/**
 * Minimal hook runner: React hooks are replaced by slot-based stand-ins so the hook can be
 * called as a function across "renders" with persistent state, memo and effects.
 */
const runtime = vi.hoisted(() => ({
  slots: [] as Array<{ v: unknown }>,
  index: 0,
  pendingEffects: [] as Array<() => void>,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const slot = <T>(init: () => T): { v: T } => {
    const k = runtime.index++;
    if (!runtime.slots[k]) runtime.slots[k] = { v: init() };
    return runtime.slots[k] as { v: T };
  };
  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) =>
    !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));
  const useMemo = <T>(fn: () => T, deps?: unknown[]): T => {
    const s = slot<{ deps?: unknown[]; val?: T }>(() => ({}));
    if (depsChanged(s.v.deps, deps)) {
      s.v.val = fn();
      s.v.deps = deps;
    }
    return s.v.val as T;
  };
  const overrides = {
    useState: <T>(init: T | (() => T)) => {
      const s = slot<T>(() => (typeof init === 'function' ? (init as () => T)() : init));
      const set = (n: T | ((p: T) => T)) => {
        s.v = typeof n === 'function' ? (n as (p: T) => T)(s.v) : n;
      };
      return [s.v, set];
    },
    useRef: <T>(v: T) => slot(() => ({ current: v })).v,
    useMemo,
    useCallback: <T>(fn: T, deps?: unknown[]) => useMemo(() => fn, deps),
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const s = slot<{ deps?: unknown[]; cleanup?: () => void }>(() => ({}));
      if (!depsChanged(s.v.deps, deps)) return;
      s.v.deps = deps;
      runtime.pendingEffects.push(() => {
        s.v.cleanup?.();
        s.v.cleanup = fn() || undefined;
      });
    },
  };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

import { useFrameEditTool, type UseFrameEditToolParams } from '../useFrameEditTool';
import { interactiveToolBridge, toolStoreActions, useToolStore } from '../../../stores';

function rect(id: string, folderId: string, x: number, y: number, w: number, h: number): ComicFrame {
  return {
    id,
    layerId: folderId,
    polygon: [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h },
    ],
    borderWidth: 4,
    gutterVertical: 40,
    gutterHorizontal: 60,
    clipChildren: true,
    fillBackground: true,
    fillColor: '#ffffff',
    strokeColor: '#000000',
  };
}

function folder(id: string, frames: ComicFrame[]): LayerItem {
  return {
    id,
    name: id,
    type: 'frame-folder',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    collapsed: false,
    parentId: null,
    thumbnailUrl: '',
    comicFrames: frames,
  } as LayerItem;
}

type UpdateFrameFolders = UseFrameEditToolParams['updateFrameFolders'];

type PtEvent = React.PointerEvent<HTMLElement> & Point2D;

function ev(x: number, y: number): PtEvent {
  return {
    x,
    y,
    pointerId: 1,
    currentTarget: {
      setPointerCapture: () => {},
      hasPointerCapture: () => true,
      releasePointerCapture: () => {},
    },
  } as unknown as PtEvent;
}

let layers: LayerItem[];
let updateFrameFolders: Mock<UpdateFrameFolders>;
let toasts: string[];

function render() {
  runtime.index = 0;
  runtime.pendingEffects = [];
  const result = useFrameEditTool({
    dimensions: { width: 1000, height: 1000, dpi: 600 } as never,
    layers,
    isLayerEffectivelyVisible: () => true,
    zoomRef: { current: 1 },
    getCanvasCoords: (e) => ({ x: (e as PtEvent).x, y: (e as PtEvent).y }),
    updateFrameFolders,
    showToast: (m) => toasts.push(m),
  });
  for (const fx of runtime.pendingEffects) fx();
  return result;
}

/** Applies committed updates to `layers` the way the layer manager does. */
function applyCommits() {
  for (const [updates] of updateFrameFolders.mock.calls) {
    layers = layers.map((l) => {
      const u = updates.find((x) => x.folderId === l.id);
      return u ? { ...l, comicFrames: u.frames } : l;
    });
  }
}

function click(x: number, y: number) {
  const tools = render();
  tools.handleFrameEditPointerDown(ev(x, y), { x, y });
  tools.handleFrameEditPointerUp(ev(x, y));
  return render();
}

// Node test environment: window is only needed as a keydown target. Node's EventTarget
// does not remove a listener added with a boolean capture flag, so a plain registry is used.
const keyListeners = new Set<(ev: KeyboardEvent) => void>();

function keydown(key: string) {
  const ev = { key, target: null, preventDefault() {}, stopPropagation() {} };
  for (const fn of [...keyListeners]) fn(ev as unknown as KeyboardEvent);
}

beforeAll(() => {
  (globalThis as { window?: unknown }).window = {
    addEventListener: (_t: string, fn: (ev: KeyboardEvent) => void) => keyListeners.add(fn),
    removeEventListener: (_t: string, fn: (ev: KeyboardEvent) => void) => keyListeners.delete(fn),
  };
});

beforeEach(() => {
  runtime.slots = [];
  layers = [
    folder('f1', [rect('a', 'f1', 100, 100, 380, 400), rect('b', 'f1', 520, 100, 380, 400)]),
    folder('f2', [rect('c', 'f2', 100, 560, 800, 340)]),
  ];
  updateFrameFolders = vi.fn<UpdateFrameFolders>(() => true);
  toasts = [];
  useToolStore.setState((s) => ({
    tool: 'frame',
    frameSettings: { ...s.frameSettings, mode: 'edit' },
  }));
});

afterEach(() => {
  useToolStore.setState((s) => ({
    tool: 'brush',
    frameSettings: { ...s.frameSettings, mode: 'create' },
  }));
});

describe('useFrameEditTool', () => {
  it('ignores pointer input outside the Frame tool Edit mode', () => {
    toolStoreActions.updateFrameSettings({ mode: 'create' });
    const tools = render();
    expect(tools.handleFrameEditPointerDown(ev(300, 300), { x: 300, y: 300 })).toBe(false);
  });

  it('selects a panel and publishes its style', () => {
    const tools = click(300, 300);
    expect(tools.frameEditOverlay?.selectedPolygon).toEqual(layers[0].comicFrames![0].polygon);
    expect(useToolStore.getState().selectedFramePanel).toEqual({
      borderWidth: 4,
      strokeColor: '#000000',
      fillBackground: true,
      fillColor: '#ffffff',
    });
    // Empty canvas deselects
    expect(click(50, 50).frameEditOverlay).toBeNull();
    expect(useToolStore.getState().selectedFramePanel).toBeNull();
  });

  it('drags an edge with its neighbor and commits one undo step on release', () => {
    click(300, 300);
    let tools = render();
    tools.handleFrameEditPointerDown(ev(480, 300), { x: 480, y: 300 });
    tools.handleFrameEditPointerMove(ev(530, 300));
    tools = render();
    // Preview: selected panel grown, neighbor shown reshaped
    expect(tools.frameEditOverlay?.selectedPolygon?.[1].x).toBeCloseTo(530);
    expect(tools.frameEditOverlay?.previewPolygons[0][0].x).toBeCloseTo(570);
    expect(updateFrameFolders).not.toHaveBeenCalled();

    tools.handleFrameEditPointerUp(ev(530, 300));
    expect(updateFrameFolders).toHaveBeenCalledTimes(1);
    const [updates, options] = updateFrameFolders.mock.calls[0];
    expect(options).toEqual({ historyLabel: 'Move Panel Edge' });
    expect(updates).toHaveLength(1);
    expect(updates[0].frames[1].polygon[0].x).toBeCloseTo(570);
  });

  it('keeps the last valid shape when the drag would collapse a panel', () => {
    click(300, 300);
    const tools = render();
    tools.handleFrameEditPointerDown(ev(480, 300), { x: 480, y: 300 });
    tools.handleFrameEditPointerMove(ev(500, 300));
    tools.handleFrameEditPointerMove(ev(950, 300));
    tools.handleFrameEditPointerUp(ev(950, 300));
    const [updates] = updateFrameFolders.mock.calls[0];
    expect(updates[0].frames[0].polygon[1].x).toBeCloseTo(500);
  });

  it('does not commit a click without movement', () => {
    click(300, 300);
    click(300, 300);
    expect(updateFrameFolders).not.toHaveBeenCalled();
  });

  it('ignores pointer jitter during a click and drops a cancelled drag', () => {
    let tools = render();
    tools.handleFrameEditPointerDown(ev(300, 300), { x: 300, y: 300 });
    tools.handleFrameEditPointerMove(ev(302, 301));
    tools.handleFrameEditPointerUp(ev(302, 301));
    expect(updateFrameFolders).not.toHaveBeenCalled();

    tools = render();
    tools.handleFrameEditPointerDown(ev(300, 300), { x: 300, y: 300 });
    tools.handleFrameEditPointerMove(ev(350, 300));
    tools.handleFrameEditPointerUp({ ...ev(350, 300), type: 'pointercancel' });
    expect(updateFrameFolders).not.toHaveBeenCalled();
  });

  it('extends a panel to the page edge with the yellow triangle', () => {
    click(700, 300);
    // Triangle 16 px outside B's right edge midpoint
    click(916, 300);
    expect(updateFrameFolders).toHaveBeenCalledTimes(1);
    const [updates, options] = updateFrameFolders.mock.calls[0];
    expect(options).toEqual({ historyLabel: 'Extend Panel' });
    expect(updates[0].frames[1].polygon[1].x).toBeCloseTo(1000);
  });

  it('deletes the selected panel but never a folder\'s last one', () => {
    click(500, 700);
    interactiveToolBridge.deleteSelectedFramePanel?.();
    expect(updateFrameFolders).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);

    click(300, 300);
    interactiveToolBridge.deleteSelectedFramePanel?.();
    expect(updateFrameFolders).toHaveBeenCalledTimes(1);
    const [updates, options] = updateFrameFolders.mock.calls[0];
    expect(options).toEqual({ historyLabel: 'Delete Panel' });
    expect(updates[0].frames.map((f) => f.id)).toEqual(['b']);
    applyCommits();
    expect(render().frameEditOverlay).toBeNull();
  });

  it('deletes with the Delete key and deselects with Escape', () => {
    click(300, 300);
    keydown('Escape');
    expect(render().frameEditOverlay).toBeNull();

    click(300, 300);
    // The keys belong to a text that opens
    interactiveToolBridge.cancelTextOpening = () => {};
    keydown('Delete');
    interactiveToolBridge.cancelTextOpening = undefined;
    expect(updateFrameFolders).not.toHaveBeenCalled();
    keydown('Delete');
    expect(updateFrameFolders).toHaveBeenCalledTimes(1);
  });

  it('restyles the selected panel with a coalescing undo key', () => {
    click(300, 300);
    interactiveToolBridge.updateSelectedFramePanel?.({ borderWidth: 12 });
    const [updates, options] = updateFrameFolders.mock.calls[0];
    expect(updates[0].frames[0].borderWidth).toBe(12);
    expect(updates[0].frames[1].borderWidth).toBe(4);
    expect(options).toEqual({
      historyLabel: 'Change Panel Style',
      coalesceKey: 'frame-style:a:borderWidth',
    });
  });

  it('drops the selection when leaving Edit mode', () => {
    click(300, 300);
    toolStoreActions.updateFrameSettings({ mode: 'create' });
    expect(render().frameEditOverlay).toBeNull();
  });
});
