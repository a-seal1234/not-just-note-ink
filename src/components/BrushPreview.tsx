import React, { useRef, useEffect, useState } from 'react';
import { BrushSettings, BrushPresetId, CspSubTip } from '../types/editor';
import {
  cancelBrushPreviewForCanvas,
  renderBrushStrokePreview,
  BrushPreviewOptions,
} from '../utils/brushPreview';
import { getBuiltinBrushConfig } from '../utils/presetBrushes';
import { getPreloadedTipImage, preloadTipImage } from '../utils/brushStorage';
import { DEFAULT_BRUSH_PRESET_ID } from '../utils/brushPresetManager';
import { isNativeCanvasActive, subscribeNativeCanvasActive } from '../utils/nativeEngineBridge';

interface BrushPreviewProps {
  preset?: BrushPresetId;
  settings?: Partial<BrushSettings>;
  tool?: 'brush' | 'eraser';
  strokeColor?: string;
  secondaryColor?: string;
  backgroundColor?: string;
  className?: string;
  width?: number;
  height?: number;
  isLiveCard?: boolean;
  lazy?: boolean;
  customTipImage?: HTMLImageElement;
  customTipAngle?: number;
}

function resolveCanvasStrokeColor(
  rawColor: string | undefined,
  el: HTMLElement | null
): string {
  if (!rawColor || rawColor === 'currentColor') {
    if (el && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const computed = window.getComputedStyle(el).color;
      if (computed) return computed;
    }
    return '#e5e5e5';
  }
  const trimmed = rawColor.trim();
  const varMatch = trimmed.match(/^var\(\s*(--[^,\s)]+)/);
  if (varMatch && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const target = el ?? (typeof document !== 'undefined' ? document.documentElement : null);
    if (target) {
      const resolved = window.getComputedStyle(target).getPropertyValue(varMatch[1]).trim();
      if (resolved) return resolved;
    }
  }
  return trimmed;
}

function resolveCachedSubTips(
  subTips?: CspSubTip[],
  existing?: HTMLImageElement[]
): HTMLImageElement[] | undefined {
  if (existing && existing.length > 0) return existing;
  if (!subTips || subTips.length === 0) return undefined;
  const out: HTMLImageElement[] = [];
  for (const st of subTips) {
    const img = getPreloadedTipImage(st.dataUrl);
    if (img) out.push(img);
  }
  return out.length > 0 ? out : undefined;
}

// Shared singleton IntersectionObserver & ResizeObserver across all <BrushPreview> rows
// (collapses 100-200 per-item browser observer instances down to 2).
let sharedVisibilityObserver: IntersectionObserver | null = null;
let sharedVisibilityCtor: typeof IntersectionObserver | null = null;
const visibilityCallbacks = new WeakMap<Element, () => void>();

function observeBrushPreviewVisibility(el: Element, onVisible: () => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    onVisible();
    return () => {};
  }
  if (!sharedVisibilityObserver || sharedVisibilityCtor !== IntersectionObserver) {
    sharedVisibilityCtor = IntersectionObserver;
    sharedVisibilityObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const cb = visibilityCallbacks.get(entry.target);
            if (cb) {
              visibilityCallbacks.delete(entry.target);
              sharedVisibilityObserver?.unobserve(entry.target);
              cb();
            }
          }
        }
      },
      { rootMargin: '140px 0px' }
    );
  }
  visibilityCallbacks.set(el, onVisible);
  sharedVisibilityObserver.observe(el);
  return () => {
    visibilityCallbacks.delete(el);
    sharedVisibilityObserver?.unobserve(el);
  };
}

let sharedResizeObserver: ResizeObserver | null = null;
let sharedResizeCtor: typeof ResizeObserver | null = null;
const resizeCallbacks = new WeakMap<Element, (width: number) => void>();

function observeBrushPreviewWidth(el: Element, onWidth: (width: number) => void): () => void {
  if (typeof ResizeObserver === 'undefined') {
    return () => {};
  }
  if (!sharedResizeObserver || sharedResizeCtor !== ResizeObserver) {
    sharedResizeCtor = ResizeObserver;
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const cb = resizeCallbacks.get(entry.target);
        if (cb) {
          const w = Math.round(entry.contentRect.width);
          if (w > 20) cb(w);
        }
      }
    });
  }
  resizeCallbacks.set(el, onWidth);
  sharedResizeObserver.observe(el);
  return () => {
    resizeCallbacks.delete(el);
    sharedResizeObserver?.unobserve(el);
  };
}

export const BrushPreview: React.FC<BrushPreviewProps> = React.memo(({
  preset = DEFAULT_BRUSH_PRESET_ID,
  settings,
  tool = 'brush',
  strokeColor = 'currentColor',
  secondaryColor,
  backgroundColor = 'transparent',
  className = '',
  width: fixedWidth,
  height: fixedHeight = 34,
  isLiveCard = false,
  lazy = false,
  customTipImage,
  customTipAngle,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(fixedWidth || 140);
  const rafIdRef = useRef<number | null>(null);
  const [assetLoadRevision, setAssetLoadRevision] = useState<number>(0);
  const [nativeCanvasActive, setNativeCanvasActive] = useState<boolean>(() => isNativeCanvasActive());
  const [isVisible, setIsVisible] = useState<boolean>(
    () => !lazy || typeof IntersectionObserver === 'undefined'
  );

  useEffect(() => subscribeNativeCanvasActive(setNativeCanvasActive), []);

  const tipUrl =
    customTipImage?.src ||
    settings?.customTipDataUrl ||
    (settings as { tipDataUrl?: string } | undefined)?.tipDataUrl;
  const dualTipUrl =
    settings?.dualTipImage?.src ||
    settings?.dualTipDataUrl ||
    settings?.dualBrushConfig?.tipDataUrl ||
    (settings as { secondaryTipDataUrl?: string } | undefined)?.secondaryTipDataUrl;
  const paperUrl = settings?.paperTextureImage?.src || settings?.paperTexture;

  const [internalTipImage, setInternalTipImage] = useState<HTMLImageElement | undefined>(() => {
    if (customTipImage) return customTipImage;
    if (tipUrl) return getPreloadedTipImage(tipUrl) || undefined;
    return undefined;
  });
  const [internalDualTipImage, setInternalDualTipImage] = useState<HTMLImageElement | undefined>(() => {
    if (settings?.dualTipImage) return settings.dualTipImage;
    if (settings?.dualBrushConfig?.tipImage) return settings.dualBrushConfig.tipImage;
    if (dualTipUrl) return getPreloadedTipImage(dualTipUrl) || undefined;
    return undefined;
  });
  const [internalPaperImage, setInternalPaperImage] = useState<HTMLImageElement | undefined>(() => {
    if (settings?.paperTextureImage) return settings.paperTextureImage;
    if (paperUrl) return getPreloadedTipImage(paperUrl) || undefined;
    return undefined;
  });

  // Preload primary tip, dual tip, paper texture, and sub-tip arrays
  useEffect(() => {
    let cancelled = false;
    const bump = () => {
      if (!cancelled) setAssetLoadRevision((r) => r + 1);
    };

    if (customTipImage) {
      setInternalTipImage(customTipImage);
    } else if (tipUrl) {
      const cached = getPreloadedTipImage(tipUrl);
      if (cached) {
        setInternalTipImage(cached);
      } else {
        preloadTipImage(tipUrl)
          .then((img) => {
            if (!cancelled) setInternalTipImage(img);
          })
          .catch(() => {});
      }
    } else {
      setInternalTipImage(undefined);
    }

    const explicitDual = settings?.dualTipImage || settings?.dualBrushConfig?.tipImage;
    if (explicitDual) {
      setInternalDualTipImage(explicitDual);
    } else if (dualTipUrl) {
      const cached = getPreloadedTipImage(dualTipUrl);
      if (cached) {
        setInternalDualTipImage(cached);
      } else {
        preloadTipImage(dualTipUrl)
          .then((img) => {
            if (!cancelled) setInternalDualTipImage(img);
          })
          .catch(() => {});
      }
    } else {
      setInternalDualTipImage(undefined);
    }

    if (settings?.paperTextureImage) {
      setInternalPaperImage(settings.paperTextureImage);
    } else if (paperUrl) {
      const cached = getPreloadedTipImage(paperUrl);
      if (cached) {
        setInternalPaperImage(cached);
      } else {
        preloadTipImage(paperUrl)
          .then((img) => {
            if (!cancelled) setInternalPaperImage(img);
          })
          .catch(() => {});
      }
    } else {
      setInternalPaperImage(undefined);
    }

    const subTipsToLoad = [
      ...(settings?.subTips || []),
      ...(settings?.dualSubTips || settings?.dualBrushConfig?.subTips || []),
    ];
    for (const st of subTipsToLoad) {
      if (st.dataUrl && !getPreloadedTipImage(st.dataUrl)) {
        preloadTipImage(st.dataUrl).then(bump).catch(() => {});
      }
    }

    // Ensure newly created procedural built-in tip/dual/paper HTMLImageElements
    // trigger a clean preview re-render as soon as browser PNG decoding completes.
    const pendingListeners: Array<{ img: HTMLImageElement; fn: () => void }> = [];
    const watchPendingImage = (img?: HTMLImageElement) => {
      if (!img) return;
      if (img.complete && (img.naturalWidth || img.width) > 0) return;
      const onLoaded = () => bump();
      if (typeof img.addEventListener === 'function') {
        img.addEventListener('load', onLoaded, { once: true });
        pendingListeners.push({ img, fn: onLoaded });
      }
      if (typeof img.decode === 'function') {
        img.decode().then(bump).catch(() => {});
      }
    };

    watchPendingImage(customTipImage);
    watchPendingImage(settings?.customTipImage);
    watchPendingImage(explicitDual);
    watchPendingImage(settings?.paperTextureImage);
    if (settings?.subTipImages) {
      for (const img of settings.subTipImages) watchPendingImage(img);
    }

    if (
      isVisible &&
      preset &&
      !customTipImage &&
      !settings?.customTipImage &&
      typeof canvasRef.current?.getContext === 'function'
    ) {
      const builtinCfg = getBuiltinBrushConfig(preset);
      if (builtinCfg) {
        watchPendingImage(builtinCfg.customTipImage);
        watchPendingImage(builtinCfg.dualTipImage ?? builtinCfg.dualBrushConfig?.tipImage);
        watchPendingImage(builtinCfg.paperTextureImage);
        if (builtinCfg.subTipImages) {
          for (const img of builtinCfg.subTipImages) watchPendingImage(img);
        }
      }
    }

    return () => {
      cancelled = true;
      for (const entry of pendingListeners) {
        if (typeof entry.img.removeEventListener === 'function') {
          entry.img.removeEventListener('load', entry.fn);
        }
      }
    };
  }, [
    isVisible,
    preset,
    customTipImage,
    tipUrl,
    dualTipUrl,
    paperUrl,
    settings?.customTipImage,
    settings?.dualTipImage,
    settings?.dualBrushConfig?.tipImage,
    settings?.paperTextureImage,
    settings?.subTips,
    settings?.subTipImages,
    settings?.dualSubTips,
    settings?.dualBrushConfig?.subTips,
  ]);

  // Lazy visibility observer so large brush libraries render strokes on demand
  useEffect(() => {
    if (!lazy || isVisible) return;
    if (typeof IntersectionObserver === 'undefined') {
      setIsVisible(true);
      return;
    }
    const container = containerRef.current;
    if (!container) return;

    return observeBrushPreviewVisibility(container, () => setIsVisible(true));
  }, [lazy, isVisible]);

  // ResizeObserver for auto-responsive width when fixedWidth is not supplied
  useEffect(() => {
    if (fixedWidth) {
      setMeasuredWidth(fixedWidth);
      return;
    }

    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;

    return observeBrushPreviewWidth(container, (w) => setMeasuredWidth(w));
  }, [fixedWidth]);

  // Render stroke preview through the full unified renderCompleteStroke pipeline
  useEffect(() => {
    if (!isVisible) return;
    const canvas = canvasRef.current;
    if (!canvas || measuredWidth <= 0 || fixedHeight <= 0) return;
    if (typeof canvas.getContext !== 'function') return;

    const performRender = () => {
      const resolvedStrokeColor = resolveCanvasStrokeColor(strokeColor, containerRef.current);
      const resolvedSecondaryColor = secondaryColor
        ? resolveCanvasStrokeColor(secondaryColor, containerRef.current)
        : settings?.secondaryColor;

      const resolvedDualTipImg =
        internalDualTipImage || settings?.dualTipImage || settings?.dualBrushConfig?.tipImage;
      const resolvedSubTipImgs = resolveCachedSubTips(settings?.subTips, settings?.subTipImages);
      const resolvedDualSubTipImgs = resolveCachedSubTips(
        settings?.dualSubTips || settings?.dualBrushConfig?.subTips,
        settings?.dualSubTipImages || settings?.dualBrushConfig?.subTipImages
      );

      const opts: BrushPreviewOptions = {
        preset,
        size: settings?.size,
        flow: settings?.flow,
        brushDensity: settings?.brushDensity,
        opacity: settings?.opacity,
        grain: settings?.grain ?? settings?.textureDensity,
        textureDensity: settings?.textureDensity,
        paperTexture: settings?.paperTexture,
        paperTextureImage: internalPaperImage || settings?.paperTextureImage,
        paperTextureMode: settings?.paperTextureMode,
        paperTextureScale: settings?.paperTextureScale,
        paperTextureRotate: settings?.paperTextureRotate,
        paperTextureOffsetX: settings?.paperTextureOffsetX,
        paperTextureOffsetY: settings?.paperTextureOffsetY,
        paperTextureContrast: settings?.paperTextureContrast,
        paperTextureBrightness: settings?.paperTextureBrightness,
        paperTextureApplyEachPlot: settings?.paperTextureApplyEachPlot,
        paperTextureEmphasizeDensity: settings?.paperTextureEmphasizeDensity,
        paperTextureInverted: settings?.paperTextureInverted,
        surfaceTextureId: settings?.surfaceTextureId,
        grainMappingMode: settings?.grainMappingMode,
        hardness: settings?.hardness,
        spacing: settings?.spacing,
        minSizeFactor: settings?.minSizeFactor,
        thickness: settings?.thickness,
        thicknessVertical: settings?.thicknessVertical,
        thicknessSensor: settings?.thicknessSensor,
        flipH: settings?.flipH,
        flipV: settings?.flipV,
        blendTipsMode: settings?.blendTipsMode,
        brushCombineMode: settings?.brushCombineMode,
        adjustDensityByGap: settings?.adjustDensityByGap,
        cspRules: settings?.cspRules,
        antiAlias: settings?.antiAlias,
        pressureCurve: settings?.pressureCurve,
        pressureCurveGamma: settings?.pressureCurveGamma,
        pressureSmoothing: settings?.pressureSmoothing,
        pressureInputMin: settings?.pressureInputMin,
        pressureInputMax: settings?.pressureInputMax,
        ignoreGlobalPressureCurve: settings?.ignoreGlobalPressureCurve,
        velocityCurve: settings?.velocityCurve,
        sizeSensor: settings?.sizeSensor,
        opacitySensor: settings?.opacitySensor,
        densitySensor: settings?.densitySensor,
        intervalSensor: settings?.intervalSensor,
        textureDensitySensor: settings?.textureDensitySensor,
        angleSensor: settings?.angleSensor,
        scatterSensor: settings?.scatterSensor,
        spray: settings?.spray,
        taper: settings?.taper,
        dynamics: settings?.dynamics,
        usePressure: settings?.usePressure,
        useTilt: settings?.useTilt,
        tiltScale: settings?.tiltScale,
        useVelocity: settings?.useVelocity,
        color: resolvedStrokeColor,
        secondaryColor: resolvedSecondaryColor,
        backgroundColor,
        tool,
        customTipDataUrl: settings?.customTipDataUrl,
        customTipImage: customTipImage || internalTipImage || settings?.customTipImage,
        customTipAngle: customTipAngle !== undefined ? customTipAngle : settings?.customTipAngle,
        customTipAngleDynamics: settings?.customTipAngleDynamics,
        customTipRotationRandomScale: settings?.customTipRotationRandomScale,
        isColorTip: settings?.isColorTip,
        isDualToneTip: settings?.isDualToneTip,
        isRibbon: settings?.isRibbon,
        subTips: settings?.subTips,
        subTipOrder: settings?.subTipOrder,
        subTipImages: resolvedSubTipImgs,
        colorMixing: settings?.colorMixing,
        perceptualMixing: settings?.perceptualMixing,
        amountOfPaint: settings?.amountOfPaint,
        densityOfPaint: settings?.densityOfPaint,
        colorStretch: settings?.colorStretch,
        amountOfPaintSensor: settings?.amountOfPaintSensor,
        densityOfPaintSensor: settings?.densityOfPaintSensor,
        colorStretchSensor: settings?.colorStretchSensor,
        useBlur: settings?.useBlur,
        blurStrength: settings?.blurStrength,
        mixingMode: settings?.mixingMode,
        wetEdge: settings?.wetEdge,
        wetEdgeRadius: settings?.wetEdgeRadius,
        wetEdgeAlphaPower: settings?.wetEdgeAlphaPower,
        wetEdgeValuePower: settings?.wetEdgeValuePower,
        dualBrush: settings?.dualBrush,
        dualBrushConfig: settings?.dualBrushConfig
          ? {
              ...settings.dualBrushConfig,
              ...(resolvedDualTipImg ? { tipImage: resolvedDualTipImg } : {}),
              ...(resolvedDualSubTipImgs ? { subTipImages: resolvedDualSubTipImgs } : {}),
            }
          : undefined,
        dualBrushCompositeMode: settings?.dualBrushCompositeMode,
        dualTipDataUrl: dualTipUrl,
        dualTipImage: resolvedDualTipImg,
        dualSize: settings?.dualSize,
        dualLinkSize: settings?.dualLinkSize,
        dualSpacing: settings?.dualSpacing,
        dualScatter: settings?.dualScatter,
        dualThickness: settings?.dualThickness,
        dualThicknessVertical: settings?.dualThicknessVertical,
        dualAngle: settings?.dualAngle,
        dualAngleDynamics: settings?.dualAngleDynamics,
        dualAngleSensor: settings?.dualAngleSensor,
        dualHardness: settings?.dualHardness,
        dualDensity: settings?.dualDensity,
        dualSubTips: settings?.dualSubTips,
        dualSubTipImages: resolvedDualSubTipImgs,
        dualSubTipOrder: settings?.dualSubTipOrder,
        dualFlipH: settings?.dualFlipH,
        dualFlipV: settings?.dualFlipV,
        dualSpray: settings?.dualSpray,
        dualIsRibbon: settings?.dualIsRibbon,
        dualScale: settings?.dualScale,
        dualSurfaceTextureId: settings?.dualSurfaceTextureId,
        dualGrainDepth: settings?.dualGrainDepth,
        renderMode: settings?.renderMode,
        bristle: settings?.bristle,
        naturalPaint: settings?.naturalPaint,
        impasto: settings?.impasto,
      };

      renderBrushStrokePreview(canvas, measuredWidth, fixedHeight, opts, isLiveCard);
    };

    if (typeof requestAnimationFrame === 'function') {
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafIdRef.current);
      }
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        performRender();
      });
    } else {
      performRender();
    }

    return () => {
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      cancelBrushPreviewForCanvas(canvas);
    };
  }, [
    isVisible,
    preset,
    settings,
    customTipImage,
    internalTipImage,
    internalDualTipImage,
    internalPaperImage,
    dualTipUrl,
    customTipAngle,
    assetLoadRevision,
    nativeCanvasActive,
    tool,
    strokeColor,
    secondaryColor,
    backgroundColor,
    measuredWidth,
    fixedHeight,
    isLiveCard,
  ]);

  return (
    <div
      ref={containerRef}
      style={{ height: fixedHeight, width: fixedWidth ? fixedWidth : '100%' }}
      className={`relative overflow-hidden pointer-events-none select-none flex items-center justify-center ${className}`}
    >
      <canvas
        ref={canvasRef}
        style={{
          width: `${measuredWidth}px`,
          height: `${fixedHeight}px`,
        }}
        className="block will-change-transform"
      />
    </div>
  );
});

BrushPreview.displayName = 'BrushPreview';
