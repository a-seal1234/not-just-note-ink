/**
 * TASK-214 — On-screen `PdfLinked` layer renderer.
 *
 * Renders visible `pdf-linked` layers from RGBA tiles produced by the
 * dedicated PDFium WASM Web Worker (cached in `PdfTileCache`).
 *
 * - Strictly metadata-only: never allocates a `SparseLayerGrid` or touches ink.
 * - Preserves Invariant 1: returns `null` and does NOT initialize the PDF
 *   worker or fetch `pdfium.wasm` when no visible `PdfLinked` layer exists.
 * - Respects `cropRect`, `transform`, `opacity`, `blendMode`, and `renderBg`
 *   (`"transparent"` vs `"opaque"`).
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { BlendMode, CanvasDimensions, LayerItem, PdfLinkedMeta } from '../types/editor';
import { getPdfLinkedMeta, isPdfLinkedLayer } from '../types/editor';
import {
  PdfLodController,
  computePdfPageFitBox,
  formatPdfLayerCssTransform,
  getPdfRendererClient,
  quantizeZoomTier,
  type PdfRendererClient,
  type PdfRenderedTile,
} from '../services/pdf';
import { uploadPdfBaseQuadToEngine } from '../services/pdf/pdfEngineUpload';
import { formatArtboardTransform } from './canvasArea/types';

export interface PdfLinkedOverlayProps {
  docId: string | null | undefined;
  layers: ReadonlyArray<LayerItem>;
  dimensions: CanvasDimensions;
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  isLayerEffectivelyVisible?: (layer: LayerItem) => boolean;
  getEffectiveOpacity?: (layer: LayerItem) => number;
  /** Optional injected client (for unit tests). */
  client?: PdfRendererClient;
  /**
   * Optional placement filter used by `CanvasArea` so `PdfLinked` layers below
   * ink paint behind the ink canvas while layers above ink paint in front.
   */
  placement?: 'all' | 'underlay' | 'overlay';
  /** Optional viewport element ref for accurate physical-pixel LOD sizing. */
  viewportRef?: React.RefObject<HTMLElement | null>;
  /** Called whenever a tile finishes rendering so sibling overlays learn page dimensions. */
  onPageSizeResolved?: (sourceId: string, pageIndex: number, size: { widthPt: number; heightPt: number }) => void;
}

const CSS_BLEND_MODE_MAP: Partial<Record<BlendMode, React.CSSProperties['mixBlendMode']>> = {
  normal: 'normal',
  multiply: 'multiply',
  screen: 'screen',
  overlay: 'overlay',
  darken: 'darken',
  lighten: 'lighten',
  'color-dodge': 'color-dodge',
  'color-burn': 'color-burn',
  'hard-light': 'hard-light',
  'soft-light': 'soft-light',
  difference: 'difference',
  exclusion: 'exclusion',
  hue: 'hue',
  saturation: 'saturation',
  color: 'color',
  luminosity: 'luminosity',
};

/** Map app `BlendMode` to a CSS `mix-blend-mode` value. */
export function mapBlendModeToCss(blendMode: BlendMode | undefined): React.CSSProperties['mixBlendMode'] {
  if (!blendMode) return 'normal';
  return CSS_BLEND_MODE_MAP[blendMode] ?? 'normal';
}

/**
 * TASK-214 follow-up: normalize a tile-render failure (worker crash, wasm fetch
 * 404, pdfium error, …) into the message shown in the layer's error badge and
 * logged to the console. Exported for unit tests.
 */
export function formatPdfTileErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Partition `PdfLinked` layers relative to the lowest visible ink/tile layer
 * so PDF backgrounds render behind ink while PDF overlays render above ink.
 */
export function partitionPdfLinkedLayersByInkOrder(
  layers: ReadonlyArray<LayerItem>,
  isLayerEffectivelyVisible: (layer: LayerItem) => boolean = (l) => l.visible
): { underlay: LayerItem[]; overlay: LayerItem[] } {
  const underlay: LayerItem[] = [];
  const overlay: LayerItem[] = [];

  // App `layers` array is top-first (index 0 is the topmost layer, Background
  // is last — see DocumentLifecycleManager.tsx). Find the topmost visible
  // non-pdf-linked drawable layer; any PdfLinked layer at a lower index sits
  // above it (overlay), while one at a higher index sits below it (underlay).
  const firstInkIndex = layers.findIndex(
    (l) => !isPdfLinkedLayer(l) && l.type !== 'folder' && isLayerEffectivelyVisible(l)
  );

  layers.forEach((layer, idx) => {
    if (!isPdfLinkedLayer(layer) || !isLayerEffectivelyVisible(layer)) return;
    if (!getPdfLinkedMeta(layer)) return;
    if (firstInkIndex === -1 || idx > firstInkIndex) {
      underlay.push(layer);
    } else {
      overlay.push(layer);
    }
  });

  return { underlay, overlay };
}

interface PdfLinkedTileCanvasProps {
  docId: string;
  layer: LayerItem;
  meta: PdfLinkedMeta;
  dimensions: CanvasDimensions;
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  zoomTier: number;
  effectiveOpacity: number;
  client: PdfRendererClient;
  zIndex: number;
  viewportRef?: React.RefObject<HTMLElement | null>;
  onPageSizeResolved?: (sourceId: string, pageIndex: number, size: { widthPt: number; heightPt: number }) => void;
}

const PdfLinkedTileCanvas: React.FC<PdfLinkedTileCanvasProps> = ({
  docId,
  layer,
  meta,
  dimensions,
  pan,
  zoom,
  rotation,
  flipX,
  flipY,
  zoomTier,
  effectiveOpacity,
  client,
  zIndex,
  viewportRef,
  onPageSizeResolved,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const lodControllerRef = useRef<PdfLodController | null>(null);
  const [tileMeta, setTileMeta] = useState<{
    pageWidthPt: number;
    pageHeightPt: number;
    width: number;
    height: number;
  } | null>(null);
  // TASK-214 follow-up: worker/init/render failures used to vanish into a
  // console.warn and a blank canvas. Track them so the layer can show a small,
  // non-intrusive error badge instead (pointer-events stay off — drawing is
  // never blocked by the badge).
  const [renderError, setRenderError] = useState<string | null>(null);

  const renderBg = meta.renderBg === 'transparent' ? 'transparent' : 'opaque';
  const cropKey = meta.cropRect ? meta.cropRect.join(',') : 'full';
  // TASK-214 follow-up (task 2): full-page layers without a transform are
  // engine-eligible — the engine compositor renders them 1:1 full-bleed UNDER
  // the ink layers (no opaque DOM canvas over the WebGPU canvas). Cropped or
  // transformed snippet layers keep the legacy DOM canvas path.
  const engineEligible = !meta.cropRect && !meta.transform;
  // PR 6: engine-eligible layers keep their `base` quad at ~108 DPI (zoomTier 1)
  // while the debounced `PdfLodController` handles razor-sharp zoomed sub-rects.
  const baseZoomTier = engineEligible ? 1 : zoomTier;

  // Manage per-layer debounced LOD controller lifecycle.
  useEffect(() => {
    if (!engineEligible) return;
    const ctrl = new PdfLodController({ client });
    lodControllerRef.current = ctrl;
    return () => {
      ctrl.dispose();
      if (lodControllerRef.current === ctrl) {
        lodControllerRef.current = null;
      }
    };
  }, [client, engineEligible, docId, layer.id]);

  // Feed camera changes into the debounced LOD controller.
  useEffect(() => {
    if (!engineEligible) return;
    const ctrl = lodControllerRef.current;
    if (!ctrl) return;
    const vpEl = viewportRef?.current;
    const vpW = vpEl?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : dimensions.width);
    const vpH = vpEl?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : dimensions.height);
    const dpr = typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
      ? Math.max(1, window.devicePixelRatio)
      : 1;
    ctrl.updateView({
      viewportWidth: vpW,
      viewportHeight: vpH,
      pan,
      zoom,
      rotation,
      flipX,
      flipY,
      dpr,
    });
  }, [
    engineEligible,
    viewportRef,
    dimensions.width,
    dimensions.height,
    pan.x,
    pan.y,
    zoom,
    rotation,
    flipX,
    flipY,
  ]);

  useEffect(() => {
    let cancelled = false;
    const req = {
      sourceId: meta.sourceId,
      pageIndex: meta.pageIndex,
      cropRect: meta.cropRect ? ([...meta.cropRect] as [number, number, number, number]) : null,
      zoomTier: baseZoomTier,
      renderBg,
    } as const;

    // Clear stale LOD immediately when page/source changes on engine layers.
    if (engineEligible) {
      lodControllerRef.current?.clearNow();
    }

    void client
      .renderTile(docId, req)
      .then(async (tile: PdfRenderedTile) => {
        if (cancelled) return;
        setRenderError(null);
        if (engineEligible) {
          // PR 6: upload the low-res ~108 DPI render directly into the decoupled
          // `base` GPU quad slot (no full-canvas resampling copy, stale `lod` cleared).
          try {
            const result = await uploadPdfBaseQuadToEngine({
              docId,
              layerId: layer.id,
              tile,
              target: {
                x: 0,
                y: 0,
                width: dimensions.width,
                height: dimensions.height,
              },
              clearStaleLod: true,
              isCancelled: () => cancelled,
            });
            if (cancelled) return;
            if (result.status === 'uploaded') {
              lodControllerRef.current?.setBase({
                docId,
                layerId: layer.id,
                sourceId: meta.sourceId,
                pageIndex: meta.pageIndex,
                renderBg,
                docWidth: dimensions.width,
                docHeight: dimensions.height,
                pageWidthPt: tile.pageWidthPt,
                pageHeightPt: tile.pageHeightPt,
                baseWidth: tile.width,
                baseHeight: tile.height,
              });
            } else if (result.status === 'engine-inactive') {
              setRenderError('engine backend not ready — PDF upload deferred');
            }
          } catch (err) {
            if (cancelled) return;
            const message = formatPdfTileErrorMessage(err);
            console.error(
              `[PdfLinkedOverlay] engine base quad upload failed (doc=${docId} layer=${layer.id} page=${meta.pageIndex}):`,
              err
            );
            setRenderError(message);
          }
        } else {
          // Legacy DOM path (cropped/transformed snippet layers).
          const canvas = canvasRef.current;
          if (canvas) {
            if (canvas.width !== tile.width) canvas.width = tile.width;
            if (canvas.height !== tile.height) canvas.height = tile.height;
            const ctx = canvas.getContext('2d');
            if (ctx && typeof ImageData !== 'undefined') {
              const clamped = new Uint8ClampedArray(tile.rgba.byteLength);
              clamped.set(tile.rgba);
              ctx.putImageData(new ImageData(clamped, tile.width, tile.height), 0, 0);
            }
          }
        }
        setTileMeta({
          pageWidthPt: tile.pageWidthPt,
          pageHeightPt: tile.pageHeightPt,
          width: tile.width,
          height: tile.height,
        });
        onPageSizeResolved?.(tile.sourceId, tile.pageIndex, {
          widthPt: tile.pageWidthPt,
          heightPt: tile.pageHeightPt,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        const message = formatPdfTileErrorMessage(err);
        console.error(
          `[PdfLinkedOverlay] tile render failed (doc=${docId} source=${meta.sourceId} page=${meta.pageIndex} zoomTier=${baseZoomTier}):`,
          err
        );
        setRenderError(message);
      });

    return () => {
      cancelled = true;
    };
  }, [
    client,
    docId,
    meta.sourceId,
    meta.pageIndex,
    cropKey,
    baseZoomTier,
    renderBg,
    engineEligible,
    layer.id,
    dimensions.width,
    dimensions.height,
    onPageSizeResolved,
  ]);

  const pageW = tileMeta?.pageWidthPt ?? dimensions.width;
  const pageH = tileMeta?.pageHeightPt ?? dimensions.height;
  const fit = computePdfPageFitBox(meta.cropRect, pageW, pageH, dimensions.width, dimensions.height);
  const opacity = Math.max(0, Math.min(1, effectiveOpacity * (meta.opacity ?? 1)));
  const mixBlendMode = mapBlendModeToCss(meta.blendMode ?? layer.blendMode);
  const cssTransform = formatPdfLayerCssTransform(meta.transform);

  return (
    <div
      data-testid={`pdf-linked-layer-${layer.id}`}
      data-pdf-source-id={meta.sourceId}
      data-pdf-page-index={meta.pageIndex}
      data-pdf-render-bg={renderBg}
      data-pdf-engine={engineEligible ? 'engine' : 'dom'}
      className="absolute pointer-events-none select-none overflow-hidden"
      style={{
        left: `${fit.left}px`,
        top: `${fit.top}px`,
        width: `${fit.width}px`,
        height: `${fit.height}px`,
        // Engine-eligible layers: opacity/blend/background are applied by the
        // engine compositor on the layer itself — the DOM container must stay
        // transparent (TASK-214 task 2: no opaque white box over the canvas).
        opacity: engineEligible ? undefined : opacity,
        mixBlendMode: engineEligible ? undefined : mixBlendMode,
        backgroundColor: !engineEligible && renderBg === 'opaque' ? '#ffffff' : 'transparent',
        transform: cssTransform,
        transformOrigin: '0 0',
        zIndex,
      }}
    >
      {!engineEligible && (
        <canvas
          ref={canvasRef}
          className="w-full h-full block pointer-events-none"
          data-testid={`pdf-linked-canvas-${layer.id}`}
        />
      )}
      {renderError && (
        // TASK-214 follow-up: small, non-intrusive error state — the layer (and
        // therefore this badge) stays pointer-events-none so strokes are never
        // blocked; a later successful tile render clears it.
        <div
          data-testid={`pdf-linked-error-${layer.id}`}
          className="pointer-events-none absolute bottom-1 left-1 right-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] leading-tight text-white"
          title={renderError}
        >
          PDF render failed — {renderError}
        </div>
      )}
    </div>
  );
};

export const PdfLinkedOverlay: React.FC<PdfLinkedOverlayProps> = ({
  docId,
  layers,
  dimensions,
  pan,
  zoom,
  rotation,
  flipX,
  flipY,
  isLayerEffectivelyVisible = (l) => l.visible,
  getEffectiveOpacity = (l) => l.opacity,
  client,
  placement = 'all',
  viewportRef,
  onPageSizeResolved,
}) => {
  const visiblePdfLayers = useMemo(() => {
    if (placement === 'all') {
      return layers.filter(
        (l) => isPdfLinkedLayer(l) && isLayerEffectivelyVisible(l) && getPdfLinkedMeta(l) != null
      );
    }
    const { underlay, overlay } = partitionPdfLinkedLayersByInkOrder(layers, isLayerEffectivelyVisible);
    return placement === 'underlay' ? underlay : overlay;
  }, [layers, isLayerEffectivelyVisible, placement]);

  // Invariant 1: do NOT initialize the PDF worker or fetch pdfium.wasm unless
  // the document actually has a visible PdfLinked layer.
  if (!docId || visiblePdfLayers.length === 0) {
    return null;
  }

  const resolvedClient = client ?? getPdfRendererClient();
  const zoomTier = quantizeZoomTier(zoom);

  return (
    <div
      data-testid={`pdf-linked-overlay-${placement}`}
      className="absolute top-0 left-0 origin-top-left pointer-events-none [&_*]:pointer-events-none select-none"
      style={{
        width: dimensions.width,
        height: dimensions.height,
        transform: formatArtboardTransform(pan, zoom, rotation, flipX, flipY, dimensions),
        transformOrigin: '0 0',
        zIndex: placement === 'overlay' ? 10 : 0,
      }}
    >
      {visiblePdfLayers.map((layer, index) => {
        const meta = getPdfLinkedMeta(layer);
        if (!meta) return null;
        return (
          <PdfLinkedTileCanvas
            key={layer.id}
            docId={docId}
            layer={layer}
            meta={meta}
            dimensions={dimensions}
            pan={pan}
            zoom={zoom}
            rotation={rotation}
            flipX={flipX}
            flipY={flipY}
            zoomTier={zoomTier}
            effectiveOpacity={getEffectiveOpacity(layer)}
            client={resolvedClient}
            zIndex={index + 1}
            viewportRef={viewportRef}
            onPageSizeResolved={onPageSizeResolved}
          />
        );
      })}
    </div>
  );
};
