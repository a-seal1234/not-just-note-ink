import { act, useRef } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CanvasArea } from '../../components/CanvasArea';
import { useShapeAndFillTools } from '../../hooks/drawing/useShapeAndFillTools';
import { useSelectionTools } from '../../hooks/drawing/useSelectionTools';
import { bisectComicFrame, createRectFrame, doesCutSegmentCrossFrame } from '../frameEngine';
import { computeClampedBakeDirtyRect } from '../brushMath';
import { toolStoreActions } from '../../stores';
import type { BrushSettings, CanvasDimensions, ComicFrame, LayerItem } from '../../types/editor';

class TestDomElement extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  ownerDocument: any;
  parentNode: any = null;
  childNodes: any[] = [];
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  clientWidth = 1400;
  clientHeight = 900;
  width = 1400;
  height = 900;
  capturedPointerIds = new Set<number>();

  constructor(tag: string, doc?: any) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = this.nodeName;
    this.ownerDocument = doc ?? null;
  }

  get className(): string {
    return this.attrs.get('class') || '';
  }

  set className(v: string) {
    this.attrs.set('class', String(v));
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  appendChild(c: any) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }

  removeChild(c: any) {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }

  insertBefore(c: any, ref: any) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i >= 0) this.childNodes.splice(i, 0, c);
    else this.childNodes.push(c);
    return c;
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string) {
    this.attrs.delete(k);
  }

  setPointerCapture(pointerId: number) {
    this.capturedPointerIds.add(pointerId);
  }

  hasPointerCapture(pointerId: number): boolean {
    return this.capturedPointerIds.has(pointerId);
  }

  releasePointerCapture(pointerId: number) {
    this.capturedPointerIds.delete(pointerId);
  }

  getBoundingClientRect(): DOMRect {
    return {
      left: 0,
      top: 0,
      width: this.clientWidth,
      height: this.clientHeight,
      right: this.clientWidth,
      bottom: this.clientHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  }

  getContext() {
    return null;
  }

  contains(other: any): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

function findNode(root: any, predicate: (n: any) => boolean): any | null {
  if (!root) return null;
  if (predicate(root)) return root;
  if (Array.isArray(root.childNodes)) {
    for (const child of root.childNodes) {
      const found = findNode(child, predicate);
      if (found) return found;
    }
  }
  return null;
}

function installTestDom() {
  const prev = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    HTMLElement: (globalThis as any).HTMLElement,
    HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    Element: (globalThis as any).Element,
    Node: (globalThis as any).Node,
    ResizeObserver: (globalThis as any).ResizeObserver,
    requestAnimationFrame: (globalThis as any).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as any).cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };

  const doc: any = new TestDomElement('#document');
  doc.nodeType = 9;
  doc.activeElement = null;
  doc.hidden = false;
  doc.createElement = (tag: string) => new TestDomElement(tag, doc);
  doc.createElementNS = (_ns: string, tag: string) => new TestDomElement(tag, doc);
  doc.createTextNode = (txt: string) => ({
    nodeType: 3,
    nodeName: '#text',
    nodeValue: txt,
    ownerDocument: doc,
    parentNode: null,
  });
  doc.createComment = (txt: string) => ({
    nodeType: 8,
    nodeName: '#comment',
    nodeValue: txt,
    ownerDocument: doc,
    parentNode: null,
  });
  doc.documentElement = new TestDomElement('HTML', doc);
  doc.body = new TestDomElement('BODY', doc);
  doc.documentElement.appendChild(doc.body);

  const win: any = new EventTarget();
  win.document = doc;
  win.devicePixelRatio = 1;
  doc.defaultView = win;
  class HTMLIFrameElementShim extends TestDomElement {}
  win.HTMLElement = TestDomElement;
  win.HTMLIFrameElement = HTMLIFrameElementShim;
  win.Element = TestDomElement;
  win.Node = TestDomElement;
  win.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  win.cancelAnimationFrame = (id: any) => clearTimeout(id);
  win.navigator = {};

  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  (globalThis as any).HTMLElement = TestDomElement;
  (globalThis as any).HTMLIFrameElement = HTMLIFrameElementShim;
  (globalThis as any).Element = TestDomElement;
  (globalThis as any).Node = TestDomElement;
  (globalThis as any).requestAnimationFrame = win.requestAnimationFrame;
  (globalThis as any).cancelAnimationFrame = win.cancelAnimationFrame;
  (globalThis as any).ResizeObserver = class {
    observe() {}
    disconnect() {}
  };

  const container = doc.createElement('div');
  doc.body.appendChild(container);

  return {
    doc,
    win,
    container,
    cleanup: () => {
      Object.assign(globalThis, prev);
    },
  };
}

const DEFAULT_BRUSH: BrushSettings = {
  size: 12,
  opacity: 1,
  flow: 1,
  hardness: 1,
  spacing: 0.1,
  color: '#000000',
  usePressure: true,
  minSizeFactor: 0.2,
  smoothing: false,
  stabilization: 0,
};

const BASE_LAYER: LayerItem = {
  id: 'layer-1',
  name: 'Layer 1',
  type: 'raster',
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  parentId: null,
};

describe('CSP-Style Off-Canvas Drawing & Manga Bleed Frames', () => {
  let dom: ReturnType<typeof installTestDom>;
  let root: Root | null = null;

  beforeEach(() => {
    dom = installTestDom();
    toolStoreActions.selectTool('brush');
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    dom.cleanup();
  });

  it('mounts interactionRef across the full viewport outside artboardRef and renders off-canvas frame previews without cutoff', () => {
    const onPointerDown = vi.fn();
    const onPointerMove = vi.fn();
    const onPointerUp = vi.fn();
    let capturedInteractionEl: HTMLDivElement | null = null;

    function Harness() {
      const viewportRef = useRef<HTMLDivElement | null>(null);
      const interactionRef = useRef<HTMLDivElement | null>(null);
      return (
        <CanvasArea
          viewportRef={viewportRef}
          interactionRef={((el: HTMLDivElement | null) => {
            (interactionRef as any).current = el;
            capturedInteractionEl = el;
          }) as any}
          dimensions={{ width: 800, height: 1000, dpi: 600 }}
          brushSettings={DEFAULT_BRUSH}
          onUpdateBrushSettings={() => {}}
          zoom={0.5}
          pan={{ x: 700, y: 450 }}
          rotation={0}
          isSpaceDown={false}
          isShiftDown={false}
          isRotateModifier={false}
          isPanning={false}
          isRotating={false}
          onStartPan={() => {}}
          onStartRotate={() => {}}
          isHovering={false}
          cursorPos={null}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerEnter={() => {}}
          onPointerLeave={() => {}}
          layers={[BASE_LAYER]}
          activeLayerId="layer-1"
          getEffectiveOpacity={() => 1}
          isLayerEffectivelyVisible={() => true}
          tool="frame"
          frameDragPreview={{
            mode: 'create',
            start: { x: 100, y: 400 },
            end: { x: 500, y: -120 },
          }}
        />
      );
    }

    root = createRoot(dom.container);
    act(() => {
      root!.render(<Harness />);
    });

    const interactionEl = findNode(
      dom.container,
      (n) => n.getAttribute?.('data-testid') === 'canvas-interaction-surface'
    );
    const mainEl = findNode(dom.container, (n) => n.tagName === 'MAIN');
    const previewSvg = findNode(
      dom.container,
      (n) => n.getAttribute?.('data-testid') === 'frame-drag-preview-svg'
    );
    const previewRect = findNode(previewSvg, (n) => n.tagName === 'RECT');

    expect(interactionEl).toBeTruthy();
    expect(mainEl).toBeTruthy();
    // interactionRef sits directly under <main ref={viewportRef}> (full viewport), not trapped in artboardRef
    expect(interactionEl.parentNode).toBe(mainEl);
    expect(interactionEl.className).toContain('inset-0');
    expect(interactionEl.style.cursor).toBe('crosshair');

    // Artboard container passes pointer events through so pasteboard & off-canvas drags hit interactionRef
    const artboardEl = previewSvg.parentNode;
    expect(artboardEl.className).toContain('pointer-events-none');

    // Off-canvas frame drag preview preserves y = -120 without cutting off at y = 0
    expect(previewSvg.className).toContain('overflow-visible');
    expect(previewRect).toBeTruthy();
    expect(Number(previewRect.getAttribute('y'))).toBe(-120);
    expect(Number(previewRect.getAttribute('height'))).toBe(520);
    expect(capturedInteractionEl).toBe(interactionEl);
  });

  it('captures pointer and preserves bleed (tachikiri) coordinates when dragging manga frames beyond canvas edges', () => {
    const dimensions: CanvasDimensions = { width: 800, height: 1000, dpi: 600 };
    const createdFrames: ComicFrame[][] = [];
    const mockCreateFrameFolder = vi.fn((frames: ComicFrame[]) => {
      createdFrames.push(frames);
      return {
        folder: {
          id: 'ff-bleed',
          name: 'Frame 1',
          type: 'frame-folder' as const,
          visible: true,
          opacity: 1,
          blendMode: 'normal' as const,
          locked: false,
          parentId: null,
          comicFrames: frames,
        },
        layerTreeDelta: {
          added: [],
          removed: [],
          updated: [],
          prevOrder: ['layer-1'],
          nextOrder: ['ff-bleed', 'layer-1'],
          prevActiveLayerId: 'layer-1',
          nextActiveLayerId: 'ff-bleed',
        },
      };
    });

    let hookApi: ReturnType<typeof useShapeAndFillTools> | null = null;
    function Harness() {
      hookApi = useShapeAndFillTools({
        layers: [BASE_LAYER],
        activeLayer: BASE_LAYER,
        activeLayerId: 'layer-1',
        selectedLayerIds: ['layer-1'],
        dimensions,
        colorMode: 'color',
        selection: null,
        getCanvasCoords: (e: any) => ({ x: e.clientX, y: e.clientY }),
        isLayerEffectivelyVisible: () => true,
        getEffectiveOpacity: () => 1,
        updateLayerThumbnail: () => {},
        pushHistoryStep: () => {},
        setActiveLayerId: () => {},
        upsertTextLayer: () => BASE_LAYER,
        createFrameFolder: mockCreateFrameFolder as any,
        divideFrameFolder: () => ({ divided: false }),
      });
      return null;
    }

    toolStoreActions.selectTool('frame');
    toolStoreActions.updateFrameSettings({ mode: 'create' });

    root = createRoot(dom.container);
    act(() => {
      root!.render(<Harness />);
    });

    const targetEl = dom.doc.createElement('div');
    const makeEvt = (x: number, y: number, pointerId = 7) =>
      ({
        pointerId,
        button: 0,
        clientX: x,
        clientY: y,
        shiftKey: false,
        altKey: false,
        currentTarget: targetEl,
        target: targetEl,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      }) as any;

    // 1. Drag from inside canvas up past top edge into pasteboard (y = -120)
    act(() => {
      hookApi!.handleShapeFillPointerDown(makeEvt(100, 400), { x: 100, y: 400 });
    });
    expect(targetEl.hasPointerCapture(7)).toBe(true);

    act(() => {
      hookApi!.handleShapeFillPointerMove(makeEvt(500, -120));
    });
    expect(hookApi!.frameDragPreview).toEqual({
      mode: 'create',
      start: { x: 100, y: 400 },
      end: { x: 500, y: -120 },
    });

    act(() => {
      hookApi!.handleShapeFillPointerUp(makeEvt(500, -120), { x: 500, y: -120 });
    });
    expect(targetEl.hasPointerCapture(7)).toBe(false);
    expect(createdFrames).toHaveLength(1);
    expect(createdFrames[0][0].polygon).toEqual([
      { x: 100, y: -120 },
      { x: 500, y: -120 },
      { x: 500, y: 400 },
      { x: 100, y: 400 },
    ]);

    // 2. Start completely outside top-left pasteboard (-90, -80) and drag onto canvas (420, 360)
    act(() => {
      hookApi!.handleShapeFillPointerDown(makeEvt(-90, -80, 8), { x: -90, y: -80 });
      hookApi!.handleShapeFillPointerUp(makeEvt(420, 360, 8), { x: 420, y: 360 });
    });
    expect(createdFrames).toHaveLength(2);
    expect(createdFrames[1][0].polygon[0]).toEqual({ x: -90, y: -80 });
    expect(createdFrames[1][0].polygon[2]).toEqual({ x: 420, y: 360 });

    // 3. Drag completely in empty pasteboard with zero canvas intersection -> ignored cleanly
    act(() => {
      hookApi!.handleShapeFillPointerDown(makeEvt(-400, -400, 9), { x: -400, y: -400 });
      hookApi!.handleShapeFillPointerUp(makeEvt(-100, -100, 9), { x: -100, y: -100 });
    });
    expect(createdFrames).toHaveLength(2);
  });

  it('constrains the dividing line with Shift and cuts the folder it crosses', async () => {
    const makeFolder = (id: string, x: number): LayerItem => ({
      ...BASE_LAYER,
      id,
      type: 'frame-folder',
      comicFrames: [createRectFrame(id, x, 100, 300, 800)],
    });
    const activeFolder = makeFolder('ff-left', 50);
    const otherFolder = makeFolder('ff-right', 450);
    const divideFrameFolder = vi.fn((..._args: unknown[]) => ({ divided: true }));

    let hookApi: ReturnType<typeof useShapeAndFillTools> | null = null;
    function Harness() {
      hookApi = useShapeAndFillTools({
        layers: [activeFolder, otherFolder],
        activeLayer: activeFolder,
        activeLayerId: 'ff-left',
        selectedLayerIds: ['ff-left'],
        dimensions: { width: 800, height: 1000, dpi: 600 },
        colorMode: 'color',
        selection: null,
        getCanvasCoords: (e: any) => ({ x: e.clientX, y: e.clientY }),
        isLayerEffectivelyVisible: () => true,
        getEffectiveOpacity: () => 1,
        updateLayerThumbnail: () => {},
        pushHistoryStep: () => {},
        setActiveLayerId: () => {},
        upsertTextLayer: () => BASE_LAYER,
        createFrameFolder: vi.fn() as any,
        divideFrameFolder: divideFrameFolder as any,
      });
      return null;
    }

    toolStoreActions.selectTool('frame');
    toolStoreActions.updateFrameSettings({ mode: 'divide', gutterVerticalMm: 2.54, gutterHorizontalMm: 12.7 });
    root = createRoot(dom.container);
    act(() => {
      root!.render(<Harness />);
    });

    const targetEl = dom.doc.createElement('div');
    const makeEvt = (x: number, y: number, shiftKey: boolean) =>
      ({
        pointerId: 7,
        button: 0,
        clientX: x,
        clientY: y,
        shiftKey,
        altKey: false,
        currentTarget: targetEl,
        target: targetEl,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      }) as any;

    act(() => {
      hookApi!.handleShapeFillPointerDown(makeEvt(420, 500, false), { x: 420, y: 500 });
    });
    act(() => {
      hookApi!.handleShapeFillPointerMove(makeEvt(780, 520, true));
    });
    expect(hookApi!.frameDragPreview?.end.y).toBe(500);
    // Later moves are flushed once per animation frame
    await act(async () => {
      hookApi!.handleShapeFillPointerMove(makeEvt(780, 520, false));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(hookApi!.frameDragPreview?.end).toEqual({ x: 780, y: 520 });

    act(() => {
      hookApi!.handleShapeFillPointerUp(makeEvt(780, 520, true), { x: 780, y: 520 });
    });
    expect(divideFrameFolder).toHaveBeenCalledTimes(1);
    const [folderId, start, end, , mode, , gutters] = divideFrameFolder.mock.calls[0] as any[];
    expect(folderId).toBe('ff-right');
    expect(end.y).toBe(start.y);
    expect(mode).toBe('split-folders');
    expect(gutters.verticalPx).toBeCloseTo(60);
    expect(gutters.horizontalPx).toBeCloseTo(300);
  });

  it('bisects a bleed manga frame cleanly with a cut line starting and ending outside the canvas', () => {
    const bleedFrame = createRectFrame('ff-1', -100, -100, 1000, 700, { dpi: 300 });
    const cutStart = { x: -200, y: 250 };
    const cutEnd = { x: 1100, y: 250 };

    expect(doesCutSegmentCrossFrame(bleedFrame, cutStart, cutEnd)).toBe(true);
    const res = bisectComicFrame(bleedFrame, cutStart, cutEnd, 300);
    expect(res).not.toBeNull();
    const [a, b] = res!;
    expect(a.polygon.length).toBeGreaterThanOrEqual(4);
    expect(b.polygon.length).toBeGreaterThanOrEqual(4);
  });

  it('computes valid clamped bake dirty rects for brush strokes entering from off-canvas and skips purely off-canvas strokes', () => {
    // Stroke starting outside left edge (-120, 200) sweeping onto canvas (260, 220)
    const enteringFromLeft = computeClampedBakeDirtyRect(
      { minX: -140, minY: 180, maxX: 280, maxY: 240 },
      800,
      1000,
      16
    );
    expect(enteringFromLeft).not.toBeNull();
    expect(enteringFromLeft!.x).toBe(0);
    expect(enteringFromLeft!.width).toBeGreaterThan(260);

    // Stroke starting outside right edge (940, 200) sweeping onto canvas (640, 220)
    const enteringFromRight = computeClampedBakeDirtyRect(
      { minX: 620, minY: 180, maxX: 960, maxY: 240 },
      800,
      1000,
      16
    );
    expect(enteringFromRight).not.toBeNull();
    expect(enteringFromRight!.x + enteringFromRight!.width).toBe(800);

    // Stroke purely in empty pasteboard (-300..-220) -> returns null (no wasted commit/history)
    const purelyOffCanvas = computeClampedBakeDirtyRect(
      { minX: -300, minY: -300, maxX: -220, maxY: -220 },
      800,
      1000,
      16
    );
    expect(purelyOffCanvas).toBeNull();
  });

  it('supports starting marquee and lasso selections outside the canvas and clears purely off-canvas lassos', () => {
    const dimensions: CanvasDimensions = { width: 800, height: 1000, dpi: 600 };
    let selApi: ReturnType<typeof useSelectionTools> | null = null;

    function Harness() {
      selApi = useSelectionTools({
        layers: [BASE_LAYER],
        activeLayer: BASE_LAYER,
        activeLayerId: 'layer-1',
        selectedLayerIds: ['layer-1'],
        dimensions,
        colorMode: 'color',
        updateLayerThumbnail: () => {},
        pushHistoryStep: () => {},
        showToast: () => {},
      });
      return null;
    }

    root = createRoot(dom.container);
    act(() => {
      root!.render(<Harness />);
    });

    const targetEl = dom.doc.createElement('div');
    const makeEvt = (pointerId = 11) =>
      ({
        pointerId,
        button: 0,
        currentTarget: targetEl,
        target: targetEl,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      }) as any;

    // 1. Marquee rect starting outside top-left (-80, -60) dragging to (300, 250) -> snaps cleanly to (0, 0, 300, 250)
    toolStoreActions.selectTool('select-rect');
    act(() => {
      selApi!.handleSelectionPointerDown(makeEvt(11), { x: -80, y: -60 });
      selApi!.handleSelectionPointerMove({ x: 300, y: 250 });
      selApi!.handleSelectionPointerUp({ x: 300, y: 250 }, makeEvt(11));
    });
    expect(selApi!.selection).toEqual({
      type: 'rect',
      bounds: { x: 0, y: 0, width: 300, height: 250 },
    });

    // 2. Lasso starting outside left edge crossing onto canvas -> preserved
    toolStoreActions.selectTool('select-lasso');
    act(() => {
      selApi!.handleSelectionPointerDown(makeEvt(12), { x: -50, y: 100 });
      selApi!.handleSelectionPointerMove({ x: 200, y: 100 });
      selApi!.handleSelectionPointerMove({ x: 200, y: 260 });
      selApi!.handleSelectionPointerMove({ x: -50, y: 260 });
      selApi!.handleSelectionPointerUp({ x: -50, y: 260 }, makeEvt(12));
    });
    expect(selApi!.selection?.type).toBe('lasso');
    expect(selApi!.selection?.polygon?.length).toBeGreaterThanOrEqual(3);

    // 2b. Every pen position between two events is kept, down to sub-pixel steps (zoomed-in curves)
    const curve = Array.from({ length: 20 }, (_, i) => ({ x: 100 + i, y: 300 + i * i * 0.1 }));
    act(() => {
      selApi!.handleDeselect();
      selApi!.handleSelectionPointerDown(makeEvt(14), { x: 99, y: 300 });
      selApi!.handleSelectionPointerMove(curve[curve.length - 1], curve);
      selApi!.handleSelectionPointerUp(curve[curve.length - 1], makeEvt(14));
    });
    expect(selApi!.selection?.polygon).toEqual([{ x: 99, y: 300 }, ...curve]);

    // 3. Lasso drawn completely off-canvas in empty pasteboard -> clears selection cleanly
    act(() => {
      selApi!.handleSelectionPointerDown(makeEvt(13), { x: -300, y: -300 });
      selApi!.handleSelectionPointerMove({ x: -200, y: -300 });
      selApi!.handleSelectionPointerMove({ x: -200, y: -200 });
      selApi!.handleSelectionPointerUp({ x: -200, y: -200 }, makeEvt(13));
    });
    expect(selApi!.selection).toBeNull();
  });
});
