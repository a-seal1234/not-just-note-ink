import { describe, it, expect } from 'vitest';
import { parseSutExtractedData, ribbonRepeatModeFromOrder } from '../sutParser';
import { buildNativeBrushConfigPayload } from '../nativeEngineBridge';
import type { BrushSettings, CspBrush } from '../../types/editor';

// Real Variant BLOBs copied from CSP brushes:
// "Random" with a -100% minimum (the usual color-jitter effector, e.g. BrushHueChangeEffector).
const RANDOM_EFFECTOR_HEX =
  '00000030000000F000000080000000000000006400000000FFFFFF9C000000000000000000000000000001F400000000';
// Pen pressure with a 2-point curve (a BrushValueChangeEffector from a real brush).
const PRESSURE_EFFECTOR_HEX =
  '00000030000000F000000010000000000000006400000000FFFFFF9C000000000000002C00000000000001F4' +
  '000000000000000C000000020000001000000000000000003FF00000000000003FF00000000000000000000000000000';

function hexBlob(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Builds a .sut extract from real CSP Variant column names (case as stored in the file). */
function parseSut(columns: Record<string, unknown>): Promise<CspBrush> {
  return parseSutExtractedData({
    nodeName: 'SUT field parity',
    variantId: 1,
    variantValues: new Map(Object.entries(columns).map(([k, v]) => [k.toLowerCase(), v])),
    materials: [],
  });
}

describe('.sut fields reach the brush (real CSP column names)', () => {
  it('spray: particle size, link, density, bias → deviation, direction and its random amount', async () => {
    // Values of the bundled "Grass" brush.
    const brush = await parseSut({
      BrushSize: 250,
      BrushUseSpray: 1,
      BrushSpraySize: 149.99999999999997,
      BrushSpraySizeUnit: 0,
      BrushSpraySizeSyncBrushSize: 1,
      BrushSprayDensity: 2,
      BrushSprayBias: 50,
      BrushRotationInSpray: 0,
      BrushRotationEffectorInSpray: 129,
      BrushRotationRandomInSpray: 0,
    });
    const spray = brush.spray!;
    expect(spray.enabled).toBe(true);
    expect(spray.particleSize).toBeCloseTo(150, 5);
    expect(spray.linkSize).toBe(true);
    expect(spray.density).toBe(2);
    expect(spray.bias).toBeCloseTo(0.5, 5);
    // CSP: higher bias gathers particles at the center = negative engine deviation.
    expect(spray.deviation).toBeCloseTo(-0.5, 5);
    expect(spray.direction).toBe(0);
    expect(spray.directionDynamics).toBe('random');
    expect(spray.directionRandom).toBe(0);
  });

  it('spray: a fixed particle direction stays fixed instead of falling back to random', async () => {
    const brush = await parseSut({
      BrushUseSpray: 1,
      BrushSpraySize: 10,
      BrushSprayDensity: 5,
      BrushSprayBias: 0,
      BrushRotationInSpray: 45,
      BrushRotationEffectorInSpray: 3,
      BrushRotationRandomInSpray: 100,
    });
    expect(brush.spray!.directionDynamics).toBe('none');
    expect(brush.spray!.direction).toBe(45);
    expect(brush.spray!.directionRandom).toBe(1);
  });

  it('color jitter per brush tip: amounts and effector sensors', async () => {
    const brush = await parseSut({
      BrushChangePatternColor: 1,
      BrushHueChange: 180,
      BrushHueChangeEffector: hexBlob(RANDOM_EFFECTOR_HEX),
      BrushSaturationChange: 20,
      BrushValueChange: -10,
      BrushValueChangeEffector: hexBlob(PRESSURE_EFFECTOR_HEX),
      BrushSubColor: 40,
      BrushChangeStrokeColor: 0,
    });
    const dyn = brush.dynamics!;
    expect(dyn.colorJitterEnabled).toBe(true);
    expect(dyn.colorJitterPerStroke).toBeFalsy();
    expect(dyn.hueJitter).toBeCloseTo(0.5, 5); // 180° of the 360° range
    expect(dyn.saturationJitter).toBeCloseTo(0.2, 5);
    // Driven by pressure without Random: a fixed shift with its sign, not a jitter
    expect(dyn.brightnessJitter).toBe(0);
    expect(dyn.brightnessShift).toBeCloseTo(-0.1, 5);
    expect(dyn.foregroundBackgroundJitter).toBeCloseTo(0.4, 5);
    expect(dyn.hueJitterSensor?.useRandom).toBe(true);
    expect(dyn.luminanceJitterSensor?.usePressure).toBe(true);
  });

  it('color jitter per stroke uses the stroke amounts', async () => {
    const brush = await parseSut({
      BrushChangePatternColor: 0,
      BrushHueChange: 200, // per-tip amount, ignored while per-tip is off
      BrushChangeStrokeColor: 1,
      BrushStrokeHueChange: 90,
      BrushStrokeSaturationChange: 10,
      BrushStrokeValueChange: 0,
      BrushStrokeSubColor: 0,
    });
    const dyn = brush.dynamics!;
    expect(dyn.colorJitterEnabled).toBe(true);
    expect(dyn.colorJitterPerStroke).toBe(true);
    expect(dyn.hueJitter).toBeCloseTo(0.25, 5);
    expect(dyn.saturationJitter).toBeCloseTo(0.1, 5);
  });

  it('color jitter stays off when both CSP switches are off, even with amounts set', async () => {
    const brush = await parseSut({
      BrushChangePatternColor: 0,
      BrushValueChange: 15,
      BrushChangeStrokeColor: 0,
    });
    expect(brush.dynamics?.colorJitterEnabled ?? false).toBe(false);
  });

  it('ribbon repeat method comes from the tip order of ribbon brushes', async () => {
    expect(ribbonRepeatModeFromOrder(0)).toBe('repeat');
    expect(ribbonRepeatModeFromOrder(1)).toBe('reverse');
    expect(ribbonRepeatModeFromOrder(2)).toBe('once');
    expect(ribbonRepeatModeFromOrder(3)).toBe('repeat'); // random has no ribbon form

    const once = await parseSut({ BrushRibbon: 1, BrushPatternOrderType: 2 });
    expect(once.isRibbon).toBe(true);
    expect(once.ribbonRepeatMode).toBe('once');
    const plain = await parseSut({ BrushRibbon: 0, BrushPatternOrderType: 2 });
    expect(plain.ribbonRepeatMode).toBeUndefined();
  });
});

describe('.sut fields reach the native engine payload', () => {
  it('an image named as a tip is the tip, also when it is marked as paper texture', async () => {
    const path = '.:12:34:aaaaaaaaaa-bbbb-cccc-dddd-eeeeeeeeee';
    const blob = new TextEncoder().encode(path);
    const png = new Uint8Array(33);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const parse = (columns: Record<string, unknown>) =>
      parseSutExtractedData({
        nodeName: 'Paper as tip',
        variantId: 1,
        variantValues: new Map(Object.entries(columns).map(([k, v]) => [k.toLowerCase(), v])),
        materials: [
          {
            pwId: '1',
            originalPath: '',
            catalogPath: path,
            fileData: new Uint8Array(),
            decodedPng: png,
            width: 8,
            height: 8,
            isPaperTexture: true,
            decodedFromLayer: true,
          },
        ],
      });
    const named = await parse({ BrushUsePatternImage: 1, BrushPatternImageArray: blob });
    expect(named.tipDataUrl).toMatch(/^data:image/);
    const dual = await parse({ UseDualBrush: 1, DualUsePatternImage: 1, DualPatternImageArray: blob });
    expect(JSON.stringify(dual)).toContain('data:image');
    // Nothing names it: a paper is never guessed to be the tip
    expect((await parse({ BrushUsePatternImage: 1 })).tipDataUrl).toBeUndefined();
  });

  it('sends angleSensor, spray direction sensor/random/deviation, jitter sensors and ribbonRepeatMode', async () => {
    const brush = await parseSut({
      BrushUseSpray: 1,
      BrushSpraySize: 20,
      BrushSprayDensity: 4,
      BrushSprayBias: 100,
      BrushRotationEffectorInSpray: 129,
      BrushRotationRandomInSpray: 50,
      BrushChangePatternColor: 1,
      BrushHueChange: 90,
      BrushHueChangeEffector: hexBlob(RANDOM_EFFECTOR_HEX),
      BrushValueChange: 10,
      BrushValueChangeEffector: hexBlob(PRESSURE_EFFECTOR_HEX),
      BrushRibbon: 1,
      BrushPatternOrderType: 1,
    });
    const bs = {
      size: 40,
      opacity: 1,
      flow: 1,
      hardness: 1,
      spacing: 0.1,
      angleSensor: { usePressure: true, pressureMin: 0.2 },
      spray: { ...brush.spray!, directionSensor: { useTilt: true } },
      dynamics: brush.dynamics,
      isRibbon: brush.isRibbon,
      ribbonRepeatMode: brush.ribbonRepeatMode,
    } as unknown as BrushSettings;

    const payload = await buildNativeBrushConfigPayload('brush', bs, '#000000', '#ffffff');

    const angle = payload.angleSensor as Record<string, unknown>;
    expect(angle.usePressure).toBe(true);
    expect(angle.pressureMin).toBe(0.2);

    const spray = payload.spray as Record<string, unknown>;
    expect(spray.particleSize).toBe(20);
    expect(spray.deviation).toBe(-1);
    expect(spray.directionDynamics).toBe('random');
    expect(spray.directionRandom).toBe(0.5);
    expect((spray.directionSensor as Record<string, unknown>).useTilt).toBe(true);

    const dyn = payload.dynamics as Record<string, unknown>;
    expect(dyn.colorJitterEnabled).toBe(true);
    expect(dyn.hueJitter).toBeCloseTo(0.25, 5);
    expect((dyn.hueJitterSensor as Record<string, unknown>).useRandom).toBe(true);
    expect((dyn.luminanceJitterSensor as Record<string, unknown>).usePressure).toBe(true);
    expect(dyn.saturationJitterSensor).toBeNull();

    expect(payload.isRibbon).toBe(true);
    expect(payload.ribbonRepeatMode).toBe('reverse');
  });

  it('brushes saved before this fix (bias only, no deviation) get the same spray spread', async () => {
    const bs = {
      size: 40,
      opacity: 1,
      flow: 1,
      hardness: 1,
      spacing: 0.1,
      spray: { enabled: true, size: 10, density: 5, bias: 0.5 },
    } as unknown as BrushSettings;
    const payload = await buildNativeBrushConfigPayload('brush', bs, '#000000', '#ffffff');
    const spray = payload.spray as Record<string, unknown>;
    expect(spray.deviation).toBe(-0.5);
    expect(spray.directionRandom).toBeNull();
    expect(spray.directionSensor).toBeNull();
  });
});
