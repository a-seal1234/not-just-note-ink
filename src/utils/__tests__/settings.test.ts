import { describe, it, expect, beforeEach } from 'vitest';
import {
  DEFAULT_APP_SETTINGS,
  DEFAULT_ACCENT_HEX,
  loadAppSettings,
  saveAppSettings,
  reconcileAppearanceSettings,
  resolveModernAccentColor,
  getAccentContrastColor,
  hexToRgb,
  MODERN_ACCENTS,
  NICKNAME_STORAGE_KEY,
  resolveEffectiveContinuousScroll,
  resolveEffectiveLayoutMode,
  resolveEffectiveCenterSize,
} from '../../types/settings';
import {
  DEFAULT_APPEARANCE_CONFIG,
  createAppearanceFromPreset,
} from '../../types/appearance';

describe('settings theme & accent system', () => {
  beforeEach(() => {
    const storage: Record<string, string> = {};
    (globalThis as any).localStorage = {
      getItem: (k: string) => storage[k] || null,
      setItem: (k: string, v: string) => {
        storage[k] = String(v);
      },
      removeItem: (k: string) => {
        delete storage[k];
      },
      clear: () => {
        Object.keys(storage).forEach((k) => delete storage[k]);
      },
    };
  });

  it('loads minimalist default settings with neutral #e5e5e5 accent when storage is empty', () => {
    const settings = loadAppSettings();
    expect(settings.themePreset).toBe('modern');
    expect(settings.modernAccent).toBe('neutral');
    expect(settings.modernCustomColor).toBe('#e5e5e5');
    expect(resolveModernAccentColor(settings.modernAccent)).toBe(DEFAULT_ACCENT_HEX);
  });

  it('keeps the canvas drop shadow off by default and persists it when enabled', () => {
    expect(loadAppSettings().showCanvasShadow).toBe(false);
    // Settings saved before the option existed
    localStorage.setItem('ink_studio_app_settings', JSON.stringify({ showCheckerboard: true }));
    expect(loadAppSettings().showCanvasShadow).toBe(false);

    saveAppSettings({ ...DEFAULT_APP_SETTINGS, showCanvasShadow: true });
    expect(loadAppSettings().showCanvasShadow).toBe(true);
  });

  it('creates animation cels automatically unless the user turned it off', () => {
    localStorage.setItem('ink_studio_app_settings', JSON.stringify({ showCheckerboard: true }));
    expect(loadAppSettings().autoCreateAnimationCels).toBe(true);

    saveAppSettings({ ...DEFAULT_APP_SETTINGS, autoCreateAnimationCels: false });
    expect(loadAppSettings().autoCreateAnimationCels).toBe(false);
  });

  it('keeps animation cels in a folder only when the user asked for it', () => {
    localStorage.setItem('ink_studio_app_settings', JSON.stringify({ showCheckerboard: true }));
    expect(loadAppSettings().groupAnimationCels).toBe(false);

    saveAppSettings({ ...DEFAULT_APP_SETTINGS, groupAnimationCels: true });
    expect(loadAppSettings().groupAnimationCels).toBe(true);
  });

  it('correctly loads and persists modern theme with presets and coerces legacy vintage-manga', () => {
    saveAppSettings({
      ...DEFAULT_APP_SETTINGS,
      themePreset: 'modern',
      modernAccent: 'burgundy',
    });

    const loaded = loadAppSettings();
    expect(loaded.themePreset).toBe('modern');
    expect(loaded.modernAccent).toBe('burgundy');

    localStorage.setItem(
      'ink_studio_app_settings',
      JSON.stringify({ themePreset: 'vintage-manga', modernAccent: 'blue' })
    );
    expect(loadAppSettings().themePreset).toBe('modern');
  });

  it('correctly resolves preset accent hex codes', () => {
    expect(resolveModernAccentColor('neutral')).toBe(MODERN_ACCENTS.neutral.hex);
    expect(resolveModernAccentColor('blue')).toBe(MODERN_ACCENTS.blue.hex);
    expect(resolveModernAccentColor('burgundy')).toBe(MODERN_ACCENTS.burgundy.hex);
    expect(resolveModernAccentColor('green')).toBe(MODERN_ACCENTS.green.hex);
    expect(resolveModernAccentColor('purple')).toBe(MODERN_ACCENTS.purple.hex);
    expect(resolveModernAccentColor('orange')).toBe(MODERN_ACCENTS.orange.hex);
  });

  it('handles custom accent color with validation fallback to #e5e5e5', () => {
    expect(resolveModernAccentColor('custom', '#123456')).toBe('#123456');
    expect(resolveModernAccentColor('custom', 'invalid-hex')).toBe('#e5e5e5');
  });

  it('computes high-contrast foreground text color for light and dark accents', () => {
    expect(getAccentContrastColor('#e5e5e5')).toBe('#161616');
    expect(getAccentContrastColor('#3b82f6')).toBe('#e5e5e5');
  });

  it('converts hex strings to valid RGB objects', () => {
    expect(hexToRgb('#e5e5e5')).toEqual({ r: 229, g: 229, b: 229 });
    expect(hexToRgb('#3b82f6')).toEqual({ r: 59, g: 130, b: 246 });
    expect(hexToRgb('#fff')).toEqual({ r: 255, g: 255, b: 255 });
    expect(hexToRgb('invalid')).toBeNull();
  });

  it('correctly loads and validates uiTone setting with fallbacks', () => {
    saveAppSettings({
      ...DEFAULT_APP_SETTINGS,
      uiTone: 'oled',
    });
    expect(loadAppSettings().uiTone).toBe('oled');

    saveAppSettings({
      ...DEFAULT_APP_SETTINGS,
      uiTone: 'invalid-tone' as any,
    });
    expect(loadAppSettings().uiTone).toBe('charcoal');
  });

  it('defaults and sanitizes autoCheckUpdates and skippedUpdateVersion safely for legacy storage', () => {
    const defaults = loadAppSettings();
    expect(defaults.autoCheckUpdates).toBe(true);
    expect(defaults.skippedUpdateVersion).toBe('');

    // Legacy user settings missing updater fields
    localStorage.setItem(
      'ink_studio_app_settings',
      JSON.stringify({
        themePreset: 'modern',
        modernAccent: 'blue',
      })
    );
    const migrated = loadAppSettings();
    expect(migrated.autoCheckUpdates).toBe(true);
    expect(migrated.skippedUpdateVersion).toBe('');

    // Corrupted updater field types fall back safely
    localStorage.setItem(
      'ink_studio_app_settings',
      JSON.stringify({
        autoCheckUpdates: 'yes',
        skippedUpdateVersion: 12345,
      })
    );
    const sanitized = loadAppSettings();
    expect(sanitized.autoCheckUpdates).toBe(true);
    expect(sanitized.skippedUpdateVersion).toBe('');

    // Valid persisted values round-trip cleanly
    saveAppSettings({
      ...DEFAULT_APP_SETTINGS,
      autoCheckUpdates: false,
      skippedUpdateVersion: ' 1.2.3 ',
    });
    const roundTripped = loadAppSettings();
    expect(roundTripped.autoCheckUpdates).toBe(false);
    expect(roundTripped.skippedUpdateVersion).toBe('1.2.3');
  });

  it('uses ink_studio_nickname and ignores removed legacy sora_paint_nickname key', () => {
    localStorage.setItem('sora_paint_nickname', 'OldName');
    expect(loadAppSettings().userName).toBe('');

    localStorage.setItem(NICKNAME_STORAGE_KEY, 'InkArtist');
    expect(NICKNAME_STORAGE_KEY).toBe('ink_studio_nickname');
    expect(loadAppSettings().userName).toBe('InkArtist');
  });

  it('persists and sanitizes WebRTC collaboration signaling and TURN settings', () => {
    const defaults = loadAppSettings();
    expect(defaults.collabSignalingUrl).toBe('');
    expect(defaults.collabTurnUrl).toBe('');
    expect(defaults.collabTurnUsername).toBe('');
    expect(defaults.collabTurnCredential).toBe('');

    saveAppSettings({
      ...DEFAULT_APP_SETTINGS,
      collabSignalingUrl: ' wss://sig.example.workers.dev/signal ',
      collabTurnUrl: ' turns:turn.example.com:5349 ',
      collabTurnUsername: ' artist ',
      collabTurnCredential: ' secret-token ',
    });
    const loaded = loadAppSettings();
    expect(loaded.collabSignalingUrl).toBe('wss://sig.example.workers.dev/signal');
    expect(loaded.collabTurnUrl).toBe('turns:turn.example.com:5349');
    expect(loaded.collabTurnUsername).toBe('artist');
    expect(loaded.collabTurnCredential).toBe('secret-token');

    // Null-byte / non-string corruption falls back safely
    localStorage.setItem(
      'ink_studio_app_settings',
      JSON.stringify({
        collabSignalingUrl: 'wss://bad\0url',
        collabTurnUrl: 12345,
      })
    );
    const sanitized = loadAppSettings();
    expect(sanitized.collabSignalingUrl).toBe('');
    expect(sanitized.collabTurnUrl).toBe('');
  });

  it('seamlessly migrates legacy localStorage settings into semantic AppearanceConfig', () => {
    const legacyAccentCases: Array<[string, string]> = [
      ['neutral', 'neutral'],
      ['blue', 'prussian'],
      ['green', 'matcha'],
      ['orange', 'ochre'],
      ['purple', 'plum'],
      ['burgundy', 'vermilion'],
    ];

    for (const [legacyAccent, expectedPigment] of legacyAccentCases) {
      localStorage.setItem(
        'ink_studio_app_settings',
        JSON.stringify({
          themePreset: 'modern',
          modernAccent: legacyAccent,
          uiTone: 'oled',
          defaultWidth: 2400,
        })
      );

      const migrated = loadAppSettings();
      expect(migrated.modernAccent).toBe(legacyAccent);
      expect(migrated.uiTone).toBe('oled');
      expect(migrated.defaultWidth).toBe(2400);
      expect(migrated.appearance.lookPreset).toBe('obsidian-oled');
      expect(migrated.appearance.accent).toBe(expectedPigment);
    }

    // Legacy custom hex + slate uiTone migration
    localStorage.setItem(
      'ink_studio_app_settings',
      JSON.stringify({
        themePreset: 'modern',
        modernAccent: 'custom',
        modernCustomColor: '#4A7C59',
        uiTone: 'slate',
      })
    );
    const slateCustom = loadAppSettings();
    expect(slateCustom.appearance.accent).toBe('custom');
    expect(slateCustom.appearance.customAccentHex).toBe('#4a7c59');
    expect(slateCustom.appearance.surfaceWarmth).toBe(-24);
  });

  it('persists, clamps, and sanitizes AppearanceConfig in AppSettings without data loss', () => {
    const customAppearance = {
      ...createAppearanceFromPreset('warm-paper-light'),
      accent: 'vermilion' as const,
      cornerRadius: 'soft' as const,
      chromeStyle: 'islands' as const,
      density: 'compact' as const,
      canvasMatteMode: 'neutral-mid' as const,
      tokenOverrides: { '--ui-bg-panel': '#e8e4dc' },
    };

    saveAppSettings({
      ...DEFAULT_APP_SETTINGS,
      appearance: customAppearance,
    });

    const loaded = loadAppSettings();
    expect(loaded.appearance).toEqual(customAppearance);

    // Corrupted appearance values clamp/sanitize safely
    localStorage.setItem(
      'ink_studio_app_settings',
      JSON.stringify({
        ...DEFAULT_APP_SETTINGS,
        appearance: {
          ...DEFAULT_APPEARANCE_CONFIG,
          surfaceBrightness: 999,
          surfaceContrast: -5,
          surfaceWarmth: -500,
          floatingOpacity: 0.2,
          borderCrispness: 500,
          tokenOverrides: {
            '--ui-bg-panel': '#222222',
            '--ui-accent': 'expression(alert(1))',
          },
        },
      })
    );

    const sanitized = loadAppSettings();
    expect(sanitized.appearance.surfaceBrightness).toBe(100);
    expect(sanitized.appearance.surfaceContrast).toBe(0.7);
    expect(sanitized.appearance.surfaceWarmth).toBe(-100);
    expect(sanitized.appearance.floatingOpacity).toBe(0.65);
    expect(sanitized.appearance.borderCrispness).toBe(100);
    expect(sanitized.appearance.tokenOverrides).toEqual({ '--ui-bg-panel': '#222222' });
  });

  it('reconciles legacy accent/tone edits with AppearanceConfig cleanly', () => {
    const base = loadAppSettings();
    const updatedViaLegacy = reconcileAppearanceSettings(base, {
      ...base,
      modernAccent: 'burgundy',
      uiTone: 'oled',
    });

    expect(updatedViaLegacy.appearance.lookPreset).toBe('obsidian-oled');
    expect(updatedViaLegacy.appearance.accent).toBe('vermilion');

    const updatedViaNewAppearance = reconcileAppearanceSettings(updatedViaLegacy, {
      ...updatedViaLegacy,
      appearance: {
        ...updatedViaLegacy.appearance,
        accent: 'custom',
        customAccentHex: '#7c5cbf',
      },
    });
    expect(updatedViaNewAppearance.appearance.accent).toBe('custom');
    expect(updatedViaNewAppearance.modernCustomColor).toBe('#7c5cbf');
  });

  it('persists, sanitizes, and preserves scrollbarSize across tone changes in AppSettings', () => {
    const base = loadAppSettings();
    expect(base.appearance.scrollbarSize).toBe('standard');

    const withTabletScrollbar = {
      ...base,
      appearance: {
        ...base.appearance,
        scrollbarSize: 'tablet' as const,
      },
    };
    saveAppSettings(withTabletScrollbar);
    expect(loadAppSettings().appearance.scrollbarSize).toBe('tablet');

    // Switching uiTone preserves artist's pen-display scrollbarSize choice
    const afterToneSwitch = reconcileAppearanceSettings(withTabletScrollbar, {
      ...withTabletScrollbar,
      uiTone: 'oled',
    });
    expect(afterToneSwitch.appearance.lookPreset).toBe('obsidian-oled');
    expect(afterToneSwitch.appearance.scrollbarSize).toBe('tablet');

    // Corrupted scrollbarSize sanitizes safely back to 'standard'
    localStorage.setItem(
      'ink_studio_app_settings',
      JSON.stringify({
        ...DEFAULT_APP_SETTINGS,
        appearance: {
          ...DEFAULT_APPEARANCE_CONFIG,
          scrollbarSize: 'invalid-size',
        },
      })
    );
    expect(loadAppSettings().appearance.scrollbarSize).toBe('standard');
  });
});

describe('resolveEffectiveContinuousScroll', () => {
  it('defaults ON for notebooks when the setting is undefined', () => {
    expect(resolveEffectiveContinuousScroll(undefined, true)).toBe(true);
  });

  it('defaults OFF for single-page documents when the setting is undefined', () => {
    expect(resolveEffectiveContinuousScroll(undefined, false)).toBe(false);
  });

  it('an explicit true wins in single-page mode', () => {
    expect(resolveEffectiveContinuousScroll(true, false)).toBe(true);
  });

  it('an explicit false wins in notebook mode', () => {
    expect(resolveEffectiveContinuousScroll(false, true)).toBe(false);
  });
});

describe('Continuous Scroll layout settings (Phase 2A)', () => {
  beforeEach(() => {
    const storage: Record<string, string> = {};
    (globalThis as any).localStorage = {
      getItem: (k: string) => storage[k] || null,
      setItem: (k: string, v: string) => {
        storage[k] = String(v);
      },
      removeItem: (k: string) => {
        delete storage[k];
      },
      clear: () => {
        Object.keys(storage).forEach((k) => delete storage[k]);
      },
    };
  });

  it('defaults to the tri-state undefined (resolved defaults: linear / 3)', () => {
    const defaults = loadAppSettings();
    expect(defaults.layoutMode).toBeUndefined();
    expect(defaults.centerSize).toBeUndefined();
    expect(resolveEffectiveLayoutMode(defaults.layoutMode, true)).toBe('linear');
    expect(resolveEffectiveCenterSize(defaults.centerSize)).toBe(3);
  });

  it('round-trips valid layoutMode and centerSize through save/load', () => {
    saveAppSettings({
      ...DEFAULT_APP_SETTINGS,
      layoutMode: 'cross',
      centerSize: 5,
    });
    const loaded = loadAppSettings();
    expect(loaded.layoutMode).toBe('cross');
    expect(loaded.centerSize).toBe(5);

    saveAppSettings({ ...DEFAULT_APP_SETTINGS, layoutMode: 'grid', centerSize: 1 });
    const loaded2 = loadAppSettings();
    expect(loaded2.layoutMode).toBe('grid');
    expect(loaded2.centerSize).toBe(1);
  });

  it('resolveEffectiveLayoutMode defaults to linear and is a no-op for single-page mode', () => {
    expect(resolveEffectiveLayoutMode(undefined, true)).toBe('linear');
    // Single-page canvases always resolve to 'linear' — controls are no-ops.
    expect(resolveEffectiveLayoutMode(undefined, false)).toBe('linear');
    expect(resolveEffectiveLayoutMode('cross', false)).toBe('linear');
    expect(resolveEffectiveLayoutMode('grid', false)).toBe('linear');
    // Notebook mode honours every valid arrangement.
    expect(resolveEffectiveLayoutMode('linear', true)).toBe('linear');
    expect(resolveEffectiveLayoutMode('spread', true)).toBe('spread');
    expect(resolveEffectiveLayoutMode('grid', true)).toBe('grid');
    expect(resolveEffectiveLayoutMode('cross', true)).toBe('cross');
    // Invalid stored values (the ...parsed spread can leak them) → default.
    expect(resolveEffectiveLayoutMode('diagonal' as never, true)).toBe('linear');
  });

  it('resolveEffectiveCenterSize defaults to 3 and rejects invalid sizes', () => {
    expect(resolveEffectiveCenterSize(undefined)).toBe(3);
    expect(resolveEffectiveCenterSize(1)).toBe(1);
    expect(resolveEffectiveCenterSize(3)).toBe(3);
    expect(resolveEffectiveCenterSize(5)).toBe(5);
    expect(resolveEffectiveCenterSize(2 as never)).toBe(3);
    expect(resolveEffectiveCenterSize('3' as never)).toBe(3);
    expect(resolveEffectiveCenterSize(Number.NaN as never)).toBe(3);
  });
});
