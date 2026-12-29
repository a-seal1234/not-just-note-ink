import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  BUILTIN_BRUSHES,
  BUILTIN_BRUSH_SECTIONS,
  getBuiltinBrushConfig,
} from '../presetBrushes';
import {
  getBrushTipCursorShape,
  getBrushTipOutline,
  resolveBrushTipImage,
} from '../brushOutline';
import {
  BUILTIN_PRESET_SCHEMA_VERSION,
  LEGACY_PRESET_ID_MAP,
  NEUTRAL_BRUSH_DEFAULTS,
  STORAGE_KEY_SETTINGS,
  getEffectiveBrushSettings,
  loadAllSavedBrushSettings,
  migrateLegacyPresetId,
  resetBrushSettingsCache,
} from '../brushPresetManager';
import {
  SURFACE_TEXTURE_CATALOG,
  generateAcademicCharcoalStickTip,
  generateBroadChalkLayinSubTip,
  generateChamoisChalkBlenderTip,
  generateChiselMarkerTip,
  generateClayStripPlanarTip,
  generateCleanLinerDropTip,
  generateCompressedPastelTip,
  generateConteWaxPencilTip,
  generateCraggyRockSubTip,
  generateDryChalkWedgeTip,
  generateDustySidewalkChalkSubTip,
  generateEmberSpatterSubTip,
  generateFeatheredHairWispTip,
  generateFeatheredWingMopTip,
  generateFineHbGraphiteTip,
  generateGildedTrowelKnifeTip,
  generateGouacheBrightChiselTip,
  generateFudeBristleTip,
  generateHalfHardWedgeTip,
  generateLinenScumbleTuftSubTip,
  generateMechanicalLead03Tip,
  generateOrganicSpongeStippleSubTip,
  generatePortraitHogFlatTip,
  generateRoughInkNibTip,
  generateSilkyGraphiteTip,
  generateSoft2bBroadLeadSubTip,
  generateSolarMistCloudSubTip,
  generateSquareConteChalkTip,
  generateTortillonStumpTip,
  generateVelvetAirbrushTip,
  getSurfaceTextureHeightField,
} from '../proceduralBrushTips';

interface MockBitmap {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

const SCULPTED_PRO_PRESET_IDS = [
  // Pen (+4)
  'clean-lineart-inker',
  'blender-ink-rough',
  'blender-marker-chisel',
  'blender-marker-bold',
  // Sketch (+12: 5 Pencils, 2 Charcoals, 5 Chalks)
  'mechanical-pencil-03',
  'hb-graphite-pencil',
  'sketch-pencil-2b',
  'soft-6b-shading-pencil',
  'conte-wax-pencil',
  'academic-charcoal-stick',
  'compressed-charcoal-point',
  'dusty-sidewalk-chalk',
  'compressed-pastel-chalk',
  'square-conte-chalk',
  'textured-chalk-layin',
  'toned-chalk-scumble',
  // Brush (+8)
  'alla-prima-portrait-flat',
  'classical-impasto-filbert',
  'comfy-flat-gouache',
  'silky-hair-wisp',
  'blender-clay-strip-planar',
  'lost-and-found-wedge',
  'splash-speed-rake',
  'kolinsky-detail-sable',
  // Blend (+6)
  'chalk-grain-blender',
  'charcoal-paper-tortillon',
  'chamois-soft-blush',
  'feathered-soften-mop',
  'blender-oil-smear',
  'hair-fur-rake-smudge',
  // Natural Paint sculpted 256px tips (+2)
  'pastel-stick-canvas',
  'gilded-trowel-knife',
] as const;

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function hashBitmap(w: number, h: number, data: Uint8ClampedArray): string {
  let hash = 0x811c9dc5;
  const stride = Math.max(1, Math.floor(data.length / 4096));
  for (let i = 0; i < data.length; i += stride) {
    hash ^= data[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${w}x${h}_${hash.toString(16)}`;
}

/**
 * Installs a faithful in-memory Canvas 2D + HTMLImageElement rasterizer so every
 * procedural brush tip executes its real 256x256 pixel generator and flows cleanly
 * through `getBrushTipCursorShape` (128x128 SDF) and `getBrushTipOutline` (160x160 SVG).
 */
function installInMemoryRasterizer() {
  const bitmaps = new Map<string, MockBitmap>();
  const origDocument = (globalThis as any).document;
  const origImage = (globalThis as any).Image;

  class MockImage {
    private _src = '';
    complete = false;
    width = 0;
    height = 0;
    naturalWidth = 0;
    naturalHeight = 0;
    crossOrigin = '';

    get src(): string {
      return this._src;
    }

    set src(value: string) {
      this._src = value;
      const bmp = bitmaps.get(value);
      if (bmp) {
        this.width = bmp.width;
        this.height = bmp.height;
        this.naturalWidth = bmp.width;
        this.naturalHeight = bmp.height;
        this.complete = true;
      } else {
        this.width = 0;
        this.height = 0;
        this.naturalWidth = 0;
        this.naturalHeight = 0;
        this.complete = false;
      }
    }

    decode(): Promise<void> {
      return Promise.resolve();
    }
  }

  function createMockCanvas() {
    let w = 0;
    let h = 0;
    let pixels = new Uint8ClampedArray(0);

    const ensureSize = () => {
      const needed = Math.max(0, w * h * 4);
      if (pixels.length !== needed) {
        pixels = new Uint8ClampedArray(needed);
      }
    };

    const canvas: any = {
      get width() {
        return w;
      },
      set width(val: number) {
        w = Math.max(0, Math.floor(val));
        ensureSize();
      },
      get height() {
        return h;
      },
      set height(val: number) {
        h = Math.max(0, Math.floor(val));
        ensureSize();
      },
      getContext(type: string) {
        if (type !== '2d') return null;
        return {
          createImageData(iw: number, ih: number) {
            return {
              width: iw,
              height: ih,
              data: new Uint8ClampedArray(iw * ih * 4),
            };
          },
          putImageData(imgData: { width: number; height: number; data: Uint8ClampedArray }, dx: number, dy: number) {
            ensureSize();
            const copyW = Math.min(imgData.width, w - dx);
            const copyH = Math.min(imgData.height, h - dy);
            for (let y = 0; y < copyH; y++) {
              const srcOff = y * imgData.width * 4;
              const dstOff = ((dy + y) * w + dx) * 4;
              pixels.set(imgData.data.subarray(srcOff, srcOff + copyW * 4), dstOff);
            }
          },
          drawImage(img: MockImage, dx: number, dy: number, dw?: number, dh?: number) {
            ensureSize();
            const src = bitmaps.get(img.src);
            if (!src) return;
            const targetW = dw ?? src.width;
            const targetH = dh ?? src.height;
            const scaleX = src.width / targetW;
            const scaleY = src.height / targetH;
            for (let y = 0; y < targetH; y++) {
              const dstY = dy + y;
              if (dstY < 0 || dstY >= h) continue;
              const sy0 = Math.floor(y * scaleY);
              const sy1 = Math.max(sy0 + 1, Math.min(src.height, Math.ceil((y + 1) * scaleY)));
              for (let x = 0; x < targetW; x++) {
                const dstX = dx + x;
                if (dstX < 0 || dstX >= w) continue;
                const sx0 = Math.floor(x * scaleX);
                const sx1 = Math.max(sx0 + 1, Math.min(src.width, Math.ceil((x + 1) * scaleX)));
                let r = 0;
                let g = 0;
                let b = 0;
                let a = 0;
                let n = 0;
                for (let sy = sy0; sy < sy1; sy++) {
                  const rowOff = sy * src.width * 4;
                  for (let sx = sx0; sx < sx1; sx++) {
                    const idx = rowOff + sx * 4;
                    r += src.data[idx];
                    g += src.data[idx + 1];
                    b += src.data[idx + 2];
                    a += src.data[idx + 3];
                    n++;
                  }
                }
                const outIdx = (dstY * w + dstX) * 4;
                pixels[outIdx] = Math.round(r / n);
                pixels[outIdx + 1] = Math.round(g / n);
                pixels[outIdx + 2] = Math.round(b / n);
                pixels[outIdx + 3] = Math.round(a / n);
              }
            }
          },
          getImageData(_sx: number, _sy: number, sw: number, sh: number) {
            ensureSize();
            return {
              width: sw,
              height: sh,
              data: pixels.slice(),
            };
          },
        };
      },
      toDataURL() {
        ensureSize();
        const url = `data:image/png;base64,mock_${hashBitmap(w, h, pixels)}`;
        bitmaps.set(url, { width: w, height: h, data: pixels.slice() });
        return url;
      },
    };
    return canvas;
  }

  (globalThis as any).Image = MockImage;
  (globalThis as any).document = {
    createElement(tag: string) {
      if (tag === 'canvas') return createMockCanvas();
      return {};
    },
  };

  return {
    bitmaps,
    restore() {
      if (origDocument === undefined) {
        delete (globalThis as any).document;
      } else {
        (globalThis as any).document = origDocument;
      }
      if (origImage === undefined) {
        delete (globalThis as any).Image;
      } else {
        (globalThis as any).Image = origImage;
      }
    },
  };
}

interface SilhouetteMetrics {
  insideCount: number;
  islands: number;
  aspect: number;
  radialCV: number;
  fillRatio: number;
}

/**
 * Extracts exact geometric metrics from the native DX12 SDF cursor shape (`sdf <= 0`)
 * to prove a brush tip silhouette is measurably non-circular and never degenerates to an oval.
 */
function analyzeSdfSilhouette(width: number, height: number, sdf: number[]): SilhouetteMetrics {
  const inside = new Uint8Array(width * height);
  let insideCount = 0;
  let sumX = 0;
  let sumY = 0;
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (sdf[i] <= 0) {
        inside[i] = 1;
        insideCount++;
        sumX += x;
        sumY += y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  // Count 4-connected surviving islands
  const seen = new Uint8Array(width * height);
  let islands = 0;
  const stack: number[] = [];
  for (let start = 0; start < inside.length; start++) {
    if (!inside[start] || seen[start]) continue;
    islands++;
    seen[start] = 1;
    stack.push(start);
    while (stack.length > 0) {
      const p = stack.pop()!;
      const x = p % width;
      const y = (p - x) / width;
      if (x > 0 && inside[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack.push(p - 1); }
      if (x < width - 1 && inside[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack.push(p + 1); }
      if (y > 0 && inside[p - width] && !seen[p - width]) { seen[p - width] = 1; stack.push(p - width); }
      if (y < height - 1 && inside[p + width] && !seen[p + width]) { seen[p + width] = 1; stack.push(p + width); }
    }
  }

  const cx = insideCount > 0 ? sumX / insideCount : width * 0.5;
  const cy = insideCount > 0 ? sumY / insideCount : height * 0.5;

  // Collect boundary texels (inside texels adjacent to at least one outside texel)
  const radii: number[] = [];
  let maxR = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      if (!inside[i]) continue;
      if (!inside[i - 1] || !inside[i + 1] || !inside[i - width] || !inside[i + width]) {
        const r = Math.hypot(x - cx, y - cy);
        radii.push(r);
        if (r > maxR) maxR = r;
      }
    }
  }

  const meanR = radii.length > 0 ? radii.reduce((a, b) => a + b, 0) / radii.length : 1;
  const variance =
    radii.length > 0
      ? radii.reduce((acc, r) => acc + (r - meanR) * (r - meanR), 0) / radii.length
      : 0;
  const radialCV = meanR > 0 ? Math.sqrt(variance) / meanR : 0;

  const bw = Math.max(1, maxX - minX + 1);
  const bh = Math.max(1, maxY - minY + 1);
  const aspect = Math.max(bw / bh, bh / bw);
  const fillRatio = maxR > 0 ? insideCount / (Math.PI * maxR * maxR) : 0;

  return { insideCount, islands, aspect, radialCV, fillRatio };
}

describe('Pro v6 Brush Catalog, Tip Cursor Silhouettes, Surfaces & v5->v6 Migration', () => {
  let rasterizer: ReturnType<typeof installInMemoryRasterizer>;

  beforeAll(() => {
    rasterizer = installInMemoryRasterizer();
  });

  afterAll(() => {
    rasterizer.restore();
  });

  beforeEach(() => {
    (globalThis as any).localStorage = createMemoryStorage();
    resetBrushSettingsCache();
  });

  it('defines 61 unique built-in brushes populating all 6 categories with zero duplicates', () => {
    expect(BUILTIN_BRUSHES).toHaveLength(61);

    const ids = BUILTIN_BRUSHES.map((b) => b.id);
    expect(new Set(ids).size).toBe(61);

    const countsByCategory = new Map<string, number>();
    for (const section of BUILTIN_BRUSH_SECTIONS) {
      countsByCategory.set(section.id, 0);
    }
    for (const brush of BUILTIN_BRUSHES) {
      countsByCategory.set(brush.category, (countsByCategory.get(brush.category) ?? 0) + 1);
    }

    expect(BUILTIN_BRUSH_SECTIONS.map((s) => s.id)).toEqual([
      'pen',
      'sketch',
      'brush',
      'blend',
      'natural-paint',
      'eraser',
    ]);
    expect(countsByCategory.get('pen')).toBe(13);
    expect(countsByCategory.get('sketch')).toBe(12);
    expect(countsByCategory.get('brush')).toBe(12);
    expect(countsByCategory.get('blend')).toBe(7);
    expect(countsByCategory.get('natural-paint')).toBe(14);
    expect(countsByCategory.get('eraser')).toBe(3);
    expect(countsByCategory.has('texture-fx')).toBe(false);

    for (const section of BUILTIN_BRUSH_SECTIONS) {
      expect(
        countsByCategory.get(section.id) ?? 0,
        `Category ${section.id} must be populated`
      ).toBeGreaterThan(0);
    }
  });

  it('guarantees every sculpted pro preset resolves a real non-circular tip cursor (SDF + SVG) and obeys dry-media/blender contracts', () => {
    expect(SCULPTED_PRO_PRESET_IDS).toHaveLength(32);

    // NEUTRAL_BRUSH_DEFAULTS must default blendTipsMode to 'normal' (no global Darken muddying)
    expect(NEUTRAL_BRUSH_DEFAULTS.blendTipsMode).toBe('normal');

    for (const id of SCULPTED_PRO_PRESET_IDS) {
      const def = BUILTIN_BRUSHES.find((b) => b.id === id);
      expect(def, `Preset ${id} must exist`).toBeDefined();
      expect(def!.settings.isRibbon, `${id} must not set isRibbon=true`).not.toBe(true);
      expect(
        Boolean(def!.tipGenerator || (def!.subTipGenerators && def!.subTipGenerators.length > 0)),
        `${id} must declare a procedural tipGenerator or subTipGenerators`
      ).toBe(true);

      if (def!.settings.thickness !== undefined) {
        expect(def!.settings.thickness, `${id} thickness must stay <= 1.0`).toBeLessThanOrEqual(1.0);
        expect(def!.settings.thickness, `${id} thickness must stay >= 0.1`).toBeGreaterThanOrEqual(0.1);
      }

      // Paired surfaceTextureId <-> paperTextureGenerator invariant
      if (def!.settings.surfaceTextureId) {
        expect(
          typeof def!.paperTextureGenerator,
          `${id} with surfaceTextureId must pair paperTextureGenerator`
        ).toBe('function');
      }

      const effective = getEffectiveBrushSettings(id);
      if (id === 'blender-marker-chisel') {
        expect(effective.blendTipsMode, 'Chisel Marker explicitly uses darken layering').toBe('darken');
      } else {
        expect(effective.blendTipsMode, `${id} must blend tips normally`).toBe('normal');
      }

      const cfg = getBuiltinBrushConfig(id);
      expect(cfg, `${id} getBuiltinBrushConfig`).not.toBeNull();
      expect(cfg!.customTipDataUrl, `${id} customTipDataUrl`).toBeTruthy();
      expect(cfg!.customTipImage, `${id} customTipImage`).toBeTruthy();

      const resolvedImg = resolveBrushTipImage(cfg!);
      expect(resolvedImg, `${id} resolveBrushTipImage`).toBeDefined();
      expect(resolvedImg!.complete).toBe(true);

      // Native DX12 GPU SDF cursor extraction
      const sdfShape = getBrushTipCursorShape(resolvedImg!);
      expect(sdfShape, `${id} must produce a non-null TipCursorShape`).not.toBeNull();
      expect(sdfShape!.width).toBe(140); // 128 + 6*2 pad
      expect(sdfShape!.height).toBe(140);

      // DOM SVG Marching Squares cursor outline extraction
      const svgOutline = getBrushTipOutline(resolvedImg!);
      expect(svgOutline, `${id} must produce a non-null SVG TipOutline`).not.toBeNull();
      expect(svgOutline!.path.startsWith('M '), `${id} SVG path must start with M`).toBe(true);
      expect(svgOutline!.path.includes('Z'), `${id} SVG path must contain closed loops`).toBe(true);

      // Verify measurably non-circular silhouette geometry
      const metrics = analyzeSdfSilhouette(sdfShape!.width, sdfShape!.height, sdfShape!.sdf);
      expect(metrics.insideCount, `${id} SDF interior texel count`).toBeGreaterThanOrEqual(250);
      const isDistinctlyNonCircular =
        metrics.radialCV >= 0.06 || metrics.aspect >= 1.25 || metrics.islands >= 2;
      expect(
        isDistinctlyNonCircular,
        `${id} silhouette looks too circular: radialCV=${metrics.radialCV.toFixed(3)}, aspect=${metrics.aspect.toFixed(2)}, islands=${metrics.islands}, fillRatio=${metrics.fillRatio.toFixed(2)}`
      ).toBe(true);
    }

    // Verify every Sketch preset enables pressure-to-tooth height physics
    for (const sketchBrush of BUILTIN_BRUSHES.filter((b) => b.category === 'sketch')) {
      expect(sketchBrush.settings.paperTextureMode, `${sketchBrush.id} mode`).toBe('height');
      expect(sketchBrush.settings.paperTextureEmphasizeDensity, `${sketchBrush.id} emphasizeDensity`).toBe(true);
      expect(sketchBrush.settings.surfaceTextureId, `${sketchBrush.id} surface`).toBeTruthy();
    }

    // Verify tooth-preserving dry-media blenders match Track A Rust trigger contract
    for (const dryBlenderId of ['chalk-grain-blender', 'charcoal-paper-tortillon', 'chamois-soft-blush']) {
      const cfg = getBuiltinBrushConfig(dryBlenderId)!;
      expect(cfg.colorMixing, `${dryBlenderId} colorMixing`).toBe(true);
      expect(cfg.useBlur, `${dryBlenderId} useBlur`).toBe(false);
      expect(cfg.amountOfPaint, `${dryBlenderId} amountOfPaint`).toBeLessThan(0.15);
      expect(cfg.grain, `${dryBlenderId} grain`).toBeGreaterThan(0.25);
      expect(cfg.surfaceTextureId, `${dryBlenderId} surfaceTextureId`).toBeTruthy();
      expect(cfg.paperTextureMode, `${dryBlenderId} paperTextureMode`).toBe('height');
      expect(cfg.paperTextureEmphasizeDensity, `${dryBlenderId} emphasizeDensity`).toBe(true);
    }

    // Verify all Natural Paint oil/impasto presets stay within matte-satin gloss <= 0.36
    for (const np of BUILTIN_BRUSHES.filter((b) => b.category === 'natural-paint')) {
      if (np.settings.impasto?.enabled) {
        expect(
          np.settings.impasto.gloss,
          `${np.id} gloss should remain tasteful matte-satin <= 0.36`
        ).toBeLessThanOrEqual(0.36);
      }
    }
  }, 20_000);

  it('verifies all procedural tip families (v5 + 14 new v6 families) and all 11 built-in 1024px surfaces', () => {
    const allGenerators: Array<{ name: string; fn: () => string }> = [
      { name: 'chisel-marker', fn: generateChiselMarkerTip },
      { name: 'ink-rough-nib', fn: generateRoughInkNibTip },
      { name: 'clean-liner-drop', fn: generateCleanLinerDropTip },
      { name: 'academic-charcoal-stick', fn: generateAcademicCharcoalStickTip },
      { name: 'dry-chalk-wedge', fn: generateDryChalkWedgeTip },
      { name: 'silky-graphite-tip', fn: generateSilkyGraphiteTip },
      { name: 'clay-strip-planar', fn: generateClayStripPlanarTip },
      { name: 'half-hard-wedge', fn: generateHalfHardWedgeTip },
      { name: 'craggy-rock-v0', fn: () => generateCraggyRockSubTip(0) },
      { name: 'craggy-rock-v1', fn: () => generateCraggyRockSubTip(1) },
      { name: 'craggy-rock-v2', fn: () => generateCraggyRockSubTip(2) },
      { name: 'solar-mist-cloud-v0', fn: () => generateSolarMistCloudSubTip(0) },
      { name: 'solar-mist-cloud-v1', fn: () => generateSolarMistCloudSubTip(1) },
      { name: 'solar-mist-cloud-v2', fn: () => generateSolarMistCloudSubTip(2) },
      { name: 'ember-spatter-v0', fn: () => generateEmberSpatterSubTip(0) },
      { name: 'ember-spatter-v1', fn: () => generateEmberSpatterSubTip(1) },
      { name: 'ember-spatter-v2', fn: () => generateEmberSpatterSubTip(2) },
      { name: 'velvet-airbrush', fn: generateVelvetAirbrushTip },
      { name: 'feathered-wing-mop', fn: generateFeatheredWingMopTip },
      { name: 'gilded-trowel-knife', fn: generateGildedTrowelKnifeTip },
      { name: 'tortillon-stump', fn: generateTortillonStumpTip },
      // 14 new v6 sculpted tip families
      { name: 'dusty-sidewalk-chalk-v0', fn: () => generateDustySidewalkChalkSubTip(0) },
      { name: 'dusty-sidewalk-chalk-v1', fn: () => generateDustySidewalkChalkSubTip(1) },
      { name: 'dusty-sidewalk-chalk-v2', fn: () => generateDustySidewalkChalkSubTip(2) },
      { name: 'compressed-pastel', fn: generateCompressedPastelTip },
      { name: 'square-conte-chalk', fn: generateSquareConteChalkTip },
      { name: 'broad-chalk-layin-v0', fn: () => generateBroadChalkLayinSubTip(0) },
      { name: 'broad-chalk-layin-v1', fn: () => generateBroadChalkLayinSubTip(1) },
      { name: 'broad-chalk-layin-v2', fn: () => generateBroadChalkLayinSubTip(2) },
      { name: 'chamois-chalk-blender', fn: generateChamoisChalkBlenderTip },
      { name: 'mechanical-lead-03', fn: generateMechanicalLead03Tip },
      { name: 'fine-hb-graphite', fn: generateFineHbGraphiteTip },
      { name: 'soft-2b-broad-lead-v0', fn: () => generateSoft2bBroadLeadSubTip(0) },
      { name: 'soft-2b-broad-lead-v1', fn: () => generateSoft2bBroadLeadSubTip(1) },
      { name: 'soft-2b-broad-lead-v2', fn: () => generateSoft2bBroadLeadSubTip(2) },
      { name: 'conte-wax-pencil', fn: generateConteWaxPencilTip },
      { name: 'portrait-hog-flat', fn: generatePortraitHogFlatTip },
      { name: 'linen-scumble-tuft-v0', fn: () => generateLinenScumbleTuftSubTip(0) },
      { name: 'linen-scumble-tuft-v1', fn: () => generateLinenScumbleTuftSubTip(1) },
      { name: 'linen-scumble-tuft-v2', fn: () => generateLinenScumbleTuftSubTip(2) },
      { name: 'feathered-hair-wisp', fn: generateFeatheredHairWispTip },
      { name: 'gouache-bright-chisel', fn: generateGouacheBrightChiselTip },
      { name: 'fude-bristle', fn: generateFudeBristleTip },
      { name: 'organic-sponge-stipple-v0', fn: () => generateOrganicSpongeStippleSubTip(0) },
      { name: 'organic-sponge-stipple-v1', fn: () => generateOrganicSpongeStippleSubTip(1) },
      { name: 'organic-sponge-stipple-v2', fn: () => generateOrganicSpongeStippleSubTip(2) },
    ];

    for (const gen of allGenerators) {
      const url = gen.fn();
      expect(url, `${gen.name} data URL`).toBeTruthy();
      const bmp = rasterizer.bitmaps.get(url);
      expect(bmp, `${gen.name} bitmap`).toBeDefined();
      expect(bmp!.width).toBe(256);
      expect(bmp!.height).toBe(256);

      const img = new Image();
      img.src = url;
      const shape = getBrushTipCursorShape(img);
      const outline = getBrushTipOutline(img);
      expect(shape, `${gen.name} SDF cursor`).not.toBeNull();
      expect(outline, `${gen.name} SVG outline`).not.toBeNull();

      const m = analyzeSdfSilhouette(shape!.width, shape!.height, shape!.sdf);
      expect(m.insideCount, `${gen.name} insideCount`).toBeGreaterThanOrEqual(250);
      expect(
        m.radialCV >= 0.06 || m.aspect >= 1.25 || m.islands >= 2,
        `${gen.name} must be non-circular (cv=${m.radialCV.toFixed(3)}, aspect=${m.aspect.toFixed(2)}, islands=${m.islands})`
      ).toBe(true);

      // Spatter tips MUST preserve multiple chunky islands after removeTinyIslands(..., 4)
      if (gen.name.startsWith('ember-spatter-')) {
        expect(m.islands, `${gen.name} must preserve >= 4 spatter anchor islands`).toBeGreaterThanOrEqual(4);
      }

      // Academic charcoal & dusty sidewalk chalk must preserve bar + chunky crumbs
      if (gen.name === 'academic-charcoal-stick' || gen.name.startsWith('dusty-sidewalk-chalk-')) {
        expect(m.islands, `${gen.name} should keep bar + crumbs`).toBeGreaterThanOrEqual(3);
      }

      // Woven-Linen Dry Scumble pads must stay a single continuous dry-bristle pad (zero polka-dot islands)
      if (gen.name.startsWith('linen-scumble-tuft-')) {
        expect(m.islands, `${gen.name} must be a continuous pad without detached dot islands`).toBe(1);
      }

      // Directional flat/bright tips must span tall along Y (perpendicular to +X stroke travel)
      if (gen.name === 'portrait-hog-flat' || gen.name === 'gouache-bright-chisel') {
        let minX = 256, maxX = -1, minY = 256, maxY = -1;
        for (let y = 0; y < 256; y++) {
          for (let x = 0; x < 256; x++) {
            if (bmp!.data[(y * 256 + x) * 4 + 3] >= 38) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        const spanX = maxX - minX + 1;
        const spanY = maxY - minY + 1;
        expect(spanY, `${gen.name} must span wider along Y than X for direction alignment`).toBeGreaterThan(
          spanX * 1.35
        );
      }
    }

    // Verify preset visual audit regressions stay locked
    const gouacheCfg = getBuiltinBrushConfig('comfy-flat-gouache')!;
    expect(gouacheCfg.dualBrush).not.toBe(true);
    const pencil2bCfg = getBuiltinBrushConfig('sketch-pencil-2b')!;
    expect(pencil2bCfg.thicknessSensor).toBeUndefined();
    expect(pencil2bCfg.opacitySensor?.tiltMin).toBeGreaterThanOrEqual(0.55);

    // Half-hard wedge asymmetry invariant: crisp edge on -Y, soft feathered tail on +Y
    const halfHardUrl = generateHalfHardWedgeTip();
    const halfHardBmp = rasterizer.bitmaps.get(halfHardUrl)!;
    const cx = 128;
    let topEdgeIdx = -1;
    let botEdgeIdx = -1;
    for (let y = 0; y < 256; y++) {
      const a = halfHardBmp.data[(y * 256 + cx) * 4 + 3];
      if (a >= 38 && topEdgeIdx === -1) topEdgeIdx = y;
      if (a >= 38) botEdgeIdx = y;
    }
    expect(topEdgeIdx).toBeGreaterThan(10);
    expect(botEdgeIdx).toBeGreaterThan(topEdgeIdx + 40);
    const alphaNearTop = halfHardBmp.data[((topEdgeIdx + 6) * 256 + cx) * 4 + 3];
    const alphaNearBot = halfHardBmp.data[((botEdgeIdx - 6) * 256 + cx) * 4 + 3];
    expect(alphaNearTop).toBeGreaterThan(200);
    expect(alphaNearBot).toBeLessThan(120);

    // Verify all 11 built-in 1024x1024 surfaces (including 4 new v6 surfaces) have rich dynamic range
    expect(SURFACE_TEXTURE_CATALOG).toHaveLength(11);
    const catalogIds = SURFACE_TEXTURE_CATALOG.map((s) => s.id);
    for (const reqId of ['sketch-tooth', 'sanded-pastel', 'portrait-linen', 'primed-panel'] as const) {
      expect(catalogIds).toContain(reqId);
    }
    for (const surf of SURFACE_TEXTURE_CATALOG) {
      const field = getSurfaceTextureHeightField(surf.id);
      expect(field.length, `${surf.id} 1024x1024 length`).toBe(1024 * 1024);
      let minV = 255;
      let maxV = 0;
      for (let i = 0; i < field.length; i += 17) {
        if (field[i] < minV) minV = field[i];
        if (field[i] > maxV) maxV = field[i];
      }
      expect(maxV - minV, `${surf.id} dynamic range`).toBeGreaterThanOrEqual(110);
    }
  }, 20_000);

  it('migrates schema v5/v6 -> v7 cleanly while preserving custom brushes and unmodified core pens', () => {
    expect(BUILTIN_PRESET_SCHEMA_VERSION).toBe(7);

    // Every legacy redirect target must point to a real current built-in preset
    const builtinIdSet = new Set<string>(BUILTIN_BRUSHES.map((b) => b.id));
    for (const [legacyId, targetId] of Object.entries(LEGACY_PRESET_ID_MAP)) {
      expect(
        builtinIdSet.has(targetId),
        `LEGACY_PRESET_ID_MAP['${legacyId}'] -> '${targetId}' must exist in BUILTIN_BRUSHES`
      ).toBe(true);
      expect(migrateLegacyPresetId(legacyId)).toBe(targetId);
    }

    // Verify v5 & v6 retired IDs migrate cleanly
    expect(migrateLegacyPresetId('silky-sketcher')).toBe('hb-graphite-pencil');
    expect(migrateLegacyPresetId('blender-textured-pencil')).toBe('sketch-pencil-2b');
    expect(migrateLegacyPresetId('blend-chalk-brush')).toBe('chalk-grain-blender');
    expect(migrateLegacyPresetId('linen-dry-scumble')).toBe('alla-prima-portrait-flat');
    expect(migrateLegacyPresetId('old-master-sfumato-glaze')).toBe('lost-and-found-wedge');
    expect(migrateLegacyPresetId('blender-paint-soft')).toBe('lost-and-found-wedge');
    expect(migrateLegacyPresetId('organic-sponge-stipple')).toBe('toned-chalk-scumble');
    expect(migrateLegacyPresetId('craggy-rock-concept')).toBe('blender-clay-strip-planar');
    expect(migrateLegacyPresetId('eclipse-smoke-mist')).toBe('feathered-soften-mop');
    expect(migrateLegacyPresetId('ember-dust-spatter')).toBe('splash-speed-rake');
    expect(migrateLegacyPresetId('raw-canvas-scumble')).toBe('alla-prima-portrait-flat');
    expect(migrateLegacyPresetId('dry-chalk-dust-veil')).toBe('toned-chalk-scumble');

    // Simulate an existing v6 user with custom brush edits, untouched core pen, and removed v6 presets
    localStorage.setItem('ink_studio_brush_preset_schema_v', '6');
    localStorage.setItem(
      STORAGE_KEY_SETTINGS,
      JSON.stringify({
        'csp-user-favorite-brush': { size: 77, opacity: 0.85 },
        'inkb-imported-pencil': { size: 19, hardness: 0.7 },
        'g-pen': { size: 22, stabilization: 15 },
        'clean-lineart-inker': { size: 14, stabilization: 20 },
        'alla-prima-portrait-flat': { size: 42 },
        'linen-dry-scumble': { size: 60 },
        'old-master-sfumato-glaze': { size: 95 },
        'blender-paint-soft': { size: 68 },
        'organic-sponge-stipple': { size: 76 },
        'craggy-rock-concept': { size: 96 },
        'eclipse-smoke-mist': { size: 120 },
        'ember-dust-spatter': { size: 88 },
        'raw-canvas-scumble': { size: 90 },
        'dry-chalk-dust-veil': { size: 100 },
      })
    );

    const loaded = loadAllSavedBrushSettings();

    // Schema bumped to v7
    expect(localStorage.getItem('ink_studio_brush_preset_schema_v')).toBe('7');

    // User custom brushes and surviving built-in tweaks are 100% preserved!
    expect(loaded['csp-user-favorite-brush']).toEqual({ size: 77, opacity: 0.85 });
    expect(loaded['inkb-imported-pencil']).toEqual({ size: 19, hardness: 0.7 });
    expect(loaded['g-pen']).toEqual({ size: 22, stabilization: 15 });
    expect(loaded['clean-lineart-inker']).toEqual({ size: 14, stabilization: 20 });
    expect(loaded['alla-prima-portrait-flat']).toEqual({ size: 42 });

    // Removed v6 presets are cleanly purged
    expect(loaded['linen-dry-scumble']).toBeUndefined();
    expect(loaded['old-master-sfumato-glaze']).toBeUndefined();
    expect(loaded['blender-paint-soft']).toBeUndefined();
    expect(loaded['organic-sponge-stipple']).toBeUndefined();
    expect(loaded['craggy-rock-concept']).toBeUndefined();
    expect(loaded['eclipse-smoke-mist']).toBeUndefined();
    expect(loaded['ember-dust-spatter']).toBeUndefined();
    expect(loaded['raw-canvas-scumble']).toBeUndefined();
    expect(loaded['dry-chalk-dust-veil']).toBeUndefined();
  });
});
