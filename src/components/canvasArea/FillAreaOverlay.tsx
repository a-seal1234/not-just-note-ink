import React, { useLayoutEffect, useRef } from 'react';
import type { FillAreaPreview } from '../../hooks/drawing/easyFillPreview';

const ERASE_RGB = [248, 113, 113];
const ERASE_EDGE = [220, 38, 38];
/** Neither the color of paper nor of ink */
const EDGE = [20, 132, 255];
const EDGE_ON_BLUE = [255, 196, 0];

function parseHex(color: string): number[] {
  const hex = /^#([0-9a-f]{6})/i.exec(color)?.[1];
  return hex ? [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) : [0, 0, 0];
}

/** Packed RGBA (little endian) for every value of the mask. */
export function fillAreaPalette(
  color: string,
  opacity: number,
  isErase: boolean
): Uint32Array<ArrayBuffer> {
  let rgb = isErase ? ERASE_RGB : parseHex(color);
  // The lineart has to stay readable through it, and a faint fill visible
  const alpha = isErase ? 0.32 : Math.max(0.25, Math.min(1, opacity) * 0.62);
  const isBlue = rgb[2] > 130 && rgb[2] - rgb[0] > 60;
  const edge = isErase ? ERASE_EDGE : isBlue ? EDGE_ON_BLUE : EDGE;
  // White on white paper would only show its contour
  if (Math.min(...rgb) > 225) rgb = rgb.map((v, i) => Math.round(v * 0.8 + EDGE[i] * 0.2));
  const pack = ([r, g, b]: number[], a: number) =>
    ((Math.round(a) << 24) | (b << 16) | (g << 8) | r) >>> 0;
  const palette = new Uint32Array(256);
  for (let i = 1; i < 255; i++) palette[i] = pack(rgb, alpha * Math.min(255, i + 1));
  palette[255] = pack(edge, 240);
  return palette;
}

/** Shows which areas the Easy Fill Brush is about to fill, with a contour around them. */
export const FillAreaOverlay: React.FC<{ area: FillAreaPreview }> = React.memo(({ area }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { mask, color, opacity, isErase } = area;

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    canvas.width = mask.cols;
    canvas.height = mask.rows;
    const palette = fillAreaPalette(color, opacity, isErase);
    const image = ctx.createImageData(mask.cols, mask.rows);
    const out = new Uint32Array(image.data.buffer);
    for (let i = 0; i < out.length; i++) out[i] = palette[mask.data[i]];
    ctx.putImageData(image, 0, 0);
  }, [mask, color, opacity, isErase]);

  return (
    <canvas
      ref={canvasRef}
      data-testid="fill-area-preview"
      data-phase={area.phase}
      data-partial={area.partial || undefined}
      className="fill-area-preview absolute max-w-none pointer-events-none z-30"
      style={{ left: mask.x, top: mask.y, width: mask.width, height: mask.height }}
    />
  );
});
FillAreaOverlay.displayName = 'FillAreaOverlay';
