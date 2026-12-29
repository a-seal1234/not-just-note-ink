import React, { useEffect, useRef } from 'react';
import {
  isTauriDesktopRuntime,
  renderNativeToneSwatch,
  type NativeToneSwatchRequest,
} from '../../utils/nativeEngineBridge';
import { applyScreentoneCPU } from '../../utils/screentoneEngine';
import { ensureToneTextureRegistered } from '../../services/toneTextureLibrary';

const swatchCache = new Map<string, ImageData | null>();
const inflight = new Map<string, Promise<ImageData | null>>();
const MAX_CACHE = 400;

function renderCpuFallback(req: NativeToneSwatchRequest): ImageData | null {
  if (typeof document === 'undefined') return null;
  const w = Math.max(1, Math.round(req.width));
  const h = Math.max(1, Math.round(req.height));
  const src = document.createElement('canvas');
  src.width = w;
  src.height = h;
  const sctx = src.getContext('2d');
  if (!sctx) return null;
  if (req.gradient) {
    const g = sctx.createLinearGradient(0, 0, w, 0);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(0,0,0,1)');
    sctx.fillStyle = g;
  } else {
    sctx.fillStyle = '#000';
  }
  sctx.fillRect(0, 0, w, h);
  const dst = document.createElement('canvas');
  dst.width = w;
  dst.height = h;
  applyScreentoneCPU(src, dst, {
    frequency: req.frequency,
    angle: req.angle,
    dotShape: req.dotShape,
    densityType: req.densityType,
    dpi: (req.dpi ?? 600) * (req.zoom ?? 1),
    density: req.gradient ? 1 : (req.density ?? 0.4),
  });
  return dst.getContext('2d')?.getImageData(0, 0, w, h) ?? null;
}

export function toneSwatchKey(req: NativeToneSwatchRequest): string {
  return JSON.stringify(req);
}

export function loadToneSwatch(req: NativeToneSwatchRequest): Promise<ImageData | null> {
  const key = toneSwatchKey(req);
  if (swatchCache.has(key)) return Promise.resolve(swatchCache.get(key) ?? null);
  const pending = inflight.get(key);
  if (pending) return pending;
  const p = (async () => {
    let image: ImageData | null = null;
    if (isTauriDesktopRuntime()) {
      if (req.textureId?.startsWith('user:')) {
        await ensureToneTextureRegistered(req.textureId);
      }
      const res = await renderNativeToneSwatch(req);
      if (res) image = new ImageData(res.rgba, res.width, res.height);
    }
    if (!image) image = renderCpuFallback(req);
    if (swatchCache.size >= MAX_CACHE) {
      const first = swatchCache.keys().next().value;
      if (first !== undefined) swatchCache.delete(first);
    }
    swatchCache.set(key, image);
    return image;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

interface ToneSwatchProps {
  request: NativeToneSwatchRequest;
  className?: string;
  style?: React.CSSProperties;
  title?: string;
}

/** 1-bit screentone preview rendered with the engine's exact threshold rules (white paper). */
export const ToneSwatch: React.FC<ToneSwatchProps> = React.memo(
  ({ request, className, style, title }) => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const key = toneSwatchKey(request);

    useEffect(() => {
      let cancelled = false;
      const canvas = canvasRef.current;
      if (!canvas) return;
      canvas.width = Math.max(1, Math.round(request.width));
      canvas.height = Math.max(1, Math.round(request.height));
      void loadToneSwatch(request).then((img) => {
        if (cancelled || !img) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        // Ink on white paper (swatch data is black ink over transparent).
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const tmp = document.createElement('canvas');
        tmp.width = img.width;
        tmp.height = img.height;
        tmp.getContext('2d')?.putImageData(img, 0, 0);
        ctx.drawImage(tmp, 0, 0);
      });
      return () => {
        cancelled = true;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);

    return (
      <canvas
        ref={canvasRef}
        className={className}
        title={title}
        style={{ imageRendering: 'pixelated', background: '#fff', ...style }}
      />
    );
  }
);
ToneSwatch.displayName = 'ToneSwatch';
