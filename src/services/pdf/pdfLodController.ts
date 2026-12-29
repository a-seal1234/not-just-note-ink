/**
 * PR 6 — Debounced viewport-adaptive LOD controller for decoupled `PdfLinked` quads.
 *
 * Pure geometry + timer controller (zero React dependency) so every transition
 * (zoom-in LOD trigger, rapid zoom cancellation, rotated camera AABB, page
 * switch stale-LOD clear, zoom-out LOD clear) is deterministically unit-testable.
 */

import { PDF_MAX_LOD_DIMENSION, clampLodBitmapSize } from './pdfCoordinates';
import { clearPdfQuadSlot, uploadPdfLodQuadToEngine } from './pdfEngineUpload';
import type { PdfRendererClient } from './pdfRendererClient';
import type { PdfRect } from './types';
import type { PdfLinkedRenderBg } from '../../types/editor';

/** Settle debounce before requesting a high-resolution viewport LOD render. */
export const PDF_LOD_DEBOUNCE_MS = 140;
/** Minimum ratio of screen density over base texture density before triggering LOD. */
export const PDF_LOD_THRESHOLD_RATIO = 1.15;
/** Overscan margin added to each side of the visible doc-space AABB (fraction of size). */
export const PDF_LOD_MARGIN_FRACTION = 0.08;

export interface PdfLodCameraView {
  viewportWidth: number;
  viewportHeight: number;
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  dpr: number;
}

export interface PdfLodBaseInfo {
  docId: string;
  layerId: string;
  sourceId: string;
  pageIndex: number;
  renderBg: PdfLinkedRenderBg;
  docWidth: number;
  docHeight: number;
  pageWidthPt: number;
  pageHeightPt: number;
  baseWidth: number;
  baseHeight: number;
}

export type PdfLodPlan =
  | { kind: 'clear' }
  | {
      kind: 'render';
      docRect: [number, number, number, number];
      rectPt: PdfRect;
      pixelWidth: number;
      pixelHeight: number;
    };

/**
 * Exact inverse of `formatArtboardTransform` / `layer_quad.rs` `vs_main`.
 * Maps a CSS pixel point in the viewport to document pixel space.
 */
export function viewportCssToDoc(
  cssX: number,
  cssY: number,
  docWidth: number,
  docHeight: number,
  pan: { x: number; y: number },
  zoom: number,
  rotationDeg: number,
  flipX: boolean,
  flipY: boolean
): { x: number; y: number } {
  const safeZoom = Math.max(0.0001, zoom);
  const relX = (cssX - pan.x) / safeZoom;
  const relY = (cssY - pan.y) / safeZoom;
  const rad = (rotationDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const unrotX = relX * c + relY * s;
  const unrotY = -relX * s + relY * c;
  const fx = flipX ? -1 : 1;
  const fy = flipY ? -1 : 1;
  return {
    x: unrotX * fx + docWidth * 0.5,
    y: unrotY * fy + docHeight * 0.5,
  };
}

/**
 * Compute the visible document-space AABB for an arbitrarily rotated/flipped
 * camera, expanded by `marginFraction`, and clamped to `[0, 0, docW, docH]`.
 * Returns `null` when the viewport does not intersect the page.
 */
export function computeVisibleDocRect(
  docWidth: number,
  docHeight: number,
  view: PdfLodCameraView,
  marginFraction: number = PDF_LOD_MARGIN_FRACTION
): [number, number, number, number] | null {
  const vpW = Math.max(1, view.viewportWidth);
  const vpH = Math.max(1, view.viewportHeight);
  const corners = [
    viewportCssToDoc(0, 0, docWidth, docHeight, view.pan, view.zoom, view.rotation, view.flipX, view.flipY),
    viewportCssToDoc(vpW, 0, docWidth, docHeight, view.pan, view.zoom, view.rotation, view.flipX, view.flipY),
    viewportCssToDoc(0, vpH, docWidth, docHeight, view.pan, view.zoom, view.rotation, view.flipX, view.flipY),
    viewportCssToDoc(vpW, vpH, docWidth, docHeight, view.pan, view.zoom, view.rotation, view.flipX, view.flipY),
  ];

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of corners) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }

  const padX = (maxX - minX) * marginFraction;
  const padY = (maxY - minY) * marginFraction;
  const x0 = Math.max(0, minX - padX);
  const y0 = Math.max(0, minY - padY);
  const x1 = Math.min(docWidth, maxX + padX);
  const y1 = Math.min(docHeight, maxY + padY);
  const w = x1 - x0;
  const h = y1 - y0;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) {
    return null;
  }
  return [x0, y0, w, h];
}

/** Decide whether the current camera view warrants a high-res `lod` render or a clear. */
export function computeLodPlan(base: PdfLodBaseInfo, view: PdfLodCameraView): PdfLodPlan {
  if (
    base.docWidth <= 0 ||
    base.docHeight <= 0 ||
    base.pageWidthPt <= 0 ||
    base.pageHeightPt <= 0 ||
    base.baseWidth <= 0 ||
    base.baseHeight <= 0
  ) {
    return { kind: 'clear' };
  }

  const baseDensity = Math.min(base.baseWidth / base.docWidth, base.baseHeight / base.docHeight);
  const safeDpr = Number.isFinite(view.dpr) && view.dpr > 0.05 ? view.dpr : 1;
  const screenDensity = Math.max(0.01, view.zoom * safeDpr);

  if (screenDensity <= baseDensity * PDF_LOD_THRESHOLD_RATIO) {
    return { kind: 'clear' };
  }

  const docRect = computeVisibleDocRect(base.docWidth, base.docHeight, view);
  if (!docRect) {
    return { kind: 'clear' };
  }

  const [dx, dy, dw, dh] = docRect;
  const ptPerDocX = base.pageWidthPt / base.docWidth;
  const ptPerDocY = base.pageHeightPt / base.docHeight;
  const rectPt: PdfRect = [dx * ptPerDocX, dy * ptPerDocY, dw * ptPerDocX, dh * ptPerDocY];

  const { width: pixelWidth, height: pixelHeight } = clampLodBitmapSize(
    dw * screenDensity,
    dh * screenDensity,
    PDF_MAX_LOD_DIMENSION
  );

  return { kind: 'render', docRect, rectPt, pixelWidth, pixelHeight };
}

export interface PdfLodControllerOptions {
  client: PdfRendererClient;
  debounceMs?: number;
  uploadLod?: typeof uploadPdfLodQuadToEngine;
  clearLod?: typeof clearPdfQuadSlot;
}

/**
 * Per-layer debounced LOD lifecycle controller.
 */
export class PdfLodController {
  private readonly client: PdfRendererClient;
  private readonly debounceMs: number;
  private readonly uploadLod: typeof uploadPdfLodQuadToEngine;
  private readonly clearLod: typeof clearPdfQuadSlot;

  private base: PdfLodBaseInfo | null = null;
  private view: PdfLodCameraView | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private activeRequestKey: string | null = null;
  private activeLodPageKey: string | null = null;
  private lodUploaded = false;
  private runSeq = 0;
  private disposed = false;

  constructor(options: PdfLodControllerOptions) {
    this.client = options.client;
    this.debounceMs = options.debounceMs ?? PDF_LOD_DEBOUNCE_MS;
    this.uploadLod = options.uploadLod ?? uploadPdfLodQuadToEngine;
    this.clearLod = options.clearLod ?? clearPdfQuadSlot;
  }

  private pageKeyOf(base: PdfLodBaseInfo): string {
    return `${base.docId}\u0000${base.layerId}\u0000${base.sourceId}\u0000${base.pageIndex}\u0000${base.renderBg}`;
  }

  private requestKeyOf(base: PdfLodBaseInfo): string {
    return `lod:${base.docId}:${base.layerId}`;
  }

  private cancelPending(): void {
    this.runSeq += 1;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.activeRequestKey !== null) {
      this.client.cancelViewportRect(this.activeRequestKey);
    }
  }

  /** Notify the controller that the layer's `base` quad finished uploading. */
  setBase(base: PdfLodBaseInfo): void {
    if (this.disposed) return;
    const nextPageKey = this.pageKeyOf(base);
    const pageChanged = this.activeLodPageKey !== null && this.activeLodPageKey !== nextPageKey;
    if (pageChanged) {
      this.cancelPending();
      if (this.base) {
        void this.clearLod(this.base.docId, this.base.layerId, 'lod');
      }
      this.lodUploaded = false;
    }
    this.base = base;
    this.activeRequestKey = this.requestKeyOf(base);
    this.activeLodPageKey = nextPageKey;
    if (this.view) {
      this.scheduleEvaluation();
    }
  }

  /** Notify the controller of a camera update (pan / zoom / rotation / flip / dpr / viewport). */
  updateView(view: PdfLodCameraView): void {
    if (this.disposed) return;
    this.view = view;
    if (this.base) {
      this.scheduleEvaluation();
    }
  }

  /** Immediately clear any pending LOD render and drop the engine's `lod` slot. */
  clearNow(): void {
    this.cancelPending();
    if (this.base && this.lodUploaded) {
      this.lodUploaded = false;
      void this.clearLod(this.base.docId, this.base.layerId, 'lod');
    }
  }

  private scheduleEvaluation(): void {
    if (!this.base || !this.view) return;
    const plan = computeLodPlan(this.base, this.view);

    if (plan.kind === 'clear') {
      this.clearNow();
      return;
    }

    // Cancel any previous debounce timer or in-flight request before scheduling fresh one.
    this.cancelPending();
    const mySeq = this.runSeq;
    const base = this.base;
    const requestKey = this.requestKeyOf(base);
    this.activeRequestKey = requestKey;

    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed || this.runSeq !== mySeq) return;
      void this.executePlan(base, requestKey, plan, mySeq);
    }, this.debounceMs);
  }

  private async executePlan(
    base: PdfLodBaseInfo,
    requestKey: string,
    plan: Extract<PdfLodPlan, { kind: 'render' }>,
    mySeq: number
  ): Promise<void> {
    try {
      const rendered = await this.client.renderViewportRect(
        base.docId,
        {
          sourceId: base.sourceId,
          pageIndex: base.pageIndex,
          rectPt: plan.rectPt,
          pixelWidth: plan.pixelWidth,
          pixelHeight: plan.pixelHeight,
          renderBg: base.renderBg,
        },
        { requestKey }
      );
      if (!rendered || this.disposed || this.runSeq !== mySeq) return;

      // Map the actually-clamped PDF-point rect PDFium rendered back into doc space
      // so there is zero coordinate drift or offset relative to ink strokes.
      const docPerPtX = base.docWidth / rendered.pageWidthPt;
      const docPerPtY = base.docHeight / rendered.pageHeightPt;
      const exactDocRect: [number, number, number, number] = [
        rendered.rectPt[0] * docPerPtX,
        rendered.rectPt[1] * docPerPtY,
        rendered.rectPt[2] * docPerPtX,
        rendered.rectPt[3] * docPerPtY,
      ];

      const res = await this.uploadLod({
        docId: base.docId,
        layerId: base.layerId,
        rect: rendered,
        docRect: exactDocRect,
        isCancelled: () => this.disposed || this.runSeq !== mySeq,
      });
      if (res.status === 'uploaded' && !this.disposed && this.runSeq === mySeq) {
        this.lodUploaded = true;
      }
    } catch (err) {
      if (this.disposed || this.runSeq !== mySeq) return;
      console.warn(
        `[PdfLodController] LOD render failed (doc=${base.docId} layer=${base.layerId} page=${base.pageIndex}):`,
        err
      );
    }
  }

  /** Cancel pending work, clear stale `lod` texture, and prevent future updates. */
  dispose(): void {
    this.clearNow();
    this.disposed = true;
    this.base = null;
    this.view = null;
  }
}
