import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TransformOverlay,
  affineToPerspectiveQuad,
  computeFillCanvasAffine,
  computeFitToCanvasAffine,
  computeOutwardStem,
  getCentroid,
  getMeshBoundaryPolygon,
  getTransformHandleCursor,
  normalizeAngleDeg,
  rotatePointAround,
  shortestAngleDeltaRad,
} from '../../components/TransformOverlay';
import { SelectionOverlay } from '../../components/SelectionOverlay';
import type { CanvasSelection, TransformSession } from '../../types/editor';

vi.mock('../../utils/nativeEngineBridge', async () => {
  const actual = await vi.importActual<typeof import('../../utils/nativeEngineBridge')>(
    '../../utils/nativeEngineBridge'
  );
  return {
    ...actual,
    nativeTransformUpdate: vi.fn().mockResolvedValue(null),
    nativeTransformSwitchMode: vi.fn().mockResolvedValue(null),
  };
});

class TestTextNode {
  public nodeType = 3;
  public nodeName = '#text';
  public parentNode: TestElement | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: TestDocument
  ) {}
}

class TestElement extends EventTarget {
  public nodeType = 1;
  public nodeName: string;
  public tagName: string;
  public namespaceURI = 'http://www.w3.org/1999/xhtml';
  public parentNode: TestElement | null = null;
  public childNodes: Array<TestElement | TestTextNode> = [];
  public style: Record<string, string> = {};
  public attributes = new Map<string, string>();
  public className = '';
  public type = '';

  constructor(
    tag: string,
    public ownerDocument: TestDocument,
    ns?: string
  ) {
    super();
    this.nodeName = ns ? tag : tag.toUpperCase();
    this.tagName = this.nodeName;
    if (ns) this.namespaceURI = ns;
  }

  appendChild<T extends TestElement | TestTextNode>(child: T): T {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild<T extends TestElement | TestTextNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  insertBefore<T extends TestElement | TestTextNode>(
    child: T,
    ref: TestElement | TestTextNode | null
  ): T {
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }

  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val));
    if (name === 'class') this.className = String(val);
    if (name === 'type') this.type = String(val);
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }

  getBoundingClientRect() {
    return {
      left: 0,
      top: 0,
      right: 400,
      bottom: 36,
      width: 400,
      height: 36,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }

  get textContent(): string {
    return this.childNodes
      .map((c) => (c instanceof TestTextNode ? c.nodeValue : c.textContent))
      .join('');
  }

  set textContent(v: string) {
    this.childNodes = [];
    if (v) this.appendChild(new TestTextNode(v, this.ownerDocument));
  }

  override dispatchEvent(event: Event): boolean {
    const path: EventTarget[] = [];
    let cur: TestElement | null = this;
    while (cur) {
      path.push(cur);
      cur = cur.parentNode;
    }
    path.push(this.ownerDocument);
    if (this.ownerDocument.defaultView && this.ownerDocument.defaultView instanceof EventTarget) {
      path.push(this.ownerDocument.defaultView);
    }
    Object.defineProperty(event, 'target', { value: this, configurable: true });
    for (const node of path) {
      Object.defineProperty(event, 'currentTarget', { value: node, configurable: true });
      EventTarget.prototype.dispatchEvent.call(node, event);
      if (event.cancelBubble) break;
    }
    return !event.defaultPrevented;
  }
}

class TestDocument extends EventTarget {
  public nodeType = 9;
  public activeElement: TestElement | null = null;
  public defaultView: unknown = null;
  public documentElement: TestElement;
  public body: TestElement;

  constructor() {
    super();
    this.documentElement = new TestElement('html', this);
    this.body = new TestElement('body', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): TestElement {
    return new TestElement(tag, this);
  }

  createElementNS(ns: string, tag: string): TestElement {
    return new TestElement(tag, this, ns);
  }

  createTextNode(text: string): TestTextNode {
    return new TestTextNode(text, this);
  }

  createComment(): TestTextNode {
    return new TestTextNode('', this);
  }
}

function findAll(root: TestElement, pred: (el: TestElement) => boolean): TestElement[] {
  const out: TestElement[] = [];
  const walk = (node: TestElement | TestTextNode) => {
    if (node instanceof TestElement) {
      if (pred(node)) out.push(node);
      for (const child of node.childNodes) walk(child);
    }
  };
  walk(root);
  return out;
}

function findByTestId(root: TestElement, testId: string): TestElement | undefined {
  return findAll(root, (el) => el.getAttribute('data-testid') === testId)[0];
}

function makePointerEvent(
  type: string,
  opts: {
    clientX: number;
    clientY: number;
    button?: number;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    pointerType?: string;
  }
): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(ev, {
    clientX: { value: opts.clientX, configurable: true },
    clientY: { value: opts.clientY, configurable: true },
    button: { value: opts.button ?? 0, configurable: true },
    shiftKey: { value: Boolean(opts.shiftKey), configurable: true },
    ctrlKey: { value: Boolean(opts.ctrlKey), configurable: true },
    metaKey: { value: false, configurable: true },
    altKey: { value: false, configurable: true },
    pointerType: { value: opts.pointerType ?? 'mouse', configurable: true },
    pointerId: { value: 1, configurable: true },
  });
  return ev;
}

function clickElement(el: TestElement) {
  const ev = new Event('click', { bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
}

function makeBaseSession(overrides?: Partial<TransformSession>): TransformSession {
  const bounds = { x: 100, y: 100, width: 200, height: 100 };
  return {
    active: true,
    layerId: 'layer-1',
    bounds,
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    rotation: 0,
    flipH: false,
    flipV: false,
    mode: 'affine',
    perspectiveQuad: [
      { x: 100, y: 100 },
      { x: 300, y: 100 },
      { x: 300, y: 200 },
      { x: 100, y: 200 },
    ],
    meshCols: 3,
    meshRows: 3,
    meshPoints: [
      [
        { x: 100, y: 100 },
        { x: 200, y: 100 },
        { x: 300, y: 100 },
      ],
      [
        { x: 100, y: 150 },
        { x: 200, y: 150 },
        { x: 300, y: 150 },
      ],
      [
        { x: 100, y: 200 },
        { x: 200, y: 200 },
        { x: 300, y: 200 },
      ],
    ],
    puppet: {
      pins: [],
      selectedPinId: null,
      rigidity: 'normal',
      density: 'normal',
      expansion: 6,
      showMesh: true,
    },
    cage: {
      phase: 'deform',
      closed: true,
      points: [
        { id: 'c0', restX: 100, restY: 100, x: 100, y: 100 },
        { id: 'c1', restX: 300, restY: 100, x: 300, y: 100 },
        { id: 'c2', restX: 300, restY: 200, x: 300, y: 200 },
        { id: 'c3', restX: 100, restY: 200, x: 100, y: 200 },
      ],
      selectedPointId: null,
      showCage: true,
    },
    ...overrides,
  };
}

describe('TransformOverlay geometry helpers', () => {
  it('normalizes angles cleanly to (-180, 180] and computes shortest angular deltas across ±180°', () => {
    expect(normalizeAngleDeg(0)).toBe(0);
    expect(normalizeAngleDeg(270)).toBe(-90);
    expect(normalizeAngleDeg(-270)).toBe(90);
    expect(normalizeAngleDeg(180)).toBe(180);
    expect(normalizeAngleDeg(-180)).toBe(180);

    const delta = shortestAngleDeltaRad((-175 * Math.PI) / 180, (175 * Math.PI) / 180);
    expect((delta * 180) / Math.PI).toBeCloseTo(10, 5);
  });

  it('computes outward stem pointing away from centroid even for flipped quads', () => {
    const center = { x: 200, y: 150 };
    const normalStem = computeOutwardStem({ x: 100, y: 100 }, { x: 300, y: 100 }, center, 28);
    expect(normalStem.tip.x).toBeCloseTo(200, 4);
    expect(normalStem.tip.y).toBeCloseTo(72, 4);

    // Reversed edge order still points outward (upward, y < 100)
    const reversedStem = computeOutwardStem({ x: 300, y: 100 }, { x: 100, y: 100 }, center, 28);
    expect(reversedStem.tip.x).toBeCloseTo(200, 4);
    expect(reversedStem.tip.y).toBeCloseTo(72, 4);
  });

  it('extracts mesh boundary polygon and rotates points around centroid', () => {
    const s = makeBaseSession();
    const poly = getMeshBoundaryPolygon(s.meshPoints!);
    expect(poly).toHaveLength(8);
    const c = getCentroid(poly);
    expect(c.x).toBeCloseTo(200, 4);
    expect(c.y).toBeCloseTo(150, 4);

    const rotated = rotatePointAround({ x: 300, y: 150 }, c, Math.PI / 2);
    expect(rotated.x).toBeCloseTo(200, 4);
    expect(rotated.y).toBeCloseTo(250, 4);
  });

  it('computes rotation-aware resize handle cursors', () => {
    expect(getTransformHandleCursor('n', 0, 0, false, false)).toBe('ns-resize');
    expect(getTransformHandleCursor('e', 0, 0, false, false)).toBe('ew-resize');
    expect(getTransformHandleCursor('n', 90, 0, false, false)).toBe('ew-resize');
    expect(getTransformHandleCursor('nw', 0, 0, false, false)).toBe('nwse-resize');
    expect(getTransformHandleCursor('nw', 0, 0, true, false)).toBe('nesw-resize');
  });
});

describe('TransformOverlay unobtrusive toolbar and universal rotation', () => {
  let doc: TestDocument;
  let win: EventTarget & { innerWidth: number; innerHeight: number; document: TestDocument };
  let container: TestElement;
  let root: Root | null = null;
  const origDocument = (globalThis as any).document;
  const origWindow = (globalThis as any).window;
  const origHTMLElement = (globalThis as any).HTMLElement;
  const origHTMLIFrameElement = (globalThis as any).HTMLIFrameElement;
  const origElement = (globalThis as any).Element;
  const origNode = (globalThis as any).Node;
  const origActEnv = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    doc = new TestDocument();
    class HTMLIFrameElementShim extends TestElement {}
    win = Object.assign(new EventTarget(), {
      innerWidth: 1280,
      innerHeight: 720,
      document: doc,
      HTMLElement: TestElement,
      HTMLIFrameElement: HTMLIFrameElementShim,
      Element: TestElement,
      Node: TestElement,
      navigator: {},
    });
    doc.defaultView = win;
    (globalThis as any).document = doc;
    (globalThis as any).window = win;
    (globalThis as any).HTMLElement = TestElement;
    (globalThis as any).HTMLIFrameElement = HTMLIFrameElementShim;
    (globalThis as any).Element = TestElement;
    (globalThis as any).Node = TestElement;
    container = doc.createElement('div');
    doc.body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    (globalThis as any).document = origDocument;
    (globalThis as any).window = origWindow;
    (globalThis as any).HTMLElement = origHTMLElement;
    (globalThis as any).HTMLIFrameElement = origHTMLIFrameElement;
    (globalThis as any).Element = origElement;
    (globalThis as any).Node = origNode;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = origActEnv;
  });

  it('portals the Transform toolbar to document.body outside the artboard so it never covers handles', () => {
    const session = makeBaseSession();
    act(() => {
      root!.render(
        <TransformOverlay
          session={session}
          zoom={1}
          rotation={0}
          onUpdateSession={() => {}}
          onApply={() => {}}
          onCancel={() => {}}
        />
      );
    });

    // Toolbar is NOT inside the artboard overlay container
    expect(findByTestId(container, 'transform-floating-toolbar')).toBeUndefined();
    // Toolbar IS portaled onto document.body and viewport-anchored at bottom-10
    const toolbar = findByTestId(doc.body, 'transform-floating-toolbar');
    expect(toolbar).toBeDefined();
    expect(toolbar!.className).toContain('fixed');
    expect(toolbar!.className).toContain('bottom-10');
    expect(toolbar!.getAttribute('data-native-occluder')).toBe('true');

    // Both the dedicated top rotate handle and outside-box rotate backdrop exist inside the artboard
    expect(findByTestId(container, 'transform-rotate-handle')).toBeDefined();
    expect(findByTestId(container, 'transform-rotate-backdrop')).toBeDefined();
  });

  it('rotates Free (affine) transform by dragging anywhere outside the bounding box and snaps with Shift', () => {
    let cur = makeBaseSession();
    const render = () => {
      root!.render(
        <TransformOverlay
          session={cur}
          zoom={1}
          rotation={0}
          onUpdateSession={(updater) => {
            cur = updater(cur);
          }}
          onApply={() => {}}
          onCancel={() => {}}
        />
      );
    };
    act(render);

    const backdrop = findByTestId(container, 'transform-rotate-backdrop')!;
    // Center is (200, 150). Start right of center at (350, 150) -> 0°, drag to (200, 300) -> +90°
    act(() => {
      backdrop.dispatchEvent(makePointerEvent('pointerdown', { clientX: 350, clientY: 150 }));
    });
    // While actively interacting, toolbar ghosts and passes pointer events through
    const toolbarWhileDragging = findByTestId(doc.body, 'transform-floating-toolbar')!;
    expect(toolbarWhileDragging.className).toContain('pointer-events-none');

    act(() => {
      win.dispatchEvent(makePointerEvent('pointermove', { clientX: 200, clientY: 300 }));
    });
    expect(cur.rotation).toBeCloseTo(90, 4);

    // Shift snaps to nearest 15° increment (angle ~37° -> 30° or 45°)
    act(() => {
      win.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 320, clientY: 240, shiftKey: true })
      );
    });
    expect(cur.rotation % 15).toBeCloseTo(0, 5);

    act(() => {
      win.dispatchEvent(makePointerEvent('pointerup', { clientX: 320, clientY: 240 }));
    });
    expect(findByTestId(doc.body, 'transform-floating-toolbar')!.className).toContain(
      'pointer-events-auto'
    );
  });

  it('distorts a corner with Ctrl+drag in Free Transform and keeps the other corners', () => {
    for (const flipH of [false, true]) {
      let cur = makeBaseSession({ flipH });
      act(() => {
        root!.render(
          <TransformOverlay
            session={cur}
            zoom={1}
            rotation={0}
            onUpdateSession={(updater) => {
              cur = updater(cur);
            }}
            onApply={() => {}}
            onCancel={() => {}}
          />
        );
      });
      const before = affineToPerspectiveQuad(cur);
      const handle = findByTestId(container, 'transform-handle-ne')!;
      act(() => {
        handle.dispatchEvent(
          makePointerEvent('pointerdown', { clientX: 300, clientY: 100, ctrlKey: true })
        );
      });
      expect(cur.mode).toBe('affine');
      act(() => {
        win.dispatchEvent(makePointerEvent('pointermove', { clientX: 340, clientY: 70 }));
        win.dispatchEvent(makePointerEvent('pointerup', { clientX: 340, clientY: 70 }));
      });
      expect(cur.mode).toBe('perspective');
      // The picture's own left side is on the right when flipped
      const moved = flipH ? 0 : 1;
      expect(before[moved]).toEqual({ x: 300, y: 100 });
      expect(cur.perspectiveQuad).toEqual(
        before.map((p, i) => (i === moved ? { x: 340, y: 70 } : p))
      );
    }
  });

  it('rotates Perspective, Mesh, and closed Cage transforms by dragging outside the box', () => {
    for (const mode of ['perspective', 'mesh', 'cage'] as const) {
      let cur = makeBaseSession({ mode });
      act(() => {
        root!.render(
          <TransformOverlay
            session={cur}
            zoom={1}
            rotation={0}
            onUpdateSession={(updater) => {
              cur = updater(cur);
            }}
            onApply={() => {}}
            onCancel={() => {}}
          />
        );
      });

      const backdrop = findByTestId(container, 'transform-rotate-backdrop');
      expect(backdrop, `backdrop missing for mode=${mode}`).toBeDefined();

      // Rotate +90° around centroid (200, 150): (100, 100) -> (250, 50)
      act(() => {
        backdrop!.dispatchEvent(makePointerEvent('pointerdown', { clientX: 350, clientY: 150 }));
        win.dispatchEvent(makePointerEvent('pointermove', { clientX: 200, clientY: 300 }));
        win.dispatchEvent(makePointerEvent('pointerup', { clientX: 200, clientY: 300 }));
      });

      if (mode === 'perspective') {
        expect(cur.perspectiveQuad![0].x).toBeCloseTo(250, 3);
        expect(cur.perspectiveQuad![0].y).toBeCloseTo(50, 3);
      } else if (mode === 'mesh') {
        expect(cur.meshPoints![0][0].x).toBeCloseTo(250, 3);
        expect(cur.meshPoints![0][0].y).toBeCloseTo(50, 3);
      } else {
        expect(cur.cage!.points[0].x).toBeCloseTo(250, 3);
        expect(cur.cage!.points[0].y).toBeCloseTo(50, 3);
      }
    }
  });

  it('supports 90° CW / CCW quick rotate toolbar buttons across all modes including Puppet', () => {
    let cur = makeBaseSession({ mode: 'puppet' });
    act(() => {
      root!.render(
        <TransformOverlay
          session={cur}
          zoom={1}
          rotation={0}
          onUpdateSession={(updater) => {
            cur = updater(cur);
          }}
          onApply={() => {}}
          onCancel={() => {}}
        />
      );
    });

    const toolbar = findByTestId(doc.body, 'transform-floating-toolbar')!;
    const cwBtn = findAll(
      toolbar,
      (el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Rotate 90° Clockwise'
    )[0];
    expect(cwBtn).toBeDefined();

    act(() => {
      clickElement(cwBtn);
    });
    expect(cur.puppet?.pins).toHaveLength(1);
    expect(cur.puppet!.pins[0].rotation).toBeCloseTo(Math.PI / 2, 4);
  });

  it('keeps the opposite edge anchored when resizing a 90°-rotated affine box', () => {
    // Center = (200, 150), w = 200, h = 100, rotation = 90°
    // Local +X ('e') points down (+Y in doc), local -X ('w') points up (-Y in doc)
    // West edge center is at (200, 50), East edge center is at (200, 250)
    let cur = makeBaseSession({ rotation: 90 });
    act(() => {
      root!.render(
        <TransformOverlay
          session={cur}
          zoom={1}
          rotation={0}
          onUpdateSession={(updater) => {
            cur = updater(cur);
          }}
          onApply={() => {}}
          onCancel={() => {}}
        />
      );
    });

    const eastHandle = findByTestId(container, 'transform-handle-e')!;
    // Drag east handle downward by +40 doc px -> width becomes 240, center moves +20 in doc Y to (200, 170)
    // West edge stays anchored at y = 170 - 120 = 50!
    act(() => {
      eastHandle.dispatchEvent(makePointerEvent('pointerdown', { clientX: 200, clientY: 250 }));
      win.dispatchEvent(makePointerEvent('pointermove', { clientX: 200, clientY: 290 }));
      win.dispatchEvent(makePointerEvent('pointerup', { clientX: 200, clientY: 290 }));
    });

    expect(cur.width).toBeCloseTo(240, 3);
    const newCx = cur.x + cur.width * 0.5;
    const newCy = cur.y + cur.height * 0.5;
    expect(newCx).toBeCloseTo(200, 3);
    expect(newCy).toBeCloseTo(170, 3);
  });

  it('disables outside-rotate backdrop during navigation modifiers so canvas pan/rotate passes through', () => {
    const session = makeBaseSession();
    act(() => {
      root!.render(
        <TransformOverlay
          session={session}
          zoom={1}
          rotation={0}
          isNavigationActive={true}
          onUpdateSession={() => {}}
          onApply={() => {}}
          onCancel={() => {}}
        />
      );
    });
    expect(findByTestId(container, 'transform-rotate-backdrop')).toBeUndefined();
  });

  it('hides SelectionOverlay action bar when hideActionBar is true so it does not overlap Transform toolbar', () => {
    const sel: CanvasSelection = {
      type: 'rect',
      bounds: { x: 10, y: 10, width: 100, height: 100 },
    };
    act(() => {
      root!.render(
        <SelectionOverlay
          selection={sel}
          dimensions={{ width: 800, height: 600 }}
          zoom={1}
          hideActionBar={true}
          onDeselect={() => {}}
          onTransformSelection={() => {}}
          onFillScreentone={() => {}}
          onFillColor={() => {}}
          onClearSelection={() => {}}
          onInvertSelection={() => {}}
        />
      );
    });

    const occluders = findAll(doc.body, (el) => el.getAttribute('data-native-occluder') === 'true');
    expect(occluders).toHaveLength(0);
  });

  it('computes proportional Fit to Canvas and Fill Canvas bounds and applies them from toolbar buttons', () => {
    // Oversized 1200x1200 imported image on a 1000x1000 canvas
    expect(computeFitToCanvasAffine({ width: 1200, height: 1200 }, { width: 1000, height: 1000 })).toEqual({
      x: 0,
      y: 0,
      width: 1000,
      height: 1000,
    });
    // Wide 1600x800 image on a 1000x1000 canvas
    expect(computeFitToCanvasAffine({ width: 1600, height: 800 }, { width: 1000, height: 1000 })).toEqual({
      x: 0,
      y: 250,
      width: 1000,
      height: 500,
    });
    expect(computeFillCanvasAffine({ width: 1600, height: 800 }, { width: 1000, height: 1000 })).toEqual({
      x: -500,
      y: 0,
      width: 2000,
      height: 1000,
    });

    let cur = makeBaseSession({
      bounds: { x: -100, y: -100, width: 1200, height: 1200 },
      x: -100,
      y: -100,
      width: 1200,
      height: 1200,
      rotation: 15,
    });
    const render = () => {
      root!.render(
        <TransformOverlay
          session={cur}
          dimensions={{ width: 1000, height: 1000 }}
          zoom={1}
          rotation={0}
          onUpdateSession={(updater) => {
            cur = updater(cur);
          }}
          onApply={() => {}}
          onCancel={() => {}}
        />
      );
    };
    act(render);

    expect(findByTestId(doc.body, 'transform-size-readout')?.textContent).toBe('1200×1200');

    const fitBtn = findByTestId(doc.body, 'transform-fit-canvas-btn')!;
    expect(fitBtn).toBeDefined();
    act(() => {
      clickElement(fitBtn);
    });
    expect(cur.x).toBeCloseTo(0, 4);
    expect(cur.y).toBeCloseTo(0, 4);
    expect(cur.width).toBeCloseTo(1000, 4);
    expect(cur.height).toBeCloseTo(1000, 4);
    expect(cur.rotation).toBe(0);

    act(render);
    expect(findByTestId(doc.body, 'transform-size-readout')?.textContent).toBe('1000×1000');
  });
});
