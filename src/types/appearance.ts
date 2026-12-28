export type BuiltInLookPresetId =
  | 'ink-noir'
  | 'studio-grey'
  | 'graphite-atelier'
  | 'obsidian-oled'
  | 'studio-neutral-18'
  | 'warm-paper-light'
  | 'daylight-crisp'
  | 'sumi-sepia';

export type LookPresetId = BuiltInLookPresetId | 'custom';

export type ColorScheme = 'dark' | 'light';

export type CanvasMatteMode =
  | 'linked'
  | 'neutral-dark'
  | 'neutral-mid'
  | 'neutral-light'
  | 'custom';

export type BuiltInAccentPigmentId =
  | 'neutral'
  | 'jade'
  | 'vermilion'
  | 'prussian'
  | 'matcha'
  | 'ochre'
  | 'plum';

export type AccentPigmentId = BuiltInAccentPigmentId | 'custom';

export type CornerRadiusPreset = 'sharp' | 'machined' | 'soft';

export type ChromeStyle = 'flat' | 'hairline' | 'islands';

export type DensityPreset = 'compact' | 'balanced' | 'comfortable';

export type FontProfile = 'system' | 'humanist' | 'technical';

export type IconStrokeWidth = 1.25 | 1.5 | 1.85;

export type SliderStyle = 'scrubber' | 'track';

export type BrushListStyle = 'stroke' | 'compact' | 'grid' | 'tips';

export type LayerThumbSize = 'compact' | 'standard' | 'large';

export type ScrollbarSize = 'slim' | 'standard' | 'tablet' | 'large';

export const OVERRIDABLE_TOKEN_KEYS = [
  '--ui-canvas-matte',
  '--ui-bg-void',
  '--ui-bg-panel',
  '--ui-bg-header',
  '--ui-bg-control',
  '--ui-bg-control-hover',
  '--ui-bg-control-active',
  '--ui-bg-input',
  '--ui-bg-elevated',
  '--ui-bg-floating',
  '--ui-bg-overlay',
  '--ui-border-subtle',
  '--ui-border-default',
  '--ui-border-strong',
  '--ui-border-focus',
  '--ui-text-primary',
  '--ui-text-secondary',
  '--ui-text-muted',
  '--ui-text-disabled',
  '--ui-icon-default',
  '--ui-icon-muted',
  '--ui-accent',
  '--ui-accent-contrast',
  '--ui-accent-subtle',
  '--ui-accent-hover',
  '--ui-accent-border',
  '--ui-danger',
  '--ui-warning',
  '--ui-success',
] as const;

export type OverridableTokenKey = (typeof OVERRIDABLE_TOKEN_KEYS)[number];

export type AppearanceTokenOverrides = Partial<Record<OverridableTokenKey, string>>;

export interface AppearanceConfig {
  lookPreset: LookPresetId;
  /** Anchor preset used when `lookPreset` is `'custom'`. */
  baseLookPreset?: BuiltInLookPresetId;

  // Continuous OKLCH surface dials
  /** Offset around preset base luminance in [-100, +100]. */
  surfaceBrightness: number;
  /** Tonal step spread & border contrast multiplier in [0.7, 1.4]. */
  surfaceContrast: number;
  /** Surface temperature in [-100 (cool slate), 0 (strictly achromatic), +100 (warm sumi/paper)]. */
  surfaceWarmth: number;

  // Independent canvas surround matte
  canvasMatteMode: CanvasMatteMode;
  canvasMatteCustomHex: string;

  // Artist-grade accent system
  accent: AccentPigmentId;
  customAccentHex: string;

  // Geometry, chrome, density, typography & control preferences (Passes 3-6 ready)
  cornerRadius: CornerRadiusPreset;
  chromeStyle: ChromeStyle;
  /** Border opacity strength in [0, 100]. */
  borderCrispness: number;
  /** Opacity for floating HUD chrome in [0.65, 1.0]. */
  floatingOpacity: number;
  density: DensityPreset;
  fontProfile: FontProfile;
  iconStrokeWidth: IconStrokeWidth;
  sliderStyle: SliderStyle;
  brushListStyle: BrushListStyle;
  layerThumbSize: LayerThumbSize;
  scrollbarSize: ScrollbarSize;

  // Power-user semantic token overrides
  tokenOverrides?: AppearanceTokenOverrides;
}

export interface OklchColor {
  /** Perceptual lightness in [0, 1]. */
  l: number;
  /** Chroma (saturation) >= 0. */
  c: number;
  /** Hue angle in degrees [0, 360). */
  h: number;
}

export interface LookPresetDefinition {
  id: BuiltInLookPresetId;
  label: string;
  description: string;
  colorScheme: ColorScheme;
  /** Base panel lightness in OKLCH [0, 1]. */
  panelL: number;
  /** Default canvas surround lightness in OKLCH [0, 1] when canvasMatteMode === 'linked'. */
  canvasMatteL: number;
  /** Default surface warmth dial in [-100, +100]. */
  defaultWarmth: number;
  /** Default surface contrast dial in [0.7, 1.4]. */
  defaultContrast: number;
  /** Default border crispness in [0, 100]. */
  defaultBorderCrispness: number;
  /** Hue bias when warmth is positive (sumi / paper). */
  warmHue: number;
  /** Hue bias when warmth is negative (cool architectural slate). */
  coolHue: number;
  /**
   * Optional warm text tint (e.g. cream type on the Ink Noir splash look). Applied only while
   * warmth is positive; `chromaScale` multiplies the surface chroma for text/icon tones.
   */
  textTint?: { h: number; chromaScale: number };
  /**
   * Solid fill of selected and active items instead of a tint of the accent, `step` lighter than
   * the panel. Text, icons and the accent are kept readable on it. For dark looks only.
   */
  selection?: { step: number; c: number; h: number };
  /** Multiplies the lightness steps to the darker and to the lighter surfaces, 1 when missing. */
  surfaceSpread?: { darker: number; lighter: number };
  /** Panel lightness at full brightness. The brightness dial is scaled to end there. */
  maxPanelL?: number;
}

export interface AccentPigmentDefinition {
  id: BuiltInAccentPigmentId;
  label: string;
  description: string;
  dark: OklchColor;
  light: OklchColor;
}

/** Every look the engine can render (includes retired looks so saved themes keep working). */
export const BUILT_IN_LOOK_PRESET_IDS: readonly BuiltInLookPresetId[] = [
  'ink-noir',
  'studio-grey',
  'graphite-atelier',
  'obsidian-oled',
  'studio-neutral-18',
  'warm-paper-light',
  'daylight-crisp',
  'sumi-sepia',
] as const;

/**
 * Looks offered as one-click cards in Appearance Studio. Ink Noir (2.0) takes Sumi Sepia's slot;
 * Sumi Sepia stays renderable for existing saved themes, curated mixes and imported .inktheme files.
 */
export const PICKER_LOOK_PRESET_IDS: readonly BuiltInLookPresetId[] = [
  'ink-noir',
  'studio-grey',
  'graphite-atelier',
  'obsidian-oled',
  'studio-neutral-18',
  'warm-paper-light',
  'daylight-crisp',
] as const;

export const LOOK_PRESETS: Record<BuiltInLookPresetId, LookPresetDefinition> = {
  'ink-noir': {
    id: 'ink-noir',
    label: 'Ink Noir',
    description: 'Ink Studio 2.0 signature look: deep olive-black with warm cream type',
    colorScheme: 'dark',
    // Void lands on the splash background (#080902), panels sit one quiet step above it
    panelL: 0.198,
    canvasMatteL: 0.14,
    defaultWarmth: 70,
    defaultContrast: 1.08,
    defaultBorderCrispness: 50,
    warmHue: 114,
    coolHue: 250,
    // Cream text like the splash wordmark (#f1eee6)
    textTint: { h: 90, chromaScale: 0.85 },
  },
  'studio-grey': {
    id: 'studio-grey',
    label: 'Studio Grey',
    description: 'Medium grey panels with clear edges, visible fields and solid blue-grey selections',
    colorScheme: 'dark',
    panelL: 0.367,
    canvasMatteL: 0.295,
    defaultWarmth: 0,
    defaultContrast: 1.0,
    defaultBorderCrispness: 80,
    warmHue: 68,
    coolHue: 250,
    selection: { step: 0.125, c: 0.055, h: 264 },
    surfaceSpread: { darker: 2, lighter: 1.4 },
    maxPanelL: 0.42,
  },
  'graphite-atelier': {
    id: 'graphite-atelier',
    label: 'Graphite Atelier',
    description: 'Neutral charcoal dark studio calibrated for color-accurate painting',
    colorScheme: 'dark',
    panelL: 0.2435,
    canvasMatteL: 0.2,
    defaultWarmth: 0,
    defaultContrast: 1.0,
    defaultBorderCrispness: 55,
    warmHue: 64,
    coolHue: 250,
  },
  'obsidian-oled': {
    id: 'obsidian-oled',
    label: 'Obsidian OLED',
    description: 'Deep low-glare neutral dark surfaces for late-night sessions',
    colorScheme: 'dark',
    panelL: 0.178,
    canvasMatteL: 0.115,
    defaultWarmth: 0,
    defaultContrast: 1.06,
    defaultBorderCrispness: 60,
    warmHue: 62,
    coolHue: 250,
  },
  'studio-neutral-18': {
    id: 'studio-neutral-18',
    label: 'Studio Neutral 18',
    description: 'Achromatic mid-grey studio tone for unbiased value and color judgment',
    colorScheme: 'dark',
    panelL: 0.405,
    canvasMatteL: 0.465,
    defaultWarmth: 0,
    defaultContrast: 0.96,
    defaultBorderCrispness: 55,
    warmHue: 68,
    coolHue: 250,
  },
  'warm-paper-light': {
    id: 'warm-paper-light',
    label: 'Warm Paper Light',
    description: 'Low-glare cotton drafting paper for comfortable daylight work',
    colorScheme: 'light',
    panelL: 0.915,
    canvasMatteL: 0.84,
    defaultWarmth: 42,
    defaultContrast: 1.0,
    defaultBorderCrispness: 55,
    warmHue: 78,
    coolHue: 248,
  },
  'daylight-crisp': {
    id: 'daylight-crisp',
    label: 'Daylight Crisp',
    description: 'High-clarity neutral daylight studio with refined machined contrast',
    colorScheme: 'light',
    panelL: 0.94,
    canvasMatteL: 0.868,
    defaultWarmth: -8,
    defaultContrast: 1.05,
    defaultBorderCrispness: 60,
    warmHue: 76,
    coolHue: 248,
  },
  'sumi-sepia': {
    id: 'sumi-sepia',
    label: 'Sumi Sepia',
    description: 'Warm ink-stone dark atelier with subtle organic tone',
    colorScheme: 'dark',
    panelL: 0.24,
    canvasMatteL: 0.19,
    defaultWarmth: 58,
    defaultContrast: 1.0,
    defaultBorderCrispness: 55,
    warmHue: 62,
    coolHue: 250,
  },
};

export const BUILT_IN_ACCENT_PIGMENT_IDS: readonly BuiltInAccentPigmentId[] = [
  'neutral',
  'jade',
  'vermilion',
  'prussian',
  'matcha',
  'ochre',
  'plum',
] as const;

export const ACCENT_PIGMENTS: Record<BuiltInAccentPigmentId, AccentPigmentDefinition> = {
  neutral: {
    id: 'neutral',
    label: 'Neutral Graphite',
    description: 'Strictly achromatic monochrome accent for zero color bias',
    dark: { l: 0.922, c: 0, h: 0 },
    light: { l: 0.245, c: 0, h: 0 },
  },
  jade: {
    id: 'jade',
    label: 'Jade Mist',
    description: 'Soft celadon mint from the Ink Studio 2.0 splash',
    // Matches the splash progress bar (#8fc2a6)
    dark: { l: 0.77, c: 0.067, h: 160 },
    light: { l: 0.5, c: 0.085, h: 162 },
  },
  vermilion: {
    id: 'vermilion',
    label: 'Vermilion Seal',
    description: 'Restrained cinnabar stamp pigment',
    dark: { l: 0.68, c: 0.145, h: 30 },
    light: { l: 0.48, c: 0.155, h: 29 },
  },
  prussian: {
    id: 'prussian',
    label: 'Prussian Blue',
    description: 'Composed architectural studio blue',
    dark: { l: 0.69, c: 0.115, h: 248 },
    light: { l: 0.46, c: 0.125, h: 250 },
  },
  matcha: {
    id: 'matcha',
    label: 'Matcha Celadon',
    description: 'Calm mineral botanical green',
    dark: { l: 0.72, c: 0.095, h: 148 },
    light: { l: 0.47, c: 0.105, h: 148 },
  },
  ochre: {
    id: 'ochre',
    label: 'Yellow Ochre',
    description: 'Warm earth dial amber',
    dark: { l: 0.75, c: 0.115, h: 74 },
    light: { l: 0.49, c: 0.115, h: 68 },
  },
  plum: {
    id: 'plum',
    label: 'Smoked Plum',
    description: 'Muted mineral violet pigment',
    dark: { l: 0.71, c: 0.105, h: 312 },
    light: { l: 0.46, c: 0.115, h: 312 },
  },
};

export const LEGACY_ACCENT_MIGRATION_MAP: Record<string, AccentPigmentId> = {
  neutral: 'neutral',
  jade: 'jade',
  blue: 'prussian',
  green: 'matcha',
  orange: 'ochre',
  purple: 'plum',
  burgundy: 'vermilion',
  vermilion: 'vermilion',
  prussian: 'prussian',
  matcha: 'matcha',
  ochre: 'ochre',
  plum: 'plum',
  custom: 'custom',
};

export const APPEARANCE_LIMITS = {
  surfaceBrightness: { min: -100, max: 100 },
  surfaceContrast: { min: 0.7, max: 1.4 },
  surfaceWarmth: { min: -100, max: 100 },
  borderCrispness: { min: 0, max: 100 },
  floatingOpacity: { min: 0.65, max: 1.0 },
} as const;

export const DEFAULT_CANVAS_MATTE_HEX = '#161616';
export const DEFAULT_CUSTOM_ACCENT_HEX = '#e5e5e5';

/** Ink Studio 2.0 default: the splash-screen look (Ink Noir + Jade Mist). */
export const DEFAULT_APPEARANCE_CONFIG: AppearanceConfig = {
  lookPreset: 'ink-noir',
  baseLookPreset: 'ink-noir',
  surfaceBrightness: 0,
  surfaceContrast: 1.08,
  surfaceWarmth: 70,
  canvasMatteMode: 'linked',
  canvasMatteCustomHex: DEFAULT_CANVAS_MATTE_HEX,
  accent: 'jade',
  customAccentHex: DEFAULT_CUSTOM_ACCENT_HEX,
  cornerRadius: 'machined',
  chromeStyle: 'hairline',
  borderCrispness: 50,
  floatingOpacity: 0.96,
  density: 'balanced',
  fontProfile: 'system',
  iconStrokeWidth: 1.5,
  sliderStyle: 'scrubber',
  brushListStyle: 'stroke',
  layerThumbSize: 'standard',
  scrollbarSize: 'standard',
};

export const INK_THEME_FORMAT_ID = 'ink-studio-theme' as const;
export const INK_THEME_SCHEMA_VERSION = 1 as const;

export interface InkThemePresetFile {
  format: typeof INK_THEME_FORMAT_ID;
  version: typeof INK_THEME_SCHEMA_VERSION;
  name: string;
  author?: string;
  description?: string;
  createdAt?: string;
  appearance: AppearanceConfig;
}

export type ParseThemePresetResult =
  | { ok: true; preset: InkThemePresetFile; warnings: string[] }
  | { ok: false; error: string };

export const VALID_BUILT_IN_LOOK_PRESETS = new Set<BuiltInLookPresetId>(BUILT_IN_LOOK_PRESET_IDS);
export const VALID_LOOK_PRESETS = new Set<LookPresetId>([...BUILT_IN_LOOK_PRESET_IDS, 'custom']);
export const VALID_CANVAS_MATTE_MODES = new Set<CanvasMatteMode>([
  'linked',
  'neutral-dark',
  'neutral-mid',
  'neutral-light',
  'custom',
]);
export const VALID_ACCENT_PIGMENTS = new Set<AccentPigmentId>([
  ...BUILT_IN_ACCENT_PIGMENT_IDS,
  'custom',
]);
export const VALID_CORNER_RADIUS_PRESETS = new Set<CornerRadiusPreset>([
  'sharp',
  'machined',
  'soft',
]);
export const VALID_CHROME_STYLES = new Set<ChromeStyle>(['flat', 'hairline', 'islands']);
export const VALID_DENSITY_PRESETS = new Set<DensityPreset>([
  'compact',
  'balanced',
  'comfortable',
]);
export const VALID_FONT_PROFILES = new Set<FontProfile>(['system', 'humanist', 'technical']);
export const VALID_ICON_STROKE_WIDTHS = new Set<IconStrokeWidth>([1.25, 1.5, 1.85]);
export const VALID_SLIDER_STYLES = new Set<SliderStyle>(['scrubber', 'track']);
export const VALID_BRUSH_LIST_STYLES = new Set<BrushListStyle>(['stroke', 'compact', 'grid', 'tips']);
export const VALID_LAYER_THUMB_SIZES = new Set<LayerThumbSize>(['compact', 'standard', 'large']);
export const VALID_SCROLLBAR_SIZES = new Set<ScrollbarSize>(['slim', 'standard', 'tablet', 'large']);
export const VALID_OVERRIDABLE_TOKEN_KEYS = new Set<OverridableTokenKey>(OVERRIDABLE_TOKEN_KEYS);

const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const SAFE_CSS_COLOR_RE =
  /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|transparent|(?:rgb|rgba|hsl|hsla|oklch|oklab)\(\s*[0-9.eE+\-%deg/,\s]+\))$/i;

export function isValidHex6(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim());
}

export function normalizeHex6(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return fallback;
  if (trimmed.length === 4) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return trimmed.toLowerCase();
}

export function isValidOverrideColorValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return false;
  if (/[;{}<>'"\\]|url\(|expression\(|var\(/i.test(trimmed)) return false;
  return SAFE_CSS_COLOR_RE.test(trimmed);
}

export function migrateLegacyAccentToPigment(legacy: unknown): AccentPigmentId {
  if (typeof legacy !== 'string') return DEFAULT_APPEARANCE_CONFIG.accent;
  return LEGACY_ACCENT_MIGRATION_MAP[legacy] ?? DEFAULT_APPEARANCE_CONFIG.accent;
}

export function createAppearanceFromPreset(
  presetId: BuiltInLookPresetId,
  overrides: Partial<AppearanceConfig> = {}
): AppearanceConfig {
  const preset = LOOK_PRESETS[presetId] ?? LOOK_PRESETS['graphite-atelier'];
  const base: AppearanceConfig = {
    ...DEFAULT_APPEARANCE_CONFIG,
    lookPreset: preset.id,
    baseLookPreset: preset.id,
    surfaceBrightness: 0,
    surfaceContrast: preset.defaultContrast,
    surfaceWarmth: preset.defaultWarmth,
    borderCrispness: preset.defaultBorderCrispness,
    ...overrides,
  };
  return sanitizeAppearanceConfig(base);
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function sanitizeTokenOverrides(raw: unknown): AppearanceTokenOverrides | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const result: AppearanceTokenOverrides = {};
  let count = 0;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (
      VALID_OVERRIDABLE_TOKEN_KEYS.has(key as OverridableTokenKey) &&
      isValidOverrideColorValue(val)
    ) {
      result[key as OverridableTokenKey] = val.trim();
      count += 1;
    }
  }
  return count > 0 ? result : undefined;
}

export interface LegacyAppearanceMigrationHints {
  modernAccent?: unknown;
  modernCustomColor?: unknown;
  uiTone?: unknown;
}

/**
 * Sanitizes and clamps an arbitrary `AppearanceConfig` payload (or migrates from legacy
 * `AppSettings` fields when `raw` is absent). Always returns a complete, finite config.
 */
export function sanitizeAppearanceConfig(
  raw: unknown,
  legacyHints?: LegacyAppearanceMigrationHints
): AppearanceConfig {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;

  // Nothing stored and nothing to migrate: fresh install gets the 2.0 default look
  if (!obj && !legacyHints) {
    return { ...DEFAULT_APPEARANCE_CONFIG };
  }

  // Migrate legacy (pre-appearance) settings: keep the v1 charcoal look those users already know
  if (!obj) {
    let migratedPreset: BuiltInLookPresetId = 'graphite-atelier';
    let migratedWarmth: number | undefined;
    if (legacyHints?.uiTone === 'oled') {
      migratedPreset = 'obsidian-oled';
    } else if (legacyHints?.uiTone === 'slate') {
      migratedPreset = 'graphite-atelier';
      migratedWarmth = -24;
    }

    const preset = LOOK_PRESETS[migratedPreset];
    const migratedAccent =
      legacyHints?.modernAccent === undefined
        ? 'neutral'
        : migrateLegacyAccentToPigment(legacyHints.modernAccent);
    const migratedCustomAccent = normalizeHex6(
      legacyHints?.modernCustomColor,
      DEFAULT_CUSTOM_ACCENT_HEX
    );

    return {
      ...DEFAULT_APPEARANCE_CONFIG,
      lookPreset: migratedWarmth !== undefined ? 'custom' : migratedPreset,
      baseLookPreset: migratedPreset,
      surfaceContrast: preset.defaultContrast,
      surfaceWarmth: migratedWarmth ?? preset.defaultWarmth,
      borderCrispness: preset.defaultBorderCrispness,
      accent: migratedAccent,
      customAccentHex: migratedCustomAccent,
    };
  }

  const rawLookPreset = obj.lookPreset;
  const lookPreset: LookPresetId =
    typeof rawLookPreset === 'string' && VALID_LOOK_PRESETS.has(rawLookPreset as LookPresetId)
      ? (rawLookPreset as LookPresetId)
      : DEFAULT_APPEARANCE_CONFIG.lookPreset;

  const rawBasePreset = obj.baseLookPreset;
  const baseLookPreset: BuiltInLookPresetId =
    lookPreset !== 'custom'
      ? lookPreset
      : typeof rawBasePreset === 'string' &&
          VALID_BUILT_IN_LOOK_PRESETS.has(rawBasePreset as BuiltInLookPresetId)
        ? (rawBasePreset as BuiltInLookPresetId)
        : DEFAULT_APPEARANCE_CONFIG.baseLookPreset ?? 'graphite-atelier';

  const anchorPreset = LOOK_PRESETS[baseLookPreset];

  const surfaceBrightness = roundTo(
    clampNumber(
      obj.surfaceBrightness,
      APPEARANCE_LIMITS.surfaceBrightness.min,
      APPEARANCE_LIMITS.surfaceBrightness.max,
      DEFAULT_APPEARANCE_CONFIG.surfaceBrightness
    ),
    2
  );

  const surfaceContrast = roundTo(
    clampNumber(
      obj.surfaceContrast,
      APPEARANCE_LIMITS.surfaceContrast.min,
      APPEARANCE_LIMITS.surfaceContrast.max,
      anchorPreset.defaultContrast
    ),
    3
  );

  const surfaceWarmth = roundTo(
    clampNumber(
      obj.surfaceWarmth,
      APPEARANCE_LIMITS.surfaceWarmth.min,
      APPEARANCE_LIMITS.surfaceWarmth.max,
      anchorPreset.defaultWarmth
    ),
    2
  );

  const canvasMatteMode: CanvasMatteMode =
    typeof obj.canvasMatteMode === 'string' &&
    VALID_CANVAS_MATTE_MODES.has(obj.canvasMatteMode as CanvasMatteMode)
      ? (obj.canvasMatteMode as CanvasMatteMode)
      : DEFAULT_APPEARANCE_CONFIG.canvasMatteMode;

  const canvasMatteCustomHex = normalizeHex6(obj.canvasMatteCustomHex, DEFAULT_CANVAS_MATTE_HEX);

  const accent: AccentPigmentId =
    typeof obj.accent === 'string'
      ? migrateLegacyAccentToPigment(obj.accent)
      : migrateLegacyAccentToPigment(legacyHints?.modernAccent);

  const customAccentHex = normalizeHex6(
    obj.customAccentHex ?? legacyHints?.modernCustomColor,
    DEFAULT_CUSTOM_ACCENT_HEX
  );

  const cornerRadius: CornerRadiusPreset =
    typeof obj.cornerRadius === 'string' &&
    VALID_CORNER_RADIUS_PRESETS.has(obj.cornerRadius as CornerRadiusPreset)
      ? (obj.cornerRadius as CornerRadiusPreset)
      : DEFAULT_APPEARANCE_CONFIG.cornerRadius;

  const chromeStyle: ChromeStyle =
    typeof obj.chromeStyle === 'string' && VALID_CHROME_STYLES.has(obj.chromeStyle as ChromeStyle)
      ? (obj.chromeStyle as ChromeStyle)
      : DEFAULT_APPEARANCE_CONFIG.chromeStyle;

  const borderCrispness = roundTo(
    clampNumber(
      obj.borderCrispness,
      APPEARANCE_LIMITS.borderCrispness.min,
      APPEARANCE_LIMITS.borderCrispness.max,
      anchorPreset.defaultBorderCrispness
    ),
    2
  );

  const floatingOpacity = roundTo(
    clampNumber(
      obj.floatingOpacity,
      APPEARANCE_LIMITS.floatingOpacity.min,
      APPEARANCE_LIMITS.floatingOpacity.max,
      DEFAULT_APPEARANCE_CONFIG.floatingOpacity
    ),
    3
  );

  const density: DensityPreset =
    typeof obj.density === 'string' && VALID_DENSITY_PRESETS.has(obj.density as DensityPreset)
      ? (obj.density as DensityPreset)
      : DEFAULT_APPEARANCE_CONFIG.density;

  const fontProfile: FontProfile =
    typeof obj.fontProfile === 'string' && VALID_FONT_PROFILES.has(obj.fontProfile as FontProfile)
      ? (obj.fontProfile as FontProfile)
      : DEFAULT_APPEARANCE_CONFIG.fontProfile;

  const iconStrokeWidth: IconStrokeWidth =
    typeof obj.iconStrokeWidth === 'number' &&
    VALID_ICON_STROKE_WIDTHS.has(obj.iconStrokeWidth as IconStrokeWidth)
      ? (obj.iconStrokeWidth as IconStrokeWidth)
      : DEFAULT_APPEARANCE_CONFIG.iconStrokeWidth;

  const sliderStyle: SliderStyle =
    typeof obj.sliderStyle === 'string' && VALID_SLIDER_STYLES.has(obj.sliderStyle as SliderStyle)
      ? (obj.sliderStyle as SliderStyle)
      : DEFAULT_APPEARANCE_CONFIG.sliderStyle;

  const brushListStyle: BrushListStyle =
    typeof obj.brushListStyle === 'string' &&
    VALID_BRUSH_LIST_STYLES.has(obj.brushListStyle as BrushListStyle)
      ? (obj.brushListStyle as BrushListStyle)
      : DEFAULT_APPEARANCE_CONFIG.brushListStyle;

  const layerThumbSize: LayerThumbSize =
    typeof obj.layerThumbSize === 'string' &&
    VALID_LAYER_THUMB_SIZES.has(obj.layerThumbSize as LayerThumbSize)
      ? (obj.layerThumbSize as LayerThumbSize)
      : DEFAULT_APPEARANCE_CONFIG.layerThumbSize;

  const scrollbarSize: ScrollbarSize =
    typeof obj.scrollbarSize === 'string' &&
    VALID_SCROLLBAR_SIZES.has(obj.scrollbarSize as ScrollbarSize)
      ? (obj.scrollbarSize as ScrollbarSize)
      : DEFAULT_APPEARANCE_CONFIG.scrollbarSize;

  const tokenOverrides = sanitizeTokenOverrides(obj.tokenOverrides);

  const sanitized: AppearanceConfig = {
    lookPreset,
    baseLookPreset,
    surfaceBrightness,
    surfaceContrast,
    surfaceWarmth,
    canvasMatteMode,
    canvasMatteCustomHex,
    accent,
    customAccentHex,
    cornerRadius,
    chromeStyle,
    borderCrispness,
    floatingOpacity,
    density,
    fontProfile,
    iconStrokeWidth,
    sliderStyle,
    brushListStyle,
    layerThumbSize,
    scrollbarSize,
  };

  if (tokenOverrides) {
    sanitized.tokenOverrides = tokenOverrides;
  }

  return sanitized;
}
