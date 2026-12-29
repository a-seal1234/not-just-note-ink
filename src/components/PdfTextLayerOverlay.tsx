/**
 * TASK-214 — Interactive Transparent Text Layer (Non-destructive Text Selection).
 *
 * Overlays transparent, selectable text spans aligned with each visible
 * `PdfLinked` layer's `cropRect`, `transform`, and viewport zoom/pan.
 *
 * `pointer-events` gating:
 *   - PDF Text Select mode ON (`textSelectEnabled === true`) →
 *     `pointer-events: auto`, so users can drag-select and copy text
 *     directly from the PDF — including while a drawing tool is active
 *     (the explicit toggle takes precedence; TASK-214 S4 UX fix).
 *   - PDF Text Select mode OFF → `pointer-events: none` (zero interference
 *     with stylus input) unless the dedicated `text-select` tool is active.
 *
 * Preserves Invariant 1: returns `null` and never initializes the PDF worker
 * when the document has no visible `PdfLinked` layers.
 */

import React, { useEffect, useMemo, useState } from 'react';
import type { CanvasDimensions, LayerItem, PdfLinkedMeta } from '../types/editor';
import { getPdfLinkedMeta, isPdfLinkedLayer } from '../types/editor';
import {
  computePdfPageFitBox,
  formatPdfLayerCssTransform,
  getPdfRendererClient,
  mapTextSpanToOverlayRect,
  type PdfRendererClient,
  type PdfTextSpan,
} from '../services/pdf';

export interface PdfTextLayerOverlayProps {
  docId: string | null | undefined;
  layers: ReadonlyArray<LayerItem>;
  dimensions: CanvasDimensions;
  /** True only when the user is in PDF Text Select mode (false for pen/brush/eraser). */
  textSelectEnabled: boolean;
  isLayerEffectivelyVisible?: (layer: LayerItem) => boolean;
  /** Optional known page sizes in PDF points, keyed by `${sourceId}:${pageIndex}`. */
  pageSizes?: Readonly<Record<string, { widthPt: number; heightPt: number }>>;
  /** Optional preloaded spans for unit tests, keyed by `${sourceId}:${pageIndex}`. */
  initialSpans?: Readonly<Record<string, PdfTextSpan[]>>;
  /** Optional injected client (for unit tests). */
  client?: PdfRendererClient;
}

/**
 * Determine whether the transparent PDF text layer should accept pointer events.
 *
 * The explicit text-selection toggle takes precedence over the active drawing
 * tool: with `textSelectMode` ON the layer becomes selectable immediately,
 * even while a drawing tool (brush, pen, …) is active (TASK-214 smoke-test
 * S4 UX fix — toggling the control ON must do something visible at once).
 * With `textSelectMode` OFF the layer stays inert (`pointer-events: none`)
 * regardless of the tool. The dedicated `text-select` tool is always
 * selectable.
 */
export function isPdfTextLayerPointerEnabled(
  textSelectMode: boolean,
  tool?: string
): boolean {
  if (tool === 'text-select') return true;
  return textSelectMode;
}

interface PdfTextLayerForItemProps {
  docId: string;
  layer: LayerItem;
  meta: PdfLinkedMeta;
  dimensions: CanvasDimensions;
  pointerEnabled: boolean;
  pageSize?: { widthPt: number; heightPt: number };
  preloadedSpans?: PdfTextSpan[];
  client: PdfRendererClient;
}

const PdfTextLayerForItem: React.FC<PdfTextLayerForItemProps> = ({
  docId,
  layer,
  meta,
  dimensions,
  pointerEnabled,
  pageSize,
  preloadedSpans,
  client,
}) => {
  const [spans, setSpans] = useState<PdfTextSpan[]>(preloadedSpans ?? []);

  useEffect(() => {
    if (preloadedSpans) {
      setSpans(preloadedSpans);
      return;
    }
    let cancelled = false;
    void client
      .extractTextSpans(docId, meta.sourceId, meta.pageIndex)
      .then((next) => {
        if (!cancelled) setSpans(next);
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn('[PdfTextLayerOverlay] failed to extract text spans:', err);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, docId, meta.sourceId, meta.pageIndex, preloadedSpans]);

  const pageW = pageSize?.widthPt ?? dimensions.width;
  const pageH = pageSize?.heightPt ?? dimensions.height;
  const fit = computePdfPageFitBox(meta.cropRect, pageW, pageH, dimensions.width, dimensions.height);
  const cssTransform = formatPdfLayerCssTransform(meta.transform);

  const mappedSpans = useMemo(() => {
    return spans
      .map((span) =>
        mapTextSpanToOverlayRect(span, meta.cropRect, pageW, pageH, fit.width, fit.height)
      )
      .filter((s): s is NonNullable<typeof s> => s !== null);
  }, [spans, meta.cropRect, pageW, pageH, fit.width, fit.height]);

  return (
    <div
      data-testid={`pdf-text-layer-${layer.id}`}
      data-pointer-events={pointerEnabled ? 'auto' : 'none'}
      className="absolute overflow-hidden"
      style={{
        left: `${fit.left}px`,
        top: `${fit.top}px`,
        width: `${fit.width}px`,
        height: `${fit.height}px`,
        transform: cssTransform,
        transformOrigin: '0 0',
        pointerEvents: pointerEnabled ? 'auto' : 'none',
        userSelect: pointerEnabled ? 'text' : 'none',
        WebkitUserSelect: pointerEnabled ? 'text' : 'none',
        cursor: pointerEnabled ? 'text' : 'default',
      }}
    >
      {mappedSpans.map((span, idx) => (
        <span
          key={`${layer.id}-${idx}`}
          data-testid="pdf-text-span"
          data-page-index={span.pageIndex}
          style={{
            position: 'absolute',
            left: `${span.left}px`,
            top: `${span.top}px`,
            width: `${span.width}px`,
            height: `${span.height}px`,
            fontSize: `${span.fontSize}px`,
            lineHeight: 1,
            color: 'transparent',
            whiteSpace: 'pre',
            transformOrigin: '0 0',
            pointerEvents: pointerEnabled ? 'auto' : 'none',
            userSelect: pointerEnabled ? 'text' : 'none',
            WebkitUserSelect: pointerEnabled ? 'text' : 'none',
          }}
        >
          {span.text}
        </span>
      ))}
    </div>
  );
};

export const PdfTextLayerOverlay: React.FC<PdfTextLayerOverlayProps> = ({
  docId,
  layers,
  dimensions,
  textSelectEnabled,
  isLayerEffectivelyVisible = (l) => l.visible,
  pageSizes,
  initialSpans,
  client,
}) => {
  const visiblePdfLayers = useMemo(
    () =>
      layers.filter(
        (l) => isPdfLinkedLayer(l) && isLayerEffectivelyVisible(l) && getPdfLinkedMeta(l) != null
      ),
    [layers, isLayerEffectivelyVisible]
  );

  // Invariant 1: do NOT initialize the PDF worker when no visible PdfLinked layer exists.
  if (!docId || visiblePdfLayers.length === 0) {
    return null;
  }

  const resolvedClient = client ?? getPdfRendererClient();

  return (
    <div
      data-testid="pdf-text-layer-overlay"
      data-pointer-events={textSelectEnabled ? 'auto' : 'none'}
      className={`absolute inset-0 z-25 ${
        textSelectEnabled
          ? 'pointer-events-auto'
          : 'pointer-events-none [&_*]:pointer-events-none'
      }`}
      style={{
        pointerEvents: textSelectEnabled ? 'auto' : 'none',
        userSelect: textSelectEnabled ? 'text' : 'none',
      }}
    >
      {visiblePdfLayers.map((layer) => {
        const meta = getPdfLinkedMeta(layer);
        if (!meta) return null;
        const sizeKey = `${meta.sourceId}:${meta.pageIndex}`;
        return (
          <PdfTextLayerForItem
            key={layer.id}
            docId={docId}
            layer={layer}
            meta={meta}
            dimensions={dimensions}
            pointerEnabled={textSelectEnabled}
            pageSize={pageSizes?.[sizeKey]}
            preloadedSpans={initialSpans?.[sizeKey]}
            client={resolvedClient}
          />
        );
      })}
    </div>
  );
};
