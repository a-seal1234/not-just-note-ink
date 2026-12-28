import { describe, it, expect } from 'vitest';
import { BUILTIN_BRUSHES, getBuiltinBrushConfig } from '../presetBrushes';
import {
  buildNativeBrushConfigPayload,
  canNativeEngineHandleBrush,
} from '../nativeEngineBridge';
import {
  DEFAULT_BRISTLE_SETTINGS,
  DEFAULT_IMPASTO_SETTINGS,
  DEFAULT_NATURAL_PAINT_SETTINGS,
  type BrushSettings,
} from '../../types/editor';

// Must match `NATURAL_PAINT_PRESET_IDS` in crates/ink-engine/src/phase5_tests/natural_paint_presets.rs
const NATURAL_PAINT_PRESET_IDS = [
  'impasto-bristle-oil',
  'wet-mixing-filbert',
  'dry-bristle-rake',
  'heavy-body-acrylic',
  'palette-knife-impasto',
  'velvet-gouache',
  'granulating-watercolor',
  'oil-bristle-blender',
  'pastel-stick-canvas',
  'wide-hog-flat-oil',
  'splayed-fan-foliage',
  'sumi-ink-wash-natural',
  'matte-casein-tempera',
  'gilded-trowel-knife',
];

describe('Phase 5: 100% Native Rust + wgpu Brush Routing & Serialization', () => {
  const rasterLayer = { type: 'raster' as const, locked: false, visible: true };
  const vectorLayer = { type: 'vector' as const, locked: false, visible: true };

  it('routes 100% of built-in brush presets natively on raster layers and mask mode', () => {
    expect(BUILTIN_BRUSHES.map((b) => b.id)).toEqual([
      // Pen (13)
      'g-pen',
      'real-g-pen',
      'textured-pen',
      'rough-pen',
      'dot-pen',
      'calligraphy',
      'clean-lineart-inker',
      'blender-ink-rough',
      'blender-marker-chisel',
      'blender-marker-bold',
      'maru-pen',
      'monoline-fineliner',
      'fude-brush-pen',
      // Sketch (12)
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
      // Brush (12)
      'soft-airbrush',
      'hard-round',
      'soft-round-brush',
      'flat-cel-color',
      'alla-prima-portrait-flat',
      'classical-impasto-filbert',
      'comfy-flat-gouache',
      'silky-hair-wisp',
      'blender-clay-strip-planar',
      'lost-and-found-wedge',
      'splash-speed-rake',
      'kolinsky-detail-sable',
      // Blend (7)
      'simple-blender',
      'chalk-grain-blender',
      'charcoal-paper-tortillon',
      'chamois-soft-blush',
      'feathered-soften-mop',
      'blender-oil-smear',
      'hair-fur-rake-smudge',
      // Natural Paint (14)
      ...NATURAL_PAINT_PRESET_IDS,
      // Eraser (3)
      'tool-eraser',
      'soft-eraser',
      'kneaded-eraser',
    ]);
    for (const preset of BUILTIN_BRUSHES) {
      const cfg = getBuiltinBrushConfig(preset.id);
      const bs: BrushSettings = {
        size: 24,
        minSizeFactor: 0.2,
        color: '#112233',
        opacity: 1,
        flow: 1,
        spacing: 0.1,
        hardness: 0.9,
        usePressure: true,
        smoothing: true,
        stabilization: 0,
        preset: preset.id,
        ...cfg,
      };
      const tool = preset.category === 'eraser' ? 'eraser' : 'brush';
      expect(canNativeEngineHandleBrush(tool, bs, rasterLayer, false)).toBe(true);
      expect(canNativeEngineHandleBrush(tool, bs, rasterLayer, true)).toBe(true);
      expect(canNativeEngineHandleBrush(tool, bs, vectorLayer, false)).toBe(false);
    }
  });

  it('serializes all Phase 5 Natural Paint, Bristle, Impasto, Ribbon, and Color Mixing fields for ink-engine', async () => {
    const cfg = getBuiltinBrushConfig('g-pen');

    const bs: BrushSettings = {
      size: 64,
      minSizeFactor: 0.15,
      color: '#1d4ed8',
      opacity: 0.95,
      flow: 0.9,
      spacing: 0.08,
      hardness: 0.8,
      usePressure: true,
      smoothing: true,
      stabilization: 4,
      preset: 'g-pen',
      ...cfg,
      renderMode: 'bristle-ribbon',
      bristle: { ...DEFAULT_BRISTLE_SETTINGS },
      naturalPaint: { ...DEFAULT_NATURAL_PAINT_SETTINGS },
      impasto: { ...DEFAULT_IMPASTO_SETTINGS, enabled: true },
      colorMixing: true,
      perceptualMixing: true,
      mixGroundColor: true,
      mixingMode: 'impasto_mix',
      isRibbon: false,
      ribbonRepeatMode: 'reverse',
      useBlur: true,
      blurStrength: 0.4,
    };

    const payload = await buildNativeBrushConfigPayload('brush', bs, '#1d4ed8', '#facc15', false);
    expect(payload.presetKey).toBe('g-pen');
    expect(payload.colorMixing).toBe(true);
    expect(payload.perceptualMixing).toBe(true);
    expect(payload.mixGroundColor).toBe(true);
    expect(payload.mixingMode).toBe('impasto_mix');
    expect(payload.ribbonRepeatMode).toBe('reverse');
    expect(payload.useBlur).toBe(true);
    expect(payload.blurStrength).toBeCloseTo(0.4, 4);
    expect(payload.bristle).toBeTruthy();
    expect(payload.naturalPaint).toBeTruthy();
    expect(payload.impasto).toBeTruthy();
    expect((payload.impasto as Record<string, unknown>).enabled).toBe(true);
  });

  it('serializes every built-in Natural Paint preset as a native bristle-ribbon brush', async () => {
    for (const id of NATURAL_PAINT_PRESET_IDS) {
      const def = BUILTIN_BRUSHES.find((b) => b.id === id);
      expect(def, id).toBeTruthy();
      expect(def!.category).toBe('natural-paint');
      const cfg = getBuiltinBrushConfig(id)!;
      const s = def!.settings;
      const bs: BrushSettings = {
        size: 24,
        minSizeFactor: 0.2,
        color: '#112233',
        opacity: 1,
        flow: 1,
        spacing: 0.1,
        hardness: 0.9,
        usePressure: true,
        smoothing: true,
        stabilization: 0,
        preset: id,
        ...cfg,
      };
      const payload = await buildNativeBrushConfigPayload('brush', bs, '#112233', '#ffffff', false);
      expect(payload.presetKey, id).toBe(id);
      expect(['bristle-ribbon', 'bristle-hybrid']).toContain(payload.renderMode);
      expect(payload.renderMode, id).toBe(s.renderMode);
      expect(payload.size, id).toBe(s.size);
      expect(payload.mixingMode, id).toBe(s.mixingMode);
      expect(payload.surfaceTextureId, id).toBe(s.surfaceTextureId);
      expect(payload.grainMappingMode, id).toBe('canvas-locked');
      expect(payload.textureDensity, id).toBe(s.textureDensity);
      const bristle = payload.bristle as Record<string, unknown>;
      expect(bristle.profile, id).toBe(s.bristle!.profile);
      expect(bristle.count, id).toBe(s.bristle!.count);
      const np = payload.naturalPaint as Record<string, unknown>;
      expect(np.enabled, id).toBe(true);
      expect(np.paintLoad, id).toBe(s.naturalPaint!.paintLoad);
      expect(np.dryBrush, id).toBe(s.naturalPaint!.dryBrush);
      const imp = payload.impasto as Record<string, unknown>;
      expect(imp.enabled, id).toBe(s.impasto!.enabled);
      expect(imp.depth, id).toBe(s.impasto!.depth);
    }
  });
});
