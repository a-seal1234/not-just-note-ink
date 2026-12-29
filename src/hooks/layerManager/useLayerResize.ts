import { useCallback } from 'react';
import {
  CanvasDimensions,
  ComicFrame,
  LayerItem,
  LayerTreeDelta,
  TextLayerData,
  TileDelta,
  VectorStroke,
} from '../../types/editor';
import { PerspectiveRuler, StraightRuler } from '../../types/perspective';
import { ResizeCanvasOptions } from '../../types/settings';
import { recoveryService } from '../../services/recoveryService';
import { flushLayerTreeDiffNow } from '../../utils/collabLayerTreeFlush';
import {
  requestNativeThumbnails,
  resizeNativeCanvas,
} from '../../utils/nativeEngineBridge';
import { ensureTextFont, isTextFontReady } from '../../utils/privateFonts';
import { isFontFamilyMissing } from '../../utils/textSettings';
import { createLayerTreeSnapshotDelta } from './layerTreeOps';
import { LayerManagerContext } from './types';
import { useLiveLayers } from './useLiveLayers';

export interface CanvasResizeResult {
  beforeDimensions: CanvasDimensions;
  afterDimensions: CanvasDimensions;
  offsetX: number;
  offsetY: number;
  scaleX: number;
  scaleY: number;
  scaleContent: boolean;
  tileDeltas: TileDelta[];
  layerTreeDelta: LayerTreeDelta;
  /** Resolves when the engine has resized and drawn all layers. */
  finished?: Promise<void>;
}

function transformPoint(
  x: number,
  y: number,
  scaleContent: boolean,
  offsetX: number,
  offsetY: number,
  scaleX: number,
  scaleY: number
): { x: number; y: number } {
  if (scaleContent) {
    return { x: x * scaleX, y: y * scaleY };
  }
  return { x: x + offsetX, y: y + offsetY };
}

function transformAngleForResize(
  angleDeg: number,
  scaleContent: boolean,
  scaleX: number,
  scaleY: number
): number {
  if (!scaleContent || Math.abs(scaleX - scaleY) < 1e-6) return angleDeg;
  const rad = (angleDeg * Math.PI) / 180;
  const nextDeg = (Math.atan2(Math.sin(rad) * scaleY, Math.cos(rad) * scaleX) * 180) / Math.PI;
  return Number.isFinite(nextDeg) ? nextDeg : angleDeg;
}

export function transformPerspectiveRulerForResize(
  ruler: PerspectiveRuler | null,
  scaleContent: boolean,
  offsetX: number,
  offsetY: number,
  scaleX: number,
  scaleY: number
): PerspectiveRuler | null {
  if (!ruler) return null;
  return {
    ...ruler,
    grid: { ...ruler.grid },
    horizonAngle: transformAngleForResize(ruler.horizonAngle, scaleContent, scaleX, scaleY),
    vps: ruler.vps.map((vp) => {
      const p = transformPoint(vp.x, vp.y, scaleContent, offsetX, offsetY, scaleX, scaleY);
      return { ...vp, x: p.x, y: p.y };
    }),
  };
}

export function transformStraightRulerForResize(
  ruler: StraightRuler | null,
  scaleContent: boolean,
  offsetX: number,
  offsetY: number,
  scaleX: number,
  scaleY: number
): StraightRuler | null {
  if (!ruler) return null;
  const p = transformPoint(ruler.x, ruler.y, scaleContent, offsetX, offsetY, scaleX, scaleY);
  return {
    ...ruler,
    x: p.x,
    y: p.y,
    angle: transformAngleForResize(ruler.angle, scaleContent, scaleX, scaleY),
  };
}

function transformComicFramesForResize(
  frames: ComicFrame[],
  scaleContent: boolean,
  offsetX: number,
  offsetY: number,
  scaleX: number,
  scaleY: number
): ComicFrame[] {
  const avgScale = (scaleX + scaleY) * 0.5;
  return frames.map((frame) => ({
    ...frame,
    polygon: frame.polygon.map((pt) =>
      transformPoint(pt.x, pt.y, scaleContent, offsetX, offsetY, scaleX, scaleY)
    ),
    borderWidth: scaleContent ? Math.max(0.5, frame.borderWidth * avgScale) : frame.borderWidth,
  }));
}

function transformVectorStrokesForResize(
  strokes: VectorStroke[],
  scaleContent: boolean,
  offsetX: number,
  offsetY: number,
  scaleX: number,
  scaleY: number
): VectorStroke[] {
  const avgScale = (scaleX + scaleY) * 0.5;
  return strokes.map((stroke) => {
    const nextKnots = stroke.knots.map((k) => {
      const p = transformPoint(k.x, k.y, scaleContent, offsetX, offsetY, scaleX, scaleY);
      const handleIn = k.handleIn
        ? transformPoint(k.handleIn.x, k.handleIn.y, scaleContent, offsetX, offsetY, scaleX, scaleY)
        : k.handleIn;
      const handleOut = k.handleOut
        ? transformPoint(
            k.handleOut.x,
            k.handleOut.y,
            scaleContent,
            offsetX,
            offsetY,
            scaleX,
            scaleY
          )
        : k.handleOut;
      return {
        ...k,
        x: p.x,
        y: p.y,
        width: scaleContent ? Math.max(0.25, (k.width ?? 1) * avgScale) : k.width,
        handleIn,
        handleOut,
      };
    });
    const minP = transformPoint(
      stroke.bounds.minX,
      stroke.bounds.minY,
      scaleContent,
      offsetX,
      offsetY,
      scaleX,
      scaleY
    );
    const maxP = transformPoint(
      stroke.bounds.maxX,
      stroke.bounds.maxY,
      scaleContent,
      offsetX,
      offsetY,
      scaleX,
      scaleY
    );
    return {
      ...stroke,
      knots: nextKnots,
      baseWidth: scaleContent ? Math.max(0.25, stroke.baseWidth * avgScale) : stroke.baseWidth,
      bounds: {
        minX: minP.x,
        minY: minP.y,
        maxX: maxP.x,
        maxY: maxP.y,
      },
    };
  });
}

function transformTextDataForResize(
  textData: TextLayerData,
  scaleContent: boolean,
  offsetX: number,
  offsetY: number,
  scaleX: number,
  scaleY: number
): TextLayerData {
  const p = transformPoint(textData.x, textData.y, scaleContent, offsetX, offsetY, scaleX, scaleY);
  if (!scaleContent) {
    return { ...textData, x: p.x, y: p.y };
  }
  const avgScale = (scaleX + scaleY) * 0.5;
  return {
    ...textData,
    x: p.x,
    y: p.y,
    fontSize: Math.max(4, Math.round(textData.fontSize * avgScale)),
    maxWidth:
      typeof textData.maxWidth === 'number'
        ? Math.max(10, Math.round(textData.maxWidth * scaleX))
        : textData.maxWidth,
  };
}

export interface CanvasResizeGeometry {
  scaleContent: boolean;
  offsetX: number;
  offsetY: number;
  scaleX: number;
  scaleY: number;
}

/** Moves and scales text, strokes and frames like the pixels. Other layers stay the same object. */
function resizeLayerContents(layers: LayerItem[], geometry: CanvasResizeGeometry): LayerItem[] {
  const { scaleContent, offsetX, offsetY, scaleX, scaleY } = geometry;
  const geometryChanged = scaleContent
    ? Math.abs(scaleX - 1) > 1e-6 || Math.abs(scaleY - 1) > 1e-6
    : offsetX !== 0 || offsetY !== 0;
  if (!geometryChanged) return layers;
  const place = [scaleContent, offsetX, offsetY, scaleX, scaleY] as const;
  return layers.map((l) => {
    if (!l.comicFrames?.length && !l.vectorStrokes?.length && !l.textData) return l;
    const moved = { ...l };
    if (l.comicFrames?.length) {
      moved.comicFrames = transformComicFramesForResize(l.comicFrames, ...place);
    }
    if (l.vectorStrokes?.length) {
      moved.vectorStrokes = transformVectorStrokesForResize(l.vectorStrokes, ...place);
    }
    if (l.textData) moved.textData = transformTextDataForResize(l.textData, ...place);
    return moved;
  });
}

export function useLayerResize(ctx: LayerManagerContext) {
  const {
    dimensions,
    dimensionsRef,
    activeSessionIdRef,
    layers,
    layersRef,
    activeLayerId,
    activeLayerIdRef,
    setLayers,
  } = ctx;
  const { syncLiveLayers, drawLiveLayer } = useLiveLayers(ctx);

  // Native Rust tile-by-tile canvas resize (zero full-doc HTMLCanvasElement in WebView2)
  const resizeCanvas = useCallback(
    (
      newDims: CanvasDimensions,
      options: ResizeCanvasOptions = { width: newDims.width, height: newDims.height }
    ): CanvasResizeResult => {
      const {
        scaleContent = false,
        anchor = 'center',
        backgroundColor = '#ffffff',
      } = options;

      const currentDims = dimensionsRef?.current ?? dimensions;
      const beforeLayers = layersRef?.current ?? layers;
      const curActiveLayerId = activeLayerIdRef?.current ?? activeLayerId ?? '';

      const currentW = currentDims.width;
      const currentH = currentDims.height;
      const newW = newDims.width;
      const newH = newDims.height;
      const scaleX = newW / Math.max(1, currentW);
      const scaleY = newH / Math.max(1, currentH);

      let offsetX = 0;
      let offsetY = 0;

      if (!scaleContent) {
        if (typeof options.offsetX === 'number' && Number.isFinite(options.offsetX)) {
          offsetX = Math.round(options.offsetX);
        } else if (anchor === 'top-left' || anchor === 'left' || anchor === 'bottom-left') {
          offsetX = 0;
        } else if (anchor === 'top-right' || anchor === 'right' || anchor === 'bottom-right') {
          offsetX = newW - currentW;
        } else {
          offsetX = Math.round((newW - currentW) / 2);
        }

        if (typeof options.offsetY === 'number' && Number.isFinite(options.offsetY)) {
          offsetY = Math.round(options.offsetY);
        } else if (anchor === 'top-left' || anchor === 'top' || anchor === 'top-right') {
          offsetY = 0;
        } else if (anchor === 'bottom-left' || anchor === 'bottom' || anchor === 'bottom-right') {
          offsetY = newH - currentH;
        } else {
          offsetY = Math.round((newH - currentH) / 2);
        }
      }

      const nextLayers = resizeLayerContents(beforeLayers, {
        scaleContent,
        offsetX,
        offsetY,
        scaleX,
        scaleY,
      });

      const layerTreeDelta = createLayerTreeSnapshotDelta(
        beforeLayers,
        nextLayers,
        curActiveLayerId,
        curActiveLayerId
      );

      if (layersRef) {
        layersRef.current = nextLayers;
      }
      setLayers(nextLayers);
      if (dimensionsRef) {
        dimensionsRef.current = newDims;
      }

      const docId = activeSessionIdRef.current;
      let resized: Promise<void> | undefined;
      if (docId) {
        resized = resizeNativeCanvas({
          docId,
          dimensions: newDims,
          offsetX,
          offsetY,
          scaleContent,
          bgHex: backgroundColor,
          recordHistory: true,
        })
          .then(async () => {
            if (activeSessionIdRef.current !== docId) return;
            await syncLiveLayers(docId);
            for (const layer of nextLayers) {
              const font = layer.textData?.fontFamily;
              // The engine has moved the pixels: they still show a font that is not here
              if (font && isFontFamilyMissing(font)) continue;
              if (font && !isTextFontReady(font)) {
                void ensureTextFont(font)?.then(() =>
                  isTextFontReady(font) ? drawLiveLayer(docId, layer.id) : undefined
                );
              } else if (layer.textData || layer.vectorStrokes?.length) {
                await drawLiveLayer(docId, layer.id);
              }
            }
            if (activeSessionIdRef.current === docId) {
              await requestNativeThumbnails(docId, nextLayers.map((l) => l.id));
            }
          })
          .catch((err) => console.warn('[LayerResize] Native canvas resize failed:', err));
        recoveryService.notifyCanvasResized(docId, resized);
      }

      return {
        beforeDimensions: { ...currentDims },
        afterDimensions: { ...newDims },
        offsetX,
        offsetY,
        scaleX,
        scaleY,
        scaleContent,
        tileDeltas: [],
        layerTreeDelta,
        finished: resized,
      };
    },
    [
      activeLayerId,
      activeLayerIdRef,
      activeSessionIdRef,
      dimensions,
      dimensionsRef,
      drawLiveLayer,
      layers,
      layersRef,
      setLayers,
      syncLiveLayers,
    ]
  );

  /**
   * Moves the content of the layers for a resize that the engine does itself, and returns the
   * layers that changed. The engine stores them in the same undo step as the pixels.
   */
  const moveLayerContents = useCallback(
    (geometry: CanvasResizeGeometry): LayerItem[] => {
      const before = layersRef.current;
      const next = resizeLayerContents(before, geometry);
      const moved = next.filter((l, i) => l !== before[i]);
      if (moved.length > 0) {
        // Peers move their own copies when they get the resize. The whole list could bring back a
        // text that one of them has just changed. An undo changes stroke lists in place, and only
        // a new array is compared with what they have.
        flushLayerTreeDiffNow([...before]);
        flushLayerTreeDiffNow(next, { isMadeByPeers: true });
        layersRef.current = next;
        setLayers(next);
      }
      return moved;
    },
    [layersRef, setLayers]
  );

  return {
    resizeCanvas,
    moveLayerContents,
  };
}
