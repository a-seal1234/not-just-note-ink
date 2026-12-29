import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentTab, LayerItem } from '../types/editor';
import { DEFAULT_APP_SETTINGS } from '../types/settings';
import { useDocumentStore, useToolStore, useUiStore } from '../stores';

const mockBridge = vi.hoisted(() => ({
  nativeActive: true,
  EYEDROPPER_OPTIONS_CHANGE_EVENT: 'ink:eyedropper-options-changed',
  pushNativePenSamples: vi.fn(async () => true),
  pushNativeTouchSamples: vi.fn(async () => true),
  setNativePolicy: vi.fn(async () => {}),
  syncNativeFullBrushConfig: vi.fn(async () => {}),
  flushNativeActiveStroke: vi.fn(),
  dispatchEyedropperLoupe: vi.fn(),
  canNativeEngineHandleBrush: vi.fn(() => true),
  classifyNativeTool: vi.fn(() => 0),
  isNativeStrokeTool: vi.fn((tool: string) => tool === 'brush' || tool === 'eraser'),
}));

vi.mock('../utils/nativeEngineBridge', () => mockBridge);

const mockEngineTransport = vi.hoisted(() => ({
  isWebEngineMode: vi.fn(() => true),
}));

vi.mock('../utils/engineTransport', () => mockEngineTransport);

import { PdfLinkedOverlay } from '../components/PdfLinkedOverlay';
import { PdfTextLayerOverlay } from '../components/PdfTextLayerOverlay';
import { useCanvasPointerHandlers } from '../components/canvasArea/useCanvasPointerHandlers';
import { useCanvasNavigation } from '../hooks/useCanvasNavigation';

// Minimal DOM shim for react-dom/client in Vitest node environment
class FakeEventTarget {
  private listeners = new Map<string, Set<Function>>();
  addEventListener(type: string, cb: Function) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }
  removeEventListener(type: string, cb: Function) {
    this.listeners.get(type)?.delete(cb);
  }
  dispatchEvent(ev: any) {
    const set = this.listeners.get(ev.type);
    if (set) {
      for (const cb of Array.from(set)) cb(ev);
    }
    return true;
  }
}

class FakeElement extends FakeEventTarget {
  tagName: string;
  nodeType = 1;
  childNodes: any[] = [];
  parentNode: any = null;
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  ownerDocument: FakeDocument;
  private captured = new Set<number>();

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }
  appendChild(child: any) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild(child: any) {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, v);
  }
  getAttribute(k: string) {
    return this.attributes.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attributes.delete(k);
  }
  setPointerCapture(id: number) {
    this.captured.add(id);
  }
  hasPointerCapture(id: number) {
    return this.captured.has(id);
  }
  releasePointerCapture(id: number) {
    this.captured.delete(id);
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 1024, height: 768, right: 1024, bottom: 768, x: 0, y: 0 };
  }
  closest() {
    return null;
  }
  contains(node: any) {
    return node === this || this.childNodes.includes(node);
  }
}

class FakeDocument extends FakeEventTarget {
  nodeType = 9;
  defaultView: any;
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: any = null;
  constructor(win: any) {
    super();
    this.defaultView = win;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new FakeElement(tag, this);
  }
  createTextNode(text: string) {
    return { nodeType: 3, nodeValue: text, parentNode: null, ownerDocument: this };
  }
  createComment(text: string) {
    return { nodeType: 8, nodeValue: text, parentNode: null, ownerDocument: this };
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
}

function makePdfDoc(): DocumentTab {
  return {
    id: 'doc-pdf-hit',
    name: 'PDF Hit Test',
    dimensions: { width: 918, height: 1188, dpi: 108 },
    colorMode: 'color',
    layers: [
      {
        id: 'layer-1-doc-pdf-hit',
        name: 'Layer 1',
        type: 'raster',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        parentId: null,
      },
      {
        id: 'pdf-page-1',
        name: 'PDF Page 1',
        type: 'pdf-linked',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: true,
        parentId: null,
        pdfLinked: {
          sourceId: 'src-pdf-1',
          pageIndex: 0,
          cropRect: null,
          transform: null,
          opacity: 1,
          blendMode: 'normal',
          renderBg: 'opaque',
        },
      },
      {
        id: 'bg-doc-pdf-hit',
        name: 'Background',
        type: 'raster',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: true,
        parentId: null,
      },
    ],
    activeLayerId: 'layer-1-doc-pdf-hit',
    perspectiveRuler: null,
    straightRuler: null,
    animation: null,
    defaultFrequency: 60,
    workTimeMs: 0,
  };
}

function makePointerEvent(
  overrides: Omit<Partial<React.PointerEvent<HTMLElement>>, 'currentTarget'> & { currentTarget: any }
): React.PointerEvent<HTMLElement> {
  return {
    pointerId: 7,
    pointerType: 'pen',
    isPrimary: true,
    button: 0,
    buttons: 1,
    clientX: 459,
    clientY: 594,
    pressure: 0.75,
    tiltX: 0,
    tiltY: 0,
    twist: 0,
    width: 1,
    height: 1,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    timeStamp: performance.now(),
    defaultPrevented: false,
    preventDefault() {
      (this as any).defaultPrevented = true;
    },
    stopPropagation() {},
    nativeEvent: {
      pointerId: overrides.pointerId ?? 7,
      pointerType: overrides.pointerType ?? 'pen',
      getCoalescedEvents: () => [],
      getPredictedEvents: () => [],
    },
    ...overrides,
  } as unknown as React.PointerEvent<HTMLElement>;
}

describe('PDF overlay pointer-events isolation & pen stroke over PDF page', () => {
  let origDocument: any;
  let origWindow: any;
  let origActFlag: any;
  let fakeDoc: FakeDocument;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    origDocument = (globalThis as any).document;
    origWindow = (globalThis as any).window;
    origActFlag = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    const fakeWin = new FakeEventTarget();
    (fakeWin as any).devicePixelRatio = 1;
    (fakeWin as any).innerWidth = 1024;
    (fakeWin as any).innerHeight = 768;
    (fakeWin as any).HTMLIFrameElement = class HTMLIFrameElement {};
    (fakeWin as any).addEventListener = FakeEventTarget.prototype.addEventListener.bind(fakeWin);
    (fakeWin as any).removeEventListener = FakeEventTarget.prototype.removeEventListener.bind(fakeWin);
    fakeDoc = new FakeDocument(fakeWin);
    (globalThis as any).document = fakeDoc;
    (globalThis as any).window = fakeWin;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

    useUiStore.setState({
      isResizeCanvasModalOpen: false,
      isDrawing: false,
      appSettings: {
        ...DEFAULT_APP_SETTINGS,
        touchPanOnly: true,
      },
    });
    useToolStore.setState({ tool: 'brush' });
    const doc = makePdfDoc();
    useDocumentStore.setState({
      documents: [doc],
      activeDocumentId: doc.id,
      activeLayerId: doc.activeLayerId,
    });
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    (globalThis as any).document = origDocument;
    (globalThis as any).window = origWindow;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = origActFlag;
  });

  it('keeps PdfLinkedOverlay and PdfTextLayerOverlay (and all descendant spans) inert when textSelectEnabled is false', () => {
    const doc = makePdfDoc();
    const layers: LayerItem[] = doc.layers;
    const spans = {
      'src-pdf-1:0': [
        { text: 'Center Span', rect: [100, 300, 400, 60] as [number, number, number, number], pageIndex: 0 },
      ],
    };
    const pageSizes = { 'src-pdf-1:0': { widthPt: 612, heightPt: 792 } };

    const underlayHtml = renderToStaticMarkup(
      <PdfLinkedOverlay
        docId={doc.id}
        layers={layers}
        dimensions={doc.dimensions}
        pan={{ x: 0, y: 0 }}
        zoom={1}
        rotation={0}
        flipX={false}
        flipY={false}
        placement="underlay"
      />
    );
    expect(underlayHtml).toContain('data-testid="pdf-linked-overlay-underlay"');
    expect(underlayHtml).toContain('pointer-events-none');
    expect(underlayHtml).toContain('[&amp;_*]:pointer-events-none');
    expect(underlayHtml).not.toContain('pointer-events-auto');

    const overlayHtml = renderToStaticMarkup(
      <PdfLinkedOverlay
        docId={doc.id}
        layers={layers}
        dimensions={doc.dimensions}
        pan={{ x: 0, y: 0 }}
        zoom={1}
        rotation={0}
        flipX={false}
        flipY={false}
        placement="overlay"
      />
    );
    // Typical PDF notebook stack [Layer 1, PDF Page, Background] renders PDF as underlay only.
    expect(overlayHtml).toBe('');

    const textHtmlOff = renderToStaticMarkup(
      <PdfTextLayerOverlay
        docId={doc.id}
        layers={layers}
        dimensions={doc.dimensions}
        textSelectEnabled={false}
        pageSizes={pageSizes}
        initialSpans={spans}
      />
    );
    expect(textHtmlOff).toContain('pointer-events-none');
    expect(textHtmlOff).toContain('[&amp;_*]:pointer-events-none');
    expect(textHtmlOff).not.toContain('pointer-events-auto');
    expect(textHtmlOff).not.toContain('pointer-events:auto');
    expect(textHtmlOff).toContain('Center Span');
  });

  it('routes a pen hover + stroke starting directly inside the PDF page center through the native pen bridge', async () => {
    const doc = makePdfDoc();
    let handlers!: ReturnType<typeof useCanvasPointerHandlers>;
    let vpEl!: FakeElement;

    const Harness = () => {
      const vpRef = useRef<HTMLDivElement | null>(null);
      vpEl = fakeDoc.createElement('div');
      vpRef.current = vpEl as any;
      const navigation = useCanvasNavigation({
        dimensions: doc.dimensions,
        activeDocumentId: doc.id,
        appView: 'workspace',
      });
      handlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: doc.dimensions,
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        navigation,
        pan: { x: 459, y: 594 },
        zoom: 1,
        rotation: 0,
        flipX: false,
        flipY: false,
        isSpaceDown: false,
        quickPalettePos: null,
        setQuickPalettePos: () => {},
        setIsResizingBrush: () => {},
        resizeOriginRef: { current: { clientX: 0, clientY: 0 } },
        resizeStartSettingsRef: { current: { size: 12, hardness: 1 } },
        onStartPan: () => {},
        onStartRotate: () => {},
        onPointerDown: () => {},
        onPointerMove: () => {},
        onPointerUp: () => {},
        nativeCanvasActive: true,
        nativeStrokeOwned: true,
        activeLayer: doc.layers[0],
        isMaskMode: false,
      });
      return null;
    };

    const host = fakeDoc.createElement('div');
    fakeDoc.body.appendChild(host);
    root = createRoot(host as any);
    await act(async () => {
      root!.render(<Harness />);
    });

    const surfaceEl = fakeDoc.createElement('div');
    surfaceEl.setAttribute('data-testid', 'canvas-interaction-surface');

    // Hover over PDF center (phase 0)
    await act(async () => {
      handlers.handleCanvasPointerMove(
        makePointerEvent({
          currentTarget: surfaceEl,
          clientX: 459,
          clientY: 594,
          buttons: 0,
          pressure: 0,
        })
      );
      await Promise.resolve();
    });

    // Pen down -> drag -> up directly inside PDF center (phases 1 -> 2 -> 3)
    await act(async () => {
      handlers.handleCanvasPointerDown(
        makePointerEvent({
          currentTarget: surfaceEl,
          clientX: 459,
          clientY: 594,
          buttons: 1,
          pressure: 0.75,
        })
      );
      await Promise.resolve();
    });
    await act(async () => {
      handlers.handleCanvasPointerMove(
        makePointerEvent({
          currentTarget: surfaceEl,
          clientX: 495,
          clientY: 612,
          buttons: 1,
          pressure: 0.75,
        })
      );
      await Promise.resolve();
    });
    await act(async () => {
      handlers.handleCanvasPointerUp(
        makePointerEvent({
          currentTarget: surfaceEl,
          clientX: 495,
          clientY: 612,
          buttons: 0,
          pressure: 0,
        })
      );
      await Promise.resolve();
    });

    const phases = mockBridge.pushNativePenSamples.mock.calls.flatMap((call: any[]) =>
      (call[0] as Array<{ phase: number }>).map((s) => s.phase)
    );
    expect(phases).toContain(1);
    expect(phases).toContain(2);
    expect(phases).toContain(3);
  });
});
