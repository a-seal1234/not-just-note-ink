import { describe, expect, it } from 'vitest';
import type { ToneDotShape } from '../../types/editor';
import { isDedicatedToneLayer, resolveToneDensityType } from '../../types/editor';
import { sanitizeWireLayer } from '../collabSyncUtils';
import { applyScreentoneCPU, toneCellSide, toneThreshold } from '../screentoneEngine';

const W = 84;
const H = 84;

/** Which pixels get ink when paint of this alpha covers the canvas. */
function draw(options: Parameters<typeof applyScreentoneCPU>[2], alpha = 255): boolean[] {
  const source = new Uint8ClampedArray(W * H * 4).fill(alpha);
  let drawn = new Uint8ClampedArray();
  const canvas = {
    width: W,
    height: H,
    getContext: () => ({
      getImageData: () => ({ data: source }),
      createImageData: () => ({ data: new Uint8ClampedArray(W * H * 4) }),
      putImageData: (image: ImageData) => {
        drawn = image.data;
      },
    }),
  } as unknown as HTMLCanvasElement;
  applyScreentoneCPU(canvas, canvas, options);
  return Array.from({ length: W * H }, (_, i) => drawn[i * 4 + 3] === 255);
}

const share = (ink: boolean[]) => ink.filter(Boolean).length / ink.length;

describe('screentones for previews', () => {
  it('rounds the cell to whole pixels', () => {
    expect(toneCellSide(600, 60, 45)).toEqual([7, 7]);
    expect(toneCellSide(600, 20, 30)).toEqual([26, 15]);
    expect(toneCellSide(600, 20, 135)).toEqual([-21, 21]);
    expect(toneCellSide(600, 10, 90)).toEqual([0, 60]);
  });

  it('inks the share of the cell that the density asks for', () => {
    const n = 200;
    for (const shape of ['circle', 'square', 'line', 'diamond', 'euclidean'] as ToneDotShape[]) {
      for (const type of ['specified', 'image'] as const) {
        for (const density of [0.1, 0.5, 0.9]) {
          let inked = 0;
          for (let i = 0; i < n * n; i++) {
            const u = ((i % n) + 0.5) / n;
            const v = (Math.floor(i / n) + 0.5) / n;
            if (toneThreshold(shape, type, u, v) < density) inked++;
          }
          expect(inked / (n * n), `${shape} ${type} ${density}`).toBeCloseTo(density, 1);
        }
      }
    }
  });

  it('repeats every dot exactly', () => {
    const ink = draw({ frequency: 60, dpi: 600, angle: 45, density: 0.4 });
    expect(share(ink)).toBeGreaterThan(0.35);
    expect(share(ink)).toBeLessThan(0.45);
    for (let y = 0; y + 7 < H; y++) {
      for (let x = 0; x + 7 < W; x++) expect(ink[(y + 7) * W + x + 7]).toBe(ink[y * W + x]);
    }
  });

  it('draws lines along the angle', () => {
    const ink = draw({ frequency: 20, dpi: 600, angle: 0, density: 0.2, dotShape: 'line' });
    for (let x = 0; x < W; x++) expect([ink[15 * W + x], ink[x]]).toEqual([true, false]);
  });

  it('has round holes above 50 % only when it follows an image', () => {
    // The same circles up to there
    expect(toneThreshold('circle', 'image', 0.6, 0.1)).toBeCloseTo(
      toneThreshold('circle', 'specified', 0.6, 0.1),
      9
    );
    // Round: all places at one distance from the corner of the cell get ink together
    const side = 1 - 0.3 * Math.SQRT1_2;
    expect(toneThreshold('circle', 'image', 1, 0.7)).toBeCloseTo(
      toneThreshold('circle', 'image', side, side),
      9
    );
    expect(toneThreshold('circle', 'specified', 1, 0.7)).toBeGreaterThan(
      toneThreshold('circle', 'specified', side, side) + 0.01
    );
  });

  it('lowers the density with the alpha of the paint', () => {
    const options = { frequency: 20, dpi: 600, angle: 45, density: 0.8 };
    expect(share(draw(options, 128))).toBeCloseTo(0.4, 1);
    expect(share(draw(options, 0))).toBe(0);
  });
});

describe('the role of a tone layer', () => {
  it('is a flat tone or follows the paint', () => {
    expect(isDedicatedToneLayer({ isToneLayer: true, toneDensityType: 'specified' })).toBe(true);
    expect(resolveToneDensityType({ isToneLayer: true, toneDensityType: 'specified' })).toBe('specified');
    expect(isDedicatedToneLayer({ isToneLayer: false, toneDensityType: 'image' })).toBe(false);
    expect(resolveToneDensityType({ toneDensityType: undefined })).toBe('image');
    // Saved before layers had the flag
    expect(isDedicatedToneLayer({ toneDensityType: 'specified' })).toBe(true);
  });

  it('reaches collaborators', () => {
    const sanitized = sanitizeWireLayer({
      id: 'tone-1',
      name: 'Screen Tone',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      parentId: null,
      isToneLayer: true,
      toneEnabled: true,
      toneDensity: 35,
      toneDensityType: 'specified',
    });
    expect(sanitized?.isToneLayer).toBe(true);
    expect(sanitized?.toneDensityType).toBe('specified');
  });
});
