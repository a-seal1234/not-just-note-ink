import { describe, it, expect } from 'vitest';
import {
  DUAL_BRUSH_COMPOSITE_MODES,
  combineDualBrushAlpha,
  combineDualBrushImageData,
  computeSecondaryBrushSize,
  dualBrushCompositeModeToIndex,
  resolveDualBrushConfig,
  scalePointsForSecondaryBrush,
} from '../dualBrushConfig';
import { canNativeEngineHandleBrush } from '../nativeEngineBridge';
import { parseSutExtractedData } from '../sutParser';
import type { BrushSettings, DualBrushCompositeMode } from '../../types/editor';

function makeBaseBrushSettings(overrides: Partial<BrushSettings> = {}): BrushSettings {
  return {
    size: 24,
    minSizeFactor: 0.25,
    color: '#111111',
    opacity: 1.0,
    flow: 1.0,
    spacing: 0.1,
    hardness: 1.0,
    usePressure: false,
    smoothing: false,
    stabilization: 0,
    ...overrides,
  };
}

describe('CSP Dual Brush Config, Combine Math & Phase 5 Native Routing', () => {
  describe('1. CspDualBrushConfig Resolution, Link Size & SUT Parser Population', () => {
    it('populates dualBrushConfig from SUT Dual* columns and dualVariantValues while keeping flat fields', async () => {
      const brush = await parseSutExtractedData({
        nodeName: 'CSP Dual Textured Charcoal',
        variantId: 42,
        variantValues: new Map<string, unknown>([
          ['brushsize', 50],
          ['usedualbrush', 1],
          ['dualbrushcompositemode', 12], // height (linear)
          ['dualbrushlinksize', 1],
          ['dualbrushhardness', 3], // 0.6
          ['dualbrushdensity', 70], // 0.7
          ['dualbrushfliph', 3], // random
          ['dualbrushflipv', 1], // alternate
          ['dualbrushpatternordertype', 4], // random-no-repeat
          ['dualbrushribbon', 1],
        ]),
        dualVariantValues: new Map<string, unknown>([
          ['brushsize', 25],
          ['brushinterval', 40], // 0.40
          ['brushthickness', 60], // 0.6
          ['brushverticalthicknes', 0], // horizontal -> thicknessVertical = true
          ['brushrotation', 45],
          ['brushrotationeffector', 67], // 0x43 = direction of line
        ]),
        materials: [],
      });

      expect(brush.dualBrush).toBe(true);
      expect(brush.dualBrushConfig).toBeDefined();
      expect(brush.dualBrushConfig!.enabled).toBe(true);
      expect(brush.dualBrushConfig!.compositeMode).toBe('height-linear');
      expect(brush.dualBrushConfig!.linkSizeWithMain).toBe(true);
      expect(brush.dualBrushConfig!.size).toBe(25);
      expect(brush.dualBrushConfig!.sizeRatio).toBeCloseTo(0.5, 4);
      expect(brush.dualBrushConfig!.spacing).toBeCloseTo(0.4, 4);
      expect(brush.dualBrushConfig!.thickness).toBeCloseTo(0.6, 4);
      expect(brush.dualBrushConfig!.thicknessVertical).toBe(true);
      expect(brush.dualBrushConfig!.hardness).toBeCloseTo(0.6, 4);
      expect(brush.dualBrushConfig!.density).toBeCloseTo(0.7, 4);
      expect(brush.dualBrushConfig!.angle).toBe(45);
      expect(brush.dualBrushConfig!.angleDynamics).toBe('direction');
      expect(brush.dualBrushConfig!.flipH).toBe('random');
      expect(brush.dualBrushConfig!.flipV).toBe('alternate');
      expect(brush.dualBrushConfig!.subTipOrder).toBe('random-no-repeat');
      expect(brush.dualBrushConfig!.isRibbon).toBe(true);
    });

    it('reads the Dual* column names Clip Studio 5 writes on the brush row', async () => {
      const brush = await parseSutExtractedData({
        nodeName: 'METALLIC 5',
        variantId: 7727,
        variantValues: new Map<string, unknown>([
          ['brushsize', 60],
          ['usedualbrush', 1],
          ['dualbrushcompositemode', 1],
          ['syncdualbrushsize', 1],
          ['dualsize', 446.8],
          ['dualsizeunit', 0],
          ['dualflow', 75],
          ['dualadjustflowbyinterval', 0],
          ['dualhardness', 100],
          ['dualinterval', 1],
          ['dualautointervaltype', 3],
          ['dualthickness', 80],
          ['dualverticalthicknes', 1],
          ['dualrotation', 30],
          ['dualrotationeffector', 131], // 0x83 = random
          ['dualrotationrandomscale', 50],
          ['dualpatternordertype', 3],
          ['dualpatternreversehorizontal', 2],
          ['dualpatternreversevertical', 2],
          ['dualribbon', 0],
        ]),
        materials: [],
      });

      expect(brush.dualBrushConfig).toMatchObject({
        linkSizeWithMain: true,
        size: 446.8,
        density: 0.75,
        adjustDensityByGap: false,
        hardness: 1,
        spacing: 0.04, // 3 = Narrow
        thickness: 0.8,
        thicknessVertical: false,
        angle: 30,
        angleDynamics: 'random',
        rotationRandomScale: 0.5,
        isRibbon: false,
      });
      expect(brush.dualBrushConfig!.sizeRatio).toBeCloseTo(446.8 / 60, 4);
      expect(brush.dualBrushConfig!.subTipOrder).toBeDefined();
      expect(brush.dualBrushConfig!.flipH).toBeDefined();
      expect(brush.dualBrushConfig!.flipV).toBeDefined();
    });

    it('keeps the dual brush on when it blends color (Apply RGB value)', async () => {
      const brush = await parseSutExtractedData({
        nodeName: 'WATER 3',
        variantId: 7445,
        variantValues: new Map<string, unknown>([
          ['brushsize', 26.5],
          ['usedualbrush', 1],
          ['changergbbydual', 1],
          ['dualsize', 102.47],
        ]),
        materials: [],
      });
      expect(brush.dualBrush).toBe(true);
      expect(brush.dualBrushConfig).toMatchObject({ enabled: true, blendColor: true, size: 102.47 });
      expect(resolveDualBrushConfig(brush as unknown as BrushSettings)).toMatchObject({ blendColor: true });
    });

    it('resolves legacy flat dual* fields cleanly and respects linkSizeWithMain', () => {
      const legacyBs = makeBaseBrushSettings({
        size: 40,
        dualBrush: true,
        dualBrushCompositeMode: 'subtract',
        dualSize: 16,
        dualSpacing: 0.75,
        dualAngle: 30,
        dualScatter: 0.4,
      });

      const cfg = resolveDualBrushConfig(legacyBs);
      expect(cfg).not.toBeNull();
      expect(cfg!.compositeMode).toBe('subtract');
      expect(cfg!.size).toBe(16);
      expect(cfg!.spacing).toBe(0.75);
      expect(cfg!.angle).toBe(30);
      expect(cfg!.scatter).toBe(0.4);

      const unlinkedSize = computeSecondaryBrushSize(80, {
        enabled: true,
        compositeMode: 'multiply',
        linkSizeWithMain: false,
        size: 16,
        sizeRatio: 0.4,
      });
      expect(unlinkedSize).toBeCloseTo(16, 4);

      const linkedSize = computeSecondaryBrushSize(80, {
        enabled: true,
        compositeMode: 'multiply',
        linkSizeWithMain: true,
        size: 16,
        sizeRatio: 0.4,
      });
      expect(linkedSize).toBeCloseTo(32, 4);

      const scaled = scalePointsForSecondaryBrush(
        [{ x: 10, y: 10, pressure: 1, width: 40 }],
        0.4,
        16
      );
      expect(scaled[0].width).toBeCloseTo(16, 4);
    });
  });

  describe('2. Exact CSP Dual Brush Combine Modes (Math & Raster)', () => {
    it('assigns unique GPU shader indices 0..14 to all 15 CSP Dual Brush composite modes', () => {
      const indices = DUAL_BRUSH_COMPOSITE_MODES.map((m) => dualBrushCompositeModeToIndex(m));
      expect(indices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    });

    it('evaluates exact combine semantics for every DualBrushCompositeMode', () => {
      for (const mode of DUAL_BRUSH_COMPOSITE_MODES) {
        expect(combineDualBrushAlpha(0, 1.0, mode)).toBe(0);
      }

      expect(combineDualBrushAlpha(0.8, 0.5, 'multiply')).toBeCloseTo(0.4, 5);
      expect(combineDualBrushAlpha(0.8, 0.5, 'darken')).toBeCloseTo(0.5, 5);
      expect(combineDualBrushAlpha(0.8, 0.5, 'subtract')).toBeCloseTo(0.3, 5);
      expect(combineDualBrushAlpha(0.8, 0.5, 'compare-density')).toBeCloseTo(0.8, 5);
      expect(combineDualBrushAlpha(0.5, 0.8, 'compare-density')).toBeCloseTo(0.8, 5);
      expect(combineDualBrushAlpha(0.8, 0.5, 'linear-burn')).toBeCloseTo(0.3, 5);
      expect(combineDualBrushAlpha(0.8, 0.5, 'color-burn')).toBeCloseTo(0.6, 5);
      expect(combineDualBrushAlpha(0.8, 0.0, 'color-burn')).toBe(0);
      expect(combineDualBrushAlpha(0.8, 0.5, 'overlay')).toBeCloseTo(0.8, 5);
      expect(combineDualBrushAlpha(0.4, 0.5, 'overlay')).toBeCloseTo(0.4, 5);
      expect(combineDualBrushAlpha(0.4, 0.2, 'overlay')).toBeCloseTo(0.16, 5);
      expect(combineDualBrushAlpha(0.8, 0.5, 'screen')).toBeCloseTo(0.9, 5);
      expect(combineDualBrushAlpha(0.5, 0.8, 'lighten')).toBeCloseTo(0.8, 5);
      expect(combineDualBrushAlpha(0.6, 0.5, 'hard-mix')).toBe(1.0);
      expect(combineDualBrushAlpha(0.4, 0.5, 'hard-mix')).toBe(0.0);
      expect(combineDualBrushAlpha(0.8, 0.5, 'normal')).toBeCloseTo(0.9, 5);

      expect(combineDualBrushAlpha(0.5, 0.25, 'add-glow')).toBeCloseTo(0.75, 5);
      expect(combineDualBrushAlpha(0.4, 0.5, 'color-dodge')).toBeCloseTo(0.8, 5);
      expect(combineDualBrushAlpha(0.5, 1, 'height-linear')).toBeCloseTo(0.4, 5);

      expect(combineDualBrushAlpha(0.4, 0.5, 'height')).toBe(0);
      expect(combineDualBrushAlpha(1.0, 0.0, 'height')).toBe(0);
      const heightMid = combineDualBrushAlpha(0.6, 0.5, 'height');
      expect(heightMid).toBeGreaterThan(0.1);
      expect(heightMid).toBeLessThan(0.9);
      expect(combineDualBrushAlpha(0.8, 0.6, 'height')).toBe(1.0);
    });

    it('renders distinct raster pixel outputs for multiply, subtract, darken, height, linear-burn, color-burn, and overlay', () => {
      const renderModeWithPartialDensity = (mode: DualBrushCompositeMode) => {
        const w = 64;
        const h = 64;
        const pData = new Uint8ClampedArray(w * h * 4);
        const sData = new Uint8ClampedArray(w * h * 4);
        const out = new Uint8ClampedArray(w * h * 4);

        for (let y = 10; y < 54; y++) {
          for (let x = 10; x < 54; x++) {
            const i = (y * w + x) * 4;
            pData[i] = 220;
            pData[i + 1] = 40;
            pData[i + 2] = 60;
            pData[i + 3] = Math.round(0.65 * 255);

            sData[i] = 255;
            sData[i + 1] = 255;
            sData[i + 2] = 255;
            sData[i + 3] = Math.round((y < 32 ? 0.45 : 0.9) * 255);
          }
        }
        combineDualBrushImageData(pData, sData, out, mode);
        const topAlpha = out[(20 * w + 32) * 4 + 3] / 255;
        const botAlpha = out[(42 * w + 32) * 4 + 3] / 255;
        const outsideAlpha = out[(2 * w + 2) * 4 + 3] / 255;
        return { topAlpha, botAlpha, outsideAlpha };
      };

      const mult = renderModeWithPartialDensity('multiply');
      const sub = renderModeWithPartialDensity('subtract');
      const dark = renderModeWithPartialDensity('darken');
      const height = renderModeWithPartialDensity('height');
      const linBurn = renderModeWithPartialDensity('linear-burn');
      const colBurn = renderModeWithPartialDensity('color-burn');
      const ov = renderModeWithPartialDensity('overlay');

      for (const r of [mult, sub, dark, height, linBurn, colBurn, ov]) {
        expect(r.outsideAlpha).toBe(0);
      }

      expect(mult.topAlpha).toBeCloseTo(0.65 * 0.45, 1);
      expect(mult.botAlpha).toBeCloseTo(0.65 * 0.9, 1);
      expect(sub.topAlpha).toBeCloseTo(0.2, 1);
      expect(sub.botAlpha).toBeCloseTo(0.0, 2);
      expect(dark.topAlpha).toBeCloseTo(0.45, 1);
      expect(dark.botAlpha).toBeCloseTo(0.65, 1);
      expect(linBurn.topAlpha).toBeCloseTo(0.1, 1);
      expect(linBurn.botAlpha).toBeCloseTo(0.55, 1);
      expect(colBurn.topAlpha).toBeCloseTo(1 - 0.35 / 0.45, 1);
      expect(colBurn.botAlpha).toBeCloseTo(1 - 0.35 / 0.9, 1);
      expect(height.topAlpha).toBeGreaterThan(linBurn.topAlpha + 0.1);
      expect(height.botAlpha).toBeCloseTo(1.0, 2);
      expect(ov.topAlpha).toBeCloseTo(1 - 2 * 0.35 * 0.55, 1);
      expect(ov.botAlpha).toBeCloseTo(1 - 2 * 0.35 * 0.1, 1);
    });
  });

  describe('3. Phase 5 100% Native Rust DX12 Dual-Brush Routing', () => {
    it('routes all dual-brush configs (including ribbon and color-mixing) natively to Rust DX12 ink-engine', () => {
      const dualBrushSettings = makeBaseBrushSettings({
        size: 24,
        spacing: 0.1,
        useGpu: true,
        dualBrush: true,
        dualBrushConfig: {
          enabled: true,
          compositeMode: 'height',
          size: 12,
          spacing: 1.5,
          hardness: 0.8,
          density: 0.9,
        },
      });
      const rasterLayer = { type: 'raster', locked: false, visible: true } as any;
      expect(canNativeEngineHandleBrush('brush', dualBrushSettings, rasterLayer, false)).toBe(true);
      expect(
        canNativeEngineHandleBrush(
          'brush',
          {
            ...dualBrushSettings,
            colorMixing: true,
            dualBrushConfig: { ...dualBrushSettings.dualBrushConfig!, isRibbon: true },
          },
          rasterLayer,
          false
        )
      ).toBe(true);
    });
  });
});
