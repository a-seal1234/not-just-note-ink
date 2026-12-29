/**
 * proceduralBrushTips.ts
 * Deterministic, zero-allocation procedural 128x128 brush tip masks and 256x256 seamless
 * paper/canvas grain textures modeled after Clip Studio Paint & Photoshop physical media.
 *
 * Tips encode alpha opacity on pure white RGB so GPU/CPU tinting stays color-accurate.
 * Paper textures encode surface elevation in luminance [0..255] with opaque alpha=255.
 */

import type { BristleProfilePreset, SurfaceTextureId } from '../types/editor';

const TIP_SIZE = 128;
export const HI_TIP_SIZE = 256;
const PAPER_SIZE = 256;
export const SURFACE_TEXTURE_SIZE = 1024;

const MAX_GENERATED_PNG_CACHE = 64;
const MAX_SURFACE_HEIGHT_CACHE = 3;

const generatedCache = new Map<string, string>();

function getLruEntry<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function setLruEntry<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else {
    while (cache.size >= maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

export function createPrng(seed: number): () => number {
  let a = (seed ^ 0x9e3779b9) | 0;
  let b = (seed * 1664525 + 1013904223) | 0;
  let c = (seed ^ 0xb7e15162) | 0;
  let d = (seed ^ 0x8aed2a6b) | 0;
  return () => {
    a |= 0;
    b |= 0;
    c |= 0;
    d |= 0;
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
}

export function makePeriodicGrid(res: number, rand: () => number): Float32Array {
  const g = new Float32Array(res * res);
  for (let i = 0; i < g.length; i++) g[i] = rand();
  return g;
}

function makePeriodicGrid2D(w: number, h: number, rand: () => number): Float32Array {
  const g = new Float32Array(w * h);
  for (let i = 0; i < g.length; i++) g[i] = rand();
  return g;
}

function samplePeriodic2D(grid: Float32Array, w: number, h: number, nx: number, ny: number): number {
  const gx = (((nx % 1) + 1) % 1) * w;
  const gy = (((ny % 1) + 1) % 1) * h;
  const x0 = Math.floor(gx) % w;
  const y0 = Math.floor(gy) % h;
  const x1 = (x0 + 1) % w;
  const y1 = (y0 + 1) % h;
  const fx = gx - Math.floor(gx);
  const fy = gy - Math.floor(gy);
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const v00 = grid[y0 * w + x0];
  const v10 = grid[y0 * w + x1];
  const v01 = grid[y1 * w + x0];
  const v11 = grid[y1 * w + x1];
  const top = v00 + (v10 - v00) * sx;
  const bot = v01 + (v11 - v01) * sx;
  return top + (bot - top) * sy;
}

/**
 * Tileable periodic Worley / cellular dome height field.
 * Models physical 3D cotton paper fiber bumps: rounded peaks with sharp recessed crevices between domes.
 */
export function makeCellularDomeField(size: number, cells: number, rand: () => number): Float32Array {
  // Pre-pad a (cells + 2) x (cells + 2) wrapped lattice so the inner pixel loop evaluates the
  // 3x3 cell neighborhood with zero modulo/branching per pixel.
  const stride = cells + 2;
  const padX = new Float32Array(stride * stride);
  const padY = new Float32Array(stride * stride);
  const padH = new Float32Array(stride * stride);
  for (let cy = 0; cy < cells; cy++) {
    const rowOff = (cy + 1) * stride + 1;
    for (let cx = 0; cx < cells; cx++) {
      const idx = rowOff + cx;
      padX[idx] = cx + 0.12 + rand() * 0.76;
      padY[idx] = cy + 0.12 + rand() * 0.76;
      padH[idx] = 0.76 + rand() * 0.24;
    }
  }
  for (let py = 0; py < stride; py++) {
    let sy = py - 1;
    let wrapY = 0;
    if (sy < 0) { sy += cells; wrapY = -cells; }
    else if (sy >= cells) { sy -= cells; wrapY = cells; }
    const srcRow = (sy + 1) * stride + 1;
    const dstRow = py * stride;
    for (let px = 0; px < stride; px++) {
      if (py >= 1 && py <= cells && px >= 1 && px <= cells) continue;
      let sx = px - 1;
      let wrapX = 0;
      if (sx < 0) { sx += cells; wrapX = -cells; }
      else if (sx >= cells) { sx -= cells; wrapX = cells; }
      const srcIdx = srcRow + sx;
      const dstIdx = dstRow + px;
      padX[dstIdx] = padX[srcIdx] + wrapX;
      padY[dstIdx] = padY[srcIdx] + wrapY;
      padH[dstIdx] = padH[srcIdx];
    }
  }

  const out = new Float32Array(size * size);
  const scale = cells / size;
  for (let y = 0; y < size; y++) {
    const gy = y * scale;
    const baseCy = Math.floor(gy);
    const row = y * size;
    const r0 = baseCy * stride;
    const r1 = r0 + stride;
    const r2 = r1 + stride;
    for (let x = 0; x < size; x++) {
      const gx = x * scale;
      const baseCx = Math.floor(gx);
      let d1 = 99;
      let d2 = 99;
      let bestH = 1.0;

      for (let rr = 0; rr < 3; rr++) {
        const cRow = rr === 0 ? r0 : rr === 1 ? r1 : r2;
        for (let ox = 0; ox < 3; ox++) {
          const cIdx = cRow + baseCx + ox;
          const dx = gx - padX[cIdx];
          const dy = gy - padY[cIdx];
          const d = dx * dx + dy * dy;
          if (d < d1) {
            d2 = d1;
            d1 = d;
            bestH = padH[cIdx];
          } else if (d < d2) {
            d2 = d;
          }
        }
      }

      const f1 = Math.sqrt(d1);
      const f2 = Math.sqrt(d2);
      // Combine dome elevation (1 - f1) with crisp crevice depth (f2 - f1)
      const dome = clamp01(1.0 - f1 * 1.12);
      const crevice = clamp01((f2 - f1) * 1.85);
      out[row + x] = clamp01((dome * 0.62 + crevice * 0.38) * bestH);
    }
  }
  return out;
}

export function samplePeriodic(grid: Float32Array, res: number, fx: number, fy: number): number {
  const mask = res - 1;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const ix0 = x0 & mask;
  const iy0 = y0 & mask;
  const ix1 = (ix0 + 1) & mask;
  const iy1 = (iy0 + 1) & mask;
  const v00 = grid[iy0 * res + ix0];
  const v10 = grid[iy0 * res + ix1];
  const v01 = grid[iy1 * res + ix0];
  const v11 = grid[iy1 * res + ix1];
  const top = v00 + (v10 - v00) * sx;
  const bot = v01 + (v11 - v01) * sx;
  return top + (bot - top) * sy;
}

export function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / Math.max(1e-5, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

let sharedProceduralCanvas: HTMLCanvasElement | null = null;
let sharedProceduralCtx: CanvasRenderingContext2D | null = null;

/**
 * Helper: reuses a single offscreen rectangular canvas, fills RGBA via callback, and returns a cached PNG data URL.
 */
export function buildCachedRectPng(
  key: string,
  width: number,
  height: number,
  fill: (data: Uint8ClampedArray, width: number, height: number) => void
): string {
  const hit = getLruEntry(generatedCache, key);
  if (hit !== undefined) return hit;

  if (typeof document === 'undefined') return '';
  if (!sharedProceduralCanvas || sharedProceduralCanvas.ownerDocument !== document) {
    sharedProceduralCanvas = document.createElement('canvas');
    sharedProceduralCtx =
      typeof sharedProceduralCanvas.getContext === 'function'
        ? sharedProceduralCanvas.getContext('2d')
        : null;
  }
  const canvas = sharedProceduralCanvas;
  const ctx = sharedProceduralCtx;
  if (!ctx || typeof ctx.createImageData !== 'function') return '';
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  } else if (typeof ctx.clearRect === 'function') {
    ctx.clearRect(0, 0, width, height);
  }

  let url = '';
  try {
    const imgData = ctx.createImageData(width, height);
    fill(imgData.data, width, height);
    ctx.putImageData(imgData, 0, 0);
    url = typeof canvas.toDataURL === 'function' ? canvas.toDataURL('image/png') : '';
  } finally {
    // Release the shared canvas Skia backing store immediately between on-demand generations
    canvas.width = 0;
    canvas.height = 0;
  }

  if (url) {
    setLruEntry(generatedCache, key, url, MAX_GENERATED_PNG_CACHE);
  }
  return url;
}

/**
 * Helper: allocates an offscreen square canvas, fills RGBA via callback, and returns a cached PNG data URL.
 */
export function buildCachedPng(
  key: string,
  size: number,
  fill: (data: Uint8ClampedArray, size: number) => void
): string {
  return buildCachedRectPng(key, size, size, (data, w) => fill(data, w));
}

export function sampleFieldBilinear(field: Float32Array, fSize: number, u: number, v: number): number {
  const mask = fSize - 1;
  const fx = u * fSize;
  const fy = v * fSize;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const ix0 = x0 & mask;
  const iy0 = y0 & mask;
  const ix1 = (ix0 + 1) & mask;
  const iy1 = (iy0 + 1) & mask;
  const r0 = iy0 * fSize;
  const r1 = iy1 * fSize;
  const top = field[r0 + ix0] + (field[r0 + ix1] - field[r0 + ix0]) * tx;
  const bot = field[r1 + ix0] + (field[r1 + ix1] - field[r1 + ix0]) * tx;
  return top + (bot - top) * ty;
}

export function writeAlphaPixel(data: Uint8ClampedArray, idx: number, alpha: number): void {
  const a = Math.round(clamp01(alpha) * 255);
  if (a <= 0) return;
  data[idx] = 255;
  data[idx + 1] = 255;
  data[idx + 2] = 255;
  data[idx + 3] = a;
}

// -------------------------------------------------------------
// PEN SECTION TIPS
// -------------------------------------------------------------

/**
 * Real G-Pen (256x256, modeled directly on official CSP Real G-Pen.sut 107x133 MaterialFile):
 * Jagged, porous organic steel-nib ink silhouette with rough ink-bleed perimeter teeth
 * and 4 authentic internal white paper micro-pinholes (top-center, mid-left, mid-right, lower-center).
 */
export function generateRealGPenTip(): string {
  return buildCachedPng('tip:real-g-pen-csp-v2', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x101a9);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    // Matches CSP Real G-Pen's 107x133 (~0.805 aspect) slightly taller organic nib footprint
    const rx = size * 0.375;
    const ry = size * 0.455;

    // 4 internal organic white paper micro-pinholes matching Real G-Pen.sut's decoded nib bitmap
    // Precompute trig coefficients once outside the 256x256 pixel loop.
    const pinholes = [
      { cx: -0.055, cy: -0.34, invRx: 1 / 0.085, invRy: 1 / 0.125, c: Math.cos(-0.36), s: Math.sin(-0.36) },
      { cx: -0.145, cy: -0.085, invRx: 1 / 0.095, invRy: 1 / 0.085, c: Math.cos(0.25), s: Math.sin(0.25) },
      { cx: 0.215, cy: -0.015, invRx: 1 / 0.105, invRy: 1 / 0.068, c: Math.cos(-0.18), s: Math.sin(-0.18) },
      { cx: 0.045, cy: 0.195, invRx: 1 / 0.092, invRy: 1 / 0.098, c: Math.cos(0.48), s: Math.sin(0.48) },
    ];

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const ny = dy / ry;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const nx = dx / rx;
        const dist = Math.sqrt(nx * nx + ny * ny);
        const angle = Math.atan2(ny, nx);

        // Bold asymmetric jagged lobes + ink-bleed notches along silhouette (like real dip-pen nib on rough paper)
        const lobes =
          Math.sin(angle * 3 - 0.6) * 0.085 +
          Math.cos(angle * 5 + 1.1) * 0.078 +
          Math.sin(angle * 8 - 0.4) * 0.068 +
          Math.cos(angle * 13 + 2.3) * 0.048 +
          Math.sin(angle * 21 - 1.5) * 0.028;

        // Characteristic lower-left and upper-left ink-bite indentations seen in CSP Real G-Pen
        const b1 = (angle - 2.38) * 3.8;
        const b2 = (angle + 1.85) * 4.5;
        const b3 = (angle - 0.72) * 4.2;
        const biteLowerLeft =
          Math.exp(-b1 * b1) * 0.24 +
          Math.exp(-b2 * b2) * 0.14 +
          Math.exp(-b3 * b3) * 0.12;

        const edgeWarp =
          (samplePeriodic(nCoarse, 16, x * 0.075, y * 0.075) - 0.5) * 0.26 +
          (samplePeriodic(nMed, 32, x * 0.17, y * 0.17) - 0.5) * 0.15 +
          (samplePeriodic(nFine, 64, x * 0.38, y * 0.38) - 0.5) * 0.07;

        const rNorm = dist / Math.max(0.25, 0.96 + lobes - biteLowerLeft + edgeWarp);
        if (rNorm >= 1.03) continue;

        // Crisp high-contrast ink edge (authentic dip-pen ink, zero soft airbrush blur)
        let alpha = 1.0 - smoothstep(0.92, 1.015, rNorm);

        // Carve the 4 jagged organic white paper pinholes inside the nib silhouette
        for (let p = 0; p < pinholes.length; p++) {
          const ph = pinholes[p];
          const pdx = nx - ph.cx;
          const pdy = ny - ph.cy;
          const lx = (pdx * ph.c + pdy * ph.s) * ph.invRx;
          const ly = (-pdx * ph.s + pdy * ph.c) * ph.invRy;
          const pWarp =
            (samplePeriodic(nMed, 32, x * 0.24 + p * 7.1, y * 0.24 + p * 3.7) - 0.5) * 0.34 +
            (samplePeriodic(nFine, 64, x * 0.55 + p * 5.3, y * 0.55) - 0.5) * 0.14;
          const pDist = Math.sqrt(lx * lx + ly * ly) / Math.max(0.35, 1.0 + pWarp);
          if (pDist < 1.04) {
            alpha *= smoothstep(0.84, 1.02, pDist);
          }
        }

        if (alpha > 0.005) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Rough Pen Seamless Vertical Ribbon Tip (64x512, modeled on official CSP Rough pen.sut MaterialFile):
 * Vertical ink strand along Y (which RibbonBrushEngine maps strictly along the stroke path at angle=0°)
 * with organic swells, pinches, and serrated dry-ink edges.
 * Top (y=0) and bottom (y=H-1) join at matching centered anchor width for seamless repeat and flipH/flipV alternate tiling.
 */
export function generateRoughPenRibbonTip(variant: number = 0): string {
  const vIdx = Math.max(0, Math.min(3, Math.floor(variant)));
  return buildCachedRectPng(`tip:rough-pen-ribbon-v${vIdx}`, 64, 512, (data, width, height) => {
    const rand = createPrng(0x31a07 + vIdx * 0x9e37);
    const nEdgeL = makePeriodicGrid(64, rand);
    const nEdgeR = makePeriodicGrid(64, rand);
    const nMicro = makePeriodicGrid(64, rand);
    const halfW = width * 0.5;
    const baseHalfThick = width * 0.31; // Visible ink ~62% of tile width -> exact brush size at thickness=1.5

    // Harmonic phases per variant; use cosine / sin(2*pi*k*v) so endpoints v=0 and v=1 match cleanly
    const p1 = (vIdx * 1.37) % (Math.PI * 2);
    const p2 = (vIdx * 2.51 + 0.8) % (Math.PI * 2);
    const p3 = (vIdx * 3.19 + 1.6) % (Math.PI * 2);

    for (let y = 0; y < height; y++) {
      const v = y / height; // [0, 1) periodic along stroke length
      const tau = v * Math.PI * 2;
      // Smooth window that pins the very ends (v=0, v=1) to symmetric centered width so flipH/flipV alternate tiles join seamlessly
      const seamEnvelope = Math.sin(v * Math.PI); // 0 at ends, 1 in middle
      const env = Math.pow(seamEnvelope, 0.32);

      // Organic thick/thin nib-pressure & tooth swells along the vertical strand
      const swell =
        (Math.sin(tau * 1 + p1) * 0.14 +
          Math.sin(tau * 2 + p2) * 0.11 +
          Math.sin(tau * 3 - p3) * 0.08 +
          Math.sin(tau * 5 + p1 * 1.7) * 0.055) *
        env;
      const centerWander =
        (Math.sin(tau * 1 + p2) * 0.085 + Math.sin(tau * 2 - p1) * 0.05) * width * env;

      // High-frequency serrated rough-paper ink teeth along left and right edges (periodic in y)
      const fyCoarse = v * 32;
      const fyFine = v * 64;
      const toothL =
        ((samplePeriodic(nEdgeL, 64, 4.2, fyCoarse) - 0.5) * 0.34 +
          (samplePeriodic(nEdgeL, 64, 19.7, fyFine) - 0.5) * 0.24 +
          (samplePeriodic(nMicro, 64, 33.1, fyFine * 2.0) - 0.5) * 0.14) *
        (0.35 + 0.65 * env);
      const toothR =
        ((samplePeriodic(nEdgeR, 64, 11.5, fyCoarse) - 0.5) * 0.34 +
          (samplePeriodic(nEdgeR, 64, 27.3, fyFine) - 0.5) * 0.24 +
          (samplePeriodic(nMicro, 64, 48.6, fyFine * 2.0) - 0.5) * 0.14) *
        (0.35 + 0.65 * env);

      const leftEdge = halfW + centerWander - baseHalfThick * Math.max(0.42, 1.0 + swell + toothL);
      const rightEdge = halfW + centerWander + baseHalfThick * Math.max(0.42, 1.0 + swell + toothR);
      const row = y * width * 4;

      for (let x = 0; x < width; x++) {
        const px = x + 0.5;
        if (px < leftEdge - 2.0 || px > rightEdge + 2.0) continue;

        const dLeft = px - leftEdge;
        const dRight = rightEdge - px;
        const dEdge = Math.min(dLeft, dRight);
        // Crisp 1.1px rough-ink edge feather (matches CSP Rough pen AntiAlias=1 character)
        let alpha = smoothstep(-0.55, 0.75, dEdge);

        // Occasional tiny dry-ink notch right along the outer 2px rim
        if (alpha > 0.01 && dEdge < 2.2) {
          const rimPore = samplePeriodic(nMicro, 64, x * 0.72, fyFine * 2.0);
          if (rimPore < 0.24 && dEdge < 1.25) {
            alpha *= smoothstep(0.08, 0.24, rimPore);
          }
        }

        if (alpha > 0.005) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Textured Pen: expressive dry-ink nib with pitted organic perimeter and crisp rough edges.
 */
export function generateTexturedPenTip(): string {
  return buildCachedPng('tip:textured-pen', TIP_SIZE, (data, size) => {
    const rand = createPrng(0x202b);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const baseR = half - 6;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const dist = Math.hypot(dx, dy);

        const warp =
          (samplePeriodic(nCoarse, 16, x * 0.14, y * 0.14) - 0.5) * 0.24 +
          (samplePeriodic(nMed, 32, x * 0.32, y * 0.32) - 0.5) * 0.14;
        const rNorm = dist / (baseR * (1.0 + warp));
        if (rNorm >= 1.06) continue;

        const core = 1.0 - smoothstep(0.72, 1.03, rNorm);
        const fineGrain = samplePeriodic(nFine, 64, x * 0.65, y * 0.65);
        // Pitted dry-ink rim while keeping dense center
        const pit = rNorm > 0.58 ? smoothstep(0.24, 0.72, fineGrain + (1.0 - rNorm) * 0.85) : 1.0;
        writeAlphaPixel(data, row + x * 4, core * pit);
      }
    }
  });
}

/**
 * Calligraphy Nib: broad flat italic chisel edge (superellipse with crisp flat sides and subtle nib ink corners).
 */
export function generateCalligraphyTip(): string {
  return buildCachedPng('tip:calligraphy', TIP_SIZE, (data, size) => {
    const half = size * 0.5;
    const rx = half - 4;
    const ry = half - 4;

    for (let y = 0; y < size; y++) {
      const ny = Math.abs(y - half + 0.5) / ry;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const nx = Math.abs(x - half + 0.5) / rx;
        // Superellipse (p = 3.6) gives a crisp chisel-nib flat edge with slightly rounded ink corners
        const d = Math.pow(Math.pow(nx, 3.6) + Math.pow(ny, 3.6), 1 / 3.6);
        if (d >= 1.03) continue;
        const alpha = 1.0 - smoothstep(0.91, 1.02, d);
        writeAlphaPixel(data, row + x * 4, alpha);
      }
    }
  });
}

// -------------------------------------------------------------
// SKETCH SECTION TIPS (DRY-MEDIA GRANULAR GRAPHITE / CHARCOAL / CHALK)
// -------------------------------------------------------------

/**
 * Mechanical Pencil (0.5mm): firm polymer-graphite core — crisp edge with tight micro-graphite tooth, zero airbrush blur.
 */
export function generateMechanicalPencilTip(): string {
  return buildCachedPng('tip:mechanical-pencil', TIP_SIZE, (data, size) => {
    const rand = createPrng(0x303c);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const baseR = half - 5;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const dist = Math.hypot(dx, dy);
        const rimWarp = (samplePeriodic(nMed, 32, x * 0.35, y * 0.35) - 0.5) * 0.08;
        const rNorm = dist / (baseR * (1.0 + rimWarp));
        if (rNorm >= 1.03) continue;

        // Crisp firm rim (not a soft Gaussian falloff)
        const profile = 1.0 - smoothstep(0.82, 1.01, rNorm);
        const micro = samplePeriodic(nFine, 64, x * 0.85, y * 0.85);
        const grit = 0.78 + micro * 0.16 + rand() * 0.06;
        // Subtle crisp graphite flecks near outer edge
        const rimBreak = rNorm > 0.72 ? smoothstep(0.18, 0.65, micro + (1.0 - rNorm) * 1.1) : 1.0;
        writeAlphaPixel(data, row + x * 4, profile * grit * rimBreak);
      }
    }
  });
}

/**
 * HB/2B Pencil: sharpened wood-cased graphite core — faceted dry micro-clusters, crisp toothy rim, zero blurry halo.
 */
export function generateHb2bPencilTip(): string {
  return buildCachedPng('tip:pencil-hb-2b', TIP_SIZE, (data, size) => {
    const rand = createPrng(0x404d);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const domes = makeCellularDomeField(size, 28, rand);
    const half = size * 0.5;
    const baseR = half - 7;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      const dRow = y * size;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const dist = Math.hypot(dx * 0.94, dy * 1.06);
        const angle = Math.atan2(dy, dx);
        // Subtle asymmetric wear facet of a sharpened graphite point
        const facet = Math.sin(angle * 3 + 0.4) * 0.06 + Math.cos(angle * 5 - 1.1) * 0.04;
        const warp = (samplePeriodic(nCoarse, 16, x * 0.18, y * 0.18) - 0.5) * 0.18;
        const rNorm = dist / (baseR * (1.0 + facet + warp));
        if (rNorm >= 1.04) continue;

        const dome = domes[dRow + x];
        const grain =
          dome * 0.48 +
          samplePeriodic(nMed, 32, x * 0.45, y * 0.45) * 0.24 +
          samplePeriodic(nFine, 64, x * 0.9, y * 0.9) * 0.18 +
          rand() * 0.10;

        // Sharp granular threshold: solid graphite clusters in center, dry broken grains at rim
        const env = 1.0 - smoothstep(0.62, 1.02, rNorm);
        const cutLow = 0.14 + rNorm * 0.34;
        const cluster = smoothstep(cutLow, cutLow + 0.24, grain);
        writeAlphaPixel(data, row + x * 4, env * (0.20 + 0.80 * cluster));
      }
    }
  });
}

/**
 * 6B/8B Pencil: worn soft dark graphite lead — broad chiseled oval packed with chunky high-contrast graphite grains.
 */
export function generate6b8bPencilTip(): string {
  return buildCachedPng('tip:pencil-6b-8b', TIP_SIZE, (data, size) => {
    const rand = createPrng(0x505e);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const domes = makeCellularDomeField(size, 22, rand);
    const half = size * 0.5;
    const rx = half - 6;
    const ry = half - 14;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      const dRow = y * size;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const warp =
          (samplePeriodic(nCoarse, 16, x * 0.16, y * 0.16) - 0.5) * 0.24 +
          (samplePeriodic(nMed, 32, x * 0.36, y * 0.36) - 0.5) * 0.14;
        const nx = dx / (rx * (1.0 + warp));
        const ny = dy / (ry * (1.0 + warp));
        const rNorm = Math.hypot(nx, ny);
        if (rNorm >= 1.06) continue;

        const dome = domes[dRow + x];
        const chunk =
          dome * 0.54 +
          samplePeriodic(nMed, 32, x * 0.42, y * 0.42) * 0.28 +
          rand() * 0.18;

        const env = 1.0 - smoothstep(0.68, 1.05, rNorm);
        // Chunky high-contrast graphite clumps — crisp micro-voids inside, serrated tooth along edge
        const cutLow = 0.18 + rNorm * 0.38;
        const cluster = smoothstep(cutLow, cutLow + 0.20, chunk);
        writeAlphaPixel(data, row + x * 4, env * cluster);
      }
    }
  });
}

/**
 * Charcoal Pencil: raw dry fractured compressed carbon core + 60 crisp detached dust crumbs in outer halo.
 */
export function generateCharcoalTip(): string {
  return buildCachedPng('tip:charcoal-pencil', TIP_SIZE, (data, size) => {
    const rand = createPrng(0x606f);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const domes = makeCellularDomeField(size, 24, rand);
    const half = size * 0.5;
    const coreR = half * 0.58; // Compact jagged core leaves clear outer halo for loose crumbs/dust

    // 62 crisp irregular charcoal dust crumbs & flakes around the jagged core perimeter
    const crumbs: Array<{ x: number; y: number; rx: number; ry: number; rot: number; a: number }> = [];
    for (let i = 0; i < 62; i++) {
      const th = rand() * Math.PI * 2;
      const dist = coreR * (0.92 + Math.pow(rand(), 0.75) * 0.72);
      const baseCrumbR = 0.9 + Math.pow(rand(), 1.6) * 3.1;
      crumbs.push({
        x: half + Math.cos(th) * dist,
        y: half + Math.sin(th) * dist,
        rx: baseCrumbR * (0.7 + rand() * 0.7),
        ry: baseCrumbR * (0.7 + rand() * 0.7),
        rot: rand() * Math.PI,
        a: 0.45 + rand() * 0.55,
      });
    }

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      const dRow = y * size;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const dist = Math.hypot(dx * 0.88, dy * 1.12);
        const angle = Math.atan2(dy, dx);

        // Angular broken-stone charcoal silhouette
        const jagged =
          Math.sin(angle * 3 + 0.5) * 0.16 +
          Math.cos(angle * 5 - 1.2) * 0.12 +
          Math.sin(angle * 9 + 0.7) * 0.09 +
          Math.cos(angle * 15 - 0.4) * 0.05;
        const rockWarp =
          (samplePeriodic(nCoarse, 16, x * 0.18, y * 0.18) - 0.5) * 0.36 +
          (samplePeriodic(nMed, 32, x * 0.40, y * 0.40) - 0.5) * 0.22;

        const rNorm = dist / (coreR * (1.0 + jagged + rockWarp));

        let alpha = 0;
        if (rNorm < 1.05) {
          const dome = domes[dRow + x];
          const fracture =
            dome * 0.55 +
            samplePeriodic(nMed, 32, x * 0.45, y * 0.45) * 0.28 +
            rand() * 0.17;
          const env = 1.0 - smoothstep(0.74, 1.03, rNorm);
          // Hard dry fracture cutoff — razor-dry carbon islands and jagged fissures
          const cutLow = 0.24 + rNorm * 0.36;
          alpha = env * smoothstep(cutLow, cutLow + 0.16, fracture);
        }

        // Accumulate crisp detached carbon dust crumbs along stroke edges
        for (let c = 0; c < crumbs.length; c++) {
          const cr = crumbs[c];
          const cdx = x - cr.x;
          const cdy = y - cr.y;
          if (Math.abs(cdx) > 5 || Math.abs(cdy) > 5) continue;
          const cosR = Math.cos(cr.rot);
          const sinR = Math.sin(cr.rot);
          const lx = (cdx * cosR + cdy * sinR) / cr.rx;
          const ly = (-cdx * sinR + cdy * cosR) / cr.ry;
          const cd = Math.hypot(lx, ly);
          if (cd < 1.0) {
            const ca = (1.0 - smoothstep(0.35, 1.0, cd)) * cr.a;
            if (ca > alpha) alpha = ca;
          }
        }

        writeAlphaPixel(data, row + x * 4, alpha);
      }
    }
  });
}

/**
 * Standard Chalk: dry porous rectangular-oval mineral chalk stick with crisp powdery micro-pores.
 */
export function generateChalkTip(): string {
  return buildCachedPng('tip:standard-chalk', TIP_SIZE, (data, size) => {
    const rand = createPrng(0x7071);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const domes = makeCellularDomeField(size, 26, rand);
    const half = size * 0.5;
    const rx = half - 8;
    const ry = half - 16;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      const dRow = y * size;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const warp =
          (samplePeriodic(nCoarse, 16, x * 0.16, y * 0.16) - 0.5) * 0.24 +
          (samplePeriodic(nMed, 32, x * 0.34, y * 0.34) - 0.5) * 0.14;
        const nx = Math.abs(dx) / (rx * (1.0 + warp));
        const ny = Math.abs(dy) / (ry * (1.0 + warp));
        // Flat blocky chalk stick cross-section (superellipse p = 3.0)
        const d = Math.pow(Math.pow(nx, 3.0) + Math.pow(ny, 3.0), 1 / 3.0);
        if (d >= 1.06) continue;

        const body = 1.0 - smoothstep(0.72, 1.04, d);
        const powder =
          domes[dRow + x] * 0.52 +
          samplePeriodic(nMed, 32, x * 0.42, y * 0.42) * 0.28 +
          rand() * 0.20;
        const cutLow = 0.20 + d * 0.34;
        const porous = smoothstep(cutLow, cutLow + 0.18, powder);
        writeAlphaPixel(data, row + x * 4, body * porous);
      }
    }
  });
}

// -------------------------------------------------------------
// BRUSH & BLEND SECTION TIPS (256x256 HIGH-RES PAINTERLY MEDIA)
// -------------------------------------------------------------

/**
 * Alla-Prima Oil Flat (256x256):
 * Asymmetric flat/square hog-bristle brush head engineered for effortless lost-and-found edges:
 * - Leading edge (ny < 0): razor-crisp architectural ferrule plane for eyes, jawlines & folds
 * - Trailing edge (ny > 0): softly feathered dry-bristle tufts with fine organic bristle teeth
 */
export function generateOilFlatAllaPrimaTip(): string {
  return buildCachedPng('tip:oil-flat-alla-prima-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x81a1f);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rx = size * 0.44;
    const ry = size * 0.34;

    // 44 organic hog-bristle fibers running along the flat head width for tactile ridges & trailing notches
    const numFibers = 44;
    const fiberX = new Float32Array(numFibers);
    const fiberW = new Float32Array(numFibers);
    const fiberLen = new Float32Array(numFibers);
    const fiberAmp = new Float32Array(numFibers);
    for (let i = 0; i < numFibers; i++) {
      const u = (i + 0.5) / numFibers;
      fiberX[i] = half - rx + u * (rx * 2) + (rand() - 0.5) * 3.8;
      fiberW[i] = 2.4 + rand() * 3.8;
      // Shorter outer fibers & uneven trailing bristle tips create natural lost edges
      const edgeU = Math.abs(u * 2 - 1);
      fiberLen[i] = (0.72 + rand() * 0.38) * (1.0 - edgeU * edgeU * 0.22);
      fiberAmp[i] = 0.62 + rand() * 0.38;
    }

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const ySigned = dy / ry; // -1 = crisp leading edge, +1 = feathered dry-bristle trailing edge
      const trail = clamp01((ySigned + 0.05) / 1.05); // 0 on leading half, ramps to 1 on trailing half
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const warp =
          (samplePeriodic(nCoarse, 16, x * 0.06, y * 0.06) - 0.5) * (0.045 + trail * 0.14) +
          (samplePeriodic(nMed, 32, x * 0.18, y * 0.18) - 0.5) * (0.025 + trail * 0.08);

        const nx = Math.abs(dx) / (rx * (1.0 + warp));
        const ny = Math.abs(dy) / (ry * (1.0 + warp * 0.8));
        // Architectural flat square bristle head (superellipse p = 4.6)
        const d = Math.pow(Math.pow(nx, 4.6) + Math.pow(ny, 4.6), 1 / 4.6);
        if (d >= 1.08) continue;

        // Crisp leading edge (sharp 0.90..1.00), softly feathered trailing edge (0.58..1.04)
        const edgeStart = 0.91 - trail * 0.33;
        const edgeEnd = 1.005 + trail * 0.05;
        const bodyEnv = 1.0 - smoothstep(edgeStart, edgeEnd, d);

        // Evaluate bristle striations & trailing bristle teeth
        let bristleVal = 0;
        let maxTailReach = 0.72;
        for (let f = 0; f < numFibers; f++) {
          const distX = Math.abs(x - fiberX[f]) / fiberW[f];
          if (distX < 1.0) {
            const v = (1.0 - distX * distX) * fiberAmp[f];
            if (v > bristleVal) {
              bristleVal = v;
              maxTailReach = fiberLen[f];
            }
          }
        }

        const fineStreak = samplePeriodic(nFine, 64, x * 0.42, y * 0.14);
        let alpha: number;
        if (trail < 0.08) {
          // Leading architectural plane: crisp opaque edge with subtle oil-bristle tooth
          const tooth = 0.86 + 0.14 * (bristleVal * 0.65 + fineStreak * 0.35);
          alpha = bodyEnv * tooth;
        } else {
          // Trailing half transitions smoothly into individual separated hog bristles
          const tailCut = 1.0 - smoothstep(maxTailReach * 0.72, maxTailReach * 1.06, ySigned);
          const fiberMask = smoothstep(0.10 + trail * 0.28, 0.58 + trail * 0.24, bristleVal * 0.72 + fineStreak * 0.28);
          const coreBridge = (1.0 - trail) * 0.92;
          alpha = bodyEnv * Math.max(coreBridge, fiberMask * tailCut * (0.78 + 0.22 * fineStreak));
        }

        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha * 1.06));
        }
      }
    }
  });
}

/**
 * Loaded Impasto Oil Filbert (256x256):
 * Chiseled multi-tuft hog-bristle filbert with ~36 bold clumped bristle ridges aligned along X
 * (so directional angle dynamics drag lush parallel impasto oil ridges along curves).
 */
export function generateImpastoFilbertTip(): string {
  return buildCachedPng('tip:thick-oil-impasto-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x9093c);
    const half = size * 0.5;
    const rx = size * 0.44;
    const ry = size * 0.35;

    // 10 organic clump attractors + 38 individual hog bristles grouped into bold painterly tufts
    const numClumps = 10;
    const clumpY = new Float32Array(numClumps);
    for (let c = 0; c < numClumps; c++) {
      clumpY[c] = half - ry * 0.92 + ((c + 0.5) / numClumps) * (ry * 1.84) + (rand() - 0.5) * 6.0;
    }

    const numRidges = 38;
    const ridgeCenters = new Float32Array(numRidges);
    const ridgeWidths = new Float32Array(numRidges);
    const ridgePower = new Float32Array(numRidges);
    const ridgeReach = new Float32Array(numRidges);
    for (let i = 0; i < numRidges; i++) {
      const u = (i + 0.5) / numRidges;
      const rawY = half - ry + u * (ry * 2);
      // Pull slightly toward nearest clump center
      let bestC = rawY;
      let bestD = 9999;
      for (let c = 0; c < numClumps; c++) {
        const d = Math.abs(rawY - clumpY[c]);
        if (d < bestD) {
          bestD = d;
          bestC = clumpY[c];
        }
      }
      ridgeCenters[i] = rawY + (bestC - rawY) * 0.36 + (rand() - 0.5) * 3.2;
      ridgeWidths[i] = 3.2 + rand() * 5.2;
      ridgePower[i] = 0.54 + rand() * 0.46;
      ridgeReach[i] = 0.80 + rand() * 0.24;
    }

    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const nx = Math.abs(dx) / rx;
        const ny = Math.abs(dy) / ry;
        // Rounded filbert profile (superellipse p = 2.8)
        const d = Math.pow(Math.pow(nx, 2.8) + Math.pow(ny, 2.8), 1 / 2.8);
        if (d >= 1.07) continue;

        let ridgeVal = 0;
        let localReach = 0.92;
        for (let r = 0; r < numRidges; r++) {
          const distY = Math.abs(y - ridgeCenters[r]) / ridgeWidths[r];
          if (distY < 1.0) {
            const v = (1.0 - distY * distY) * ridgePower[r];
            if (v > ridgeVal) {
              ridgeVal = v;
              localReach = ridgeReach[r];
            }
          }
        }

        const tipNoise = samplePeriodic(nMed, 32, x * 0.08, y * 0.28);
        const fineGrain = samplePeriodic(nFine, 64, x * 0.18, y * 0.55);
        const edgeMask = 1.0 - smoothstep(localReach * 0.78 - tipNoise * 0.14, localReach * 1.04, d);
        const body = 0.38 + 0.62 * (ridgeVal * 0.82 + fineGrain * 0.18);
        const alpha = clamp01(body * edgeMask * 1.16);
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Dry Bristle Rake (256x256):
 * Organic multi-tuft separated bristle rake with irregular varied-width bristle clusters,
 * delicate stray outer hairs, and genuine airy transparent gaps between tufts (NOT uniform comb teeth).
 * Oriented along X so `customTipAngleDynamics: 'direction'` pulls expressive dry scratches & highlights.
 */
export function generateDryBristleRakePaintTip(): string {
  return buildCachedPng('tip:dry-bristle-rake-paint-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x9a4e7);
    const half = size * 0.5;
    const rx = size * 0.44;
    const ry = size * 0.43;
    const nFine = makePeriodicGrid(64, rand);

    // 18 organic varied bristle tufts (mix of chunky 3-hair clumps + fine isolated stray bristles)
    interface RakeTuft {
      cy: number;
      ry: number;
      rx: number;
      cx: number;
      strength: number;
    }
    const tufts: RakeTuft[] = [];
    // Deliberately irregular spacing & grouping across the vertical brush height
    const anchors = [
      -0.91, -0.82, -0.69, -0.62, -0.49, -0.37, -0.31, -0.19, -0.08,
       0.02,  0.14,  0.21,  0.34,  0.46,  0.54,  0.68,  0.79,  0.90,
    ];
    for (let i = 0; i < anchors.length; i++) {
      const u = anchors[i] + (rand() - 0.5) * 0.035;
      const absU = Math.abs(u);
      const isStrayHair = i === 0 || i === 3 || i === 6 || i === 11 || i === 14 || i === 17;
      const arch = Math.sqrt(Math.max(0.28, 1.0 - absU * absU * 0.52));
      const tRy = isStrayHair ? 2.2 + rand() * 2.2 : 4.2 + rand() * 5.2;
      const tRx = rx * (0.62 + rand() * 0.36) * arch;
      const tCx = half + (rand() - 0.5) * rx * 0.24;
      const tCy = half + u * ry;
      tufts.push({
        cx: tCx,
        cy: tCy,
        rx: tRx,
        ry: tRy,
        strength: isStrayHair ? 0.65 + rand() * 0.30 : 0.80 + rand() * 0.20,
      });
      // Add secondary sub-bristle tucked beside major tufts for authentic clumped hog-hair feel
      if (!isStrayHair && rand() > 0.35) {
        tufts.push({
          cx: tCx + (rand() - 0.5) * 14,
          cy: tCy + (rand() > 0.5 ? 1 : -1) * (tRy * 0.85 + 1.5),
          rx: tRx * (0.68 + rand() * 0.24),
          ry: 1.8 + rand() * 2.2,
          strength: 0.55 + rand() * 0.35,
        });
      }
    }

    for (let y = 0; y < size; y++) {
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        let accum = 0;
        for (let i = 0; i < tufts.length; i++) {
          const t = tufts[i];
          const dy = Math.abs(y - t.cy);
          if (dy > t.ry * 1.15) continue;
          const dx = Math.abs(x - t.cx);
          if (dx > t.rx * 1.1) continue;
          const nx = dx / t.rx;
          const ny = dy / t.ry;
          const d = Math.pow(nx * nx * nx + ny * ny * ny, 1 / 3);
          if (d < 1.0) {
            const v = (1.0 - smoothstep(0.45, 1.0, d)) * t.strength;
            if (v > accum) accum = v;
          }
        }
        if (accum > 0.01) {
          const dryTooth = 0.78 + 0.22 * samplePeriodic(nFine, 64, x * 0.22, y * 0.65);
          writeAlphaPixel(data, row + x * 4, clamp01(accum * dryTooth));
        }
      }
    }
  });
}

/**
 * Concept Matte Chalk / Gouache Tip (256x256):
 * Upgraded high-res hand-chipped flat rectangular chalk/gouache block with a razor-crisp
 * architectural leading chisel edge, dense creamy matte core, and subtle chipped mineral trailing edge.
 */
export function generateConceptMatteChalkTip(): string {
  return buildCachedPng('tip:concept-matte-chalk-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0xa4c89);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const domes = makeCellularDomeField(128, 44, rand);
    const half = size * 0.5;
    const rx = size * 0.45;
    const ry = size * 0.38;

    const flecks: Array<{ x: number; y: number; r: number; a: number }> = [];
    for (let i = 0; i < 18; i++) {
      const fx = half + (rand() * 2 - 1) * rx * 0.92;
      const fy = half + ry * (0.91 + rand() * 0.14);
      flecks.push({
        x: fx,
        y: fy,
        r: 1.2 + rand() * 2.0,
        a: 0.20 + rand() * 0.34,
      });
    }

    const invSize = 1 / size;
    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const ySigned = dy / ry;
      const trailFactor = clamp01((ySigned + 0.15) * 0.8);
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const edgeRough = 0.058 + trailFactor * 0.095;
        const warp =
          (samplePeriodic(nCoarse, 16, x * 0.07, y * 0.07) - 0.5) * edgeRough * 1.35 +
          (samplePeriodic(nMed, 32, x * 0.17, y * 0.17) - 0.5) * edgeRough * 0.75;

        const nx = Math.abs(dx) / (rx * (1.0 + warp));
        const ny = Math.abs(dy) / (ry * (1.0 + warp * 0.85));
        const d = Math.pow(Math.pow(nx, 5.0) + Math.pow(ny, 5.0), 1 / 5.0);

        let alpha = 0;
        if (d < 1.04) {
          const edgeStart = 0.89 - trailFactor * 0.15;
          const edgeEnd = 1.01 + trailFactor * 0.025;
          const env = 1.0 - smoothstep(edgeStart, edgeEnd, d);

          const dome = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
          const dragStreak = samplePeriodic(nMed, 32, x * 0.045, y * 0.28);
          const finePowder = samplePeriodic(nFine, 64, x * 0.38, y * 0.38);
          const mineral = dome * 0.36 + dragStreak * 0.34 + finePowder * 0.22 + rand() * 0.08;

          const rimDryness = smoothstep(0.58, 1.0, d) * 0.30 + trailFactor * 0.11;
          const cutLow = 0.05 + rimDryness;
          const chalkBody = smoothstep(cutLow, cutLow + 0.25, mineral);
          const coreFloor = (1.0 - smoothstep(0.70, 0.97, d)) * (0.92 - trailFactor * 0.20);
          alpha = env * Math.max(coreFloor, chalkBody * (0.88 + 0.12 * dragStreak));
        }

        for (let f = 0; f < flecks.length; f++) {
          const fl = flecks[f];
          const fdx = x - fl.x;
          const fdy = y - fl.y;
          if (Math.abs(fdx) > 5.0 || Math.abs(fdy) > 5.0) continue;
          const fd = Math.hypot(fdx, fdy) / fl.r;
          if (fd < 1.0) {
            const fa = (1.0 - smoothstep(0.25, 1.0, fd)) * fl.a;
            if (fa > alpha) alpha = fa;
          }
        }

        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Mineral Grain Dual Brush Tip (256x256):
 * Isotropic porous mineral chalk/gouache modulation mask designed for Dual Brush `multiply`
 * blending — injects velvety matte non-repeating tooth into sculptural concept-art strokes
 * without weakening core opacity.
 */
export function generateMineralGrainDualTip(): string {
  return buildCachedPng('tip:mineral-grain-dual-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0xcd773);
    const domes = makeCellularDomeField(128, 38, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rad = size * 0.48;
    const invSize = 1 / size;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const rNorm = Math.hypot(dx, dy) / rad;
        if (rNorm >= 1.0) continue;

        const env = 1.0 - smoothstep(0.76, 1.0, rNorm);
        const dome = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const fine = samplePeriodic(nFine, 64, x * 0.42, y * 0.42);
        const mineral = dome * 0.58 + fine * 0.30 + rand() * 0.12;
        // High baseline density (~0.45..1.0) with crisp micro-pores so multiply stays rich & velvety
        const tooth = 0.38 + 0.62 * smoothstep(0.18, 0.72, mineral);
        writeAlphaPixel(data, row + x * 4, env * tooth);
      }
    }
  });
}

/**
 * Silky Portrait Round (256x256):
 * Subtly organic soft-core oval inspired by CSP Dense/Smooth Watercolor and pro portrait rounds:
 * lush creamy interior with gentle cosine edge (hardness ~0.72) and ultra-delicate rim micro-tooth
 * so skin, rose petals, and luminous rendering never look sterile or plastic.
 */
export function generateSilkyPortraitRoundTip(): string {
  return buildCachedPng('tip:silky-portrait-round-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x51a72);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rx = size * 0.46;
    const ry = size * 0.43;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const warp = (samplePeriodic(nMed, 32, x * 0.08, y * 0.08) - 0.5) * 0.065;
        const rNorm = Math.hypot(dx / (rx * (1.0 + warp)), dy / (ry * (1.0 + warp)));
        if (rNorm >= 1.0) continue;

        // Lush solid core up to 0.56, then silky smooth cosine roll-off to 1.0
        let alpha = 1.0;
        if (rNorm > 0.56) {
          const t = (rNorm - 0.56) / 0.44;
          alpha = 0.5 * (1.0 + Math.cos(t * Math.PI));
        }
        // Ultra-delicate painterly rim micro-tooth ONLY along the outer falloff (core remains silky smooth)
        if (rNorm > 0.62) {
          const rimFactor = smoothstep(0.62, 0.96, rNorm);
          const fine = samplePeriodic(nFine, 64, x * 0.34, y * 0.34);
          alpha *= 1.0 - rimFactor * 0.16 * (1.0 - fine);
        }
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Canvas Scumble / Old Master Multi-Tip Variants (256x256 x 4):
 * Irregular fractured dry-oil hog-bristle daubs with broken paint islands & porous pockets
 * for Sargent/Old Master broken-color tweed, umber grounds, and canvas patina.
 */
export function generateCanvasScumbleSubTip(variant: number = 0): string {
  const vIdx = ((Math.floor(variant) % 4) + 4) % 4;
  return buildCachedPng(`tip:canvas-scumble-256-v${vIdx}`, HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x6c0b1 + vIdx * 0x4f1bb);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const domes = makeCellularDomeField(128, 28 + vIdx * 3, rand);
    const half = size * 0.5;
    const rx = size * (0.42 + (vIdx % 2) * 0.03);
    const ry = size * (0.37 + ((vIdx + 1) % 2) * 0.04);
    const invSize = 1 / size;

    // 4-6 organic dry-bristle sub-blobs per variant to break up circular symmetry completely
    const blobs: Array<{ x: number; y: number; rx: number; ry: number; rot: number; w: number }> = [];
    for (let i = 0; i < 6; i++) {
      const th = (i / 6) * Math.PI * 2 + rand() * 0.9;
      const dist = (0.12 + rand() * 0.34) * rx;
      blobs.push({
        x: half + Math.cos(th) * dist,
        y: half + Math.sin(th) * dist * 0.85,
        rx: rx * (0.36 + rand() * 0.32),
        ry: ry * (0.34 + rand() * 0.30),
        rot: rand() * Math.PI,
        w: 0.65 + rand() * 0.35,
      });
    }

    for (let y = 0; y < size; y++) {
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        let shape = 0;
        for (let b = 0; b < blobs.length; b++) {
          const bl = blobs[b];
          const bdx = x - bl.x;
          const bdy = y - bl.y;
          const c = Math.cos(bl.rot);
          const s = Math.sin(bl.rot);
          const lx = (bdx * c + bdy * s) / bl.rx;
          const ly = (-bdx * s + bdy * c) / bl.ry;
          const d = Math.hypot(lx, ly);
          if (d < 1.05) {
            const v = (1.0 - smoothstep(0.42, 1.03, d)) * bl.w;
            if (v > shape) shape = v;
          }
        }
        if (shape <= 0.01) continue;

        const coarse = samplePeriodic(nCoarse, 16, x * 0.065, y * 0.065);
        const med = samplePeriodic(nMed, 32, x * 0.16, y * 0.16);
        const fine = samplePeriodic(nFine, 64, x * 0.36, y * 0.36);
        const dome = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const scumbleField = dome * 0.38 + coarse * 0.24 + med * 0.24 + fine * 0.14;

        // Dry broken-oil paint islands: patchy pockets throughout, feathering into open speckles near edge
        const cutLow = 0.20 + (1.0 - shape) * 0.44;
        const paintIsland = smoothstep(cutLow, cutLow + 0.26, scumbleField);
        const alpha = shape * paintIsland;
        if (alpha > 0.005) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Atmospheric Grain Shader Tip (256x256):
 * Silky cosine-feathered mineral-cloud stipple tip (organic cellular micro-clusters + fine film grain,
 * zero harsh digital white-noise static) for dusty skies, misty backgrounds, and painterly atmosphere.
 */
export function generateAtmosphericGrainTip(): string {
  return buildCachedPng('tip:atmospheric-grain-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0xb0b5e);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const domes = makeCellularDomeField(128, 52, rand);
    const half = size * 0.5;
    const radius = half - 4;
    const invSize = 1 / size;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const rNorm = Math.hypot(dx, dy) / radius;
        if (rNorm >= 1.0) continue;

        const env = Math.pow(0.5 * (1.0 + Math.cos(rNorm * Math.PI)), 1.35);
        const dome = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const cloud = samplePeriodic(nMed, 32, x * 0.11, y * 0.11);
        const fine = samplePeriodic(nFine, 64, x * 0.45, y * 0.45);
        // Organic mineral mist: blended cellular domes + soft cloud modulation (no raw pixel static!)
        const organicGrain = dome * 0.48 + fine * 0.34 + cloud * 0.18;
        const stipple = smoothstep(0.46 - env * 0.34, 0.80 - env * 0.22, organicGrain);
        const alpha = env * (0.28 + 0.72 * stipple);
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Detail & Specular Liner Filbert Tip (256x256):
 * Compact springy tapered sable detail filbert — crisp opaque core for gold filigree,
 * eyelashes, tear glints, and luminous water droplets over blended paint.
 */
export function generateDetailFilbertTip(): string {
  return buildCachedPng('tip:fine-detail-filbert-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x7d3a1);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rx = size * 0.45;
    const ry = size * 0.37;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const nx = dx / rx;
        // Slight pointed sable-liner taper toward +X tip
        const taper = 1.0 - Math.max(0, nx) * 0.18;
        const ny = dy / (ry * Math.max(0.45, taper));
        const d = Math.hypot(nx, ny);
        if (d >= 1.02) continue;

        let alpha = 1.0 - smoothstep(0.84, 1.01, d);
        if (d > 0.78) {
          const fine = samplePeriodic(nFine, 64, x * 0.32, y * 0.32);
          alpha *= 0.90 + 0.10 * fine;
        }
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Oil Bristle Smudge Blender Tip (256x256):
 * Directional flat multi-bristle oil smudger (~34 soft-tipped parallel hog bristles aligned along X)
 * that blends & pulls wet oil paint while keeping lively brushwork alive.
 */
export function generateBlendOilBristleTip(): string {
  return buildCachedPng('tip:blend-oil-bristle-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0xd10b3);
    const half = size * 0.5;
    const rx = size * 0.45;
    const ry = size * 0.36;
    const nFine = makePeriodicGrid(64, rand);

    const numBristles = 34;
    const bY = new Float32Array(numBristles);
    const bW = new Float32Array(numBristles);
    const bStr = new Float32Array(numBristles);
    const bLen = new Float32Array(numBristles);
    for (let i = 0; i < numBristles; i++) {
      const u = (i + 0.5) / numBristles;
      const signedU = u * 2 - 1;
      bY[i] = half + signedU * ry * 0.94 + (rand() - 0.5) * 3.0;
      bW[i] = 3.2 + rand() * 4.4;
      bStr[i] = 0.58 + rand() * 0.42;
      bLen[i] = (0.76 + rand() * 0.24) * Math.sqrt(Math.max(0.35, 1.0 - signedU * signedU * 0.45));
    }

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const nx = Math.abs(dx) / rx;
        const ny = Math.abs(dy) / ry;
        const d = Math.pow(Math.pow(nx, 2.4) + Math.pow(ny, 2.4), 1 / 2.4);
        if (d >= 1.04) continue;

        let bristle = 0;
        let reach = 0.85;
        for (let i = 0; i < numBristles; i++) {
          const distY = Math.abs(y - bY[i]) / bW[i];
          if (distY < 1.0) {
            const v = (1.0 - distY * distY) * bStr[i];
            if (v > bristle) {
              bristle = v;
              reach = bLen[i];
            }
          }
        }
        // Feathered front/back ends so smudge strokes melt smoothly without hard oval stamp rings
        const envX = 1.0 - smoothstep(reach * 0.34, reach * 1.02, nx);
        const envY = 1.0 - smoothstep(0.68, 1.02, ny);
        const streak = 0.80 + 0.20 * samplePeriodic(nFine, 64, x * 0.14, y * 0.52);
        const alpha = envX * envY * (0.28 + 0.72 * bristle) * streak;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Matte Chalk Blender Tip (256x256):
 * Upgraded high-res wide feathered matte chalk-pad smudger with fine directional drag filaments
 * and velvety mineral pores so hard concept-art planes melt cleanly while retaining dry tooth.
 */
export function generateBlendMatteChalkTip(): string {
  return buildCachedPng('tip:blend-matte-chalk-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0xb7d98);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const domes = makeCellularDomeField(128, 44, rand);
    const half = size * 0.5;
    const rx = size * 0.46;
    const ry = size * 0.40;
    const invSize = 1 / size;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const warp =
          (samplePeriodic(nCoarse, 16, x * 0.07, y * 0.07) - 0.5) * 0.16 +
          (samplePeriodic(nMed, 32, x * 0.15, y * 0.15) - 0.5) * 0.07;
        const nx = Math.abs(dx) / (rx * (1.0 + warp));
        const ny = Math.abs(dy) / (ry * (1.0 + warp));
        const d = Math.pow(Math.pow(nx, 2.6) + Math.pow(ny, 2.6), 1 / 2.6);
        if (d >= 1.04) continue;

        const env = Math.pow(1.0 - smoothstep(0.24, 1.02, d), 1.12);
        const filaments = samplePeriodic(nMed, 32, x * 0.05, y * 0.34);
        const dome = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const fine = samplePeriodic(nFine, 64, x * 0.40, y * 0.40);
        const powdery = dome * 0.32 + filaments * 0.42 + fine * 0.18 + rand() * 0.08;

        const outerFade = smoothstep(0.38, 1.0, d);
        const grainMod =
          0.74 * (1.0 - outerFade * 0.52) +
          smoothstep(0.14 + outerFade * 0.20, 0.68 + outerFade * 0.18, powdery) * (0.26 + outerFade * 0.52);
        const alpha = env * grainMod;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Rake Hair & Fur Smear Blender Tip (256x256):
 * Fine separated multi-strand rake blender (CSP Fur/Hair Blend equivalent):
 * ~24 razor-fine organic hair/fur filaments with varied thicknesses and crisp airy gaps
 * aligned along X for wispy hair, horse mane/tail, feathers, and expressive edge breakup.
 */
export function generateBlendRakeHairTip(): string {
  return buildCachedPng('tip:blend-rake-hair-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0xe37c4);
    const half = size * 0.5;
    const rx = size * 0.46;
    const ry = size * 0.44;

    interface Strand {
      cx: number;
      cy: number;
      rx: number;
      ry: number;
      strength: number;
    }
    const strands: Strand[] = [];
    const count = 24;
    for (let i = 0; i < count; i++) {
      const u = (i / (count - 1)) * 2 - 1;
      // Organic clumped hair/fur spacing with fine air channels between filaments
      const jitterU = u + (rand() - 0.5) * 0.055;
      const arch = Math.sqrt(Math.max(0.24, 1.0 - jitterU * jitterU * 0.62));
      const isFine = (i % 3) === 0;
      strands.push({
        cx: half + (rand() - 0.5) * rx * 0.28,
        cy: half + jitterU * ry * 0.94,
        rx: rx * (0.58 + rand() * 0.38) * arch,
        ry: isFine ? 1.5 + rand() * 1.4 : 2.5 + rand() * 2.4,
        strength: isFine ? 0.65 + rand() * 0.30 : 0.80 + rand() * 0.20,
      });
    }

    for (let y = 0; y < size; y++) {
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        let accum = 0;
        for (let i = 0; i < strands.length; i++) {
          const st = strands[i];
          const dy = Math.abs(y - st.cy);
          if (dy > st.ry * 1.1) continue;
          const dx = Math.abs(x - st.cx);
          if (dx > st.rx * 1.05) continue;
          const nx = dx / st.rx;
          const ny = dy / st.ry;
          // Crisp across-strand edge (ny) with soft tapered front/back filament tips (nx)
          const crossEnv = 1.0 - smoothstep(0.35, 1.0, ny);
          const alongEnv = 1.0 - smoothstep(0.22, 1.0, nx);
          const v = crossEnv * alongEnv * st.strength;
          if (v > accum) accum = v;
        }
        if (accum > 0.006) {
          writeAlphaPixel(data, row + x * 4, accum);
        }
      }
    }
  });
}

/**
 * Canvas Scumble Melter Blender Tip (256x256):
 * Porous irregular dry-bristle blender with feathered edges and open dry-paint pockets
 * that dissolves hard edges into authentic Belgian linen canvas grain instead of digital blur.
 */
export function generateBlendCanvasScumbleTip(): string {
  return buildCachedPng('tip:blend-canvas-scumble-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0xf2a18);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const domes = makeCellularDomeField(128, 34, rand);
    const half = size * 0.5;
    const rx = size * 0.45;
    const ry = size * 0.42;
    const invSize = 1 / size;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const warp =
          (samplePeriodic(nCoarse, 16, x * 0.06, y * 0.06) - 0.5) * 0.28 +
          (samplePeriodic(nMed, 32, x * 0.14, y * 0.14) - 0.5) * 0.14;
        const rNorm = Math.hypot(dx / (rx * (1.0 + warp)), dy / (ry * (1.0 + warp)));
        if (rNorm >= 1.04) continue;

        const env = Math.pow(1.0 - smoothstep(0.22, 1.02, rNorm), 1.18);
        const dome = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const fine = samplePeriodic(nFine, 64, x * 0.36, y * 0.36);
        const porosity = dome * 0.52 + fine * 0.34 + rand() * 0.14;
        const pocket = smoothstep(0.16 + rNorm * 0.28, 0.56 + rNorm * 0.24, porosity);
        const alpha = env * (0.35 * (1.0 - rNorm) + 0.65 * pocket);
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Wet Finger Tip Smudger (256x256):
 * Firm tapered rounded smudge pad with dense central pull and smooth outer rim falloff
 * for physically dragging wet paint in long expressive trails, smoke, and flowing hair.
 */
export function generateBlendFingertipTip(): string {
  return buildCachedPng('tip:blend-fingertip-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0xf91c2);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rx = size * 0.45;
    const ry = size * 0.40;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const nx = dx / rx;
        // Subtle directional fingertip pad taper toward leading +X side
        const padTaper = 1.0 - Math.max(0, nx) * 0.14;
        const ny = dy / (ry * padTaper);
        const d = Math.hypot(nx, ny);
        if (d >= 1.0) continue;

        // Firm core up to 0.54 (matches hardness ~0.56) tapering smoothly to 0 at rim
        let alpha = 1.0;
        if (d > 0.54) {
          const t = (d - 0.54) / 0.46;
          alpha = 1.0 - (3 * t * t - 2 * t * t * t);
        }
        // Subtle organic fingertip drag texture near rim (prevents sterile mechanical circle smear)
        if (d > 0.48) {
          const micro = samplePeriodic(nFine, 64, x * 0.16, y * 0.36);
          alpha *= 0.92 + 0.08 * micro;
        }
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Oil Painting Brush (legacy helper kept for backward compatibility).
 */
export function generateOilBristleTip(): string {
  return buildCachedPng('tip:oil-painting', TIP_SIZE, (data, size) => {
    const rand = createPrng(0x8082);
    const half = size * 0.5;
    const rx = half - 12;
    const ry = half - 16;

    interface Bristle {
      x: number;
      y: number;
      rx: number;
      ry: number;
      strength: number;
    }
    const bristles: Bristle[] = [];
    // Soft core fill bristles + outer perimeter strands
    for (let i = 0; i < 54; i++) {
      const th = rand() * Math.PI * 2;
      const rad = Math.sqrt(rand()) * 0.92;
      const bx = half + Math.cos(th) * rx * rad;
      const by = half + Math.sin(th) * ry * rad;
      const edgeFactor = 1.0 - rad * 0.35;
      bristles.push({
        x: bx,
        y: by,
        rx: (6.5 + rand() * 7.5) * edgeFactor,
        ry: (5.0 + rand() * 6.0) * edgeFactor,
        strength: 0.48 + rand() * 0.52,
      });
    }

    const nFine = makePeriodicGrid(64, rand);
    for (let y = 0; y < size; y++) {
      const dy = (y - half + 0.5) / (half - 6);
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = (x - half + 0.5) / (half - 6);
        const envDist = Math.hypot(dx, dy);
        if (envDist >= 1.04) continue;

        let acc = 0;
        for (let b = 0; b < bristles.length; b++) {
          const br = bristles[b];
          const bdx = (x - br.x) / br.rx;
          const bdy = (y - br.y) / br.ry;
          const d2 = bdx * bdx + bdy * bdy;
          if (d2 < 1.0) {
            const fall = 1.0 - d2;
            acc += fall * fall * br.strength;
          }
        }
        // Soft creamy oil core with distinct bristle streaks near trailing/outer edges
        const softBase = Math.pow(clamp01(1.0 - envDist), 1.3) * 0.42;
        const streak = 0.85 + samplePeriodic(nFine, 64, x * 0.25, y * 0.65) * 0.22;
        const alpha = clamp01((Math.min(1.0, acc * 0.82) + softBase) * streak) * (1.0 - smoothstep(0.82, 1.02, envDist));
        writeAlphaPixel(data, row + x * 4, alpha);
      }
    }
  });
}

/**
 * Thick Oil Painting Brush: flat filbert impasto hog-bristle head with bold chiseled bristle ridges.
 */
export function generateThickOilTip(): string {
  return buildCachedPng('tip:thick-oil', TIP_SIZE, (data, size) => {
    const rand = createPrng(0x9093);
    const half = size * 0.5;
    const rx = half - 8;
    const ry = half - 18;

    // Generate coarse parallel bristle ridges running across the flat ferrule
    const numRidges = 26;
    const ridgeCenters = new Float32Array(numRidges);
    const ridgeWidths = new Float32Array(numRidges);
    const ridgePower = new Float32Array(numRidges);
    for (let i = 0; i < numRidges; i++) {
      const u = (i + 0.5) / numRidges;
      ridgeCenters[i] = half - ry + u * (ry * 2) + (rand() - 0.5) * 2.2;
      ridgeWidths[i] = 2.0 + rand() * 3.0;
      ridgePower[i] = 0.52 + rand() * 0.48;
    }

    const nMed = makePeriodicGrid(32, rand);
    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const nx = Math.abs(dx) / rx;
        const ny = Math.abs(dy) / ry;
        const d = Math.pow(Math.pow(nx, 3.2) + Math.pow(ny, 3.2), 1 / 3.2);
        if (d >= 1.06) continue;

        let ridgeVal = 0;
        for (let r = 0; r < numRidges; r++) {
          const distY = Math.abs(y - ridgeCenters[r]) / ridgeWidths[r];
          if (distY < 1.0) {
            const v = (1.0 - distY * distY) * ridgePower[r];
            if (v > ridgeVal) ridgeVal = v;
          }
        }

        const bristleEndNoise = samplePeriodic(nMed, 32, x * 0.16, y * 0.55);
        // Slightly ragged bristle tips along leading/trailing edge (high nx)
        const edgeMask = 1.0 - smoothstep(0.76 - bristleEndNoise * 0.18, 1.04, d);
        const body = 0.42 + 0.58 * ridgeVal;
        writeAlphaPixel(data, row + x * 4, clamp01(body * edgeMask * 1.15));
      }
    }
  });
}

/**
 * Painterly Chalk Painting Brush (Concept-Art Square/Chisel Chalk):
 * Asymmetric hand-chipped flat rectangular chalk block with a crisp architectural leading edge,
 * creamy dense core, fine mineral tooth along edges, and subtle longitudinal dry-drag striations.
 */
export function generatePainterlyChalkTip(): string {
  return buildCachedPng('tip:painterly-chalk-v2', TIP_SIZE, (data, size) => {
    const rand = createPrng(0xa4c81);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const domes = makeCellularDomeField(size, 40, rand);
    const half = size * 0.5;
    const rx = half - 5;
    const ry = half - 14;

    // Sparse delicate mineral dust crumbs hugging the trailing chipped rim
    const flecks: Array<{ x: number; y: number; r: number; a: number }> = [];
    for (let i = 0; i < 14; i++) {
      const fx = half + (rand() * 2 - 1) * rx * 0.92;
      const fy = half + ry * (0.90 + rand() * 0.16);
      flecks.push({
        x: fx,
        y: fy,
        r: 0.7 + rand() * 1.15,
        a: 0.20 + rand() * 0.34,
      });
    }

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const ySigned = dy / ry; // -1 = crisp leading chisel edge, +1 = drier trailing chalk face
      const row = y * size * 4;
      const dRow = y * size;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;

        // Subtle organic chipped-chalk edge distortion (crisper leading plane, more expressive trailing edge)
        const trailFactor = clamp01((ySigned + 0.15) * 0.8);
        const edgeRough = 0.065 + trailFactor * 0.10;
        const warp =
          (samplePeriodic(nCoarse, 16, x * 0.14, y * 0.14) - 0.5) * edgeRough * 1.35 +
          (samplePeriodic(nMed, 32, x * 0.34, y * 0.34) - 0.5) * edgeRough * 0.75;

        const nx = Math.abs(dx) / (rx * (1.0 + warp));
        const ny = Math.abs(dy) / (ry * (1.0 + warp * 0.85));
        // Sculptural flat rectangular concept-art chalk block (superellipse p = 4.8)
        const d = Math.pow(Math.pow(nx, 4.8) + Math.pow(ny, 4.8), 1 / 4.8);

        let alpha = 0;
        if (d < 1.04) {
          // Asymmetric edge sharpness: clean bold architectural leading edge, softer toothy trailing edge
          const edgeStart = 0.88 - trailFactor * 0.16;
          const edgeEnd = 1.01 + trailFactor * 0.025;
          const env = 1.0 - smoothstep(edgeStart, edgeEnd, d);

          // Fine mineral chalk grain + subtle longitudinal dry-drag striations along X
          const dome = domes[dRow + x];
          const dragStreak = samplePeriodic(nMed, 32, x * 0.09, y * 0.56);
          const finePowder = samplePeriodic(nFine, 64, x * 0.78, y * 0.78);
          const mineral = dome * 0.36 + dragStreak * 0.36 + finePowder * 0.20 + rand() * 0.08;

          // Rich creamy core for solid opaque planes; crisp dry mineral breakup along rim & trailing edge
          const rimDryness = smoothstep(0.56, 1.0, d) * 0.32 + trailFactor * 0.12;
          const cutLow = 0.05 + rimDryness;
          const chalkBody = smoothstep(cutLow, cutLow + 0.26, mineral);
          const coreFloor = (1.0 - smoothstep(0.68, 0.97, d)) * (0.90 - trailFactor * 0.22);
          alpha = env * Math.max(coreFloor, chalkBody * (0.88 + 0.12 * dragStreak));
        }

        for (let f = 0; f < flecks.length; f++) {
          const fl = flecks[f];
          const fdx = x - fl.x;
          const fdy = y - fl.y;
          if (Math.abs(fdx) > 3.0 || Math.abs(fdy) > 3.0) continue;
          const fd = Math.hypot(fdx, fdy) / fl.r;
          if (fd < 1.0) {
            const fa = (1.0 - smoothstep(0.25, 1.0, fd)) * fl.a;
            if (fa > alpha) alpha = fa;
          }
        }

        writeAlphaPixel(data, row + x * 4, alpha);
      }
    }
  });
}

/**
 * Blend Chalk Brush Tip (Painterly Dry-Chalk Smudger):
 * Wide feathered organic chalk-pad head with fine parallel drag filaments and velvety matte pores
 * so blended edges melt smoothly while retaining traditional painterly chalk texture.
 */
export function generateBlendChalkTip(): string {
  return buildCachedPng('tip:blend-chalk-v2', TIP_SIZE, (data, size) => {
    const rand = createPrng(0xb7d92);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const domes = makeCellularDomeField(size, 44, rand);
    const half = size * 0.5;
    const rx = half - 5;
    const ry = half - 12;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      const dRow = y * size;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const warp =
          (samplePeriodic(nCoarse, 16, x * 0.14, y * 0.14) - 0.5) * 0.18 +
          (samplePeriodic(nMed, 32, x * 0.30, y * 0.30) - 0.5) * 0.08;
        const nx = Math.abs(dx) / (rx * (1.0 + warp));
        const ny = Math.abs(dy) / (ry * (1.0 + warp));
        const d = Math.pow(Math.pow(nx, 2.6) + Math.pow(ny, 2.6), 1 / 2.6);
        if (d >= 1.04) continue;

        // Smooth velvety feathered radial envelope (melts edges cleanly without hard stamp outlines)
        const env = Math.pow(1.0 - smoothstep(0.26, 1.02, d), 1.12);

        // Directional soft chalk-drag filaments + fine velvety mineral pores
        const filaments = samplePeriodic(nMed, 32, x * 0.10, y * 0.64);
        const dome = domes[dRow + x];
        const fine = samplePeriodic(nFine, 64, x * 0.80, y * 0.80);
        const powdery = dome * 0.32 + filaments * 0.42 + fine * 0.18 + rand() * 0.08;

        const outerFade = smoothstep(0.40, 1.0, d);
        const grainMod =
          0.72 * (1.0 - outerFade * 0.52) +
          smoothstep(0.14 + outerFade * 0.20, 0.68 + outerFade * 0.18, powdery) * (0.28 + outerFade * 0.52);
        writeAlphaPixel(data, row + x * 4, env * grainMod);
      }
    }
  });
}

/**
 * Textured Grain / Noise Shader: silky Gaussian envelope modulated by organic crisp stipple noise.
 */
export function generateNoiseShaderTip(): string {
  return buildCachedPng('tip:noise-shader', TIP_SIZE, (data, size) => {
    const rand = createPrng(0xb0b5);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const radius = half - 3;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const rNorm = Math.hypot(dx, dy) / radius;
        if (rNorm >= 1.0) continue;

        // Smooth Gaussian-like radial envelope (zero hard ring)
        const env = 0.5 * (1.0 + Math.cos(rNorm * Math.PI));
        const softEnv = Math.pow(env, 1.25);

        // Crisp stochastic film/stipple micro-dots
        const f1 = samplePeriodic(nFine, 64, x * 0.85, y * 0.85);
        const speck = rand();
        const grainVal = f1 * 0.45 + speck * 0.55;
        // Higher envelope density permits more stipple grains to fire
        const stipple = smoothstep(0.55 - softEnv * 0.48, 0.88 - softEnv * 0.25, grainVal);
        const alpha = softEnv * (0.18 + 0.82 * stipple);
        writeAlphaPixel(data, row + x * 4, alpha);
      }
    }
  });
}

// -------------------------------------------------------------
// SEAMLESS PROCEDURAL PAPER / CANVAS TEXTURES (256x256)
// -------------------------------------------------------------

/**
 * Fine Bristol / Drafting Paper (256x256):
 * Tight, crisp micro-tooth (2px-3px domes) ideal for Mechanical Pencil linework.
 */
export function generateFinePaperTexture(): string {
  return buildCachedPng('paper:fine-bristol', PAPER_SIZE, (data, size) => {
    const rand = createPrng(0xc1d2);
    const fineDomes = makeCellularDomeField(size, 96, rand);
    const gFibers = makePeriodicGrid(128, rand);

    for (let y = 0; y < size; y++) {
      const row = y * size * 4;
      const dRow = y * size;
      for (let x = 0; x < size; x++) {
        const dome = fineDomes[dRow + x];
        const fiber = samplePeriodic(gFibers, 128, x * 0.5, y * 0.5);
        const raw = dome * 0.58 + fiber * 0.26 + rand() * 0.16;
        const crisp = clamp01((raw - 0.12) / 0.76);
        const v = Math.round(crisp * 255);
        const idx = row + x * 4;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
    }
  });
}

/**
 * Cold-Press Cotton Sketchbook Paper (256x256):
 * Dual-scale cellular fiber domes (3.5px primary tooth + 2px micro-tooth) with crisp valley crevices.
 * Eliminates blurry cloud artifacts on HB/2B and 6B/8B pencils.
 */
export function generateSketchPaperTexture(): string {
  return buildCachedPng('paper:cold-press-sketch', PAPER_SIZE, (data, size) => {
    const rand = createPrng(0xc2e3);
    const primaryDomes = makeCellularDomeField(size, 64, rand); // ~4px pressed cotton bumps
    const microDomes = makeCellularDomeField(size, 112, rand);  // ~2.3px fine tooth
    const gUndul = makePeriodicGrid(32, rand);

    for (let y = 0; y < size; y++) {
      const row = y * size * 4;
      const dRow = y * size;
      for (let x = 0; x < size; x++) {
        const d1 = primaryDomes[dRow + x];
        const d2 = microDomes[dRow + x];
        const undul = samplePeriodic(gUndul, 32, x * 0.125, y * 0.125);
        const raw = d1 * 0.54 + d2 * 0.28 + undul * 0.10 + rand() * 0.08;
        // High-contrast peak-to-valley distribution so compare cutoff reveals crisp pores
        const crisp = clamp01((raw - 0.14) / 0.72);
        const v = Math.round(Math.pow(crisp, 1.08) * 255);
        const idx = row + x * 4;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
    }
  });
}

/**
 * Coarse Laid Charcoal / Pastel Paper (Canson/Ingres inspired, 256x256):
 * Coarse 5px cellular domes + crisp periodic horizontal laid ribs & vertical chain lines.
 */
export function generateCharcoalPaperTexture(): string {
  return buildCachedPng('paper:charcoal-laid', PAPER_SIZE, (data, size) => {
    const rand = createPrng(0xc0c6);
    const coarseDomes = makeCellularDomeField(size, 48, rand); // ~5.3px rugged charcoal tooth
    const fineDomes = makeCellularDomeField(size, 96, rand);

    for (let y = 0; y < size; y++) {
      const row = y * size * 4;
      const dRow = y * size;
      // Crisp Ingres laid-paper horizontal rib (period = 6.4px -> 40 cycles per 256px)
      const laidRib = Math.sin((y / size) * Math.PI * 2 * 40) * 0.13;
      for (let x = 0; x < size; x++) {
        // Subtle vertical laid chain line (8 cycles per 256px)
        const chainLine = Math.sin((x / size) * Math.PI * 2 * 8) * 0.05;
        const d1 = coarseDomes[dRow + x];
        const d2 = fineDomes[dRow + x];
        const raw = d1 * 0.56 + d2 * 0.26 + rand() * 0.12 + laidRib + chainLine;
        const highContrast = clamp01((raw - 0.15) / 0.70);
        const v = Math.round(Math.pow(highContrast, 1.15) * 255);
        const idx = row + x * 4;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
    }
  });
}

/**
 * Painterly Matte Chalk / Gesso Board Texture (256x256):
 * Fine isotropic mineral tooth (dual-scale cellular domes + gentle gesso board undulation)
 * with zero mechanical horizontal stripes — crafted for concept-art chalk painting & blending.
 */
export function generatePainterlyChalkGrainTexture(): string {
  return buildCachedPng('paper:painterly-chalk-gesso', PAPER_SIZE, (data, size) => {
    const rand = createPrng(0xc8e4);
    const fineDomes = makeCellularDomeField(size, 92, rand);   // ~2.8px velvety matte illustration board tooth
    const microDomes = makeCellularDomeField(size, 152, rand); // ~1.7px ultra-fine mineral chalk pores
    const gBoard = makePeriodicGrid(32, rand);
    const gGrit = makePeriodicGrid(128, rand);

    for (let y = 0; y < size; y++) {
      const row = y * size * 4;
      const dRow = y * size;
      for (let x = 0; x < size; x++) {
        const d1 = fineDomes[dRow + x];
        const d2 = microDomes[dRow + x];
        const board = samplePeriodic(gBoard, 32, x * 0.125, y * 0.125);
        const grit = samplePeriodic(gGrit, 128, x * 0.5, y * 0.5);
        const raw = d1 * 0.38 + d2 * 0.26 + grit * 0.18 + board * 0.12 + rand() * 0.06;
        // Creamy mid-high matte tooth distribution (delicate velvety grain, never chunky polka dots)
        const crisp = clamp01((raw - 0.10) / 0.78);
        const v = Math.round((0.18 + 0.82 * Math.pow(crisp, 0.96)) * 255);
        const idx = row + x * 4;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
    }
  });
}

/**
 * Primed Linen Oil Canvas Texture:
 * Seamless interlocking horizontal/vertical woven canvas threads with subtle organic yarn variation.
 */
export function generateCanvasWeaveTexture(): string {
  return buildCachedPng('paper:linen-canvas', PAPER_SIZE, (data, size) => {
    const rand = createPrng(0xd0d7);
    const gYarn = makePeriodicGrid(64, rand);

    for (let y = 0; y < size; y++) {
      const row = y * size * 4;
      const wy = Math.sin((y / size) * Math.PI * 2 * 32); // 8px thread pitch
      for (let x = 0; x < size; x++) {
        const wx = Math.sin((x / size) * Math.PI * 2 * 32);
        // Alternating over/under plain linen weave
        const phase = Math.sin(((x + y) / size) * Math.PI * 2 * 16) * 0.22;
        const weave = (wx * 0.5 + 0.5) * 0.42 + (wy * 0.5 + 0.5) * 0.42 + phase;
        const organic = samplePeriodic(gYarn, 64, x * 0.25, y * 0.25) * 0.26 + rand() * 0.08;
        const val = clamp01(weave * 0.72 + organic * 0.45);
        const v = Math.round(val * 255);
        const idx = row + x * 4;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
    }
  });
}

/**
 * Fine Stochastic Film / Stipple Noise Texture:
 * Seamless high-frequency noise field for Noise Shader & textured gradients.
 */
export function generateNoiseGrainTexture(): string {
  return buildCachedPng('paper:stipple-noise', PAPER_SIZE, (data, size) => {
    const rand = createPrng(0xe0e8);
    const gMed = makePeriodicGrid(128, rand);

    for (let y = 0; y < size; y++) {
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const m = samplePeriodic(gMed, 128, x * 0.5, y * 0.5);
        const hi = rand();
        const combined = m * 0.35 + hi * 0.65;
        const crisp = clamp01((combined - 0.14) / 0.72);
        const v = Math.round(crisp * 255);
        const idx = row + x * 4;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
    }
  });
}

// -------------------------------------------------------------
// HIGH-DPI (1024x1024, 2x OVERSAMPLED) SEAMLESS SURFACE LIBRARY
// Used by Natural Paint Engine (Canvas Tooth, Dry-Brush & Impasto)
// -------------------------------------------------------------

export interface SurfaceTextureMeta {
  id: SurfaceTextureId;
  label: string;
  desc: string;
}

export const SURFACE_TEXTURE_CATALOG: SurfaceTextureMeta[] = [
  { id: 'linen-canvas', label: 'Linen Canvas', desc: 'High-DPI woven primed Belgian linen with spun fibers & slubs' },
  { id: 'portrait-linen', label: 'Portrait Linen', desc: 'Tight classical portrait linen with organic hand-loomed weave' },
  { id: 'coarse-burlap', label: 'Coarse Burlap', desc: 'Heavy twisted-yarn rustic canvas weave with deep valleys' },
  { id: 'fine-cotton', label: 'Fine Cotton', desc: 'Smooth tight-weave primed cotton duck with gesso micro-tooth' },
  { id: 'primed-panel', label: 'Primed Panel', desc: 'Gessoed vertical wood painting panel with subtle luminous grain' },
  { id: 'sketch-tooth', label: 'Sketch Tooth', desc: 'Natural dual-scale cold-press cotton graphite drawing paper' },
  { id: 'cold-press-watercolor', label: 'Cold-Press Paper', desc: 'Domed cotton fibers with granulating micro-valleys' },
  { id: 'sanded-pastel', label: 'Sanded Pastel', desc: 'Fine mineral-grit sanded chalk and pastel board with crisp micro-peaks' },
  { id: 'rough-pastel', label: 'Rough Pastel', desc: 'Toothy laid charcoal and pastel paper with organic hand-drifted ribs' },
  { id: 'gesso-board', label: 'Gesso Board', desc: 'Cross-brushed primed wood panel with fine bristle striations' },
  { id: 'stipple-grain', label: 'Stipple Grain', desc: 'Organic high-DPI mineral & fine film grain' },
];

const surfaceHeightCache = new Map<SurfaceTextureId, Uint8Array>();

function buildSurfaceHeightField(id: SurfaceTextureId): Uint8Array {
  const size = SURFACE_TEXTURE_SIZE;
  const out = new Uint8Array(size * size);
  const invSize = 1 / size;

  if (id === 'linen-canvas') {
    const rand = createPrng(0x7a11f01);
    // 80 Belgian linen threads across 1024 high-DPI texels (12.8 texels/thread -> ~5.5px at scale=0.85)
    // Purely continuous, band-limited cylindrical yarn geometry (ZERO per-texel white noise -> silky 3D normals!)
    const threads = 80;
    const warpSlub = new Float32Array(threads);
    const weftSlub = new Float32Array(threads);
    const warpJitter = new Float32Array(threads);
    const weftJitter = new Float32Array(threads);
    const warpHeight = new Float32Array(threads);
    const weftHeight = new Float32Array(threads);
    for (let i = 0; i < threads; i++) {
      warpSlub[i] = 0.82 + rand() * 0.30;
      weftSlub[i] = 0.82 + rand() * 0.30;
      warpJitter[i] = (rand() - 0.5) * 0.18;
      weftJitter[i] = (rand() - 0.5) * 0.18;
      warpHeight[i] = 0.90 + rand() * 0.15;
      weftHeight[i] = 0.88 + rand() * 0.15;
    }
    const gFiber = makePeriodicGrid(128, rand);
    const gUndul = makePeriodicGrid(32, rand);
    const gDrift = makePeriodicGrid(16, rand);

    for (let y = 0; y < size; y++) {
      const row = y * size;
      const ny = y * invSize;
      for (let x = 0; x < size; x++) {
        const nx = x * invSize;
        // Gentle hand-loomed warp/weft drift so the weave feels genuinely woven, never mechanical
        const driftX = (samplePeriodic(gDrift, 16, nx * 16, ny * 16) - 0.5) * 0.24;
        const driftY = (samplePeriodic(gDrift, 16, nx * 16 + 7.3, ny * 16 + 4.9) - 0.5) * 0.24;

        const tx = ((nx * threads + driftX) % threads + threads) % threads;
        const ty = ((ny * threads + driftY) % threads + threads) % threads;
        const colCell = Math.floor(tx);
        const rowCell = Math.floor(ty);
        const fracX = tx - colCell;
        const fracY = ty - rowCell;

        const parity = ((rowCell + colCell) & 1) === 0;
        const dx = (fracX - 0.5 + warpJitter[colCell] * 0.15) * 2.0;
        const dy = (fracY - 0.5 + weftJitter[rowCell] * 0.15) * 2.0;

        // Smooth cylindrical yarn cross-section with crisp dark woven interstices
        const warpWidth = warpSlub[colCell];
        const weftWidth = weftSlub[rowCell];
        const warpCyl = Math.cos(Math.min(1, Math.abs(dx) / Math.max(0.60, warpWidth)) * Math.PI * 0.5);
        const weftCyl = Math.cos(Math.min(1, Math.abs(dy) / Math.max(0.60, weftWidth)) * Math.PI * 0.5);

        // Smooth band-limited spun-yarn twist along each thread (crisp at 1024x1024, zero static noise)
        const warpTwist = 0.93 + 0.07 * Math.sin((fracX * 2.2 + ny * threads * 2.5) * Math.PI);
        const weftTwist = 0.93 + 0.07 * Math.sin((fracY * 2.2 - nx * threads * 2.5) * Math.PI);

        // Over/under yarn arch profile
        const warpArch = warpCyl * (0.64 + 0.36 * Math.cos(dy * Math.PI * 0.5)) * warpTwist * warpHeight[colCell];
        const weftArch = weftCyl * (0.64 + 0.36 * Math.cos(dx * Math.PI * 0.5)) * weftTwist * weftHeight[rowCell];

        const over = parity ? warpArch : weftArch;
        const under = parity ? weftArch * 0.44 : warpArch * 0.44;
        const baseWeave = Math.max(over, under);

        const fiber = samplePeriodic(gFiber, 128, nx * 128, ny * 128);
        const undul = samplePeriodic(gUndul, 32, nx * 32, ny * 32);
        const h = clamp01(baseWeave * 0.82 + fiber * 0.11 + undul * 0.07);
        out[row + x] = Math.round(Math.pow(h, 0.95) * 255);
      }
    }
    return out;
  }

  if (id === 'coarse-burlap') {
    const rand = createPrng(0x7a22b02);
    // 64 heavy twisted jute/burlap threads across 1024 high-DPI texels (16 texels/thread!)
    const threads = 64;
    const warpThick = new Float32Array(threads);
    const weftThick = new Float32Array(threads);
    for (let i = 0; i < threads; i++) {
      warpThick[i] = 0.72 + rand() * 0.42;
      weftThick[i] = 0.72 + rand() * 0.42;
    }
    const gRough = makePeriodicGrid(256, rand);
    const gDrift = makePeriodicGrid(32, rand);

    for (let y = 0; y < size; y++) {
      const row = y * size;
      const ny = y * invSize;
      for (let x = 0; x < size; x++) {
        const nx = x * invSize;
        const driftX = (samplePeriodic(gDrift, 32, nx * 32, ny * 32) - 0.5) * 0.25;
        const driftY = (samplePeriodic(gDrift, 32, nx * 32 + 13, ny * 32 + 5) - 0.5) * 0.25;
        const tx = ((nx * threads + driftX) % threads + threads) % threads;
        const ty = ((ny * threads + driftY) % threads + threads) % threads;
        const cCell = Math.floor(tx);
        const rCell = Math.floor(ty);
        const fx = (tx - cCell - 0.5) * 2.0;
        const fy = (ty - rCell - 0.5) * 2.0;
        const parity = ((rCell + cCell) & 1) === 0;
        const twistW = 0.84 + 0.16 * Math.sin((ny * threads * 4.0 + fx * 2.2) * Math.PI);
        const twistH = 0.84 + 0.16 * Math.sin((nx * threads * 4.0 - fy * 2.2) * Math.PI);
        const warpC = Math.cos(Math.min(1, Math.abs(fx) / Math.max(0.55, warpThick[cCell])) * Math.PI * 0.5) * twistW;
        const weftC = Math.cos(Math.min(1, Math.abs(fy) / Math.max(0.55, weftThick[rCell])) * Math.PI * 0.5) * twistH;
        const weave = parity ? Math.max(warpC, weftC * 0.40) : Math.max(weftC, warpC * 0.40);
        const rough = samplePeriodic(gRough, 256, nx * 256, ny * 256);
        const h = clamp01(weave * 0.82 + rough * 0.18 - 0.04);
        out[row + x] = Math.round(Math.pow(h, 1.04) * 255);
      }
    }
    return out;
  }

  if (id === 'portrait-linen') {
    // 1:1 parity with Rust `procedural_tips.rs`: 116-thread cylindrical oil-primed Belgian portrait linen
    const rand = createPrng(0x90270303);
    const threads = 116;
    const warpSlub = new Float32Array(threads);
    const weftSlub = new Float32Array(threads);
    const warpJitter = new Float32Array(threads);
    const weftJitter = new Float32Array(threads);
    const warpHeight = new Float32Array(threads);
    const weftHeight = new Float32Array(threads);
    for (let i = 0; i < threads; i++) {
      warpSlub[i] = 0.86 + rand() * 0.28;
      weftSlub[i] = 0.86 + rand() * 0.28;
      warpJitter[i] = (rand() - 0.5) * 0.14;
      weftJitter[i] = (rand() - 0.5) * 0.14;
      warpHeight[i] = 0.92 + rand() * 0.14;
      weftHeight[i] = 0.9 + rand() * 0.14;
    }
    const gPriming = makePeriodicGrid(128, rand);
    const gUndul = makePeriodicGrid(32, rand);
    const gDrift = makePeriodicGrid2D(24, 24, rand);

    for (let y = 0; y < size; y++) {
      const row = y * size;
      const ny = y * invSize;
      for (let x = 0; x < size; x++) {
        const nx = x * invSize;
        const driftX = (samplePeriodic2D(gDrift, 24, 24, nx, ny) - 0.5) * 0.2;
        const driftY = (samplePeriodic2D(gDrift, 24, 24, nx + 9.1 / 24, ny + 5.7 / 24) - 0.5) * 0.2;
        const tx = ((nx * threads + driftX) % threads + threads) % threads;
        const ty = ((ny * threads + driftY) % threads + threads) % threads;
        const cCell = Math.floor(tx) % threads;
        const rCell = Math.floor(ty) % threads;
        const fracX = tx - Math.floor(tx);
        const fracY = ty - Math.floor(ty);
        const parity = ((rCell + cCell) & 1) === 0;
        const dx = (fracX - 0.5 + warpJitter[cCell] * 0.14) * 2.0;
        const dy = (fracY - 0.5 + weftJitter[rCell] * 0.14) * 2.0;

        const warpCyl = Math.cos(Math.min(1, Math.abs(dx) / Math.max(0.65, warpSlub[cCell])) * Math.PI * 0.5);
        const weftCyl = Math.cos(Math.min(1, Math.abs(dy) / Math.max(0.65, weftSlub[rCell])) * Math.PI * 0.5);
        const warpTwist = 0.95 + 0.05 * Math.sin((fracX * 2.0 + ny * threads * 2.0) * Math.PI);
        const weftTwist = 0.95 + 0.05 * Math.sin((fracY * 2.0 - nx * threads * 2.0) * Math.PI);
        const warpArch = warpCyl * (0.68 + 0.32 * Math.cos(dy * Math.PI * 0.5)) * warpTwist * warpHeight[cCell];
        const weftArch = weftCyl * (0.68 + 0.32 * Math.cos(dx * Math.PI * 0.5)) * weftTwist * weftHeight[rCell];
        const over = parity ? warpArch : weftArch;
        const under = parity ? weftArch * 0.48 : warpArch * 0.48;
        const primedWeave = 0.22 + 0.78 * Math.max(over, under);
        const priming = samplePeriodic(gPriming, 128, nx * 128, ny * 128);
        const undul = samplePeriodic(gUndul, 32, nx * 32, ny * 32);
        const h = clamp01(primedWeave * 0.78 + priming * 0.14 + undul * 0.08);
        out[row + x] = Math.round(Math.pow(h, 0.96) * 255);
      }
    }
    return out;
  }

  if (id === 'primed-panel') {
    // 1:1 parity with Rust `procedural_tips.rs`: vertical gessoed wood panel with subtle cross-priming
    const rand = createPrng(0x9a1e0404);
    const gDrift = makePeriodicGrid(16, rand);
    const gWoodC = makePeriodicGrid2D(96, 12, rand);
    const gWoodF = makePeriodicGrid2D(192, 24, rand);
    const gCross = makePeriodicGrid2D(24, 144, rand);
    const gChalk = makePeriodicGrid(256, rand);
    const gMicro = makePeriodicGrid(512, rand);
    for (let y = 0; y < size; y++) {
      const row = y * size;
      const ny = y * invSize;
      for (let x = 0; x < size; x++) {
        const nx = x * invSize;
        const drift = (samplePeriodic(gDrift, 16, nx * 16, ny * 16) - 0.5) * 0.015;
        const wx = ((nx + drift) % 1 + 1) % 1;
        const woodC = samplePeriodic2D(gWoodC, 96, 12, wx, ny);
        const woodF = samplePeriodic2D(gWoodF, 192, 24, wx, ny);
        const cross = samplePeriodic2D(gCross, 24, 144, nx, ny);
        const chalk = samplePeriodic(gChalk, 256, nx * 256, ny * 256);
        const micro = samplePeriodic(gMicro, 512, nx * 512, ny * 512);
        const raw = woodC * 0.3 + woodF * 0.24 + cross * 0.12 + chalk * 0.22 + micro * 0.12;
        const h = clamp01((raw - 0.18) / 0.64);
        out[row + x] = Math.round(h * 255);
      }
    }
    return out;
  }

  if (id === 'sketch-tooth') {
    // 1:1 parity with Rust `procedural_tips.rs`: dual-scale natural cold-press graphite sketching paper
    const rand = createPrng(0x5c370101);
    const domesMed = makeCellularDomeField(256, 64, rand);
    const domesFine = makeCellularDomeField(256, 108, rand);
    const gSheet = makePeriodicGrid(32, rand);
    const gFiber = makePeriodicGrid2D(128, 64, rand);
    const gMicro = makePeriodicGrid(256, rand);
    const gTooth = makePeriodicGrid(512, rand);
    for (let y = 0; y < size; y++) {
      const row = y * size;
      const ny = y * invSize;
      for (let x = 0; x < size; x++) {
        const nx = x * invSize;
        const dMed = sampleFieldBilinear(domesMed, 256, nx, ny);
        const dFine = sampleFieldBilinear(domesFine, 256, nx, ny);
        const sheet = samplePeriodic(gSheet, 32, nx * 32, ny * 32);
        const fiber = samplePeriodic2D(gFiber, 128, 64, nx, ny);
        const micro = samplePeriodic(gMicro, 256, nx * 256, ny * 256);
        const tooth = samplePeriodic(gTooth, 512, nx * 512, ny * 512);
        const raw = dMed * 0.36 + dFine * 0.26 + fiber * 0.12 + micro * 0.14 + tooth * 0.07 + sheet * 0.05;
        const h = clamp01((raw - 0.14) / 0.7);
        out[row + x] = Math.round(Math.pow(h, 1.02) * 255);
      }
    }
    return out;
  }

  if (id === 'sanded-pastel') {
    // 1:1 parity with Rust `procedural_tips.rs`: fine mineral abrasive sanded pastel/chalk board
    const rand = createPrng(0x5a1d0202);
    const sandA = makeCellularDomeField(256, 84, rand);
    const sandB = makeCellularDomeField(256, 120, rand);
    const gFacet1 = makePeriodicGrid(256, rand);
    const gFacet2 = makePeriodicGrid(512, rand);
    const gBase = makePeriodicGrid(64, rand);
    for (let y = 0; y < size; y++) {
      const row = y * size;
      const ny = y * invSize;
      for (let x = 0; x < size; x++) {
        const nx = x * invSize;
        const sa = sampleFieldBilinear(sandA, 256, nx, ny);
        const sb = sampleFieldBilinear(sandB, 256, nx, ny);
        const f1Raw = samplePeriodic(gFacet1, 256, nx * 256, ny * 256);
        const f2Raw = samplePeriodic(gFacet2, 512, nx * 512, ny * 512);
        const f1 = 1.0 - Math.abs(2.0 * f1Raw - 1.0);
        const f2 = 1.0 - Math.abs(2.0 * f2Raw - 1.0);
        const base = samplePeriodic(gBase, 64, nx * 64, ny * 64);
        const raw = sa * 0.34 + sb * 0.3 + f1 * 0.16 + f2 * 0.14 + base * 0.06;
        const h = clamp01((raw - 0.16) / 0.68);
        out[row + x] = Math.round(Math.pow(h, 1.06) * 255);
      }
    }
    return out;
  }

  if (id === 'fine-cotton') {
    // 1:1 parity with Rust `procedural_tips.rs`: smooth hot-press 100% cotton rag (zero sine moire/white noise)
    const rand = createPrng(0x7a33c03);
    const gMacro = makePeriodicGrid(32, rand);
    const gFeltH = makePeriodicGrid2D(128, 32, rand);
    const gFeltV = makePeriodicGrid2D(32, 128, rand);
    const gMid = makePeriodicGrid(128, rand);
    const gMicro = makePeriodicGrid(256, rand);
    const gTooth = makePeriodicGrid(512, rand);
    for (let y = 0; y < size; y++) {
      const row = y * size;
      const ny = y * invSize;
      for (let x = 0; x < size; x++) {
        const nx = x * invSize;
        const macroV = samplePeriodic(gMacro, 32, nx * 32, ny * 32);
        const feltH = samplePeriodic2D(gFeltH, 128, 32, nx, ny);
        const feltV = samplePeriodic2D(gFeltV, 32, 128, nx, ny);
        const mid = samplePeriodic(gMid, 128, nx * 128, ny * 128);
        const micro = samplePeriodic(gMicro, 256, nx * 256, ny * 256);
        const tooth = samplePeriodic(gTooth, 512, nx * 512, ny * 512);
        const raw = macroV * 0.24 + feltH * 0.16 + feltV * 0.16 + mid * 0.18 + micro * 0.16 + tooth * 0.1;
        const h = clamp01((raw - 0.18) / 0.64);
        out[row + x] = Math.round(h * 255);
      }
    }
    return out;
  }

  if (id === 'cold-press-watercolor') {
    const rand = createPrng(0x7a44d04);
    const coarseDomes = makeCellularDomeField(256, 48, rand);
    const fineDomes = makeCellularDomeField(256, 96, rand);
    const gFiber = makePeriodicGrid(256, rand);
    const gUndul = makePeriodicGrid(64, rand);
    for (let y = 0; y < size; y++) {
      const row = y * size;
      const ny = y * invSize;
      const sy = ny * 256;
      const y0 = Math.floor(sy) & 255;
      const y1 = (y0 + 1) & 255;
      const ty = sy - Math.floor(sy);
      for (let x = 0; x < size; x++) {
        const nx = x * invSize;
        const sx = nx * 256;
        const x0 = Math.floor(sx) & 255;
        const x1 = (x0 + 1) & 255;
        const tx = sx - Math.floor(sx);
        const cTop = coarseDomes[y0 * 256 + x0] * (1 - tx) + coarseDomes[y0 * 256 + x1] * tx;
        const cBot = coarseDomes[y1 * 256 + x0] * (1 - tx) + coarseDomes[y1 * 256 + x1] * tx;
        const d1 = cTop * (1 - ty) + cBot * ty;
        const fTop = fineDomes[y0 * 256 + x0] * (1 - tx) + fineDomes[y0 * 256 + x1] * tx;
        const fBot = fineDomes[y1 * 256 + x0] * (1 - tx) + fineDomes[y1 * 256 + x1] * tx;
        const d2 = fTop * (1 - ty) + fBot * ty;
        const fiber = samplePeriodic(gFiber, 256, nx * 256, ny * 256);
        const undul = samplePeriodic(gUndul, 64, nx * 64, ny * 64);
        const raw = d1 * 0.48 + d2 * 0.28 + fiber * 0.16 + undul * 0.08;
        const h = clamp01((raw - 0.12) / 0.74);
        out[row + x] = Math.round(Math.pow(h, 1.06) * 255);
      }
    }
    return out;
  }

  if (id === 'rough-pastel') {
    // 1:1 parity with Rust `procedural_tips.rs`: organic laid Ingres / Mi-Teintes pastel paper
    const rand = createPrng(0x7a55e05);
    const domesCoarse = makeCellularDomeField(256, 56, rand);
    const domesFine = makeCellularDomeField(256, 96, rand);
    const gDrift = makePeriodicGrid(16, rand);
    const gLaid = makePeriodicGrid2D(16, 96, rand);
    const gGrit = makePeriodicGrid(256, rand);
    const gMicro = makePeriodicGrid(512, rand);
    for (let y = 0; y < size; y++) {
      const row = y * size;
      const ny = y * invSize;
      for (let x = 0; x < size; x++) {
        const nx = x * invSize;
        const drift = (samplePeriodic(gDrift, 16, nx * 16, ny * 16) - 0.5) * 0.012;
        const d1 = sampleFieldBilinear(domesCoarse, 256, nx, ny);
        const d2 = sampleFieldBilinear(domesFine, 256, nx, ny);
        const laid = samplePeriodic2D(gLaid, 16, 96, nx, ((ny + drift) % 1 + 1) % 1);
        const grit = samplePeriodic(gGrit, 256, nx * 256, ny * 256);
        const micro = samplePeriodic(gMicro, 512, nx * 512, ny * 512);
        const raw = d1 * 0.4 + d2 * 0.24 + grit * 0.18 + micro * 0.1 + laid * 0.08;
        const h = clamp01((raw - 0.15) / 0.68);
        out[row + x] = Math.round(Math.pow(h, 1.08) * 255);
      }
    }
    return out;
  }

  if (id === 'gesso-board') {
    const rand = createPrng(0x7a66f06);
    const gBrushH = makePeriodicGrid(128, rand);
    const gBrushV = makePeriodicGrid(128, rand);
    const gMicro = makePeriodicGrid(256, rand);
    for (let y = 0; y < size; y++) {
      const row = y * size;
      const ny = y * invSize;
      for (let x = 0; x < size; x++) {
        const nx = x * invSize;
        const hStreak = samplePeriodic(gBrushH, 128, nx * 28, ny * 220);
        const vStreak = samplePeriodic(gBrushV, 128, nx * 220, ny * 28);
        const micro = samplePeriodic(gMicro, 256, nx * 256, ny * 256);
        const raw = hStreak * 0.4 + vStreak * 0.32 + micro * 0.28;
        const h = clamp01((raw - 0.12) / 0.76);
        out[row + x] = Math.round(h * 255);
      }
    }
    return out;
  }

  // 'stipple-grain' — 1:1 parity with Rust `procedural_tips.rs`: band-limited mineral stipple
  const rand = createPrng(0x7a77007);
  const poresA = makeCellularDomeField(256, 72, rand);
  const poresB = makeCellularDomeField(256, 112, rand);
  const gMed = makePeriodicGrid(128, rand);
  const gFine = makePeriodicGrid(256, rand);
  const gMicro = makePeriodicGrid(512, rand);
  for (let y = 0; y < size; y++) {
    const row = y * size;
    const ny = y * invSize;
    for (let x = 0; x < size; x++) {
      const nx = x * invSize;
      const pa = sampleFieldBilinear(poresA, 256, nx, ny);
      const pb = sampleFieldBilinear(poresB, 256, nx, ny);
      const m = samplePeriodic(gMed, 128, nx * 128, ny * 128);
      const f = samplePeriodic(gFine, 256, nx * 256, ny * 256);
      const u = samplePeriodic(gMicro, 512, nx * 512, ny * 512);
      const raw = pa * 0.34 + pb * 0.28 + m * 0.14 + f * 0.14 + u * 0.1;
      const h = clamp01((raw - 0.16) / 0.68);
      out[row + x] = Math.round(Math.pow(h, 1.04) * 255);
    }
  }
  return out;
}

/**
 * Returns the lazily-generated 1024x1024 seamless high-DPI surface elevation table [0..255]
 * for a built-in texture ID, backed by a small bounded LRU cache.
 */
export function getSurfaceTextureHeightField(id: SurfaceTextureId): Uint8Array {
  const hit = getLruEntry(surfaceHeightCache, id);
  if (hit) return hit;
  const field = buildSurfaceHeightField(id);
  setLruEntry(surfaceHeightCache, id, field, MAX_SURFACE_HEIGHT_CACHE);
  return field;
}

// Store compact 64-bit hash + length fingerprints instead of full base64 PNG strings
// so built-in surface recognition stays intact even after LRU eviction of generatedCache.
const builtinSurfaceUrlFingerprints = new Set<string>();

function fingerprintSurfaceUrl(url: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < url.length; i++) {
    const ch = url.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((ch + i) & 0xffff), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}_${h2.toString(16)}_${url.length}`;
}

/**
 * Returns true if `url` is one of the procedural PNG data URLs generated by
 * `getSurfaceTextureDataUrl()` for a built-in `SurfaceTextureId`.
 */
export function isBuiltinSurfaceTextureUrl(url?: string | null): boolean {
  return Boolean(url && builtinSurfaceUrlFingerprints.has(fingerprintSurfaceUrl(url)));
}

/**
 * Generates and caches a crisp 512x512 seamless PNG data URL (2x box-filtered from 1024x1024)
 * for UI swatches and legacy paper-texture GPU binding.
 */
export function getSurfaceTextureDataUrl(id: SurfaceTextureId): string {
  const outSize = 512;
  const url = buildCachedPng(`surface512:${id}`, outSize, (data, size) => {
    const field = getSurfaceTextureHeightField(id);
    const srcSize = SURFACE_TEXTURE_SIZE;
    const step = Math.max(1, srcSize / size);
    for (let y = 0; y < size; y++) {
      const sy = y * step;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const sx = x * step;
        const v =
          step === 2
            ? Math.round(
                (field[sy * srcSize + sx] +
                  field[sy * srcSize + sx + 1] +
                  field[(sy + 1) * srcSize + sx] +
                  field[(sy + 1) * srcSize + sx + 1]) *
                  0.25
              )
            : field[sy * srcSize + sx];
        const idx = row + x * 4;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
    }
  });
  if (url) builtinSurfaceUrlFingerprints.add(fingerprintSurfaceUrl(url));
  return url;
}

/**
 * Generates and caches a crisp 96x96 tactile lit-paper swatch preview for Canvas Texture UI cards.
 * Uses the same valley-AO + studio top-left raking-light relief shading as the DX12 canvas overlay.
 */
export function getSurfaceTextureSwatchDataUrl(id: SurfaceTextureId): string {
  return buildCachedPng(`surface-swatch-96:${id}`, 96, (data, size) => {
    const field = getSurfaceTextureHeightField(id);
    const srcSize = SURFACE_TEXTURE_SIZE;
    const mask = srcSize - 1;
    // Sample a 288-texel patch (roughly 144 doc px) so threads/paper domes are clearly legible in a small card
    const patchTexels = 288;
    const scale = patchTexels / size;
    const strength = 0.72;

    for (let y = 0; y < size; y++) {
      const sy = Math.floor(y * scale) & mask;
      const syD = (sy + 2) & mask;
      const rowOff = y * size * 4;
      for (let x = 0; x < size; x++) {
        const sx = Math.floor(x * scale) & mask;
        const sxR = (sx + 2) & mask;

        const h = field[sy * srcSize + sx] / 255;
        const hR = field[sy * srcSize + sxR] / 255;
        const hD = field[syD * srcSize + sx] / 255;
        const slope = -((hR - h) + (hD - h)) * 0.70710678;
        const bump = Math.max(-1, Math.min(1, slope * 3.0));

        const valley = 1 - h;
        const ao = Math.max(0.55, Math.min(1, 1 - strength * (0.24 * valley + 0.18 * Math.max(0, -bump))));
        const lit = Math.max(0, bump) * (0.35 + 0.65 * h);

        // Warm gallery-white paper base so texture relief pops clearly in dark & light themes
        const baseR = 0.965 * ao + (1 - 0.965 * ao) * (strength * 0.1 * lit);
        const baseG = 0.957 * ao + (1 - 0.957 * ao) * (strength * 0.1 * lit);
        const baseB = 0.941 * ao + (1 - 0.941 * ao) * (strength * 0.1 * lit);

        const idx = rowOff + x * 4;
        data[idx] = Math.round(Math.max(0, Math.min(1, baseR)) * 255);
        data[idx + 1] = Math.round(Math.max(0, Math.min(1, baseG)) * 255);
        data[idx + 2] = Math.round(Math.max(0, Math.min(1, baseB)) * 255);
        data[idx + 3] = 255;
      }
    }
  });
}

// -------------------------------------------------------------
// NATURAL PAINT PHYSICAL BRUSH TIP GENERATORS (128x128)
// -------------------------------------------------------------

export function generateNaturalTipByProfile(profile: BristleProfilePreset): string {
  const key = `natural-tip:${profile}`;
  return buildCachedPng(key, TIP_SIZE, (data, size) => {
    const rand = createPrng(
      profile === 'flat'
        ? 0x9011
        : profile === 'filbert'
        ? 0x9022
        : profile === 'fan'
        ? 0x9033
        : profile === 'rake'
        ? 0x9044
        : profile === 'knife'
        ? 0x9055
        : 0x9066
    );
    const half = size * 0.5;
    const rx = half - 6;
    const ry = profile === 'knife' ? half * 0.24 : profile === 'flat' || profile === 'rake' ? half * 0.42 : profile === 'filbert' ? half * 0.55 : half - 8;

    const strandCount =
      profile === 'rake' ? 18 : profile === 'fan' ? 28 : profile === 'knife' ? 1 : 38;

    if (profile === 'knife') {
      // Sharp palette knife blade: crisp chisel edge with subtle paint buildup along outer ridge
      for (let y = 0; y < size; y++) {
        const ny = (y - half + 0.5) / ry;
        const row = y * size * 4;
        for (let x = 0; x < size; x++) {
          const nx = (x - half + 0.5) / rx;
          if (Math.abs(nx) > 1.02 || Math.abs(ny) > 1.05) continue;
          const bladeMask =
            (1.0 - smoothstep(0.86, 1.0, Math.abs(nx))) *
            (1.0 - smoothstep(0.65, 1.0, Math.abs(ny)));
          const micro = 0.88 + rand() * 0.12;
          writeAlphaPixel(data, row + x * 4, bladeMask * micro);
        }
      }
      return;
    }

    // Build bristle tuft clusters across the brush cross-section
    const tufts: Array<{ cx: number; cy: number; r: number; strength: number }> = [];
    for (let i = 0; i < strandCount; i++) {
      const u = strandCount > 1 ? (i / (strandCount - 1)) * 2 - 1 : 0;
      const arch = profile === 'filbert' ? Math.sqrt(Math.max(0.15, 1.0 - u * u * 0.85)) : profile === 'fan' ? 1.0 - Math.abs(u) * 0.35 : 1.0;
      const cx = half + u * rx * (profile === 'rake' ? 0.94 : 0.86) + (rand() - 0.5) * (profile === 'rake' ? 1.2 : 3.5);
      const cy = half + (rand() - 0.5) * ry * (profile === 'rake' ? 0.55 : 0.95) * arch;
      const r =
        profile === 'rake'
          ? 2.2 + rand() * 1.4
          : profile === 'fan'
          ? 2.6 + rand() * 2.2
          : (4.2 + rand() * 3.8) * (0.65 + 0.35 * arch);
      tufts.push({ cx, cy, r, strength: 0.72 + rand() * 0.28 });
    }

    for (let y = 0; y < size; y++) {
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        let accum = 0;
        for (let i = 0; i < tufts.length; i++) {
          const t = tufts[i];
          const dx = x - t.cx;
          const dy = (y - t.cy) * (profile === 'flat' || profile === 'rake' ? 1.4 : 1.0);
          const d = Math.hypot(dx, dy) / t.r;
          if (d < 1.0) {
            const v = (1.0 - smoothstep(0.35, 1.0, d)) * t.strength;
            if (v > accum) accum = v;
          }
        }
        if (accum > 0.02) {
          writeAlphaPixel(data, row + x * 4, accum);
        }
      }
    }
  });
}

// -------------------------------------------------------------
// PRO & BLENDER COLLECTION PROCEDURAL TIP GENERATORS (256x256)
// Every tip guarantees a distinct non-circular silhouette at
// alpha >= 0.15 * maxAlpha and anchor clusters >= 10px at 256^2
// so BOTH DX12 SDF and DOM SVG cursors never fall back to ovals.
// -------------------------------------------------------------

/**
 * Chisel Marker (256x256):
 * Slanted beveled felt chisel parallelogram (22° end bevel, superellipse p=8)
 * with subtle felt-fiber micro-tooth along the perimeter.
 */
export function generateChiselMarkerTip(): string {
  return buildCachedPng('tip:chisel-marker-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x20a1c);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rx = size * 0.44;
    const ry = size * 0.19;
    const tanBevel = Math.tan((22 * Math.PI) / 180);

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        // Slanted parallelogram shear along X for authentic beveled felt chisel ends
        const sx = dx - dy * tanBevel;
        const tooth = (samplePeriodic(nMed, 32, x * 0.22, y * 0.22) - 0.5) * 0.022;
        const nx = Math.abs(sx) / (rx * (1.0 + tooth));
        const ny = Math.abs(dy) / (ry * (1.0 + tooth * 0.8));
        const d = Math.pow(Math.pow(nx, 8) + Math.pow(ny, 8), 1 / 8);
        if (d >= 1.03) continue;

        const env = 1.0 - smoothstep(0.91, 1.01, d);
        const feltMicro = 0.91 + 0.09 * samplePeriodic(nFine, 64, x * 0.45, y * 0.35);
        const alpha = env * feltMicro;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Rough Ink Nib (256x256):
 * Expressive hand-cut fountain/reed nib — asymmetric organic polygon core
 * with 6 fused angular ink-bleed notches and zero detached tiny dust.
 */
export function generateRoughInkNibTip(): string {
  return buildCachedPng('tip:ink-rough-nib-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x21b3e);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rx = size * 0.41;
    const ry = size * 0.35;

    // 6 angular ink-bleed bites/notches around the nib perimeter
    const notches = [
      { ang: -2.45, width: 0.28, depth: 0.22 },
      { ang: -1.15, width: 0.24, depth: 0.19 },
      { ang: -0.28, width: 0.20, depth: -0.11 }, // slight protruding nib burr
      { ang: 0.62, width: 0.26, depth: 0.23 },
      { ang: 1.72, width: 0.22, depth: 0.18 },
      { ang: 2.68, width: 0.25, depth: 0.20 },
    ];

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const ny = dy / ry;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        // Subtle directional nib taper toward +X
        const taper = 1.0 - 0.12 * clamp01(dx / rx);
        const nx = dx / rx;
        const dist = Math.hypot(nx, ny / taper);
        if (dist > 1.28) continue;

        const angle = Math.atan2(ny, nx);
        // Faceted polygon + organic rough ink perimeter
        const poly =
          Math.cos(angle * 3 - 0.5) * 0.065 +
          Math.sin(angle * 5 + 0.8) * 0.055 +
          Math.cos(angle * 7 - 1.2) * 0.035;
        let notchDelta = 0;
        for (let i = 0; i < notches.length; i++) {
          const n = notches[i];
          let da = angle - n.ang;
          while (da > Math.PI) da -= Math.PI * 2;
          while (da < -Math.PI) da += Math.PI * 2;
          const g = Math.exp(-(da * da) / (2 * n.width * n.width));
          notchDelta -= g * n.depth;
        }

        const warp =
          (samplePeriodic(nCoarse, 16, x * 0.075, y * 0.075) - 0.5) * 0.14 +
          (samplePeriodic(nMed, 32, x * 0.19, y * 0.19) - 0.5) * 0.08;
        const radius = 0.94 + poly + notchDelta + warp;
        const env = 1.0 - smoothstep(radius - 0.085, radius + 0.025, dist);
        if (env <= 0.004) continue;

        const paperPore = 0.86 + 0.14 * samplePeriodic(nFine, 64, x * 0.34, y * 0.34);
        writeAlphaPixel(data, row + x * 4, env * paperPore);
      }
    }
  });
}

/**
 * Clean Liner Drop (256x256):
 * Precision kolinsky-sable teardrop pointing +X (rounded heel on -X,
 * smooth concave-tapered needle point toward +X) for crisp manga/anime lineart & detail.
 */
export function generateCleanLinerDropTip(): string {
  return buildCachedPng('tip:clean-liner-drop-256', HI_TIP_SIZE, (data, size) => {
    const half = size * 0.5;
    const scaleX = size * 0.45;
    const scaleY = size * 0.33;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const uy = Math.abs(dy) / scaleY;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        // Shift slightly left so center of mass feels balanced around cursor center
        const ux = (dx + size * 0.04) / scaleX;
        if (ux < -0.84 || ux > 1.04) continue;

        let halfW: number;
        if (ux <= 0) {
          // Rounded kolinsky heel (-0.82 .. 0)
          const t = ux / 0.82;
          halfW = Math.sqrt(Math.max(0, 1.0 - t * t));
        } else {
          // Graceful concave-tapered needle point (0 .. +1.0)
          const t = clamp01(ux / 1.0);
          halfW = Math.pow(1.0 - t, 1.48) * (1.0 + 0.28 * t);
        }

        // Preserve a crisp ~2.5px tip radius right near the needle apex so SDF renders cleanly
        const tipCap = ux > 0.94 ? 1.0 - smoothstep(0.94, 1.01, ux) : 1.0;
        const effectiveW = Math.max(0.025, halfW);
        const normY = uy / effectiveW;
        if (normY >= 1.15) continue;

        // Constant ~2.5px anti-aliased edge regardless of local taper width
        const aaBand = Math.max(0.055, 2.2 / Math.max(3.0, effectiveW * scaleY));
        const edgeY = 1.0 - smoothstep(1.0 - aaBand, 1.0 + aaBand * 0.25, normY);
        const heelEdge = ux < -0.76 ? smoothstep(-0.83, -0.75, ux) : 1.0;
        const alpha = edgeY * tipCap * heelEdge;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/** Ink carried by each bristle clump of the fude tip, from one edge of the brush to the other. */
const FUDE_BRISTLE_INK = [
  0.1, 0.84, 0.9, 1, 0.21, 0.17, 1, 0.29, 0.53, 0.9, 0.87, 0.12, 0.78,
];

/**
 * Fude Bristles (256x256):
 * Rounded brush-pen footprint made of bristle clumps running along +X (the stroke direction).
 * Overlapping dabs fill it solid at full density; at low density only the wettest clumps still
 * mark, which leaves dry streaks along the stroke.
 */
export function generateFudeBristleTip(): string {
  return buildCachedPng('tip:fude-bristle-256', HI_TIP_SIZE, (data, size) => {
    const half = size * 0.5;
    const clumps = FUDE_BRISTLE_INK.length - 2;

    for (let y = 0; y < size; y++) {
      const v = (y - half + 0.5) / (size * 0.47);
      const pos = clamp01(v * 0.5 + 0.5) * clumps;
      const i = Math.floor(pos);
      const k = smoothstep(0.25, 0.75, pos - i);
      const ink = FUDE_BRISTLE_INK[i] * (1 - k) + FUDE_BRISTLE_INK[i + 1] * k;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const u = (x - half + 0.5) / (size * 0.36);
        const edge = 1 - smoothstep(0.95, 1.01, Math.hypot(u, v));
        writeAlphaPixel(data, row + x * 4, edge * ink);
      }
    }
  });
}

/**
 * Academic Charcoal Stick (256x256):
 * Wide snapped charcoal bar with jagged broken ends, diagonal carbon fissures,
 * chipped rims, and 5 chunky (10-14px) satellite carbon crumbs that survive SDF island filtering.
 */
export function generateAcademicCharcoalStickTip(): string {
  return buildCachedPng('tip:academic-charcoal-stick-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x22c49);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const domes = makeCellularDomeField(128, 36, rand);
    const half = size * 0.5;
    const rx = size * 0.455;
    const ry = size * 0.215;

    // 5 chunky satellite carbon crumbs (10-14px diameter -> >=5 texels at 128^2)
    const crumbs = [
      { cx: half - rx * 0.56, cy: half - ry * 1.48, rx: 6.4, ry: 4.8, rot: -0.35, str: 0.88 },
      { cx: half + rx * 0.18, cy: half - ry * 1.56, rx: 5.8, ry: 4.6, rot: 0.28, str: 0.84 },
      { cx: half + rx * 0.68, cy: half - ry * 1.38, rx: 5.5, ry: 5.0, rot: -0.52, str: 0.82 },
      { cx: half - rx * 0.32, cy: half + ry * 1.50, rx: 6.8, ry: 4.9, rot: 0.42, str: 0.86 },
      { cx: half + rx * 0.48, cy: half + ry * 1.44, rx: 5.6, ry: 4.5, rot: -0.22, str: 0.80 },
    ];

    const invSize = 1 / size;
    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        // Jagged snapped-bar ends (stronger X break modulation on -X and +X)
        const endJag =
          (samplePeriodic(nCoarse, 16, x * 0.05, y * 0.14) - 0.5) * 0.18 +
          (samplePeriodic(nMed, 32, x * 0.11, y * 0.26) - 0.5) * 0.09;
        const rimChip =
          (samplePeriodic(nCoarse, 16, x * 0.12, y * 0.06) - 0.5) * 0.20 +
          (samplePeriodic(nMed, 32, x * 0.24, y * 0.16) - 0.5) * 0.11;

        const nx = Math.abs(dx) / (rx * (1.0 + endJag));
        const ny = Math.abs(dy) / (ry * (1.0 + rimChip));
        const d = Math.pow(Math.pow(nx, 6.0) + Math.pow(ny, 6.0), 1 / 6.0);

        let alpha = 0;
        if (d < 1.06) {
          const env = 1.0 - smoothstep(0.84, 1.03, d);
          const dome = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
          // Diagonal carbon fracture fissures running across the snapped bar
          const diagU = (x * 0.65 + y * 0.76) * 0.09;
          const diagV = (-x * 0.76 + y * 0.65) * 0.035;
          const fissureRaw = samplePeriodic(nMed, 32, diagU, diagV);
          const fissure = smoothstep(0.18, 0.34, fissureRaw);
          const carbonGrain = samplePeriodic(nFine, 64, x * 0.36, y * 0.36);

          const mineral = dome * 0.44 + carbonGrain * 0.34 + fissure * 0.22;
          const edgeDry = smoothstep(0.55, 1.0, d) * 0.28;
          const body = smoothstep(0.08 + edgeDry, 0.36 + edgeDry, mineral);
          const coreSupport = (1.0 - smoothstep(0.72, 0.96, d)) * 0.68;
          alpha = env * Math.max(coreSupport * (0.65 + 0.35 * fissure), body * (0.76 + 0.24 * dome));
        }

        // Evaluate chunky satellite carbon crumbs
        for (let i = 0; i < crumbs.length; i++) {
          const c = crumbs[i];
          const cdx = x - c.cx;
          const cdy = y - c.cy;
          if (Math.abs(cdx) > 10 || Math.abs(cdy) > 10) continue;
          const cs = Math.cos(c.rot);
          const sn = Math.sin(c.rot);
          const lx = (cdx * cs + cdy * sn) / c.rx;
          const ly = (-cdx * sn + cdy * cs) / c.ry;
          const cd = Math.hypot(lx, ly);
          if (cd < 1.15) {
            const cNoise = (samplePeriodic(nMed, 32, x * 0.3, y * 0.3) - 0.5) * 0.28;
            const ca = (1.0 - smoothstep(0.68 + cNoise, 1.02 + cNoise, cd)) * c.str;
            if (ca > alpha) alpha = ca;
          }
        }

        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Dry Chalk Wedge (256x256):
 * Worn diagonal beveled conte/chalk block (35° angled top bevel,
 * cellular mineral pores & serrated chalk rim) for opaque toned-paper highlights.
 */
export function generateDryChalkWedgeTip(): string {
  return buildCachedPng('tip:dry-chalk-wedge-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x23d5a);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const domes = makeCellularDomeField(128, 40, rand);
    const half = size * 0.5;
    const rx = size * 0.44;
    const ry = size * 0.30;
    const cos35 = Math.cos((35 * Math.PI) / 180);
    const sin35 = Math.sin((35 * Math.PI) / 180);
    const invSize = 1 / size;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const serrate =
          (samplePeriodic(nCoarse, 16, x * 0.08, y * 0.08) - 0.5) * 0.13 +
          (samplePeriodic(nMed, 32, x * 0.22, y * 0.22) - 0.5) * 0.08;

        const nx = Math.abs(dx) / (rx * (1.0 + serrate));
        const ny = Math.abs(dy) / (ry * (1.0 + serrate * 0.9));
        const rectD = Math.pow(Math.pow(nx, 5.5) + Math.pow(ny, 5.5), 1 / 5.5);

        // 35° angled worn bevel slicing the upper-right (+X, -Y) corner into a distinct wedge
        const bevelProj = (dx * sin35 - dy * cos35) / (size * 0.24 * (1.0 + serrate * 0.6));
        const d = Math.max(rectD, bevelProj);
        if (d >= 1.05) continue;

        const env = 1.0 - smoothstep(0.84, 1.02, d);
        const dome = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const chalkDust = samplePeriodic(nFine, 64, x * 0.34, y * 0.34);
        const drag = samplePeriodic(nMed, 32, x * 0.06, y * 0.24);
        const mineral = dome * 0.45 + drag * 0.25 + chalkDust * 0.30;

        const rimWear = smoothstep(0.58, 1.0, d) * 0.26;
        const chalkMask = smoothstep(0.06 + rimWear, 0.32 + rimWear, mineral);
        const core = (1.0 - smoothstep(0.68, 0.95, d)) * 0.86;
        const alpha = env * Math.max(core, chalkMask * (0.85 + 0.15 * dome));
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Silky Graphite Tip (256x256):
 * Conical graphite pencil lead worn flat on one diagonal facet — asymmetric
 * faceted hexagonal-drop silhouette with diagonal graphite striations and toothy rim.
 */
export function generateSilkyGraphiteTip(): string {
  return buildCachedPng('tip:silky-graphite-tip-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x24e6b);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rx = size * 0.43;
    const ry = size * 0.30;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const tooth =
          (samplePeriodic(nCoarse, 16, x * 0.09, y * 0.09) - 0.5) * 0.10 +
          (samplePeriodic(nMed, 32, x * 0.24, y * 0.24) - 0.5) * 0.06;

        const ux = dx / (rx * (1.0 + tooth));
        const uy = dy / (ry * (1.0 + tooth));
        if (ux < -1.06 || ux > 1.06 || Math.abs(uy) > 1.15) continue;

        // Asymmetric pencil-lead half-widths: upper side worn to a straight diagonal facet,
        // lower side fuller rounded graphite belly tapering into a faceted tip at +X
        let topLimit: number;
        let botLimit: number;
        if (ux < -0.20) {
          const backT = clamp01((-ux - 0.20) / 0.78);
          const heel = Math.sqrt(Math.max(0, 1.0 - backT * backT * 0.96));
          topLimit = 0.88 * heel;
          botLimit = 0.94 * heel;
        } else {
          const fwdT = clamp01((ux + 0.20) / 1.16);
          // Flat worn graphite facet on upper edge (-Y)
          topLimit = Math.max(0.05, 0.88 * (1.0 - fwdT * 0.93));
          // Slightly fuller convex lower shoulder (+Y) meeting tip point
          botLimit = Math.max(0.05, 0.94 * Math.pow(1.0 - fwdT * 0.92, 0.72));
        }

        const normY = uy < 0 ? -uy / topLimit : uy / botLimit;
        const endCap = ux > 0.82 ? (ux - 0.82) / 0.16 : ux < -0.84 ? (-ux - 0.84) / 0.15 : 0;
        const d = Math.max(normY, endCap);
        if (d >= 1.06) continue;

        const env = 1.0 - smoothstep(0.76, 1.02, d);
        // Diagonal graphite lead striations
        const stria = samplePeriodic(nMed, 32, (x * 0.82 - y * 0.57) * 0.08, (x * 0.57 + y * 0.82) * 0.26);
        const micro = samplePeriodic(nFine, 64, x * 0.38, y * 0.38);
        const toothMix = 0.72 + 0.18 * stria + 0.10 * micro;
        const rimBreak = 1.0 - smoothstep(0.65, 1.0, d) * (0.28 * (1.0 - micro));
        const alpha = env * toothMix * rimBreak;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Clay Strip Planar (256x256):
 * Sculptural chamfered rectangular clay strip (superellipse p=6.5)
 * with stepped parallel clay-rib grooves and crisp planar bevel corners.
 */
export function generateClayStripPlanarTip(): string {
  return buildCachedPng('tip:clay-strip-planar-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x25f7c);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rx = size * 0.46;
    const ry = size * 0.27;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const microWarp = (samplePeriodic(nMed, 32, x * 0.12, y * 0.18) - 0.5) * 0.032;
        const nx = Math.abs(dx) / (rx * (1.0 + microWarp));
        const ny = Math.abs(dy) / (ry * (1.0 + microWarp));

        // Planar rectangle with organic sculptural corner chamfers
        const rectD = Math.pow(Math.pow(nx, 6.5) + Math.pow(ny, 6.5), 1 / 6.5);
        const chamferD = (nx * 0.72 + ny * 0.72) / 1.18;
        const d = Math.max(rectD, chamferD);
        if (d >= 1.04) continue;

        const env = 1.0 - smoothstep(0.88, 1.01, d);
        // Subtle stepped clay-rib grooves across the flat width
        const ribWave = 0.5 + 0.5 * Math.cos((dy / ry) * Math.PI * 7.0);
        const clayTooth = samplePeriodic(nFine, 64, x * 0.24, y * 0.42);
        const surface = 0.84 + 0.10 * ribWave + 0.06 * clayTooth;
        const alpha = env * surface;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Half-Hard Lost & Found Wedge (256x256):
 * Signature splash-art asymmetric crescent wedge:
 * - -Y side: razor-crisp arced blade (1.0 -> 0 over ~3px)
 * - +Y side: feathers smoothly over 65% height into scalloped soft-bristle waves
 *   holding >= 0.20 alpha before tapering to 0, so the cursor clearly displays
 *   the crisp D-edge vs scalloped soft tail live!
 */
export function generateHalfHardWedgeTip(): string {
  return buildCachedPng('tip:half-hard-wedge-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x2608d);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rx = size * 0.45;
    const ry = size * 0.40;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const ux = dx / rx;
        if (Math.abs(ux) >= 1.02) continue;

        const arch = Math.sqrt(Math.max(0, 1.0 - ux * ux));
        // Razor-crisp arced blade on -Y side
        const yTop = -ry * (0.64 * arch + 0.12 * (1.0 - ux * ux));

        // Scalloped soft-bristle waves on +Y side (5 clear organic tufts)
        const scallop =
          0.16 * Math.sin(ux * Math.PI * 5.0 + 0.35) +
          0.08 * Math.cos(ux * Math.PI * 3.0 - 0.4);
        const yBot = ry * (0.72 * arch * (0.86 + scallop) + 0.08 * arch);

        const span = Math.max(4.0, yBot - yTop);
        if (dy < yTop - 3.5 || dy > yBot + 4.0) continue;

        // Crisp 3px blade edge on -Y
        const hardTop = smoothstep(-0.5, 3.0, dy - yTop);
        // Taper clean corners at left/right tips
        const xCap = 1.0 - smoothstep(0.90, 1.0, Math.abs(ux));

        // Normalized position from crisp spine (t=0) to scalloped soft bottom (t=1)
        const t = clamp01((dy - yTop) / span);
        // Smooth painterly falloff down to 0.23 at the scalloped edge, then clean feather 0.23 -> 0
        const softRamp = Math.pow(1.0 - t, 1.35) * 0.77 + 0.23;
        const botFeather = 1.0 - smoothstep(0.86, 1.03, (dy - yTop) / span);

        const bristleStreak = 0.88 + 0.12 * samplePeriodic(nFine, 64, x * 0.42, y * 0.15);
        const softGrain = 0.92 + 0.08 * samplePeriodic(nMed, 32, x * 0.16, y * 0.16);
        const alpha = hardTop * xCap * softRamp * botFeather * bristleStreak * softGrain;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Craggy Rock & Cliff Sub-Tip (256x256, 3 variants 0..2):
 * Fractured angular slate/cliff shard polygons with Voronoi ridge planes,
 * stepped ledges, and bold >=12px edge facets for instant environment blocking.
 */
export function generateCraggyRockSubTip(variant: number): string {
  const v = ((Math.floor(variant) % 3) + 3) % 3;
  return buildCachedPng(`tip:craggy-rock-256-v${v}`, HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x2719e + v * 0x1357);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const domes = makeCellularDomeField(128, 14 + v * 3, rand);
    const half = size * 0.5;
    const invSize = 1 / size;

    // 3 distinct fractured angular cliff silhouettes (polar polygon vertices: angle, radius)
    const vertexSets: Array<Array<[number, number]>> = [
      [
        [-Math.PI, 0.72],
        [-2.55, 0.92],
        [-1.95, 0.56],
        [-1.32, 0.84],
        [-0.68, 0.62],
        [-0.12, 0.95],
        [0.48, 0.70],
        [1.15, 0.88],
        [1.82, 0.52],
        [2.45, 0.82],
      ],
      [
        [-Math.PI, 0.84],
        [-2.42, 0.54],
        [-1.78, 0.90],
        [-1.08, 0.68],
        [-0.45, 0.94],
        [0.18, 0.58],
        [0.86, 0.91],
        [1.58, 0.64],
        [2.28, 0.86],
      ],
      [
        [-Math.PI, 0.64],
        [-2.62, 0.88],
        [-2.02, 0.74],
        [-1.44, 0.94],
        [-0.78, 0.50],
        [-0.08, 0.88],
        [0.58, 0.78],
        [1.26, 0.54],
        [1.96, 0.92],
        [2.58, 0.68],
      ],
    ];
    const verts = vertexSets[v];
    const maxR = size * 0.45;
    const aspectY = v === 0 ? 0.78 : v === 1 ? 0.86 : 0.74;

    const polyRadiusAt = (ang: number): number => {
      const n = verts.length;
      for (let i = 0; i < n; i++) {
        const a0 = verts[i][0];
        const r0 = verts[i][1];
        const a1 = i + 1 < n ? verts[i + 1][0] : verts[0][0] + Math.PI * 2;
        const r1 = i + 1 < n ? verts[i + 1][1] : verts[0][1];
        let a = ang;
        if (a < a0) a += Math.PI * 2;
        if (a >= a0 && a <= a1) {
          // Straight polygonal edge interpolation between vertices
          const t = (a - a0) / Math.max(1e-5, a1 - a0);
          return r0 + (r1 - r0) * t;
        }
      }
      return verts[0][1];
    };

    for (let y = 0; y < size; y++) {
      const dy = (y - half + 0.5) / aspectY;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const dist = Math.hypot(dx, dy) / maxR;
        if (dist > 1.05) continue;

        const ang = Math.atan2(dy, dx);
        const facetNoise = (samplePeriodic(nCoarse, 16, x * 0.08, y * 0.08) - 0.5) * 0.08;
        const limit = polyRadiusAt(ang) + facetNoise;
        if (dist > limit + 0.04) continue;

        const env = 1.0 - smoothstep(limit - 0.045, limit + 0.015, dist);
        // Stepped angular stone strata & fractured Voronoi planes
        const voronoi = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const strata = samplePeriodic(nMed, 32, (x * 0.78 + y * 0.62) * 0.05, (-x * 0.62 + y * 0.78) * 0.16);
        const ledgeStep = Math.floor(voronoi * 4.0) / 4.0;
        const rockBody = 0.66 + 0.22 * ledgeStep + 0.12 * strata;
        // Occasional sharp crevice bite near outer rim
        const crack = smoothstep(0.12, 0.28, voronoi + (1.0 - dist / Math.max(0.1, limit)) * 0.45);
        const alpha = env * rockBody * (0.55 + 0.45 * crack);
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Solar Mist & Eclipse Cloud Sub-Tip (256x256, 3 variants 0..2):
 * Multi-lobed billowing cumulus/smoke puffs (6-7 asymmetric overlapping fBm lobes)
 * with silky volumetric core and distinctly lobed perimeter holding >= 0.18 alpha
 * before feathering smoothly to 0 so the cursor shows a crisp cloud/mist silhouette.
 */
export function generateSolarMistCloudSubTip(variant: number): string {
  const v = ((Math.floor(variant) % 3) + 3) % 3;
  return buildCachedPng(`tip:solar-mist-cloud-256-v${v}`, HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x282af + v * 0x2468);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const half = size * 0.5;

    // 6-7 asymmetric billowing cloud lobes per variant (strongly non-circular cumulus cluster)
    const lobeConfigs: Array<Array<{ cx: number; cy: number; rx: number; ry: number; w: number }>> = [
      [
        { cx: -0.42, cy: 0.14, rx: 0.36, ry: 0.26, w: 0.82 },
        { cx: -0.14, cy: -0.22, rx: 0.34, ry: 0.30, w: 0.95 },
        { cx: 0.24, cy: -0.10, rx: 0.38, ry: 0.28, w: 0.90 },
        { cx: 0.52, cy: 0.16, rx: 0.30, ry: 0.22, w: 0.78 },
        { cx: 0.04, cy: 0.22, rx: 0.42, ry: 0.24, w: 0.88 },
        { cx: -0.56, cy: -0.06, rx: 0.24, ry: 0.20, w: 0.72 },
      ],
      [
        { cx: -0.48, cy: -0.16, rx: 0.32, ry: 0.24, w: 0.80 },
        { cx: -0.06, cy: -0.28, rx: 0.36, ry: 0.28, w: 0.94 },
        { cx: 0.36, cy: -0.18, rx: 0.30, ry: 0.26, w: 0.84 },
        { cx: 0.46, cy: 0.20, rx: 0.34, ry: 0.22, w: 0.82 },
        { cx: -0.20, cy: 0.20, rx: 0.38, ry: 0.25, w: 0.90 },
        { cx: 0.12, cy: 0.04, rx: 0.32, ry: 0.28, w: 0.96 },
      ],
      [
        { cx: -0.46, cy: 0.20, rx: 0.34, ry: 0.24, w: 0.84 },
        { cx: -0.24, cy: -0.18, rx: 0.30, ry: 0.28, w: 0.88 },
        { cx: 0.14, cy: -0.24, rx: 0.38, ry: 0.26, w: 0.92 },
        { cx: 0.50, cy: -0.02, rx: 0.30, ry: 0.24, w: 0.80 },
        { cx: 0.26, cy: 0.24, rx: 0.34, ry: 0.22, w: 0.82 },
        { cx: -0.02, cy: 0.10, rx: 0.34, ry: 0.26, w: 0.94 },
      ],
    ];
    const lobes = lobeConfigs[v];
    const radScale = size * 0.46;

    for (let y = 0; y < size; y++) {
      const ny = (y - half + 0.5) / radScale;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const nx = (x - half + 0.5) / radScale;
        // Domain-warped fBm billows
        const w1 = samplePeriodic(nCoarse, 16, x * 0.045, y * 0.045) - 0.5;
        const w2 = samplePeriodic(nMed, 32, x * 0.10, y * 0.10) - 0.5;
        const wx = nx + w1 * 0.14 + w2 * 0.05;
        const wy = ny + w2 * 0.12 - w1 * 0.06;

        let minD = 99;
        let peakVal = 0;
        for (let i = 0; i < lobes.length; i++) {
          const lb = lobes[i];
          const d = Math.hypot((wx - lb.cx) / lb.rx, (wy - lb.cy) / lb.ry);
          if (d < minD) minD = d;
          if (d < 1.06) {
            // Silky volumetric puff: soft core + sculpted perimeter holding >=0.22 before outer feather
            const coreGlow = Math.exp(-d * d * 2.1) * 0.72;
            const puffSkirt = (1.0 - smoothstep(0.76, 1.03, d)) * 0.28;
            const vLobe = (coreGlow + puffSkirt) * lb.w;
            if (vLobe > peakVal) peakVal = vLobe;
          }
        }
        if (peakVal <= 0.004 || minD >= 1.06) continue;

        const wispNoise = 0.84 + 0.16 * (0.65 * (w1 + 0.5) + 0.35 * (w2 + 0.5));
        const alpha = clamp01(peakVal * wispNoise);
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Ember & Dust Spatter Sub-Tip (256x256, 3 variants 0..2):
 * Organic paint-flick constellations: 6 chunky anchor drops (13-24px diameter,
 * guaranteed >= 6 texels at 128^2) + directional flick tails + fine satellite droplets.
 */
export function generateEmberSpatterSubTip(variant: number): string {
  const v = ((Math.floor(variant) % 3) + 3) % 3;
  return buildCachedPng(`tip:ember-spatter-256-v${v}`, HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x293b0 + v * 0x3579);
    const nMed = makePeriodicGrid(32, rand);
    const half = size * 0.5;

    interface SpatterDrop {
      cx: number;
      cy: number;
      rx: number;
      ry: number;
      rot: number;
      alpha: number;
    }
    const drops: SpatterDrop[] = [];

    // 6 chunky anchor drops per variant (radius 6.8..11.8px -> 13.6..23.6px diameter!)
    const anchorSets: Array<Array<[number, number, number, number, number]>> = [
      [
        [-0.36, -0.28, 10.8, 8.6, 0.32],
        [0.12, -0.34, 8.2, 6.8, -0.45],
        [0.44, -0.06, 11.4, 8.2, 0.18],
        [-0.08, 0.08, 9.6, 8.4, -0.25],
        [-0.44, 0.30, 8.0, 6.8, 0.62],
        [0.26, 0.36, 9.2, 7.2, -0.38],
      ],
      [
        [-0.42, -0.12, 10.2, 7.8, -0.28],
        [-0.04, -0.38, 11.2, 8.4, 0.42],
        [0.38, -0.24, 8.4, 7.0, 0.15],
        [0.14, 0.12, 10.0, 8.2, -0.52],
        [-0.24, 0.38, 8.8, 7.2, 0.24],
        [0.46, 0.28, 7.8, 6.8, -0.18],
      ],
      [
        [-0.28, -0.36, 9.8, 7.6, 0.50],
        [0.24, -0.28, 11.0, 8.6, -0.22],
        [-0.46, 0.06, 8.6, 7.0, 0.12],
        [0.02, -0.02, 9.4, 7.8, -0.44],
        [0.42, 0.14, 8.2, 6.8, 0.36],
        [-0.12, 0.38, 10.4, 8.0, -0.30],
      ],
    ];
    const span = size * 0.43;
    const anchors = anchorSets[v];
    for (let i = 0; i < anchors.length; i++) {
      const [ax, ay, rx, ry, rot] = anchors[i];
      const cx = half + ax * span;
      const cy = half + ay * span;
      drops.push({ cx, cy, rx, ry, rot, alpha: 0.90 + rand() * 0.10 });
      // Add elongated directional flick tail on first 3 anchor drops
      if (i < 3) {
        const tailDir = rot + (rand() - 0.5) * 0.3;
        drops.push({
          cx: cx + Math.cos(tailDir) * (rx * 1.15),
          cy: cy + Math.sin(tailDir) * (rx * 1.15),
          rx: rx * 0.95,
          ry: ry * 0.42,
          rot: tailDir,
          alpha: 0.78 + rand() * 0.16,
        });
      }
    }

    // 16 organic satellite droplets for lively spatter density
    for (let i = 0; i < 16; i++) {
      const ang = rand() * Math.PI * 2;
      const dist = (0.14 + Math.sqrt(rand()) * 0.78) * span;
      const r = 2.6 + rand() * 3.8;
      drops.push({
        cx: half + Math.cos(ang) * dist,
        cy: half + Math.sin(ang) * dist,
        rx: r * (0.9 + rand() * 0.45),
        ry: r * (0.75 + rand() * 0.3),
        rot: rand() * Math.PI,
        alpha: 0.56 + rand() * 0.38,
      });
    }

    for (let y = 0; y < size; y++) {
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        let accum = 0;
        for (let i = 0; i < drops.length; i++) {
          const dr = drops[i];
          const dx = x - dr.cx;
          const dy = y - dr.cy;
          const bound = Math.max(dr.rx, dr.ry) * 1.25;
          if (Math.abs(dx) > bound || Math.abs(dy) > bound) continue;
          const cs = Math.cos(dr.rot);
          const sn = Math.sin(dr.rot);
          const lx = (dx * cs + dy * sn) / dr.rx;
          const ly = (-dx * sn + dy * cs) / dr.ry;
          const d = Math.hypot(lx, ly);
          if (d < 1.12) {
            const wobble = (samplePeriodic(nMed, 32, x * 0.25, y * 0.25) - 0.5) * 0.18;
            const a = (1.0 - smoothstep(0.62 + wobble, 1.02 + wobble, d)) * dr.alpha;
            if (a > accum) accum = a;
          }
        }
        if (accum > 0.004) {
          writeAlphaPixel(data, row + x * 4, accum);
        }
      }
    }
  });
}

/**
 * Velvet Airbrush (256x256):
 * Soft-feathered 5-lobe velvet/cotton puff — Gaussian smooth core for zero-ring
 * glazing + asymmetric scalloped 5-lobe perimeter holding 0.19-0.28 alpha before
 * feathering softly to 0, guaranteeing a distinctive scalloped puff cursor (NOT a circle!).
 */
export function generateVelvetAirbrushTip(): string {
  return buildCachedPng('tip:velvet-airbrush-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x2a4c1);
    const nCoarse = makePeriodicGrid(16, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const baseR = size * 0.45;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const dist = Math.hypot(dx, dy) / baseR;
        if (dist >= 1.06) continue;

        const ang = Math.atan2(dy, dx);
        // Sculpted 5-lobe asymmetric velvet cotton puff silhouette
        const lobeR =
          0.74 +
          0.165 * Math.sin(ang * 5 + 0.45) +
          0.075 * Math.cos(ang * 3 - 0.85) +
          0.055 * Math.sin(ang * 2 + 1.15);
        const softWarp = (samplePeriodic(nCoarse, 16, x * 0.05, y * 0.05) - 0.5) * 0.07;
        const effR = lobeR + softWarp;
        const nd = dist / Math.max(0.2, effR);
        if (nd >= 1.05) continue;

        // Silky Gaussian core (zero banding) + soft scalloped velvet skirt >= 0.21 before outer fade
        const core = Math.exp(-nd * nd * 2.55) * 0.76;
        const velvetSkirt = (1.0 - smoothstep(0.80, 1.03, nd)) * 0.24;
        const microGrain = 0.94 + 0.06 * samplePeriodic(nFine, 64, x * 0.35, y * 0.35);
        const alpha = clamp01((core + velvetSkirt) * microGrain);
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Feathered Wing Mop (256x256):
 * Fanned goat-hair feather plume — narrow rounded heel on -X fanning toward +X
 * into 8 distinct soft tapered quill wisps for feathery hair/wing softening.
 */
export function generateFeatheredWingMopTip(): string {
  return buildCachedPng('tip:feathered-wing-mop-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x2b5d2);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    // Pivot ferrule sits on the left (-X) so wisps fan gracefully across +X
    const pivotX = half - size * 0.38;
    const pivotY = half;
    const maxLen = size * 0.82;

    // 8 fanned quill wisps spanning -42° .. +42° with varied natural feather lengths
    const wisps = [
      { ang: -0.74, len: 0.76, halfAng: 0.062, str: 0.78 },
      { ang: -0.52, len: 0.88, halfAng: 0.066, str: 0.86 },
      { ang: -0.31, len: 0.96, halfAng: 0.068, str: 0.92 },
      { ang: -0.11, len: 1.00, halfAng: 0.072, str: 0.96 },
      { ang: 0.10, len: 0.99, halfAng: 0.070, str: 0.95 },
      { ang: 0.30, len: 0.94, halfAng: 0.068, str: 0.90 },
      { ang: 0.51, len: 0.85, halfAng: 0.064, str: 0.84 },
      { ang: 0.73, len: 0.74, halfAng: 0.060, str: 0.76 },
    ];

    for (let y = 0; y < size; y++) {
      const dy = y - pivotY + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - pivotX + 0.5;
        const r = Math.hypot(dx, dy);
        const nr = r / maxLen;
        if (nr > 1.04) continue;

        let accum = 0;
        // Soft rounded ferrule heel binding the quill bases near pivotX
        const heelD = Math.hypot((dx - 16) / 28, dy / 22);
        if (heelD < 1.05) {
          accum = Math.max(accum, (1.0 - smoothstep(0.55, 1.02, heelD)) * 0.86);
        }

        if (dx > -10) {
          const ang = Math.atan2(dy, dx);
          for (let i = 0; i < wisps.length; i++) {
            const w = wisps[i];
            const da = Math.abs(ang - w.ang);
            // Taper angular width smoothly toward the feather tip so valleys separate cleanly
            const lenT = clamp01(nr / w.len);
            const localAngW = w.halfAng * (1.15 - 0.55 * lenT);
            if (da > localAngW * 1.35 || nr > w.len * 1.03) continue;

            const radialEnv = smoothstep(0.04, 0.16, nr) * (1.0 - smoothstep(w.len * 0.58, w.len * 1.02, nr));
            const angEnv = 1.0 - smoothstep(localAngW * 0.42, localAngW * 1.25, da);
            // Keep feathered quill silhouette >= 0.24 before soft tip taper
            const plumeVal = radialEnv * angEnv * w.str;
            if (plumeVal > accum) accum = plumeVal;
          }
        }

        if (accum > 0.004) {
          const silky = 0.88 + 0.12 * samplePeriodic(nFine, 64, x * 0.24, y * 0.45);
          writeAlphaPixel(data, row + x * 4, clamp01(accum * silky));
        }
      }
    }
  });
}

/**
 * Gilded Trowel Knife (256x256):
 * Classical diamond-pointed painting trowel blade oriented along +X
 * (rounded heel tang on -X, beveled widest shoulders at -0.22X, crisp diamond point on +X)
 * with subtle steel-scrape edge ridges for sculptural metallic impasto.
 */
export function generateGildedTrowelKnifeTip(): string {
  return buildCachedPng('tip:gilded-trowel-knife-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x2c6e3);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const scaleX = size * 0.46;
    const scaleY = size * 0.34;
    const shoulderX = -0.24;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const uy = Math.abs(dy) / scaleY;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const ux = dx / scaleX;
        if (ux < -0.92 || ux > 1.02) continue;

        let halfW: number;
        if (ux < shoulderX) {
          // Back beveled trowel heel tapering from shoulder (-0.24) to tang (-0.88)
          const t = clamp01((shoulderX - ux) / (shoulderX - -0.88));
          halfW = 0.20 + 0.80 * Math.pow(1.0 - t, 0.82);
        } else {
          // Crisp straight-to-slightly-convex diamond taper to sharp point (+0.96)
          const t = clamp01((ux - shoulderX) / (0.96 - shoulderX));
          halfW = Math.pow(1.0 - t, 1.08);
        }

        const effectiveW = Math.max(0.022, halfW);
        const normY = uy / effectiveW;
        if (normY >= 1.15) continue;

        const aaBand = Math.max(0.045, 2.0 / Math.max(3.0, effectiveW * scaleY));
        const yEnv = 1.0 - smoothstep(1.0 - aaBand, 1.0 + aaBand * 0.25, normY);
        const backCap = ux < -0.82 ? smoothstep(-0.90, -0.82, ux) : 1.0;
        const frontCap = ux > 0.90 ? 1.0 - smoothstep(0.90, 0.98, ux) : 1.0;

        // Subtle steel-scrape edge ridge & loaded paint bead along beveled rim
        const edgeRidge = 0.88 + 0.12 * smoothstep(0.55, 0.94, normY);
        const microSteel = 0.94 + 0.06 * samplePeriodic(nFine, 64, x * 0.18, y * 0.55);
        const alpha = yEnv * backCap * frontCap * edgeRidge * microSteel;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Tortillon Blending Stump (256x256):
 * Tapered rolled paper blending stump oriented at -35° inside the 256^2 frame,
 * with fibrous beveled tip, faint spiral wrap creases, and velvety dry-paper tooth.
 */
export function generateTortillonStumpTip(): string {
  return buildCachedPng('tip:tortillon-stump-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x2d7f4);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rad = (-35 * Math.PI) / 180;
    const cs = Math.cos(rad);
    const sn = Math.sin(rad);
    const lenScale = size * 0.45;
    const widScale = size * 0.22;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        // Transform into stump-local space (rotated -35°)
        const lx = (dx * cs + dy * sn) / lenScale;
        const ly = (-dx * sn + dy * cs) / widScale;
        if (lx < -0.96 || lx > 1.00 || Math.abs(ly) > 1.25) continue;

        const paperEdge = (samplePeriodic(nMed, 32, x * 0.18, y * 0.18) - 0.5) * 0.08;
        let halfW: number;
        if (lx < 0.05) {
          // Rolled cylindrical paper body on back half (-0.88 .. +0.05)
          const backCap = lx < -0.72 ? Math.sqrt(Math.max(0.05, 1.0 - Math.pow((-lx - 0.72) / 0.20, 2))) : 1.0;
          halfW = (0.94 + 0.06 * lx) * backCap;
        } else {
          // Tapered conical paper stump point (+0.05 .. +0.94) with slight asymmetric worn tip
          const t = clamp01((lx - 0.05) / 0.89);
          halfW = Math.max(0.08, 0.94 * (1.0 - t * 0.86));
        }

        const normY = Math.abs(ly) / (halfW * (1.0 + paperEdge));
        const backEnv = lx < -0.82 ? smoothstep(-0.92, -0.82, lx) : 1.0;
        // Angled worn bevel right at the blending tip
        const tipBevel = 1.0 - smoothstep(0.84, 0.96, lx + ly * 0.14);
        const sideEnv = 1.0 - smoothstep(0.76, 1.04, normY);
        const env = sideEnv * backEnv * tipBevel;
        if (env <= 0.004) continue;

        // Subtle rolled-paper spiral wrap creases + fibrous cotton grain
        const spiral = 0.5 + 0.5 * Math.sin((lx * 9.5 + ly * 2.2) * Math.PI);
        const fiber = samplePeriodic(nFine, 64, x * 0.34, y * 0.34);
        const body = 0.78 + 0.09 * spiral + 0.13 * fiber;
        writeAlphaPixel(data, row + x * 4, env * body);
      }
    }
  });
}

// =============================================================================
// v6 STUDIO PRO PROCEDURAL BRUSH TIPS (256x256)
// Dedicated Chalk Suite, Ultra-Realistic Pencil Suite & Old Master Painterly Suite
// =============================================================================

/**
 * Dusty Sidewalk Chalk Slab Sub-Tip (256x256, 3 variants 0..2):
 * Porous snapped calcium-chalk bar with fractured mineral facets, recessed air pockets,
 * and 3 chunky satellite chalk crumbs so the brush feels genuinely powdery & dry.
 */
export function generateDustySidewalkChalkSubTip(variant: number): string {
  const v = ((Math.floor(variant) % 3) + 3) % 3;
  return buildCachedPng(`tip:dusty-sidewalk-chalk-256-v${v}`, HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x31a01 + v * 0x1729);
    const domes = makeCellularDomeField(128, 22 + v * 4, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const invSize = 1 / size;
    const angleRad = ((-22 + v * 9) * Math.PI) / 180;
    const cs = Math.cos(angleRad);
    const sn = Math.sin(angleRad);
    const rx = size * 0.43;
    const ry = size * (0.24 + v * 0.018);

    const crumbs: Array<[number, number, number, number]> = [
      [0.36, -0.34, 8.6, 6.8],
      [-0.38, 0.34, 9.2, 6.6],
      [0.44, 0.30, 7.6, 6.4],
    ];

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const lx = (dx * cs + dy * sn) / rx;
        const ly = (-dx * sn + dy * cs) / ry;

        const chip = (samplePeriodic(nMed, 32, x * 0.14, y * 0.14) - 0.5) * 0.22;
        const bite = (samplePeriodic(nFine, 64, x * 0.28, y * 0.28) - 0.5) * 0.10;
        const boxD = Math.pow(Math.pow(Math.abs(lx), 3.6) + Math.pow(Math.abs(ly), 3.6), 1 / 3.6);
        let alpha = 0;
        if (boxD < 1.18) {
          const env = 1.0 - smoothstep(0.76 + chip + bite, 1.02 + chip, boxD);
          const pore = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
          const chalkGrain = samplePeriodic(nFine, 64, x * 0.38, y * 0.38);
          // Internal mineral air cavities & dry chalky edge crumble
          const cavity = smoothstep(0.14, 0.44, pore * 0.72 + chalkGrain * 0.28);
          const coreKeep = smoothstep(0.95, 0.35, boxD) * 0.36;
          alpha = env * clamp01(coreKeep + (1.0 - coreKeep) * cavity) * (0.76 + 0.24 * chalkGrain);
        }

        // Chunky satellite chalk crumbs (diameter >= 12px so SDF cursor preserves them)
        for (let i = 0; i < crumbs.length; i++) {
          const [cxN, cyN, crx, cry] = crumbs[i];
          const cx = half + (cxN * (v === 1 ? -1 : 1)) * size * 0.92;
          const cy = half + (cyN * (v === 2 ? -1 : 1)) * size * 0.92;
          const cd = Math.hypot((x - cx) / crx, (y - cy) / cry);
          if (cd < 1.15) {
            const cWob = (samplePeriodic(nFine, 64, x * 0.32, y * 0.32) - 0.5) * 0.2;
            const ca = (1.0 - smoothstep(0.55 + cWob, 1.02 + cWob, cd)) * 0.86;
            if (ca > alpha) alpha = ca;
          }
        }

        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha));
        }
      }
    }
  });
}

/**
 * Compressed Artist Pastel Chalk Tip (256x256):
 * Worn cylindrical artist pastel nub with beveled wear facet, velvety dense center,
 * and porous powdery rim for rich compressed chalk & woven-canvas oil pastel strokes.
 */
export function generateCompressedPastelTip(): string {
  return buildCachedPng('tip:compressed-pastel-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x32b12);
    const domes = makeCellularDomeField(128, 26, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const invSize = 1 / size;
    const rad = (-26 * Math.PI) / 180;
    const cs = Math.cos(rad);
    const sn = Math.sin(rad);
    const rx = size * 0.44;
    const ry = size * 0.28;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const lx = (dx * cs + dy * sn) / rx;
        const ly = (-dx * sn + dy * cs) / ry;

        // Asymmetric worn flat facet along +ly edge + rounded cylinder heel along -ly
        const flatCut = ly > 0.48 ? (ly - 0.48) * 1.45 : 0;
        const d = Math.hypot(lx, ly + flatCut * 0.55);
        if (d > 1.16) continue;

        const edgeChip = (samplePeriodic(nMed, 32, x * 0.16, y * 0.16) - 0.5) * 0.14;
        const env = 1.0 - smoothstep(0.76 + edgeChip, 1.02 + edgeChip, d);
        const pore = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const micro = samplePeriodic(nFine, 64, x * 0.34, y * 0.34);
        const velvetyBody = 0.72 + 0.18 * pore + 0.10 * micro;
        const edgeBreak = smoothstep(0.10, 0.36, pore + (1.0 - d) * 0.55);
        const alpha = env * velvetyBody * (0.58 + 0.42 * edgeBreak);
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha));
        }
      }
    }
  });
}

/**
 * Square Conté Chalk Stick Tip (256x256):
 * Crisp chamfered architectural square Conté/chalk block rotated -16° with subtle notched
 * mineral corners and dry internal grain — sharp angular lines upright, wide planes on tilt.
 */
export function generateSquareConteChalkTip(): string {
  return buildCachedPng('tip:square-conte-chalk-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x33c23);
    const domes = makeCellularDomeField(128, 28, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const invSize = 1 / size;
    const rad = (-16 * Math.PI) / 180;
    const cs = Math.cos(rad);
    const sn = Math.sin(rad);
    const hx = size * 0.36;
    const hy = size * 0.31;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const lx = Math.abs(dx * cs + dy * sn) / hx;
        const ly = Math.abs(-dx * sn + dy * cs) / hy;

        // Sharp chamfered square SDF: max(lx, ly) with subtle beveled corner cut
        const sq = Math.max(lx, ly);
        const chamfer = (lx + ly) * 0.56;
        const d = Math.max(sq, chamfer);
        if (d > 1.12) continue;

        const notch = (samplePeriodic(nMed, 32, x * 0.18, y * 0.18) - 0.5) * 0.08;
        const env = 1.0 - smoothstep(0.90 + notch, 1.02 + notch, d);
        const pore = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const grit = samplePeriodic(nFine, 64, x * 0.36, y * 0.36);
        // Slightly denser along crisp leading edges where the Conté corner bites paper
        const rimPress = 0.82 + 0.18 * smoothstep(0.60, 0.92, d);
        const texture = 0.68 + 0.20 * pore + 0.12 * grit;
        const alpha = env * rimPress * texture;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha));
        }
      }
    }
  });
}

/**
 * Broad Chalk Lay-in Sub-Tip (256x256, 3 variants 0..2):
 * Wide broken-edge atmospheric chalk lay-in slab with horizontal fractured striations
 * for sweeping tonal planes and chiaroscuro underlays.
 */
export function generateBroadChalkLayinSubTip(variant: number): string {
  const v = ((Math.floor(variant) % 3) + 3) % 3;
  return buildCachedPng(`tip:broad-chalk-layin-256-v${v}`, HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x34d34 + v * 0x1931);
    const domes = makeCellularDomeField(128, 24 + v * 3, rand);
    const nCoarse = makePeriodicGrid(16, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const invSize = 1 / size;
    const rx = size * 0.46;
    const ry = size * 0.21;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const uy = dy / ry;
      if (Math.abs(uy) > 1.24) continue;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const ux = dx / rx;
        if (Math.abs(ux) > 1.08) continue;

        const waveY = (samplePeriodic(nCoarse, 16, x * 0.08 + v * 3.1, y * 0.12) - 0.5) * 0.28;
        const barD = Math.pow(Math.pow(Math.abs(ux), 4.2) + Math.pow(Math.abs(uy + waveY), 3.0), 1 / 3.4);
        if (barD > 1.12) continue;

        const env = 1.0 - smoothstep(0.76, 1.02, barD);
        // Broken dry chalk ridges along the wide slab face
        const striation = 0.5 + 0.5 * Math.sin((uy * 3.8 + waveY * 2.4 + v * 1.1) * Math.PI);
        const pore = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const dust = samplePeriodic(nFine, 64, x * 0.34, y * 0.26);
        const brokenBody = 0.52 + 0.24 * striation + 0.16 * pore + 0.08 * dust;
        const alpha = env * brokenBody;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha));
        }
      }
    }
  });
}

/**
 * Chamois Leather Chalk Blender Pad (256x256):
 * Asymmetric pinched-teardrop folded chamois/suede pad with soft velvet nap pores —
 * unmistakably distinct from a tortillon or circle, tailored for tooth-preserving chalk blending.
 */
export function generateChamoisChalkBlenderTip(): string {
  return buildCachedPng('tip:chamois-chalk-blender-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x35e45);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rad = (-28 * Math.PI) / 180;
    const cs = Math.cos(rad);
    const sn = Math.sin(rad);
    const rx = size * 0.44;
    const ry = size * 0.29;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const lx = (dx * cs + dy * sn) / rx;
        const ly = (-dx * sn + dy * cs) / ry;

        // Pinched suede fold: wider plump cushion on -lx, tapered pinched crease toward +lx
        const pinch = 1.0 - clamp01((lx + 0.25) / 1.25) * 0.48;
        const creaseIndent = lx > 0.1 ? Math.exp(-Math.pow(ly * 3.2, 2)) * (lx - 0.1) * 0.18 : 0;
        const d = Math.hypot(lx, ly / Math.max(0.32, pinch)) + creaseIndent;
        if (d > 1.08) continue;

        const foldWob = (samplePeriodic(nMed, 32, x * 0.12, y * 0.12) - 0.5) * 0.08;
        const nd = d + foldWob;
        if (nd > 1.04) continue;

        // Soft velvety core + suede skirt holding >= 0.24 alpha for crisp SDF cursor silhouette
        const core = Math.exp(-nd * nd * 1.9) * 0.72;
        const skirt = (1.0 - smoothstep(0.76, 1.02, nd)) * 0.28;
        const suedeNap = 0.84 + 0.16 * samplePeriodic(nFine, 64, x * 0.36, y * 0.36);
        const alpha = clamp01((core + skirt) * suedeNap);
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, alpha);
        }
      }
    }
  });
}

/**
 * Mechanical Drafting 0.3mm Polymer-Graphite Lead Tip (256x256):
 * Compact crystalline micro-faceted graphite nib with subtle beveled chisel wear —
 * precision razor-clean drafting lines with authentic micro-tooth (non-circular faceted core).
 */
export function generateMechanicalLead03Tip(): string {
  return buildCachedPng('tip:mechanical-lead-03-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x36f56);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rad = (-32 * Math.PI) / 180;
    const cs = Math.cos(rad);
    const sn = Math.sin(rad);
    const rx = size * 0.42;
    const ry = size * 0.30;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const lx = (dx * cs + dy * sn) / rx;
        const ly = (-dx * sn + dy * cs) / ry;
        const dist = Math.hypot(lx, ly);
        if (dist > 1.08) continue;

        const ang = Math.atan2(ly, lx);
        // Subtle 5-facet crystalline worn mechanical-lead wear profile
        const facet = 0.90 + 0.085 * Math.cos(ang * 5 + 0.5) + 0.045 * Math.sin(ang * 3 - 0.7);
        const microChip = (samplePeriodic(nMed, 32, x * 0.18, y * 0.18) - 0.5) * 0.06;
        const nd = dist / Math.max(0.3, facet + microChip);
        if (nd > 1.04) continue;

        const env = 1.0 - smoothstep(0.84, 1.01, nd);
        const graphite = 0.84 + 0.16 * samplePeriodic(nFine, 64, x * 0.38, y * 0.38);
        const alpha = env * graphite;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha));
        }
      }
    }
  });
}

/**
 * Fine HB Wooden Graphite Pencil Tip (256x256):
 * Asymmetric hand-sharpened teardrop-bevel HB lead — crisp precise leading point
 * with gentle fibrous graphite shoulder for balanced studio sketching & tonal control.
 */
export function generateFineHbGraphiteTip(): string {
  return buildCachedPng('tip:fine-hb-graphite-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x37067);
    const domes = makeCellularDomeField(128, 30, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const invSize = 1 / size;
    const rad = (-36 * Math.PI) / 180;
    const cs = Math.cos(rad);
    const sn = Math.sin(rad);
    const rx = size * 0.44;
    const ry = size * 0.27;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const lx = (dx * cs + dy * sn) / rx;
        const ly = (-dx * sn + dy * cs) / ry;
        if (lx < -1.04 || lx > 1.04) continue;

        // Sharpened teardrop point on +lx, fuller worn wood-pencil heel on -lx
        const taper = lx > -0.1 ? Math.max(0.18, 1.0 - Math.pow((lx + 0.1) / 1.08, 1.35) * 0.78) : 1.0;
        const d = Math.hypot(lx, ly / taper);
        if (d > 1.10) continue;

        const wob = (samplePeriodic(nMed, 32, x * 0.18, y * 0.18) - 0.5) * 0.10;
        const env = 1.0 - smoothstep(0.76 + wob, 1.02 + wob, d);
        const pore = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const grain = samplePeriodic(nFine, 64, x * 0.36, y * 0.36);
        const core = 0.74 + 0.16 * pore + 0.10 * grain;
        const alpha = env * core;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha));
        }
      }
    }
  });
}

/**
 * Soft 2B Oblique Broad-Shading Pencil Sub-Tip (256x256, 3 variants 0..2):
 * Hand-whittled artist 2B pencil lead with crisp drawing apex and elongated side-of-lead
 * shading bevel — crisp sketch lines upright, velvety broad tonal shading on stylus tilt.
 */
export function generateSoft2bBroadLeadSubTip(variant: number): string {
  const v = ((Math.floor(variant) % 3) + 3) % 3;
  return buildCachedPng(`tip:soft-2b-broad-lead-256-v${v}`, HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x38178 + v * 0x1b43);
    const domes = makeCellularDomeField(128, 26 + v * 3, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const invSize = 1 / size;
    const rad = ((-28 + v * 4) * Math.PI) / 180;
    const cs = Math.cos(rad);
    const sn = Math.sin(rad);
    const rx = size * 0.46;
    const ry = size * 0.24;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const lx = (dx * cs + dy * sn) / rx;
        const ly = (-dx * sn + dy * cs) / ry;

        // Oblique chiseled graphite bevel: narrower sharp point on +lx, wide velvety flat on -lx
        const widthProfile = lx > 0 ? Math.max(0.24, 1.0 - lx * 0.64) : 1.0 + lx * 0.12;
        const d = Math.hypot(lx, ly / Math.max(0.24, widthProfile));
        if (d > 1.12) continue;

        const edgeNoise = (samplePeriodic(nMed, 32, x * 0.16, y * 0.16) - 0.5) * 0.14;
        const env = 1.0 - smoothstep(0.70 + edgeNoise, 1.02 + edgeNoise, d);
        const pore = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const grain = samplePeriodic(nFine, 64, x * 0.34, y * 0.34);
        // Stronger graphite deposition near the sharp point (+lx), softer feathery shade on the flat heel (-lx)
        const bevelGrad = 0.72 + 0.28 * clamp01((lx + 0.8) / 1.6);
        const tooth = 0.62 + 0.26 * pore + 0.12 * grain;
        const alpha = env * bevelGrad * tooth;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha));
        }
      }
    }
  });
}

/**
 * Charcoal / Wax Conté Pencil Tip (256x256):
 * Rich porous Conté/charcoal-wax core with irregular faceted shoulders & deep mineral pockets —
 * intense velvety darks with expressive paper-tooth catch.
 */
export function generateConteWaxPencilTip(): string {
  return buildCachedPng('tip:conte-wax-pencil-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x39289);
    const domes = makeCellularDomeField(128, 22, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const invSize = 1 / size;
    const rad = (-22 * Math.PI) / 180;
    const cs = Math.cos(rad);
    const sn = Math.sin(rad);
    const rx = size * 0.44;
    const ry = size * 0.29;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const lx = (dx * cs + dy * sn) / rx;
        const ly = (-dx * sn + dy * cs) / ry;
        const dist = Math.hypot(lx, ly);
        if (dist > 1.14) continue;

        const ang = Math.atan2(ly, lx);
        const crag = 0.86 + 0.11 * Math.sin(ang * 4 + 0.4) + 0.07 * Math.cos(ang * 7 - 0.9);
        const wob = (samplePeriodic(nMed, 32, x * 0.16, y * 0.16) - 0.5) * 0.15;
        const nd = dist / Math.max(0.25, crag + wob);
        if (nd > 1.06) continue;

        const env = 1.0 - smoothstep(0.74, 1.03, nd);
        const pore = sampleFieldBilinear(domes, 128, x * invSize, y * invSize);
        const micro = samplePeriodic(nFine, 64, x * 0.36, y * 0.36);
        const waxyPore = smoothstep(0.12, 0.42, pore * 0.78 + micro * 0.22);
        const centerSolid = smoothstep(0.92, 0.30, nd) * 0.48;
        const alpha = env * clamp01(centerSolid + (1.0 - centerSolid) * waxyPore) * (0.80 + 0.20 * micro);
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha));
        }
      }
    }
  });
}

/**
 * Classic Hog-Bristle Portrait Flat Tip (256x256):
 * Inspired by Sargent/Sorolla alla-prima brushwork — oriented perpendicular to +X stroke
 * tangent (`ry = 0.45` wide across Y, `rx = 0.26` along X) so `direction` strokes drag
 * 10 uneven splayed hog-bristle clumps across full brush width with crisp parallel X grooves.
 */
export function generatePortraitHogFlatTip(): string {
  return buildCachedPng('tip:portrait-hog-flat-256-v2', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x3a39a);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rx = size * 0.26;
    const ry = size * 0.45;

    // 10 uneven hog-bristle tufts spanning the full flat width along Y (perpendicular to +X travel)
    const tufts = [
      { uy: -0.88, w: 0.12, len: 0.82, str: 0.84 },
      { uy: -0.70, w: 0.13, len: 0.94, str: 0.92 },
      { uy: -0.50, w: 0.14, len: 1.00, str: 0.96 },
      { uy: -0.30, w: 0.13, len: 0.90, str: 0.90 },
      { uy: -0.10, w: 0.15, len: 1.02, str: 0.98 },
      { uy: 0.11, w: 0.14, len: 0.96, str: 0.95 },
      { uy: 0.31, w: 0.14, len: 0.92, str: 0.92 },
      { uy: 0.51, w: 0.13, len: 0.98, str: 0.95 },
      { uy: 0.70, w: 0.13, len: 0.88, str: 0.88 },
      { uy: 0.88, w: 0.11, len: 0.78, str: 0.80 },
    ];

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const uy = dy / ry;
      if (Math.abs(uy) > 1.08) continue;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const ux = dx / rx;
        if (Math.abs(ux) > 1.25) continue;

        // Crisp squared paint ferrule heel on -ux transitioning into separated bristle tufts on +ux
        let accum = 0;
        const heelD = Math.pow(
          Math.pow(Math.abs(uy), 5.0) + Math.pow(Math.abs((ux + 0.34) / 0.62), 4.0),
          0.22
        );
        if (heelD < 1.06) {
          accum = Math.max(accum, (1.0 - smoothstep(0.84, 1.02, heelD)) * 0.94);
        }

        for (let i = 0; i < tufts.length; i++) {
          const t = tufts[i];
          const ty = (uy - t.uy) / t.w;
          if (Math.abs(ty) > 1.25) continue;
          const backX = -0.80;
          const frontX = 0.98 * t.len;
          if (ux < backX - 0.1 || ux > frontX + 0.15) continue;
          const xSpan = (ux - backX) / (frontX - backX);
          // Slight splay separation near the leading edge (+ux)
          const localW = 1.0 - 0.36 * smoothstep(0.42, 1.0, xSpan);
          const yEnv = 1.0 - smoothstep(localW * 0.52, localW * 1.12, Math.abs(ty));
          const xEnv = smoothstep(0.0, 0.12, xSpan) * (1.0 - smoothstep(0.76, 1.02, xSpan));
          const val = yEnv * xEnv * t.str;
          if (val > accum) accum = val;
        }

        if (accum > 0.004) {
          // Fine parallel hog-hair tracks running along X (high frequency across Y!)
          const grooves = 0.74 + 0.26 * samplePeriodic(nFine, 64, x * 0.10, y * 0.54);
          writeAlphaPixel(data, row + x * 4, clamp01(accum * grooves));
        }
      }
    }
  });
}

/**
 * Woven-Linen Dry-Brush Scumble Pad Sub-Tip (256x256, 3 variants 0..2):
 * Inspired by Bouguereau/Leighton scumbled linen highlights — a broad, continuous,
 * irregularly frayed dry-bristle pad (~75% coverage with fine directional bristle grooves
 * and ZERO isolated polka-dot clumps) so portrait-linen weave breaks the stroke naturally.
 */
export function generateLinenScumbleTuftSubTip(variant: number): string {
  const v = ((Math.floor(variant) % 3) + 3) % 3;
  return buildCachedPng(`tip:linen-scumble-tuft-256-v${v}-pad`, HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x3b4ab + v * 0x2153);
    const nCoarse = makePeriodicGrid(16, rand);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    // Broad across Y (`ry = 0.44`) and moderate along stroke tangent X (`rx = 0.30`)
    const rx = size * (0.29 + v * 0.015);
    const ry = size * (0.44 - v * 0.012);

    // Subtle organic multi-tuft fringe harmonics around the perimeter (continuous pad, zero dots)
    const ph1 = v * 1.35 + 0.4;
    const ph2 = v * 2.1 - 0.7;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const uy = dy / ry;
      if (Math.abs(uy) > 1.18) continue;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const ux = dx / rx;
        if (Math.abs(ux) > 1.2) continue;

        const dist = Math.hypot(ux, uy);
        if (dist > 1.18) continue;

        const ang = Math.atan2(uy, ux);
        const coarseWarp = (samplePeriodic(nCoarse, 16, x * 0.06 + v * 4.1, y * 0.06) - 0.5) * 0.16;
        const edgeFray = (samplePeriodic(nMed, 32, x * 0.16, y * 0.24) - 0.5) * 0.14;
        const lobeProfile =
          0.84 +
          0.09 * Math.sin(ang * 3 + ph1) +
          0.07 * Math.cos(ang * 5 + ph2) +
          0.05 * Math.sin(ang * 7 - ph1);
        const effR = Math.max(0.4, lobeProfile + coarseWarp + edgeFray);
        const nd = dist / effR;
        if (nd > 1.06) continue;

        // Broad continuous pad with soft dry-bristle frayed rim
        const env = 1.0 - smoothstep(0.68, 1.04, nd);
        // Fine directional hog-bristle grooves along X + subtle organic dry-pad mottling
        const grooves = 0.72 + 0.28 * samplePeriodic(nFine, 64, x * 0.12 + v * 7.3, y * 0.46);
        const padMottle = 0.78 + 0.22 * samplePeriodic(nMed, 32, x * 0.14, y * 0.14);
        // Slightly airier outer rim so edge feathers smoothly across canvas weave
        const coreBody = 0.72 + 0.28 * (1.0 - smoothstep(0.25, 0.92, nd));
        const alpha = env * grooves * padMottle * coreBody;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha));
        }
      }
    }
  });
}

/**
 * Silky Feathered Hair & Wisp Tip (256x256):
 * Inspired by wispy dark hair edges, curls & eyelashes across all 3 reference artworks —
 * tapered slender curved sable cluster splitting into 5 delicate feathered hair tips.
 */
export function generateFeatheredHairWispTip(): string {
  return buildCachedPng('tip:feathered-hair-wisp-256', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x3c5bc);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;

    // 5 slender converging sable hair strands fanning gently along +X
    const strands = [
      { yOff: -0.58, curve: -0.18, len: 0.82, thick: 0.14, str: 0.78 },
      { yOff: -0.28, curve: -0.09, len: 0.94, thick: 0.16, str: 0.90 },
      { yOff: 0.0, curve: 0.02, len: 1.0, thick: 0.18, str: 0.98 },
      { yOff: 0.29, curve: 0.10, len: 0.93, thick: 0.16, str: 0.88 },
      { yOff: 0.56, curve: 0.19, len: 0.80, thick: 0.14, str: 0.76 },
    ];
    const rx = size * 0.46;
    const ry = size * 0.22;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const uy = dy / ry;
      if (Math.abs(uy) > 1.35) continue;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const ux = dx / rx;
        if (ux < -0.96 || ux > 1.02) continue;

        const t = clamp01((ux + 0.92) / 1.88);
        let accum = 0;
        for (let i = 0; i < strands.length; i++) {
          const st = strands[i];
          if (t > st.len + 0.04) continue;
          const nt = t / st.len;
          // Strands bundle tightly at the heel (t=0) and feather gracefully apart toward the tip (t=1)
          const centerY = st.yOff * (0.28 + 0.72 * nt) + st.curve * nt * nt;
          const localHalfH = st.thick * (1.15 - 0.62 * nt) * smoothstep(0.0, 0.14, nt);
          const distY = Math.abs(uy - centerY) / Math.max(0.04, localHalfH);
          if (distY > 1.25) continue;
          const yEnv = 1.0 - smoothstep(0.42, 1.08, distY);
          const xEnv = smoothstep(0.0, 0.12, nt) * (1.0 - smoothstep(0.72, 1.02, nt));
          const val = yEnv * xEnv * st.str;
          if (val > accum) accum = val;
        }

        if (accum > 0.004) {
          const silk = 0.88 + 0.12 * samplePeriodic(nFine, 64, x * 0.18, y * 0.48);
          writeAlphaPixel(data, row + x * 4, clamp01(accum * silk));
        }
      }
    }
  });
}

/**
 * Matte Planar Gouache Bright Chisel Tip (256x256):
 * Inspired by contemporary realist angular planar brushwork (Ref #3) —
 * oriented perpendicular to +X stroke tangent (`ry = 0.45` full blade height along Y,
 * `rx = 0.25` along X) with razor crisp +X leading edge & subtly frayed -X trailing bristles.
 */
export function generateGouacheBrightChiselTip(): string {
  return buildCachedPng('tip:gouache-bright-chisel-256-v2', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x3d6cd);
    const nMed = makePeriodicGrid(32, rand);
    const nFine = makePeriodicGrid(64, rand);
    const half = size * 0.5;
    const rx = size * 0.25;
    const ry = size * 0.45;

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const uy = dy / ry;
      if (Math.abs(uy) > 1.1) continue;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const ux = dx / rx;
        if (Math.abs(ux) > 1.2) continue;

        // Slight slanted bright-brush parallelogram shear along Y for expressive planar corners
        const sy = uy + ux * 0.10;
        const notchBack = ux < -0.3 ? (samplePeriodic(nMed, 32, x * 0.12, y * 0.24) - 0.5) * 0.22 : 0;
        const frontEdge = 0.92;
        const backEdge = -0.92 + notchBack;

        if (ux > frontEdge + 0.08 || ux < backEdge - 0.12 || Math.abs(sy) > 1.02) continue;
        // Razor crisp leading chisel blade on +X, slightly softer dry-bristle heel on -X
        const frontEnv = 1.0 - smoothstep(frontEdge - 0.05, frontEdge + 0.03, ux);
        const backEnv = smoothstep(backEdge - 0.05, backEdge + 0.16, ux);
        const sideEnv = 1.0 - smoothstep(0.90, 1.0, Math.abs(sy));
        const matteBody =
          0.86 +
          0.08 * samplePeriodic(nFine, 64, x * 0.16, y * 0.44) +
          0.06 * samplePeriodic(nMed, 32, x * 0.18, y * 0.18);
        const alpha = frontEnv * backEnv * sideEnv * matteBody;
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha));
        }
      }
    }
  });
}

/**
 * Organic Sea-Sponge Stipple Sub-Tip (256x256, 3 variants 0..2):
 * Porous natural sponge cross-section with organic cellular voids and mottled lobes —
 * ideal for foliage, freckles, skin texture, patina, and painterly atmospheric stipple.
 */
export function generateOrganicSpongeStippleSubTip(variant: number): string {
  const v = ((Math.floor(variant) % 3) + 3) % 3;
  return buildCachedPng(`tip:organic-sponge-stipple-256-v${v}`, HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x3e7de + v * 0x2671);
    const poresCoarse = makeCellularDomeField(128, 12 + v * 2, rand);
    const poresFine = makeCellularDomeField(128, 28 + v * 3, rand);
    const nCoarse = makePeriodicGrid(16, rand);
    const half = size * 0.5;
    const invSize = 1 / size;
    const rx = size * 0.44;
    const ry = size * (0.34 + v * 0.02);

    for (let y = 0; y < size; y++) {
      const dy = y - half + 0.5;
      const row = y * size * 4;
      for (let x = 0; x < size; x++) {
        const dx = x - half + 0.5;
        const ux = dx / rx;
        const uy = dy / ry;
        const dist = Math.hypot(ux, uy);
        if (dist > 1.12) continue;

        const ang = Math.atan2(uy, ux);
        const lobe =
          0.78 +
          0.14 * Math.sin(ang * 4 + v * 1.4) +
          0.09 * Math.cos(ang * 3 - v * 0.9) +
          (samplePeriodic(nCoarse, 16, x * 0.06, y * 0.06) - 0.5) * 0.14;
        const nd = dist / Math.max(0.28, lobe);
        if (nd > 1.05) continue;

        const env = 1.0 - smoothstep(0.72, 1.02, nd);
        const cPore = sampleFieldBilinear(poresCoarse, 128, x * invSize, y * invSize);
        const fPore = sampleFieldBilinear(poresFine, 128, x * invSize, y * invSize);
        // Sea-sponge network: crisp dark hollow cavities (low cPore) separated by solid fibrous ribs
        const spongeWeb = smoothstep(0.24, 0.56, cPore * 0.68 + fPore * 0.32);
        const alpha = env * spongeWeb * (0.70 + 0.30 * fPore);
        if (alpha > 0.004) {
          writeAlphaPixel(data, row + x * 4, clamp01(alpha));
        }
      }
    }
  });
}
