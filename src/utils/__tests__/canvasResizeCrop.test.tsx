import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CanvasResizeDraft,
  applyAnchorToDraft,
  applyCropXToDraft,
  applyCropYToDraft,
  applyFitBoundsToDraft,
  applyHeightToDraft,
  applyLockRatioToggleToDraft,
  applyRatioPresetToDraft,
  applyResetCropToDraft,
  applyScaleContentToggleToDraft,
  applySwapDimensionsToDraft,
  applyWidthToDraft,
  computeCropOriginForAnchor,
  createCropRectFromDrag,
  createInitialCanvasResizeDraft,
  cycleCropGridMode,
  draftToResizeCanvasOptions,
  getRotatedResizeCursor,
  isCropModified,
  moveCropRect,
  nudgeCropDraft,
  resizeCropRectByHandle,
} from '../canvasResizeCrop';
import { sanitizeCanvasResize } from '../collabSyncUtils';
import { useLayerResize } from '../../hooks/layerManager/useLayerResize';
import { CanvasDimensions, LayerItem } from '../../types/editor';
import { ResizeCanvasOptions } from '../../types/settings';
import { uiStoreActions, useUiStore } from '../../stores';
import { ResizeCanvasModal } from '../../components/ResizeCanvasModal';
import {
  CanvasResizeMarqueeBackdrop,
  CanvasResizeOverlay,
} from '../../components/CanvasResizeOverlay';

// ---------------------------------------------------------------------------
// Minimal DOM shim matching the repo's node-environment React test setup
// ---------------------------------------------------------------------------

class MiniText {
  nodeType = 3;
  nodeName = '#text';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniComment {
  nodeType = 8;
  nodeName = '#comment';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniStyle {
  private map = new Map<string, string>();
  [key: string]: unknown;
  setProperty(k: string, v: string) {
    this.map.set(k, String(v));
    this[k] = String(v);
  }
  getPropertyValue(k: string): string {
    return this.map.get(k) ?? (typeof this[k] === 'string' ? (this[k] as string) : '');
  }
  removeProperty(k: string) {
    this.map.delete(k);
    delete this[k];
  }
}

class MiniEl extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: MiniEl | null = null;
  childNodes: Array<MiniEl | MiniText | MiniComment> = [];
  style = new MiniStyle();
  className = '';
  disabled = false;
  type = '';
  clientWidth = 1000;
  clientHeight = 800;
  attrs = new Map<string, string>();
  private _value = '';

  constructor(
    tag: string,
    public ownerDocument: MiniDoc,
    namespaceURI = 'http://www.w3.org/1999/xhtml'
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
    this.namespaceURI = namespaceURI;
  }

  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v);
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.childNodes
      .map((c) =>
        c instanceof MiniText ? c.nodeValue : c instanceof MiniEl ? c.textContent : ''
      )
      .join('');
  }
  set textContent(val: string) {
    this.childNodes = val ? [new MiniText(val, this.ownerDocument)] : [];
  }

  getBoundingClientRect() {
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
    };
  }

  setPointerCapture() {}
  hasPointerCapture() {
    return false;
  }
  releasePointerCapture() {}
  getContext() {
    return null;
  }

  focus() {
    this.ownerDocument.activeElement = this;
    this.dispatchEvent(new Event('focus', { bubbles: false }));
    this.dispatchEvent(new Event('focusin', { bubbles: true }));
  }

  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    this.dispatchEvent(new Event('blur', { bubbles: false }));
    this.dispatchEvent(new Event('focusout', { bubbles: true }));
  }

  matchesSimpleSelector(sel: string): boolean {
    const trimmed = sel.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('[')) {
      const m = trimmed.match(/^\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/);
      if (!m) return false;
      const attrVal = this.getAttribute(m[1]);
      if (m[2] === undefined) return attrVal !== null;
      return attrVal === m[2];
    }
    return this.tagName === trimmed.toUpperCase();
  }

  closest(selectorList: string): MiniEl | null {
    const selectors = selectorList.split(',').map((s) => s.trim());
    let cur: MiniEl | null = this;
    while (cur) {
      if (selectors.some((sel) => cur!.matchesSimpleSelector(sel))) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  appendChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  insertBefore<T extends MiniEl | MiniText | MiniComment>(
    node: T,
    ref: MiniEl | MiniText | MiniComment | null
  ): T {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, node);
    else this.childNodes.push(node);
    return node;
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'type') this.type = String(v);
    if (k === 'value') this._value = String(v);
    if (k === 'disabled') this.disabled = true;
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === 'disabled') this.disabled = false;
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    for (const c of this.childNodes) {
      if (c === target) return true;
      if (c instanceof MiniEl && c.contains(target)) return true;
    }
    return false;
  }

  override dispatchEvent(event: Event): boolean {
    if (!event.target) {
      Object.defineProperty(event, 'target', { value: this, configurable: true });
    }
    let cur: MiniEl | null = this;
    while (cur) {
      Object.defineProperty(event, 'currentTarget', { value: cur, configurable: true });
      EventTarget.prototype.dispatchEvent.call(cur, event);
      if (!event.bubbles || event.cancelBubble) break;
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }

  findAll(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = [];
    const walk = (node: MiniEl | MiniText | MiniComment) => {
      if (node instanceof MiniEl) {
        if (pred(node)) out.push(node);
        for (const child of node.childNodes) walk(child);
      }
    };
    walk(this);
    return out;
  }

  findByTestId(id: string): MiniEl | null {
    return this.findAll((el) => el.getAttribute('data-testid') === id)[0] ?? null;
  }
}

interface MiniDoc {
  nodeType: number;
  nodeName: string;
  documentElement: MiniEl;
  body: MiniEl;
  activeElement: MiniEl;
  defaultView: Record<string, unknown>;
  createElement: (tag: string) => MiniEl;
  createElementNS: (ns: string, tag: string) => MiniEl;
  createTextNode: (text: string) => MiniText;
  createComment: (text: string) => MiniComment;
  addEventListener: EventTarget['addEventListener'];
  removeEventListener: EventTarget['removeEventListener'];
  dispatchEvent: EventTarget['dispatchEvent'];
}

function installMiniDom() {
  const docTarget = new EventTarget();
  const winTarget = new EventTarget();

  const doc = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as MiniEl,
    body: null as unknown as MiniEl,
    activeElement: null as unknown as MiniEl,
    defaultView: null as unknown as Record<string, unknown>,
    createElement(tag: string) {
      return new MiniEl(tag, doc);
    },
    createElementNS(ns: string, tag: string) {
      return new MiniEl(tag, doc, ns);
    },
    createTextNode(text: string) {
      return new MiniText(text, doc);
    },
    createComment(text: string) {
      return new MiniComment(text, doc);
    },
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
  } as unknown as MiniDoc;

  doc.documentElement = new MiniEl('html', doc);
  doc.body = new MiniEl('body', doc);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;

  class MockIFrame extends MiniEl {}
  const win: Record<string, unknown> = {
    document: doc,
    Node: MiniEl,
    Element: MiniEl,
    HTMLElement: MiniEl,
    HTMLInputElement: MiniEl,
    HTMLIFrameElement: MockIFrame,
    SVGElement: MiniEl,
    Event,
    CustomEvent,
    KeyboardEvent: Event,
    MouseEvent: Event,
    PointerEvent: Event,
    getSelection: () => ({
      anchorNode: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
    }),
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    getComputedStyle: () => ({ zoom: '1', getPropertyValue: () => '' }),
    innerWidth: 1280,
    innerHeight: 800,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    },
    cancelAnimationFrame: () => {},
  };
  doc.defaultView = win;

  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
  const prevHTMLInputElement = (globalThis as Record<string, unknown>).HTMLInputElement;
  const prevHTMLIFrameElement = (globalThis as Record<string, unknown>).HTMLIFrameElement;
  const prevNode = (globalThis as Record<string, unknown>).Node;
  const prevElement = (globalThis as Record<string, unknown>).Element;
  const prevDOMRect = (globalThis as Record<string, unknown>).DOMRect;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).document = doc;
  (globalThis as Record<string, unknown>).HTMLElement = MiniEl;
  (globalThis as Record<string, unknown>).HTMLInputElement = MiniEl;
  (globalThis as Record<string, unknown>).HTMLIFrameElement = MockIFrame;
  (globalThis as Record<string, unknown>).Node = MiniEl;
  (globalThis as Record<string, unknown>).Element = MiniEl;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof DOMRect === 'undefined') {
    (globalThis as Record<string, unknown>).DOMRect = class {
      constructor(
        public x = 0,
        public y = 0,
        public width = 0,
        public height = 0
      ) {}
      get left() {
        return this.x;
      }
      get top() {
        return this.y;
      }
      get right() {
        return this.x + this.width;
      }
      get bottom() {
        return this.y + this.height;
      }
    };
  }

  return {
    doc,
    win,
    cleanup() {
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
      (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement;
      (globalThis as Record<string, unknown>).HTMLInputElement = prevHTMLInputElement;
      (globalThis as Record<string, unknown>).HTMLIFrameElement = prevHTMLIFrameElement;
      (globalThis as Record<string, unknown>).Node = prevNode;
      (globalThis as Record<string, unknown>).Element = prevElement;
      (globalThis as Record<string, unknown>).DOMRect = prevDOMRect;
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    },
  };
}

function makePointerEvent(
  type: string,
  props: {
    clientX?: number;
    clientY?: number;
    button?: number;
    shiftKey?: boolean;
    altKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    pointerType?: string;
    pointerId?: number;
  } = {}
): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(ev, {
    clientX: props.clientX ?? 0,
    clientY: props.clientY ?? 0,
    button: props.button ?? 0,
    shiftKey: props.shiftKey ?? false,
    altKey: props.altKey ?? false,
    ctrlKey: props.ctrlKey ?? false,
    metaKey: props.metaKey ?? false,
    pointerType: props.pointerType ?? 'mouse',
    pointerId: props.pointerId ?? 1,
  });
  return ev;
}

function makeKeyEvent(
  type: string,
  props: {
    key: string;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
  }
): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(ev, {
    key: props.key,
    shiftKey: props.shiftKey ?? false,
    ctrlKey: props.ctrlKey ?? false,
    metaKey: props.metaKey ?? false,
    altKey: props.altKey ?? false,
  });
  return ev;
}

// ---------------------------------------------------------------------------
// 1. Pure Crop Geometry & Draft State Tests
// ---------------------------------------------------------------------------

describe('canvasResizeCrop geometry & draft engine', () => {
  it('computes exact anchor crop origins matching offsetX = -cropX, offsetY = -cropY', () => {
    expect(computeCropOriginForAnchor(1000, 800, 600, 400, 'top-left')).toEqual({
      cropX: 0,
      cropY: 0,
    });
    expect(computeCropOriginForAnchor(1000, 800, 600, 400, 'center')).toEqual({
      cropX: 200,
      cropY: 200,
    });
    expect(computeCropOriginForAnchor(1000, 800, 600, 400, 'bottom-right')).toEqual({
      cropX: 400,
      cropY: 400,
    });
    // Expansion produces negative cropX/cropY so offsetX/offsetY are positive
    expect(computeCropOriginForAnchor(1000, 800, 1400, 1000, 'center')).toEqual({
      cropX: -200,
      cropY: -100,
    });
    expect(computeCropOriginForAnchor(1000, 800, 1400, 1000, 'bottom-right')).toEqual({
      cropX: -400,
      cropY: -200,
    });
  });

  it('resizes all 8 handles freely with pinned opposite edges and supports outward expansion', () => {
    const start = { x: 100, y: 100, width: 400, height: 300 };

    expect(resizeCropRectByHandle(start, 'e', 50, 99).rect).toEqual({
      x: 100,
      y: 100,
      width: 450,
      height: 300,
    });
    expect(resizeCropRectByHandle(start, 'w', -150, 0).rect).toEqual({
      x: -50,
      y: 100,
      width: 550,
      height: 300,
    });
    expect(resizeCropRectByHandle(start, 'n', 0, 80).rect).toEqual({
      x: 100,
      y: 180,
      width: 400,
      height: 220,
    });
    expect(resizeCropRectByHandle(start, 's', 0, -50).rect).toEqual({
      x: 100,
      y: 100,
      width: 400,
      height: 250,
    });
    expect(resizeCropRectByHandle(start, 'nw', 40, 30).rect).toEqual({
      x: 140,
      y: 130,
      width: 360,
      height: 270,
    });
    expect(resizeCropRectByHandle(start, 'ne', 60, -20).rect).toEqual({
      x: 100,
      y: 80,
      width: 460,
      height: 320,
    });
    expect(resizeCropRectByHandle(start, 'sw', -25, 75).rect).toEqual({
      x: 75,
      y: 100,
      width: 425,
      height: 375,
    });
    expect(resizeCropRectByHandle(start, 'se', -100, -50).rect).toEqual({
      x: 100,
      y: 100,
      width: 300,
      height: 250,
    });
  });

  it('maintains aspect ratio on corners and edges when lockAspect is enabled', () => {
    const start = { x: 0, y: 0, width: 800, height: 400 }; // 2:1
    const se = resizeCropRectByHandle(start, 'se', -200, -100, {
      lockAspect: true,
      aspectRatio: 2,
    }).rect;
    expect(se.width).toBe(600);
    expect(se.height).toBe(300);
    expect(se.x).toBe(0);
    expect(se.y).toBe(0);

    // Dragging east edge with locked 2:1 aspect scales height symmetrically around vertical center
    const east = resizeCropRectByHandle(start, 'e', -200, 0, {
      lockAspect: true,
      aspectRatio: 2,
    }).rect;
    expect(east.width).toBe(600);
    expect(east.height).toBe(300);
    expect(east.x).toBe(0);
    expect(east.y).toBe(50);

    // Dragging NW corner with locked aspect pins SE corner at (800, 400)
    const nw = resizeCropRectByHandle(start, 'nw', 200, 100, {
      lockAspect: true,
      aspectRatio: 2,
    }).rect;
    expect(nw.x + nw.width).toBe(800);
    expect(nw.y + nw.height).toBe(400);
    expect(nw.width).toBe(600);
    expect(nw.height).toBe(300);
  });

  it('supports Alt symmetric from-center resizing and magnetic edge snapping', () => {
    const start = { x: 100, y: 100, width: 200, height: 200 };
    const centered = resizeCropRectByHandle(start, 'se', 50, 25, {
      fromCenter: true,
    }).rect;
    expect(centered).toEqual({ x: 50, y: 75, width: 300, height: 250 });

    // Magnetic snap to original edge x=0 when within threshold
    const snapped = resizeCropRectByHandle(start, 'w', -97, 0, {
      snapTargets: { x: [0, 500, 1000], y: [0, 400, 800], threshold: 6 },
    });
    expect(snapped.rect.x).toBe(0);
    expect(snapped.rect.width).toBe(300);
    expect(snapped.snapGuides.x).toBe(0);
  });

  it('moves crop rectangle with optional Shift axis locking and center/edge snapping', () => {
    const start = { x: 100, y: 100, width: 300, height: 200 };
    const axisLocked = moveCropRect(start, 80, 15, { constrainAxis: true }).rect;
    expect(axisLocked).toEqual({ x: 180, y: 100, width: 300, height: 200 });

    const snapped = moveCropRect(start, -96, 10, {
      snapTargets: { x: [0, 500, 1000], y: [0, 400, 800], threshold: 6 },
    });
    expect(snapped.rect.x).toBe(0);
    expect(snapped.snapGuides.x).toBe(0);
  });

  it('draws a brand-new crop marquee in any direction with Shift aspect lock & Alt from-center', () => {
    const nwDrag = createCropRectFromDrag({ x: 400, y: 300 }, { x: 150, y: 100 }).rect;
    expect(nwDrag).toEqual({ x: 150, y: 100, width: 250, height: 200 });

    const squareDrag = createCropRectFromDrag(
      { x: 100, y: 100 },
      { x: 260, y: 180 },
      { lockAspect: true, aspectRatio: 1 }
    ).rect;
    expect(squareDrag).toEqual({ x: 100, y: 100, width: 160, height: 160 });

    const centerDrag = createCropRectFromDrag(
      { x: 200, y: 200 },
      { x: 250, y: 230 },
      { fromCenter: true }
    ).rect;
    expect(centerDrag).toEqual({ x: 150, y: 170, width: 100, height: 60 });
  });

  it('computes accurate rotated and flipped resize cursors', () => {
    expect(getRotatedResizeCursor('move', 45, true, false)).toBe('move');
    expect(getRotatedResizeCursor('e', 0, false, false)).toBe('ew-resize');
    expect(getRotatedResizeCursor('e', 90, false, false)).toBe('ns-resize');
    expect(getRotatedResizeCursor('se', 0, false, false)).toBe('nwse-resize');
    expect(getRotatedResizeCursor('se', 0, true, false)).toBe('nesw-resize');
    expect(getRotatedResizeCursor('n', 45, false, false)).toBe('nesw-resize');
  });

  it('synchronizes draft helpers (width, height, anchor, ratio preset, swap, reset, selection, nudge)', () => {
    let draft: CanvasResizeDraft = createInitialCanvasResizeDraft({
      width: 1000,
      height: 800,
      dpi: 300,
    });
    expect(isCropModified(draft)).toBe(false);
    expect(draft.lockRatio).toBe(false);

    draft = applyWidthToDraft(draft, 600);
    expect(draft.width).toBe(600);
    expect(draft.cropX).toBe(200); // center anchor
    expect(isCropModified(draft)).toBe(true);

    draft = applyHeightToDraft(draft, 500);
    expect(draft.height).toBe(500);
    expect(draft.cropY).toBe(150); // center anchor
    draft = applyHeightToDraft(draft, 800);
    expect(draft.cropY).toBe(0);

    draft = applyAnchorToDraft(draft, 'top-left');
    expect(draft.cropX).toBe(0);
    expect(draft.cropY).toBe(0);

    draft = applyCropXToDraft(draft, 125);
    draft = applyCropYToDraft(draft, 75);
    expect(draft.anchor).toBeNull();

    const opts = draftToResizeCanvasOptions(draft);
    expect(opts).toEqual({
      width: 600,
      height: 800,
      dpi: 300,
      scaleContent: false,
      anchor: 'center',
      offsetX: -125,
      offsetY: -75,
    });

    draft = applyRatioPresetToDraft(draft, 16, 9);
    expect(draft.lockRatio).toBe(true);
    expect(draft.height).toBe(Math.round((600 * 9) / 16));

    const prevW = draft.width;
    const prevH = draft.height;
    draft = applySwapDimensionsToDraft(draft);
    expect(draft.width).toBe(prevH);
    expect(draft.height).toBe(prevW);

    draft = nudgeCropDraft(draft, 10, -5);
    expect(draft.anchor).toBeNull();

    draft = applyFitBoundsToDraft(draft, { x: 50, y: 60, width: 320, height: 240 });
    expect({ x: draft.cropX, y: draft.cropY, w: draft.width, h: draft.height }).toEqual({
      x: 50,
      y: 60,
      w: 320,
      h: 240,
    });

    draft = applyScaleContentToggleToDraft(draft, true, true);
    expect(draft.scaleContent).toBe(true);
    expect(draft.lockRatio).toBe(true);
    expect(draftToResizeCanvasOptions(draft).offsetX).toBeUndefined();

    draft = applyLockRatioToggleToDraft(draft, false);
    expect(draft.lockRatio).toBe(false);

    draft = applyResetCropToDraft({ ...draft, scaleContent: false });
    expect(isCropModified(draft)).toBe(false);
    expect(cycleCropGridMode('thirds')).toBe('golden');
    expect(cycleCropGridMode('golden')).toBe('none');
    expect(cycleCropGridMode('none')).toBe('thirds');
  });
});

// ---------------------------------------------------------------------------
// 2. Layer Resize Engine & Collab Sync Tests
// ---------------------------------------------------------------------------

describe('useLayerResize custom crop offsets & non-raster layer transform', () => {
  it('shifts comic frames, vectors, and text by exact manual offset on crop and expand', () => {
    const dom = installMiniDom();
    try {
      const origDims: CanvasDimensions = { width: 400, height: 300, dpi: 300 };

      let layersState: LayerItem[] = [
        {
          id: 'layer-1',
          name: 'Art',
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          parentId: null,
        },
        {
          id: 'layer-vec',
          name: 'Ink Vector',
          type: 'vector',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          parentId: null,
          vectorStrokes: [
            {
              vecNum: 1,
              layerId: 'layer-vec',
              visible: true,
              locked: false,
              tool: 'pen',
              curveType: 'catmull-rom',
              closed: false,
              capStyle: 'round',
              joinStyle: 'round',
              transform: [1, 0, 0, 1, 0, 0],
              rev: 0,
              knots: [
                {
                  x: 150,
                  y: 100,
                  pressure: 1,
                  width: 4,
                  timestamp: 0,
                  handleIn: { x: 140, y: 90 },
                  handleOut: { x: 160, y: 110 },
                },
              ],
              color: '#000',
              baseWidth: 4,
              opacity: 1,
              bounds: { minX: 140, minY: 90, maxX: 160, maxY: 110 },
            },
          ],
        },
        {
          id: 'layer-frame',
          name: 'Panel',
          type: 'frame-folder',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          parentId: null,
          comicFrames: [
            {
              id: 'cf-1',
              layerId: 'layer-frame',
              polygon: [
                { x: 120, y: 80 },
                { x: 320, y: 80 },
                { x: 320, y: 230 },
                { x: 120, y: 230 },
              ],
              borderWidth: 3,
              gutterVertical: 10,
              gutterHorizontal: 10,
              clipChildren: true,
            },
          ],
        },
        {
          id: 'layer-text',
          name: 'Dialogue',
          type: 'text',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          parentId: null,
          textData: {
            x: 180,
            y: 120,
            text: 'Hello',
            fontFamily: 'sans-serif',
            fontSize: 24,
            bold: false,
            italic: false,
            align: 'left',
            outline: false,
            outlineColor: '#fff',
            outlineWidth: 0,
            color: '#000',
          },
        },
        {
          id: 'layer-bg',
          name: 'Background',
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          parentId: null,
        },
      ];

      let currentDims: CanvasDimensions = origDims;
      let resizeFn!: (dims: CanvasDimensions, opts: ResizeCanvasOptions) => void;
      const Harness: React.FC = () => {
        const api = useLayerResize({
          dimensions: currentDims,
          dimensionsRef: { current: currentDims },
          activeSessionIdRef: { current: 'doc-resize-test' },
          layers: layersState,
          layersRef: { current: layersState },
          activeLayerId: 'layer-1',
          activeLayerIdRef: { current: 'layer-1' },
          selectedLayerIds: ['layer-1'],
          setLayers: (updater: React.SetStateAction<LayerItem[]>) => {
            layersState = typeof updater === 'function' ? updater(layersState) : updater;
          },
          setActiveLayerId: vi.fn(),
          setSelectedLayerIds: vi.fn(),
          setSoloLayerId: vi.fn(),
        } as unknown as Parameters<typeof useLayerResize>[0]);
        resizeFn = api.resizeCanvas;
        return null;
      };

      const mount = dom.doc.createElement('div');
      dom.doc.body.appendChild(mount);
      const root = createRoot(mount as unknown as HTMLElement);
      act(() => {
        root.render(<Harness />);
      });

      // Crop to rect x=120, y=80, width=200, height=150 => offsetX=-120, offsetY=-80
      act(() => {
        resizeFn(
          { width: 200, height: 150, dpi: 300 },
          { width: 200, height: 150, scaleContent: false, offsetX: -120, offsetY: -80 }
        );
      });

      // Vector stroke + handles shifted by (-120, -80)
      const vecLayer = layersState.find((l) => l.id === 'layer-vec')!;
      expect(vecLayer.vectorStrokes![0].knots[0].x).toBe(30);
      expect(vecLayer.vectorStrokes![0].knots[0].y).toBe(20);
      expect(vecLayer.vectorStrokes![0].knots[0].handleIn).toEqual({ x: 20, y: 10 });
      expect(vecLayer.vectorStrokes![0].bounds).toEqual({
        minX: 20,
        minY: 10,
        maxX: 40,
        maxY: 30,
      });

      // Comic frame shifted to (0,0)-(200,150)
      const frameLayer = layersState.find((l) => l.id === 'layer-frame')!;
      expect(frameLayer.comicFrames![0].polygon[0]).toEqual({ x: 0, y: 0 });
      expect(frameLayer.comicFrames![0].polygon[2]).toEqual({ x: 200, y: 150 });

      // Text layer shifted by (-120, -80)
      const textLayer = layersState.find((l) => l.id === 'layer-text')!;
      expect(textLayer.textData!.x).toBe(60);
      expect(textLayer.textData!.y).toBe(40);

      // Now expand canvas outward by 60px left and 40px top (cropX=-60, cropY=-40 => offsetX=60, offsetY=40)
      currentDims = { width: 200, height: 150, dpi: 300 };
      act(() => {
        root.render(<Harness />);
      });
      act(() => {
        resizeFn(
          { width: 320, height: 240, dpi: 300 },
          { width: 320, height: 240, scaleContent: false, offsetX: 60, offsetY: 40 }
        );
      });
      // Vector knot shifted by (+60, +40) to (90, 60)
      const expandedVecLayer = layersState.find((l) => l.id === 'layer-vec')!;
      expect(expandedVecLayer.vectorStrokes![0].knots[0].x).toBe(90);
      expect(expandedVecLayer.vectorStrokes![0].knots[0].y).toBe(60);

      act(() => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it('preserves and clamps custom offsetX / offsetY in sanitizeCanvasResize for collab sync', () => {
    const valid = sanitizeCanvasResize({
      dimensions: { width: 800, height: 600, dpi: 300 },
      options: {
        width: 800,
        height: 600,
        scaleContent: false,
        anchor: 'center',
        offsetX: -140.4,
        offsetY: 85.6,
      },
    });
    expect(valid).not.toBeNull();
    expect(valid!.options.offsetX).toBe(-140);
    expect(valid!.options.offsetY).toBe(86);

    const legacy = sanitizeCanvasResize({
      dimensions: { width: 800, height: 600 },
      options: { width: 800, height: 600, anchor: 'top-left' },
    });
    expect(legacy!.options.offsetX).toBeUndefined();
    expect(legacy!.options.offsetY).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3. Interactive Component Integration: ResizeCanvasModal <-> CanvasResizeOverlay
// ---------------------------------------------------------------------------

describe('ResizeCanvasModal & CanvasResizeOverlay interactive crop workflow', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;
  let container: MiniEl;

  beforeEach(() => {
    dom = installMiniDom();
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    uiStoreActions.setResizeCanvasModalOpen(false);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    uiStoreActions.setResizeCanvasModalOpen(false);
    dom.cleanup();
  });

  it('syncs on-canvas handle drags, move drags, marquee redraws, keyboard nudges, and applies exact crop options', () => {
    const dims: CanvasDimensions = { width: 1000, height: 800, dpi: 300 };
    const onResize = vi.fn();
    const viewportEl = dom.doc.createElement('div');
    viewportEl.clientWidth = 1000;
    viewportEl.clientHeight = 800;
    const viewportRef = { current: viewportEl as unknown as HTMLDivElement };

    uiStoreActions.setResizeCanvasModalOpen(true, dims);

    const Harness: React.FC = () => {
      const isOpen = useUiStore((s) => s.isResizeCanvasModalOpen);
      return (
        <div>
          <CanvasResizeMarqueeBackdrop
            dimensions={dims}
            viewportRef={viewportRef}
            pan={{ x: 500, y: 400 }}
            zoom={1}
            rotation={0}
          />
          <CanvasResizeOverlay
            dimensions={dims}
            viewportRef={viewportRef}
            pan={{ x: 500, y: 400 }}
            zoom={1}
            rotation={0}
            onApply={onResize}
          />
          <ResizeCanvasModal
            isOpen={isOpen}
            onClose={() => uiStoreActions.setResizeCanvasModalOpen(false)}
            currentDimensions={dims}
            onResize={onResize}
            selectionBounds={{ x: 100, y: 50, width: 300, height: 250 }}
          />
        </div>
      );
    };

    root = createRoot(container as unknown as HTMLElement);
    act(() => {
      root!.render(<Harness />);
    });

    // Non-blocking dialog has data-allow-canvas-nav="true" and crop overlay is rendered
    const dialog = container.findAll((el) => el.getAttribute('role') === 'dialog')[0];
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute('data-allow-canvas-nav')).toBe('true');
    expect(container.findByTestId('canvas-resize-crop-overlay')).toBeTruthy();
    expect(dom.doc.body.findByTestId('canvas-crop-action-bar')).toBeTruthy();

    // 1. Drag SE corner handle inward by (-200, -150) -> 800 x 650
    const seHandle = container.findByTestId('canvas-crop-handle-se')!;
    expect(seHandle).toBeTruthy();
    act(() => {
      seHandle.dispatchEvent(makePointerEvent('pointerdown', { clientX: 1000, clientY: 800 }));
      (dom.win as unknown as EventTarget).dispatchEvent(
        makePointerEvent('pointermove', { clientX: 800, clientY: 650, ctrlKey: true })
      );
      (dom.win as unknown as EventTarget).dispatchEvent(makePointerEvent('pointerup'));
    });

    expect(useUiStore.getState().canvasResizeDraft?.width).toBe(800);
    expect(useUiStore.getState().canvasResizeDraft?.height).toBe(650);
    expect(container.findByTestId('canvas-crop-dimension-badge')?.textContent).toContain(
      '800 × 650 px'
    );

    // 2. Drag NW corner handle outward by (-50, -40) -> expands canvas to (-50, -40, 850, 690)
    const nwHandle = container.findByTestId('canvas-crop-handle-nw')!;
    act(() => {
      nwHandle.dispatchEvent(makePointerEvent('pointerdown', { clientX: 0, clientY: 0 }));
      (dom.win as unknown as EventTarget).dispatchEvent(
        makePointerEvent('pointermove', { clientX: -50, clientY: -40, ctrlKey: true })
      );
      (dom.win as unknown as EventTarget).dispatchEvent(makePointerEvent('pointerup'));
    });

    expect(useUiStore.getState().canvasResizeDraft?.cropX).toBe(-50);
    expect(useUiStore.getState().canvasResizeDraft?.cropY).toBe(-40);
    expect(useUiStore.getState().canvasResizeDraft?.width).toBe(850);
    expect(useUiStore.getState().canvasResizeDraft?.height).toBe(690);
    // Expansion preview checkerboard path appears when extending past original bounds
    expect(container.findByTestId('canvas-crop-expansion-area')).toBeTruthy();

    // 3. Drag interior move area by (+120, +90) -> cropX=70, cropY=50
    const moveArea = container.findByTestId('canvas-crop-move-area')!;
    act(() => {
      moveArea.dispatchEvent(makePointerEvent('pointerdown', { clientX: 200, clientY: 200 }));
      (dom.win as unknown as EventTarget).dispatchEvent(
        makePointerEvent('pointermove', { clientX: 320, clientY: 290, ctrlKey: true })
      );
      (dom.win as unknown as EventTarget).dispatchEvent(makePointerEvent('pointerup'));
    });

    expect(useUiStore.getState().canvasResizeDraft?.cropX).toBe(70);
    expect(useUiStore.getState().canvasResizeDraft?.cropY).toBe(50);

    // 4. Arrow key nudge (Shift+ArrowRight = +10px, ArrowDown = +1px)
    act(() => {
      (dom.win as unknown as EventTarget).dispatchEvent(
        makeKeyEvent('keydown', { key: 'ArrowRight', shiftKey: true })
      );
      (dom.win as unknown as EventTarget).dispatchEvent(
        makeKeyEvent('keydown', { key: 'ArrowDown' })
      );
    });
    expect(useUiStore.getState().canvasResizeDraft?.cropX).toBe(80);
    expect(useUiStore.getState().canvasResizeDraft?.cropY).toBe(51);

    // 5. Drag on outside marquee backdrop to draw a brand-new crop box (150, 120) -> (550, 420)
    const backdrop = container.findByTestId('canvas-crop-marquee-backdrop')!;
    act(() => {
      backdrop.dispatchEvent(makePointerEvent('pointerdown', { clientX: 150, clientY: 120 }));
      (dom.win as unknown as EventTarget).dispatchEvent(
        makePointerEvent('pointermove', { clientX: 550, clientY: 420, ctrlKey: true })
      );
      (dom.win as unknown as EventTarget).dispatchEvent(makePointerEvent('pointerup'));
    });
    expect(useUiStore.getState().canvasResizeDraft?.cropX).toBe(150);
    expect(useUiStore.getState().canvasResizeDraft?.cropY).toBe(120);
    expect(useUiStore.getState().canvasResizeDraft?.width).toBe(400);
    expect(useUiStore.getState().canvasResizeDraft?.height).toBe(300);

    // 6. Collapse inspector panel -> modal hides while crop overlay stays interactive!
    act(() => {
      uiStoreActions.setResizeInspectorCollapsed(true);
    });
    expect(container.findAll((el) => el.getAttribute('role') === 'dialog').length).toBe(0);
    expect(container.findByTestId('canvas-resize-crop-overlay')).toBeTruthy();

    // 7. Double-click inside crop box commits with exact manual offset (-150, -120) and closes!
    const moveAreaAfterCollapse = container.findByTestId('canvas-crop-move-area')!;
    act(() => {
      moveAreaAfterCollapse.dispatchEvent(new Event('dblclick', { bubbles: true }));
    });
    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledWith({
      width: 400,
      height: 300,
      dpi: 300,
      scaleContent: false,
      anchor: 'center',
      offsetX: -150,
      offsetY: -120,
    });
    expect(useUiStore.getState().isResizeCanvasModalOpen).toBe(false);
    expect(useUiStore.getState().canvasResizeDraft).toBeNull();
  });

  it('hides crop handles in Scale Content mode and supports Crop to Selection and Escape cancel', () => {
    const dims: CanvasDimensions = { width: 1000, height: 800, dpi: 300 };
    const onResize = vi.fn();
    const viewportEl = dom.doc.createElement('div');
    const viewportRef = { current: viewportEl as unknown as HTMLDivElement };

    uiStoreActions.setResizeCanvasModalOpen(true, dims);

    const Harness: React.FC = () => {
      const isOpen = useUiStore((s) => s.isResizeCanvasModalOpen);
      return (
        <div>
          <CanvasResizeOverlay
            dimensions={dims}
            viewportRef={viewportRef}
            pan={{ x: 500, y: 400 }}
            zoom={1}
            rotation={0}
            onApply={onResize}
          />
          <ResizeCanvasModal
            isOpen={isOpen}
            onClose={() => uiStoreActions.setResizeCanvasModalOpen(false)}
            currentDimensions={dims}
            onResize={onResize}
            selectionBounds={{ x: 80, y: 90, width: 320, height: 240 }}
          />
        </div>
      );
    };

    root = createRoot(container as unknown as HTMLElement);
    act(() => {
      root!.render(<Harness />);
    });

    // Click "Selection" quick button to match selection bounds
    const selectionBtn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Selection')
    )[0];
    expect(selectionBtn).toBeTruthy();
    act(() => {
      selectionBtn.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(useUiStore.getState().canvasResizeDraft?.cropX).toBe(80);
    expect(useUiStore.getState().canvasResizeDraft?.cropY).toBe(90);
    expect(useUiStore.getState().canvasResizeDraft?.width).toBe(320);
    expect(useUiStore.getState().canvasResizeDraft?.height).toBe(240);

    // Switch to Scale Content mode -> crop handles disappear, resample preview appears
    const scaleBtn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Scale Content')
    )[0];
    expect(scaleBtn).toBeTruthy();
    act(() => {
      scaleBtn.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(container.findByTestId('canvas-resize-crop-overlay')).toBeNull();
    expect(container.findByTestId('canvas-resize-scale-preview')).toBeTruthy();

    // Escape cancels without calling onResize
    act(() => {
      (dom.win as unknown as EventTarget).dispatchEvent(
        makeKeyEvent('keydown', { key: 'Escape' })
      );
    });
    expect(onResize).not.toHaveBeenCalled();
    expect(useUiStore.getState().isResizeCanvasModalOpen).toBe(false);
  });
});
