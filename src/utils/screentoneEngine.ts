import type { ToneDensityType, ToneDotShape } from '../types/editor';

/**
 * Screentones on a 2D canvas, for previews without `ink-engine`. Same rules as
 * `compositor/tone_maps.rs`. Shapes that need a threshold map are drawn as circles.
 */
export type HalftoneDotShape = ToneDotShape;

export interface ScreentoneOptions {
  /** Lines per inch */
  frequency?: number;
  /** Degrees clockwise */
  angle?: number;
  dotShape?: HalftoneDotShape;
  dpi?: number;
  /** From 0 to 1 */
  density?: number;
  /** Circles for an image turn into round holes above 50 % */
  densityType?: ToneDensityType;
}

/** Rounding must not decide about pixels exactly on the edge of a dot */
const TIE = 1e-5;

const isLittleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const SOLID_BLACK_U32 = isLittleEndian ? 0xff000000 : 0x000000ff;

/**
 * Side of a cell in whole pixels, `(x, y)` with y down. The other side is `(-y, x)`. Whole pixels
 * make all dots of the page alike.
 */
export function toneCellSide(dpi: number, frequency: number, angle: number): [number, number] {
  // Finer dots would only be noise
  const period = Math.max(3.5, dpi / Math.max(1, frequency));
  const rad = (angle * Math.PI) / 180;
  // Halves go away from zero and must not depend on the last digit of a sine
  const side = (v: number) => Math.sign(v) * Math.round(Math.round(Math.abs(v) * 1e6) / 1e6);
  return [side(period * Math.cos(rad)), side(period * Math.sin(rad))];
}

/** Share of a square with half sides of 1 that a circle in its middle covers. */
function circleShare(r2: number): number {
  if (r2 <= 1) return (Math.PI / 4) * r2;
  const r = Math.min(2, r2);
  return (Math.PI / 4) * r - r * Math.acos(1 / Math.sqrt(r)) + Math.sqrt(r - 1);
}

/**
 * Share of the cell that is inked before a place, `u` and `v` being 0 in the middle of the dot and
 * 1 at the edge of the cell.
 */
export function toneThreshold(
  shape: HalftoneDotShape,
  densityType: ToneDensityType,
  u: number,
  v: number
): number {
  switch (shape) {
    case 'line':
      return v;
    case 'square':
      return Math.max(u, v) ** 2;
    case 'diamond': {
      const d = u + v;
      return d <= 1 ? (d * d) / 2 : 1 - (2 - d) ** 2 / 2;
    }
    case 'euclidean': {
      const spot = 0.5 + (Math.cos(Math.PI * u) + Math.cos(Math.PI * v)) / 4;
      const off = Math.min(spot, 1 - spot);
      const e = (0.78539816 - Math.sqrt(Math.max(0, 0.6168503 - 1.1415926 * off))) / 0.5707963;
      return spot >= 0.5 ? e / 2 : 1 - e / 2;
    }
    default:
      if (densityType === 'specified') return circleShare(u * u + v * v);
      return u + v <= 1 + TIE
        ? circleShare(2 * (u * u + v * v)) / 2
        : 1 - circleShare(2 * ((1 - u) ** 2 + (1 - v) ** 2)) / 2;
  }
}

/** Draws black dots where the source has paint. Its alpha lowers the density. */
export function applyScreentoneCPU(
  sourceCanvas: HTMLCanvasElement,
  targetCanvas: HTMLCanvasElement,
  options: ScreentoneOptions = {}
): void {
  const { width, height } = sourceCanvas;
  if (width <= 0 || height <= 0) return;
  if (targetCanvas.width !== width || targetCanvas.height !== height) {
    targetCanvas.width = width;
    targetCanvas.height = height;
  }
  const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  const dstCtx = targetCanvas.getContext('2d');
  if (!srcCtx || !dstCtx) return;

  const src = srcCtx.getImageData(0, 0, width, height).data;
  const image = dstCtx.createImageData(width, height);
  const dst = new Uint32Array(image.data.buffer);
  const { dotShape = 'circle', densityType = 'specified', density = 0.4 } = options;
  const [a, b] = toneCellSide(options.dpi ?? 600, options.frequency ?? 60, options.angle ?? 45);
  const denom = a * a + b * b;
  // 0 in the middle of the cell, 1 at its edge
  const fromMiddle = (n: number) => Math.abs((2 * (((n % denom) + denom) % denom)) / denom - 1);

  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      const alpha = src[i * 4 + 3];
      if (alpha === 0) continue;
      const u = fromMiddle(a * x + b * y);
      const v = fromMiddle(a * y - b * x);
      if (toneThreshold(dotShape, densityType, u, v) + TIE < (density * alpha) / 255) {
        dst[i] = SOLID_BLACK_U32;
      }
    }
  }
  dstCtx.putImageData(image, 0, 0);
}
