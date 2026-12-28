import { describe, it, expect, vi } from 'vitest';
import {
  ACCENT_PIGMENTS,
  AppearanceConfig,
  BUILT_IN_ACCENT_PIGMENT_IDS,
  BUILT_IN_LOOK_PRESET_IDS,
  DEFAULT_APPEARANCE_CONFIG,
  INK_THEME_FORMAT_ID,
  INK_THEME_SCHEMA_VERSION,
  PICKER_LOOK_PRESET_IDS,
  createAppearanceFromPreset,
  sanitizeAppearanceConfig,
} from '../../types/appearance';
import {
  SemanticTokenKey,
  applyAppearanceTokens,
  getContrastRatio,
  getRelativeLuminance,
  hexToOklch,
  oklchToHex,
  oklchToRgb,
  parseHexColor,
  parseThemePreset,
  resolveAppearanceTokens,
  rgbToOklch,
  serializeThemePreset,
} from '../themeEngine';

function createMockRootElement() {
  const styles = new Map<string, string>();
  const attrs = new Map<string, string>();
  const setProperty = vi.fn((k: string, v: string) => {
    styles.set(k, v);
  });
  const setAttribute = vi.fn((k: string, v: string) => {
    attrs.set(k, v);
  });
  const element = {
    style: {
      setProperty,
      getPropertyValue: (k: string) => styles.get(k) ?? '',
    },
    setAttribute,
    getAttribute: (k: string) => attrs.get(k) ?? null,
  } as unknown as HTMLElement;
  return { element, styles, attrs, setProperty, setAttribute };
}

describe('OKLCH color math & WCAG luminance utilities', () => {
  it('converts achromatic OKLCH values cleanly with exact r === g === b', () => {
    expect(oklchToHex(0, 0, 0)).toBe('#000000');
    expect(oklchToHex(1, 0, 0)).toBe('#ffffff');
    expect(oklchToHex(0.2, 0, 0)).toBe('#161616');
    expect(oklchToHex(0.2435, 0, 0)).toBe('#202020');
    expect(oklchToHex(0.922, 0, 0)).toBe('#e5e5e5');

    for (const l of [0.1, 0.25, 0.45, 0.65, 0.85, 0.94]) {
      const rgb = oklchToRgb(l, 0, 123);
      expect(rgb.r).toBe(rgb.g);
      expect(rgb.g).toBe(rgb.b);
    }
  });

  it('gamut-maps out-of-sRGB chroma smoothly without producing NaN or out-of-range channels', () => {
    const samples = [
      oklchToRgb(0.7, 0.45, 30),
      oklchToRgb(0.92, 0.35, 145),
      oklchToRgb(0.15, 0.3, 260),
      oklchToRgb(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN),
    ];

    for (const rgb of samples) {
      expect(Number.isFinite(rgb.r)).toBe(true);
      expect(Number.isFinite(rgb.g)).toBe(true);
      expect(Number.isFinite(rgb.b)).toBe(true);
      expect(rgb.r).toBeGreaterThanOrEqual(0);
      expect(rgb.r).toBeLessThanOrEqual(255);
      expect(rgb.g).toBeGreaterThanOrEqual(0);
      expect(rgb.g).toBeLessThanOrEqual(255);
      expect(rgb.b).toBeGreaterThanOrEqual(0);
      expect(rgb.b).toBeLessThanOrEqual(255);
    }
  });

  it('round-trips sRGB <-> OKLCH accurately for neutral and chromatic studio pigments', () => {
    const hexes = ['#161616', '#202020', '#757575', '#e5e5e5', '#d65a47', '#5c93d1', '#6db17c'];
    for (const hex of hexes) {
      const orig = parseHexColor(hex)!;
      const oklch = rgbToOklch(orig);
      const back = oklchToRgb(oklch.l, oklch.c, oklch.h);
      expect(Math.abs(back.r - orig.r)).toBeLessThanOrEqual(1);
      expect(Math.abs(back.g - orig.g)).toBeLessThanOrEqual(1);
      expect(Math.abs(back.b - orig.b)).toBeLessThanOrEqual(1);
    }
  });

  it('computes exact WCAG 2.1 relative luminance and contrast ratios', () => {
    expect(getRelativeLuminance('#000000')).toBe(0);
    expect(getRelativeLuminance('#ffffff')).toBeCloseTo(1, 5);
    expect(getContrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 3);
    expect(getContrastRatio('#202020', '#202020')).toBeCloseTo(1, 5);
    expect(getContrastRatio('#e5e5e5', '#202020')).toBeGreaterThan(12);
  });
});

describe('Semantic OKLCH theme presets & contrast guardrails', () => {
  it('defaults to the Ink Noir 2.0 splash look (olive-black, cream text, jade accent)', () => {
    expect(DEFAULT_APPEARANCE_CONFIG.lookPreset).toBe('ink-noir');
    const resolved = resolveAppearanceTokens(DEFAULT_APPEARANCE_CONFIG);
    expect(resolved.colorScheme).toBe('dark');
    // Accent is exactly the splash progress-bar jade
    expect(resolved.tokens['--ui-accent']).toBe('#8fc2a6');
    // App background sits within a hair of the splash background (#080902)
    const voidRgb = parseHexColor(resolved.tokens['--ui-bg-void'])!;
    expect(getContrastRatio(resolved.tokens['--ui-bg-void'], '#080902')).toBeLessThan(1.1);
    expect(voidRgb.g).toBeGreaterThanOrEqual(voidRgb.b); // olive, not blue
    // Cream (warm) primary text, comfortably readable
    const text = parseHexColor(resolved.tokens['--ui-text-primary'])!;
    expect(text.r).toBeGreaterThan(text.b);
    expect(resolved.contrast.primaryOnPanel).toBeGreaterThanOrEqual(7);
    // The splash look is also the pre-hydration fallback, so the first paint matches the resolved theme
    expect(resolved.tokens['--ui-bg-panel']).toBe('#151610');
  });

  it('keeps Sumi Sepia renderable for saved themes while Ink Noir takes its picker slot', () => {
    expect(PICKER_LOOK_PRESET_IDS).toContain('ink-noir');
    expect(PICKER_LOOK_PRESET_IDS).not.toContain('sumi-sepia');
    expect(PICKER_LOOK_PRESET_IDS).toHaveLength(7);
    const sumi = sanitizeAppearanceConfig({ ...DEFAULT_APPEARANCE_CONFIG, lookPreset: 'sumi-sepia' });
    expect(sumi.lookPreset).toBe('sumi-sepia');
  });

  it('gives fresh installs the 2.0 default but keeps v1 users on their charcoal look', () => {
    expect(sanitizeAppearanceConfig(undefined).lookPreset).toBe('ink-noir');
    const legacy = sanitizeAppearanceConfig(undefined, { uiTone: 'charcoal', modernAccent: 'neutral' });
    expect(legacy.lookPreset).toBe('graphite-atelier');
    expect(legacy.accent).toBe('neutral');
  });

  it('preserves backward-compatible charcoal baseline for the graphite-atelier preset', () => {
    const resolved = resolveAppearanceTokens(
      createAppearanceFromPreset('graphite-atelier', { accent: 'neutral' })
    );
    expect(resolved.colorScheme).toBe('dark');
    expect(resolved.tokens['--ui-canvas-matte']).toBe('#161616');
    expect(resolved.tokens['--ui-bg-void']).toBe('#161616');
    expect(resolved.tokens['--ui-bg-panel']).toBe('#202020');
    expect(resolved.tokens['--ui-bg-control-hover']).toBe('#2c2c2c');
    expect(resolved.tokens['--ui-text-primary']).toBe('#e5e5e5');
    expect(resolved.tokens['--ui-text-muted']).toBe('#8a8a8a');
    expect(resolved.tokens['--ui-accent']).toBe('#e5e5e5');
    expect(resolved.tokens['--ui-accent-contrast']).toBe('#161616');
  });

  it('verifies all built-in Look Presets meet WCAG contrast guardrails and material hierarchy', () => {
    const expectedSchemes: Record<(typeof BUILT_IN_LOOK_PRESET_IDS)[number], 'dark' | 'light'> = {
      'ink-noir': 'dark',
      'studio-grey': 'dark',
      'graphite-atelier': 'dark',
      'obsidian-oled': 'dark',
      'studio-neutral-18': 'dark',
      'warm-paper-light': 'light',
      'daylight-crisp': 'light',
      'sumi-sepia': 'dark',
    };

    for (const presetId of BUILT_IN_LOOK_PRESET_IDS) {
      const config = createAppearanceFromPreset(presetId);
      const resolved = resolveAppearanceTokens(config);

      expect(resolved.colorScheme).toBe(expectedSchemes[presetId]);

      // WCAG AA primary text >= 4.5:1 on panel, control, input, header, elevated
      const textPrimary = resolved.tokens['--ui-text-primary'];
      const textMuted = resolved.tokens['--ui-text-muted'];
      const iconDefault = resolved.tokens['--ui-icon-default'];
      const panel = resolved.tokens['--ui-bg-panel'];
      const control = resolved.tokens['--ui-bg-control'];
      const input = resolved.tokens['--ui-bg-input'];
      const header = resolved.tokens['--ui-bg-header'];
      const elevated = resolved.tokens['--ui-bg-elevated'];
      const voidBg = resolved.tokens['--ui-bg-void'];

      expect(getContrastRatio(textPrimary, panel)).toBeGreaterThanOrEqual(4.5);
      expect(getContrastRatio(textPrimary, control)).toBeGreaterThanOrEqual(4.5);
      expect(getContrastRatio(textPrimary, input)).toBeGreaterThanOrEqual(4.5);
      expect(getContrastRatio(textPrimary, header)).toBeGreaterThanOrEqual(4.5);
      expect(getContrastRatio(textPrimary, elevated)).toBeGreaterThanOrEqual(4.5);

      // Muted text & icons >= 3.0:1 against panel
      expect(getContrastRatio(textMuted, panel)).toBeGreaterThanOrEqual(3.0);
      expect(getContrastRatio(iconDefault, panel)).toBeGreaterThanOrEqual(3.0);
      expect(resolved.contrast.primaryOnPanel).toBeGreaterThanOrEqual(4.5);
      expect(resolved.contrast.primaryOnControl).toBeGreaterThanOrEqual(4.5);
      expect(resolved.contrast.mutedOnPanel).toBeGreaterThanOrEqual(3.0);
      expect(resolved.contrast.accentContrastOnAccent).toBeGreaterThanOrEqual(4.5);

      // Strict 4-step material hierarchy: void, panel, control, elevated are all distinct
      const uniqueHierarchy = new Set([voidBg, panel, control, elevated]);
      expect(uniqueHierarchy.size).toBe(4);

      // Light studio themes must avoid harsh pure-white #ffffff panel glare
      if (resolved.colorScheme === 'light') {
        expect(panel).not.toBe('#ffffff');
        expect(getRelativeLuminance(panel)).toBeLessThan(0.92);
      }
    }
  });

  it('separates the surfaces and selections of Studio Grey clearly', () => {
    const { tokens } = resolveAppearanceTokens(createAppearanceFromPreset('studio-grey'));
    const onPanel = (key: SemanticTokenKey) => getContrastRatio(tokens[key], tokens['--ui-bg-panel']);
    expect(onPanel('--ui-accent-subtle')).toBeGreaterThanOrEqual(1.6);
    expect(onPanel('--ui-bg-input')).toBeGreaterThanOrEqual(1.25);
    expect(onPanel('--ui-canvas-matte')).toBeGreaterThanOrEqual(1.25);
    expect(onPanel('--ui-text-muted')).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps Studio Grey readable on its selections with every accent, brightness and contrast', () => {
    const accents = ['neutral', 'jade', 'vermilion', 'prussian', 'matcha', 'ochre', 'plum', 'custom'] as const;
    for (const accent of accents) {
      for (const surfaceBrightness of [-100, -50, 0, 20, 40, 60, 100]) {
        for (const surfaceContrast of [0.7, 1, 1.4]) {
          const { tokens } = resolveAppearanceTokens({
            ...createAppearanceFromPreset('studio-grey', { accent, customAccentHex: '#202060' }),
            surfaceBrightness,
            surfaceContrast,
          });
          const label = `${accent} b=${surfaceBrightness} c=${surfaceContrast}`;
          const ratio = (a: SemanticTokenKey, b: SemanticTokenKey) => getContrastRatio(tokens[a], tokens[b]);
          const atLeast = (a: SemanticTokenKey, b: SemanticTokenKey, min: number) =>
            expect(ratio(a, b), `${a} on ${b}, ${label}`).toBeGreaterThanOrEqual(min);

          atLeast('--ui-text-primary', '--ui-accent-subtle', 4.5);
          atLeast('--ui-text-secondary', '--ui-accent-subtle', 4);
          atLeast('--ui-text-muted', '--ui-accent-subtle', 3);
          atLeast('--ui-danger', '--ui-accent-subtle', 3);
          atLeast('--ui-text-disabled', '--ui-accent-subtle', 2.15);
          atLeast('--ui-accent', '--ui-accent-subtle', 4.5);
          atLeast('--ui-accent', '--ui-accent-hover', 3);
          atLeast('--ui-accent', '--ui-bg-control-active', 3);
          // Selected items stand out from the panel and from menus
          atLeast('--ui-accent-subtle', '--ui-bg-panel', 1.4);
          atLeast('--ui-accent-subtle', '--ui-bg-elevated', 1.1);

          const lightness = (key: SemanticTokenKey) => getRelativeLuminance(tokens[key]);
          expect(lightness('--ui-text-primary'), label).toBeGreaterThan(lightness('--ui-text-secondary') + 0.05);
          expect(lightness('--ui-text-secondary'), label).toBeGreaterThan(lightness('--ui-text-muted'));
          expect(lightness('--ui-text-muted'), label).toBeGreaterThan(lightness('--ui-text-disabled'));
          expect(lightness('--ui-icon-default'), label).toBeGreaterThan(lightness('--ui-icon-muted'));
        }
      }
    }
  });

  it('replaces the solid selection of Studio Grey by a tint when its base colors are overridden', () => {
    const resolve = (tokenOverrides: AppearanceConfig['tokenOverrides']) =>
      resolveAppearanceTokens({ ...createAppearanceFromPreset('studio-grey'), tokenOverrides }).tokens;
    expect(resolve({ '--ui-accent': '#4f5f80' })['--ui-accent-subtle']).toBe('rgba(79, 95, 128, 0.14)');
    for (const accent of ['#4f5f80ff', 'rgb(79, 95, 128)']) {
      expect(resolve({ '--ui-accent': accent })['--ui-accent-subtle']).toBe(
        `color-mix(in srgb, ${accent} 14%, transparent)`
      );
    }
    expect(resolve({ '--ui-bg-panel': '#5a6270' })['--ui-accent-subtle']).toMatch(/^rgba\(.*, 0\.14\)$/);
    expect(resolve({ '--ui-accent': '#4f5f80', '--ui-accent-subtle': '#123456' })['--ui-accent-subtle']).toBe('#123456');
    // Other colors leave it alone
    expect(resolve({ '--ui-danger': '#ff0000' })['--ui-accent-subtle']).toMatch(/^#/);

    const light = resolve({
      '--ui-bg-panel': '#f0f0f0',
      '--ui-bg-control': '#e4e4e4',
      '--ui-bg-elevated': '#fafafa',
      '--ui-bg-input': '#ffffff',
      '--ui-bg-header': '#e8e8e8',
    });
    for (const key of ['--ui-text-primary', '--ui-text-secondary'] as const) {
      expect(getContrastRatio(light[key], light['--ui-bg-panel'])).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps achromatic neutral presets strictly gray (r === g === b) for color-accurate painting', () => {
    for (const presetId of ['studio-grey', 'graphite-atelier', 'obsidian-oled', 'studio-neutral-18'] as const) {
      const resolved = resolveAppearanceTokens(createAppearanceFromPreset(presetId));
      const surfaceKeys: SemanticTokenKey[] = [
        '--ui-canvas-matte',
        '--ui-bg-void',
        '--ui-bg-panel',
        '--ui-bg-header',
        '--ui-bg-control',
        '--ui-bg-control-hover',
        '--ui-bg-input',
        '--ui-bg-elevated',
      ];
      for (const key of surfaceKeys) {
        const rgb = parseHexColor(resolved.tokens[key]);
        expect(rgb).not.toBeNull();
        expect(rgb!.r).toBe(rgb!.g);
        expect(rgb!.g).toBe(rgb!.b);
      }
    }
  });

  it('guarantees readable contrast and valid tokens across extreme brightness/contrast/warmth sweeps', () => {
    const brightnessValues = [-100, -50, 0, 50, 70, 100];
    const contrastValues = [0.7, 1.0, 1.4];
    const warmthValues = [-100, 0, 100];

    for (const presetId of BUILT_IN_LOOK_PRESET_IDS) {
      for (const surfaceBrightness of brightnessValues) {
        for (const surfaceContrast of contrastValues) {
          for (const surfaceWarmth of warmthValues) {
            const config: AppearanceConfig = {
              ...createAppearanceFromPreset(presetId),
              lookPreset: 'custom',
              baseLookPreset: presetId,
              surfaceBrightness,
              surfaceContrast,
              surfaceWarmth,
            };
            const resolved = resolveAppearanceTokens(config);

            // No token may contain NaN, Infinity, or undefined
            for (const [tokenName, tokenValue] of Object.entries(resolved.tokens)) {
              expect(tokenValue, `${presetId} ${tokenName}`).toBeTruthy();
              expect(tokenValue).not.toMatch(/NaN|Infinity|undefined/i);
            }

            // Contrast guardrails always hold even at extreme slider corners
            expect(
              resolved.contrast.primaryOnPanel,
              `primaryOnPanel failed for ${presetId} b=${surfaceBrightness} c=${surfaceContrast} w=${surfaceWarmth}`
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              resolved.contrast.primaryOnControl,
              `primaryOnControl failed for ${presetId} b=${surfaceBrightness} c=${surfaceContrast} w=${surfaceWarmth}`
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              resolved.contrast.mutedOnPanel,
              `mutedOnPanel failed for ${presetId} b=${surfaceBrightness} c=${surfaceContrast} w=${surfaceWarmth}`
            ).toBeGreaterThanOrEqual(3.0);

            // Warmth chroma stays restrained so UI never biases artwork
            const panelOklch = hexToOklch(resolved.tokens['--ui-bg-panel']);
            expect(panelOklch).not.toBeNull();
            expect(panelOklch!.c).toBeLessThanOrEqual(0.025);
          }
        }
      }
    }
  });

  it('maintains readable disabled, muted, secondary, icon, and semantic contrast on elevated and panel surfaces across all presets and extreme surfaceBrightness', () => {
    // Explicit regression check for studio-neutral-18 elevated dropdown menus
    const studioNeutral = resolveAppearanceTokens(createAppearanceFromPreset('studio-neutral-18'));
    const studioDisabledOnElevated = getContrastRatio(
      studioNeutral.tokens['--ui-text-disabled'],
      studioNeutral.tokens['--ui-bg-elevated']
    );
    const studioDisabledOnPanel = getContrastRatio(
      studioNeutral.tokens['--ui-text-disabled'],
      studioNeutral.tokens['--ui-bg-panel']
    );
    const studioMutedOnElevated = getContrastRatio(
      studioNeutral.tokens['--ui-text-muted'],
      studioNeutral.tokens['--ui-bg-elevated']
    );
    expect(studioDisabledOnElevated).toBeGreaterThanOrEqual(2.1);
    expect(studioDisabledOnPanel).toBeGreaterThanOrEqual(2.1);
    expect(studioDisabledOnElevated).toBeLessThan(studioMutedOnElevated);

    const brightnessSweep = [-100, -75, -50, -25, 0, 25, 50, 75, 100];
    const contrastSweep = [0.7, 1.0, 1.4];

    for (const presetId of BUILT_IN_LOOK_PRESET_IDS) {
      for (const surfaceBrightness of brightnessSweep) {
        for (const surfaceContrast of contrastSweep) {
          const config: AppearanceConfig =
            surfaceBrightness === 0 && surfaceContrast === 1.0
              ? createAppearanceFromPreset(presetId)
              : {
                  ...createAppearanceFromPreset(presetId),
                  lookPreset: 'custom',
                  baseLookPreset: presetId,
                  surfaceBrightness,
                  surfaceContrast,
                };
          const resolved = resolveAppearanceTokens(config);
          const { tokens } = resolved;
          const surfaces = [
            tokens['--ui-bg-panel'],
            tokens['--ui-bg-control'],
            tokens['--ui-bg-elevated'],
          ];
          const label = `${presetId} b=${surfaceBrightness} c=${surfaceContrast}`;

          for (const surf of surfaces) {
            expect(
              getContrastRatio(tokens['--ui-text-disabled'], surf),
              `--ui-text-disabled contrast failed for ${label}`
            ).toBeGreaterThanOrEqual(2.1);
            expect(
              getContrastRatio(tokens['--ui-text-muted'], surf),
              `--ui-text-muted contrast failed for ${label}`
            ).toBeGreaterThanOrEqual(3.0);
            expect(
              getContrastRatio(tokens['--ui-text-secondary'], surf),
              `--ui-text-secondary contrast failed for ${label}`
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              getContrastRatio(tokens['--ui-icon-muted'], surf),
              `--ui-icon-muted contrast failed for ${label}`
            ).toBeGreaterThanOrEqual(3.0);
            expect(
              getContrastRatio(tokens['--ui-danger'], surf),
              `--ui-danger contrast failed for ${label}`
            ).toBeGreaterThanOrEqual(3.0);
            expect(
              getContrastRatio(tokens['--ui-warning'], surf),
              `--ui-warning contrast failed for ${label}`
            ).toBeGreaterThanOrEqual(3.0);
            expect(
              getContrastRatio(tokens['--ui-success'], surf),
              `--ui-success contrast failed for ${label}`
            ).toBeGreaterThanOrEqual(3.0);
          }

          // Disabled text stays visibly dimmer than muted text on elevated and panel surfaces
          expect(
            getContrastRatio(tokens['--ui-text-disabled'], tokens['--ui-bg-elevated']),
            `--ui-text-disabled should be dimmer than --ui-text-muted on elevated for ${label}`
          ).toBeLessThan(getContrastRatio(tokens['--ui-text-muted'], tokens['--ui-bg-elevated']));
          expect(
            getContrastRatio(tokens['--ui-text-disabled'], tokens['--ui-bg-panel']),
            `--ui-text-disabled should be dimmer than --ui-text-muted on panel for ${label}`
          ).toBeLessThan(getContrastRatio(tokens['--ui-text-muted'], tokens['--ui-bg-panel']));
        }
      }
    }
  });

  it('resolves independent canvas matte modes accurately', () => {
    const dark = resolveAppearanceTokens({
      ...DEFAULT_APPEARANCE_CONFIG,
      canvasMatteMode: 'neutral-dark',
    });
    expect(dark.tokens['--ui-canvas-matte']).toBe('#161616');

    const mid = resolveAppearanceTokens({
      ...DEFAULT_APPEARANCE_CONFIG,
      canvasMatteMode: 'neutral-mid',
    });
    expect(mid.tokens['--ui-canvas-matte']).toBe('#757575');

    const light = resolveAppearanceTokens({
      ...DEFAULT_APPEARANCE_CONFIG,
      canvasMatteMode: 'neutral-light',
    });
    expect(light.tokens['--ui-canvas-matte']).toBe('#d4d4d4');

    const custom = resolveAppearanceTokens({
      ...DEFAULT_APPEARANCE_CONFIG,
      canvasMatteMode: 'custom',
      canvasMatteCustomHex: '#3A4B5C',
    });
    expect(custom.tokens['--ui-canvas-matte']).toBe('#3a4b5c');
  });

  it('calibrates all artist accent pigments for both dark and light schemes', () => {
    for (const pigmentId of BUILT_IN_ACCENT_PIGMENT_IDS) {
      expect(ACCENT_PIGMENTS[pigmentId]).toBeDefined();

      const dark = resolveAppearanceTokens({
        ...createAppearanceFromPreset('graphite-atelier'),
        accent: pigmentId,
      });
      const light = resolveAppearanceTokens({
        ...createAppearanceFromPreset('warm-paper-light'),
        accent: pigmentId,
      });

      expect(parseHexColor(dark.tokens['--ui-accent'])).not.toBeNull();
      expect(parseHexColor(light.tokens['--ui-accent'])).not.toBeNull();
      expect(dark.contrast.accentContrastOnAccent).toBeGreaterThanOrEqual(4.5);
      expect(light.contrast.accentContrastOnAccent).toBeGreaterThanOrEqual(4.5);
    }

    // Neutral accent adapts from bright graphite on dark to deep sumi ink on light
    const darkNeutral = resolveAppearanceTokens({
      ...createAppearanceFromPreset('graphite-atelier'),
      accent: 'neutral',
    });
    const lightNeutral = resolveAppearanceTokens({
      ...createAppearanceFromPreset('daylight-crisp'),
      accent: 'neutral',
    });
    expect(getRelativeLuminance(darkNeutral.tokens['--ui-accent'])).toBeGreaterThan(0.7);
    expect(getRelativeLuminance(lightNeutral.tokens['--ui-accent'])).toBeLessThan(0.1);
  });

  it('maps cornerRadius, chromeStyle, density, fontProfile, borderCrispness, floatingOpacity, and iconStrokeWidth', () => {
    const sharpCompact = resolveAppearanceTokens({
      ...DEFAULT_APPEARANCE_CONFIG,
      cornerRadius: 'sharp',
      chromeStyle: 'islands',
      density: 'compact',
      fontProfile: 'technical',
      borderCrispness: 0,
      floatingOpacity: 0.7,
      iconStrokeWidth: 1.25,
    });

    expect(sharpCompact.tokens['--ui-radius-sm']).toBe('2px');
    expect(sharpCompact.tokens['--ui-panel-gap']).toBe('4px');
    expect(sharpCompact.tokens['--ui-panel-padding']).toBe('6px');
    expect(sharpCompact.tokens['--ui-control-height']).toBe('22px');
    expect(sharpCompact.tokens['--ui-row-height']).toBe('24px');
    expect(sharpCompact.tokens['--ui-font-sans']).toContain('IBM Plex Sans');
    expect(sharpCompact.tokens['--ui-border-default']).toContain(', 0)');
    expect(sharpCompact.tokens['--ui-floating-opacity']).toBe('0.7');
    expect(sharpCompact.tokens['--ui-bg-floating']).toContain(', 0.7)');
    expect(sharpCompact.tokens['--ui-icon-stroke']).toBe('1.25');

    const softComfortable = resolveAppearanceTokens({
      ...DEFAULT_APPEARANCE_CONFIG,
      cornerRadius: 'soft',
      chromeStyle: 'flat',
      density: 'comfortable',
      fontProfile: 'humanist',
      iconStrokeWidth: 1.85,
    });

    expect(softComfortable.tokens['--ui-radius-md']).toBe('9px');
    expect(softComfortable.tokens['--ui-panel-gap']).toBe('1px');
    expect(softComfortable.tokens['--ui-panel-padding']).toBe('12px');
    expect(softComfortable.tokens['--ui-control-height']).toBe('30px');
    expect(softComfortable.tokens['--ui-row-height']).toBe('34px');
    expect(softComfortable.tokens['--ui-font-sans']).toContain('Plus Jakarta Sans');
    expect(softComfortable.tokens['--ui-icon-stroke']).toBe('1.85');
  });

  it('applies valid tokenOverrides, protects contrast on surface overrides, and strips unsafe CSS', () => {
    const resolved = resolveAppearanceTokens({
      ...DEFAULT_APPEARANCE_CONFIG,
      tokenOverrides: {
        '--ui-bg-panel': '#f0efe9',
        '--ui-accent': '#b84a39',
        // Unsafe CSS injection attempt should be stripped by sanitization
        '--ui-bg-void': '#111111; body { display: none; }' as string,
      },
    });

    expect(resolved.tokens['--ui-bg-panel']).toBe('#f0efe9');
    expect(resolved.tokens['--ui-accent']).toBe('#b84a39');
    expect(resolved.tokens['--ui-accent-rgb']).toBe('184, 74, 57');
    // Unsafe override stripped -> computed default void survives
    expect(resolved.tokens['--ui-bg-void']).toBe(
      resolveAppearanceTokens(DEFAULT_APPEARANCE_CONFIG).tokens['--ui-bg-void']
    );
    // Primary text automatically flipped dark to preserve >= 4.5:1 on overridden light panel
    expect(getContrastRatio(resolved.tokens['--ui-text-primary'], '#f0efe9')).toBeGreaterThanOrEqual(
      4.5
    );
  });
});

describe('applyAppearanceTokens DOM application & diff cache', () => {
  it('writes semantic tokens, legacy aliases, and data attributes while skipping unchanged writes', () => {
    const { element, styles, attrs, setProperty, setAttribute } = createMockRootElement();

    const config = createAppearanceFromPreset('warm-paper-light', {
      accent: 'prussian',
      chromeStyle: 'islands',
      density: 'comfortable',
      cornerRadius: 'soft',
    });

    const resolved = applyAppearanceTokens(element, config, {
      themePreset: 'modern',
      legacyAccent: 'blue',
    });

    // Core semantic tokens
    expect(styles.get('--ui-bg-panel')).toBe(resolved.tokens['--ui-bg-panel']);
    expect(styles.get('--ui-text-primary')).toBe(resolved.tokens['--ui-text-primary']);
    expect(styles.get('--ui-accent')).toBe(resolved.tokens['--ui-accent']);

    // Backward-compatible legacy variables
    expect(styles.get('--bg-canvas')).toBe(resolved.tokens['--ui-bg-void']);
    expect(styles.get('--bg-panel')).toBe(resolved.tokens['--ui-bg-panel']);
    expect(styles.get('--bg-hover')).toBe(resolved.tokens['--ui-bg-control-hover']);
    expect(styles.get('--text-primary')).toBe(resolved.tokens['--ui-text-primary']);
    expect(styles.get('--text-muted')).toBe(resolved.tokens['--ui-text-muted']);
    expect(styles.get('--accent')).toBe(resolved.tokens['--ui-accent']);
    expect(styles.get('--modern-accent')).toBe(resolved.tokens['--ui-accent']);

    // Root data attributes
    expect(attrs.get('data-color-scheme')).toBe('light');
    expect(attrs.get('data-look-preset')).toBe('warm-paper-light');
    expect(attrs.get('data-chrome-style')).toBe('islands');
    expect(attrs.get('data-density')).toBe('comfortable');
    expect(attrs.get('data-radius')).toBe('soft');

    // Re-applying identical config should perform zero redundant DOM style/attribute writes
    const initialPropCalls = setProperty.mock.calls.length;
    const initialAttrCalls = setAttribute.mock.calls.length;
    applyAppearanceTokens(element, config, {
      themePreset: 'modern',
      legacyAccent: 'blue',
    });
    expect(setProperty.mock.calls.length).toBe(initialPropCalls);
    expect(setAttribute.mock.calls.length).toBe(initialAttrCalls);

    // Changing only cornerRadius should touch only the 4 radius CSS vars + 1 data-radius attr
    applyAppearanceTokens(
      element,
      { ...config, cornerRadius: 'sharp' },
      { themePreset: 'modern', legacyAccent: 'blue' }
    );
    expect(setProperty.mock.calls.length - initialPropCalls).toBe(4);
    expect(setAttribute.mock.calls.length - initialAttrCalls).toBe(1);
    expect(attrs.get('data-radius')).toBe('sharp');
  });

  it('handles null/undefined root elements safely without throwing', () => {
    const resolved = applyAppearanceTokens(null, DEFAULT_APPEARANCE_CONFIG);
    expect(resolved.tokens['--ui-bg-panel']).toBe('#151610');
  });
});

describe('.inktheme serialization & strict schema validation', () => {
  it('round-trips a custom .inktheme preset cleanly with metadata and tokenOverrides', () => {
    const original: AppearanceConfig = {
      ...createAppearanceFromPreset('sumi-sepia'),
      lookPreset: 'custom',
      baseLookPreset: 'sumi-sepia',
      surfaceBrightness: 14,
      surfaceContrast: 1.15,
      surfaceWarmth: 48,
      canvasMatteMode: 'neutral-mid',
      accent: 'vermilion',
      cornerRadius: 'soft',
      chromeStyle: 'islands',
      borderCrispness: 68,
      floatingOpacity: 0.88,
      density: 'compact',
      fontProfile: 'technical',
      iconStrokeWidth: 1.25,
      sliderStyle: 'track',
      brushListStyle: 'grid',
      layerThumbSize: 'large',
      tokenOverrides: {
        '--ui-canvas-matte': '#5c5c5c',
        '--ui-danger': '#d9534f',
      },
    };

    const json = serializeThemePreset(original, {
      name: 'Kyoto Sumi Evening',
      author: 'Sora',
      description: 'Warm ink-stone night setup',
    });

    const parsed = parseThemePreset(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.warnings).toEqual([]);
    expect(parsed.preset.format).toBe(INK_THEME_FORMAT_ID);
    expect(parsed.preset.version).toBe(INK_THEME_SCHEMA_VERSION);
    expect(parsed.preset.name).toBe('Kyoto Sumi Evening');
    expect(parsed.preset.author).toBe('Sora');
    expect(parsed.preset.description).toBe('Warm ink-stone night setup');
    expect(parsed.preset.appearance).toEqual(original);

    const tipsJson = serializeThemePreset({ ...original, brushListStyle: 'tips' }, {
      name: 'Tips Grid Setup',
    });
    const parsedTips = parseThemePreset(tipsJson);
    expect(parsedTips.ok).toBe(true);
    if (parsedTips.ok) {
      expect(parsedTips.preset.appearance.brushListStyle).toBe('tips');
    }
  });

  it('clamps out-of-range numeric dials on import with warnings', () => {
    const payload = JSON.stringify({
      format: INK_THEME_FORMAT_ID,
      version: INK_THEME_SCHEMA_VERSION,
      name: 'Extreme Clamped Theme',
      appearance: {
        lookPreset: 'graphite-atelier',
        surfaceBrightness: 250,
        surfaceContrast: 0.2,
        floatingOpacity: 0.1,
      },
    });

    const parsed = parseThemePreset(payload);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.preset.appearance.surfaceBrightness).toBe(100);
    expect(parsed.preset.appearance.surfaceContrast).toBe(0.7);
    expect(parsed.preset.appearance.floatingOpacity).toBe(0.65);
    expect(parsed.warnings.length).toBe(3);
  });

  it('safely rejects malformed, wrong-version, wrong-format, and CSS-injection .inktheme inputs', () => {
    const invalidInputs = [
      '',
      'not json {',
      '[]',
      JSON.stringify({ format: 'wrong-format', version: 1, name: 'Bad', appearance: {} }),
      JSON.stringify({ format: INK_THEME_FORMAT_ID, version: 99, name: 'Future', appearance: {} }),
      JSON.stringify({ format: INK_THEME_FORMAT_ID, version: 1, name: '   ', appearance: {} }),
      JSON.stringify({ format: INK_THEME_FORMAT_ID, version: 1, name: 'NoApp', appearance: null }),
      JSON.stringify({
        format: INK_THEME_FORMAT_ID,
        version: 1,
        name: 'BadPreset',
        appearance: { lookPreset: 'neon-cyberpunk' },
      }),
      JSON.stringify({
        format: INK_THEME_FORMAT_ID,
        version: 1,
        name: 'BadDialType',
        appearance: { surfaceBrightness: 'very-bright' },
      }),
      JSON.stringify({
        format: INK_THEME_FORMAT_ID,
        version: 1,
        name: 'BadHex',
        appearance: { customAccentHex: 'not-a-hex' },
      }),
      JSON.stringify({
        format: INK_THEME_FORMAT_ID,
        version: 1,
        name: 'UnknownTokenKey',
        appearance: { tokenOverrides: { '--evil-var': '#ffffff' } },
      }),
      JSON.stringify({
        format: INK_THEME_FORMAT_ID,
        version: 1,
        name: 'CssInjection',
        appearance: { tokenOverrides: { '--ui-bg-panel': 'url(javascript:alert(1))' } },
      }),
      ' '.repeat(70 * 1024),
    ];

    for (const input of invalidInputs) {
      const result = parseThemePreset(input);
      expect(result.ok, `Expected rejection for input: ${input.slice(0, 80)}`).toBe(false);
      if (!result.ok) {
        expect(result.error.length).toBeGreaterThan(0);
      }
    }
  });

  it('sanitizes corrupted AppearanceConfig objects safely without throwing', () => {
    const sanitized = sanitizeAppearanceConfig({
      lookPreset: 'nonexistent',
      surfaceBrightness: Number.NaN,
      surfaceContrast: 99,
      surfaceWarmth: -999,
      floatingOpacity: Number.NEGATIVE_INFINITY,
      iconStrokeWidth: 42,
      tokenOverrides: {
        '--ui-bg-panel': '#242424',
        '--unknown-key': '#ffffff',
        '--ui-accent': '#fff; color: red',
      },
    });

    expect(sanitized.lookPreset).toBe(DEFAULT_APPEARANCE_CONFIG.lookPreset);
    expect(sanitized.surfaceBrightness).toBe(0);
    expect(sanitized.surfaceContrast).toBe(1.4);
    expect(sanitized.surfaceWarmth).toBe(-100);
    expect(sanitized.floatingOpacity).toBe(0.96);
    expect(sanitized.iconStrokeWidth).toBe(1.5);
    expect(sanitized.tokenOverrides).toEqual({ '--ui-bg-panel': '#242424' });
  });

  it('maps scrollbarSize options to --ui-scrollbar-size tokens, applies data-scrollbar-size, and round-trips in .inktheme', () => {
    const expectedMap = {
      slim: '5px',
      standard: '9px',
      tablet: '13px',
      large: '16px',
    } as const;

    for (const [size, px] of Object.entries(expectedMap)) {
      const config: AppearanceConfig = {
        ...DEFAULT_APPEARANCE_CONFIG,
        scrollbarSize: size as AppearanceConfig['scrollbarSize'],
      };
      const resolved = resolveAppearanceTokens(config);
      expect(resolved.tokens['--ui-scrollbar-size']).toBe(px);

      const styles = new Map<string, string>();
      const attrs = new Map<string, string>();
      const element = {
        style: { setProperty: (k: string, v: string) => styles.set(k, v) },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
      } as unknown as HTMLElement;
      applyAppearanceTokens(element, config);
      expect(styles.get('--ui-scrollbar-size')).toBe(px);
      expect(attrs.get('data-scrollbar-size')).toBe(size);
    }

    // Round-trip tablet scrollbarSize in .inktheme
    const tabletConfig: AppearanceConfig = {
      ...DEFAULT_APPEARANCE_CONFIG,
      scrollbarSize: 'tablet',
    };
    const parsed = parseThemePreset(serializeThemePreset(tabletConfig, { name: 'Pen Display' }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.preset.appearance.scrollbarSize).toBe('tablet');
      expect(parsed.warnings).toEqual([]);
    }

    // Invalid scrollbarSize in .inktheme is strictly rejected like other enum fields
    const invalidPayload = JSON.stringify({
      format: INK_THEME_FORMAT_ID,
      version: INK_THEME_SCHEMA_VERSION,
      name: 'Invalid Scrollbar',
      appearance: { scrollbarSize: 'enormous' },
    });
    const parsedInvalid = parseThemePreset(invalidPayload);
    expect(parsedInvalid.ok).toBe(false);
    if (!parsedInvalid.ok) {
      expect(parsedInvalid.error).toContain('scrollbarSize');
    }
  });
});
