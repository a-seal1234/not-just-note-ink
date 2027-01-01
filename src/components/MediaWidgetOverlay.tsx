/**
 * D4.1 — On-screen interactive HTML widget renderer for `LayerType::Media` layers.
 *
 * Renders `PlayableMediaNode` payloads of kind `html` inside a sandboxed iframe:
 * - `sandbox="allow-scripts"` WITHOUT `allow-same-origin` (prevents script access to
 *   parent DOM / OPFS / localStorage).
 * - Injects an offline CSP `<meta>` tag to block network leaks by default.
 * - Applies `CameraState` as a CSS `transform: matrix(...)` matching the engine's
 *   `doc_to_phys_affine` formula.
 * - Supports `draw` / `interact` pointer-events toggle (D4.2).
 */

import { useMemo } from 'react';
import { useState, useEffect } from 'react';
import type { LayerItem, MediaBounds } from '../types/editor';
import type { CameraTransformState } from '../hooks/useCanvasNavigation';
import { injectPosterBridge } from '../utils/posterCapture';
import { getAssetBytes } from '../utils/nativeEngineBridge';

export type WidgetInteractionMode = 'draw' | 'interact';

export interface MediaWidgetOverlayProps {
  docId?: string | null;
  layers: ReadonlyArray<LayerItem>;
  camera: CameraTransformState;
  isLayerEffectivelyVisible?: (layer: LayerItem) => boolean;
  getEffectiveOpacity?: (layer: LayerItem) => number;
  /** D4.2: 'draw' = pointer-events none (pen draws over widget), 'interact' = auto. */
  interactionMode?: WidgetInteractionMode;
}

/** Builds the sandboxed srcdoc HTML for a media widget. */
export function buildWidgetSrcdoc(html: string): string {
  // Offline CSP: block all network requests by default.
  const cspMeta =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; script-src \'unsafe-inline\' \'unsafe-eval\'">';
  // Inject CSP meta tag into <head> (or prepend if no head).
  const headIdx = html.toLowerCase().indexOf('<head>');
  if (headIdx >= 0) {
    const insertAt = headIdx + 6; // after '<head>'
    return html.slice(0, insertAt) + cspMeta + html.slice(insertAt);
  }
  return cspMeta + html;
}

/** Computes the CSS transform matrix from CameraTransformState + MediaBounds. */
export function computeWidgetTransform(bounds: MediaBounds, camera: CameraTransformState): string {
  const { pan, zoom, rotation, flipX, flipY } = camera;
  const cos = Math.cos((-rotation * Math.PI) / 180);
  const sin = Math.sin((-rotation * Math.PI) / 180);
  // Affine matrix matching doc_to_phys_affine: scale by zoom, rotate, flip, then translate.
  const a = zoom * cos * (flipX ? -1 : 1);
  const b = zoom * sin * (flipX ? -1 : 1);
  const c = -zoom * sin * (flipY ? -1 : 1);
  const d = zoom * cos * (flipY ? -1 : 1);
  const e = pan.x + bounds.x * zoom;
  const f = pan.y + bounds.y * zoom;
  return `matrix(${a}, ${b}, ${c}, ${d}, ${e}, ${f})`;
}

/** D4.1: Fetch HTML widget payload from content store. */
function useWidgetHtml(docId: string, entryAssetHash: string): string | null {
  const [html, setHtml] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getAssetBytes(docId, entryAssetHash).then((bytes) => {
      if (!cancelled && bytes) {
        setHtml(new TextDecoder().decode(bytes));
      }
    });
    return () => { cancelled = true; };
  }, [docId, entryAssetHash]);

  return html;
}

/** D4.1: Individual widget iframe with fetched HTML content. */
function MediaWidgetIframe({ docId, node, opacity, camera, pointerEvents }: {
  docId: string;
  node: NonNullable<LayerItem['mediaNode']>;
  opacity: number;
  camera: CameraTransformState;
  pointerEvents: 'auto' | 'none';
}) {
  const htmlString = useWidgetHtml(docId, node.payload.kind === 'html' ? node.payload.entryAssetHash : '');
  const fallbackHtml = `<div style="width:${node.bounds.width}px;height:${node.bounds.height}px;background:#fff;border:1px solid #ccc;display:flex;align-items:center;justify-content:center;font-family:sans-serif;">Widget: ${node.id}</div>`;
  const srcdoc = injectPosterBridge(buildWidgetSrcdoc(htmlString ?? fallbackHtml));
  const transform = computeWidgetTransform(node.bounds, camera);

  return (
    <div
      data-testid={`media-widget-${node.id}`}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width: node.bounds.width,
        height: node.bounds.height,
        transform,
        transformOrigin: '0 0',
        opacity,
        pointerEvents,
        overflow: 'hidden',
      }}
    >
      <iframe
        sandbox="allow-scripts"
        srcDoc={srcdoc}
        style={{
          width: '100%',
          height: '100%',
          border: 'none',
          pointerEvents,
        }}
        title={`Media widget ${node.id}`}
      />
    </div>
  );
}

export function MediaWidgetOverlay({
  docId,
  layers,
  camera,
  isLayerEffectivelyVisible,
  getEffectiveOpacity,
  interactionMode = 'draw',
}: MediaWidgetOverlayProps) {
  const mediaLayers = useMemo(
    () =>
      layers.filter(
        (l) =>
          l.type === 'media' &&
          l.mediaNode != null &&
          (isLayerEffectivelyVisible ? isLayerEffectivelyVisible(l) : l.visible !== false),
      ),
    [layers, isLayerEffectivelyVisible],
  );

  if (mediaLayers.length === 0) return null;

  const pointerEvents = interactionMode === 'interact' ? 'auto' : 'none';

  return (
    <div
      className="media-widget-overlay"
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 0,
      }}
      data-testid="media-widget-overlay"
    >
      {mediaLayers.map((layer) => {
        const node = layer.mediaNode!;
        if (node.payload.kind !== 'html') return null;
        const opacity = getEffectiveOpacity ? getEffectiveOpacity(layer) : layer.opacity ?? 1.0;
        return (
          <MediaWidgetIframe
            key={node.id}
            docId={docId ?? ''}
            node={node}
            opacity={opacity}
            camera={camera}
            pointerEvents={pointerEvents}
          />
        );
      })}
    </div>
  );
}

export default MediaWidgetOverlay;
