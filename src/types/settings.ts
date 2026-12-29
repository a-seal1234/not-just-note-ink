import { CanvasColorMode } from './editor';
import { COMMAND_CATALOG, CommandActionId } from './workspace';
import {
  AppearanceConfig,
  DEFAULT_APPEARANCE_CONFIG,
  createAppearanceFromPreset,
  migrateLegacyAccentToPigment,
  normalizeHex6,
  sanitizeAppearanceConfig,
} from './appearance';
import { safeLocalStorageSetItem } from '../utils/safeStorage';
import type { NotebookGridSize, NotebookLayoutDirection, NotebookLayoutMode } from '../utils/notebookContracts';
import {
  DEFAULT_NOTEBOOK_GRID_SIZE,
  DEFAULT_NOTEBOOK_LAYOUT_MODE,
} from '../utils/notebookContracts';
import {
  DEFAULT_INTERFACE_SCALE,
  clampInterfaceScale,
} from '../utils/interfaceScale';
import {
  AppLanguage,
  DEFAULT_APP_LANGUAGE,
  sanitizeAppLanguage,
} from '../i18n';
import {
  DEFAULT_TOUCH_GESTURE_SETTINGS,
  TouchGestureSettings,
  TouchPalmRejectionMode,
  sanitizeTouchGestureSettings,
} from './touch';

export type { AppLanguage };
export * from './touch';

export type { AppearanceConfig };
export { DEFAULT_APPEARANCE_CONFIG };

export type AnchorPosition =
  | 'center'
  | 'top-left'
  | 'top'
  | 'top-right'
  | 'left'
  | 'right'
  | 'bottom-left'
  | 'bottom'
  | 'bottom-right';

export interface ResizeCanvasOptions {
  width: number;
  height: number;
  dpi?: number;
  scaleContent?: boolean;
  anchor?: AnchorPosition;
  /** Optional explicit pixel offset of the old canvas origin inside the new canvas (i.e. -cropX). Overrides `anchor` when finite. */
  offsetX?: number;
  /** Optional explicit pixel offset of the old canvas origin inside the new canvas (i.e. -cropY). Overrides `anchor` when finite. */
  offsetY?: number;
  backgroundColor?: string;
}

export type ThemePreset = 'modern';

export type ModernAccentColor = 'neutral' | 'blue' | 'burgundy' | 'green' | 'purple' | 'orange' | 'custom';

export interface ModernAccentConfig {
  id: Exclude<ModernAccentColor, 'custom'>;
  label: string;
  hex: string;
}

export const DEFAULT_ACCENT_HEX = '#e5e5e5';

export const MODERN_ACCENTS: Record<Exclude<ModernAccentColor, 'custom'>, ModernAccentConfig> = {
  neutral: { id: 'neutral', label: 'Neutral', hex: '#e5e5e5' },
  blue: { id: 'blue', label: 'Blue', hex: '#3b82f6' },
  green: { id: 'green', label: 'Green', hex: '#10b981' },
  orange: { id: 'orange', label: 'Orange', hex: '#f97316' },
  purple: { id: 'purple', label: 'Purple', hex: '#8b5cf6' },
  burgundy: { id: 'burgundy', label: 'Burgundy', hex: '#be123c' },
};

export function resolveModernAccentColor(accent: ModernAccentColor, customColor?: string): string {
  if (accent === 'custom') {
    return customColor && /^#[0-9a-fA-F]{6}$/i.test(customColor) ? customColor : DEFAULT_ACCENT_HEX;
  }
  return MODERN_ACCENTS[accent]?.hex || DEFAULT_ACCENT_HEX;
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  if (typeof hex !== 'string') return null;
  const clean = hex.replace('#', '').trim();
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return isNaN(r) || isNaN(g) || isNaN(b) ? null : { r, g, b };
  }
  if (clean.length === 6) {
    const r = parseInt(clean.substring(0, 2), 16);
    const g = parseInt(clean.substring(2, 4), 16);
    const b = parseInt(clean.substring(4, 6), 16);
    return isNaN(r) || isNaN(g) || isNaN(b) ? null : { r, g, b };
  }
  return null;
}

export function getAccentContrastColor(hex: string): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return '#161616';
  const luminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
  return luminance > 0.55 ? '#161616' : '#e5e5e5';
}

export type ShortcutCategory =
  | 'Tools'
  | 'Sub Tools'
  | 'Menu'
  | 'Canvas View'
  | 'Layer'
  | 'Edit'
  | 'Panels';

export type ShortcutOverrides = Record<string, string>;

export type ModifierKeySlot =
  | 'space'
  | 'shift'
  | 'ctrl'
  | 'alt'
  | 'ctrlSpace'
  | 'shiftSpace'
  | 'altSpace'
  | 'ctrlAlt'
  | 'shiftAlt'
  | 'rightClick'
  | 'middleClick'
  | 'stylusButton1'
  | 'stylusButton2';

export type ModifierAction =
  | 'none'
  | 'pan'
  | 'rotate'
  | 'zoom-drag'
  | 'eyedropper'
  | 'brush-size'
  | 'straight-line'
  | 'temp-eraser'
  | 'undo'
  | 'swap-colors'
  | 'quick-palette';

export type MouseWheelAction = 'zoom' | 'scroll' | 'brush-size';

export interface ModifierKeySettings {
  space: ModifierAction;
  shift: ModifierAction;
  ctrl: ModifierAction;
  alt: ModifierAction;
  ctrlSpace: ModifierAction;
  shiftSpace: ModifierAction;
  altSpace: ModifierAction;
  ctrlAlt: ModifierAction;
  shiftAlt: ModifierAction;
  rightClick: ModifierAction;
  middleClick: ModifierAction;
  stylusButton1: ModifierAction;
  stylusButton2: ModifierAction;
  mouseWheel: MouseWheelAction;
}

export type PressureCurvePoint = [number, number];

export type PressureCurvePreset = 'linear' | 'soft' | 'hard' | 'custom';

export interface PressureCurveSettings {
  enabled: boolean;
  preset: PressureCurvePreset;
  points: PressureCurvePoint[];
}

export const DEFAULT_MODIFIER_KEY_SETTINGS: ModifierKeySettings = {
  space: 'pan',
  shift: 'straight-line',
  ctrl: 'none',
  alt: 'eyedropper',
  ctrlSpace: 'zoom-drag',
  shiftSpace: 'rotate',
  altSpace: 'none',
  ctrlAlt: 'brush-size',
  shiftAlt: 'brush-size',
  rightClick: 'eyedropper',
  middleClick: 'pan',
  stylusButton1: 'eyedropper',
  stylusButton2: 'pan',
  mouseWheel: 'zoom',
};

export const PRESSURE_CURVE_PRESETS: Record<
  Exclude<PressureCurvePreset, 'custom'>,
  PressureCurvePoint[]
> = {
  linear: [
    [0, 0],
    [1, 1],
  ],
  soft: [
    [0, 0],
    [0.25, 0.48],
    [0.6, 0.84],
    [1, 1],
  ],
  hard: [
    [0, 0],
    [0.4, 0.16],
    [0.75, 0.52],
    [1, 1],
  ],
};

export const DEFAULT_PRESSURE_CURVE_SETTINGS: PressureCurveSettings = {
  enabled: true,
  preset: 'linear',
  points: [
    [0, 0],
    [1, 1],
  ],
};

export type RenderBackend = 'auto' | 'webgl2' | 'canvas2d';
export type GpuPowerPreference = 'high-performance' | 'low-power' | 'default';
export type DesktopGraphicsApi = 'auto' | 'd3d11' | 'vulkan' | 'gl' | 'warp';
/** Linux (WebKitGTK) DMA-BUF renderer: `disable` fixes blank windows on NVIDIA + Wayland. */
export type WebkitDmabufMode = 'auto' | 'disable';
export type GpuTexturePoolPreset = 'low' | 'balanced' | 'high' | 'ultra';
export type ViewportResolutionScale = 'native' | 'capped-2x' | '1x' | '0.75x';
export type CanvasFilteringQuality = 'auto' | 'smooth' | 'pixelated';
export type ScratchDiskCompression = 'lz4' | 'none';
export type Preview3DMaxResolution = 1024 | 1920 | 2560;
export type PerformancePresetId = 'battery' | 'balanced' | 'maximum' | 'compatibility';
export type StartupMode = 'home' | 'new-canvas' | 'workspace';

export type QuickPaletteColorMode = 'recent' | 'custom';

export interface QuickPaletteConfig {
  showColors: boolean;
  colorMode: QuickPaletteColorMode;
  customColors: string[];
  showSizeSlider: boolean;
  showOpacitySlider: boolean;
  actionIds: CommandActionId[];
}

export const DEFAULT_QUICK_PALETTE_CUSTOM_COLORS: readonly string[] = [
  '#000000',
  '#ffffff',
  '#6b7280',
  '#ef4444',
  '#f97316',
  '#eab308',
  '#22c55e',
  '#06b6d4',
  '#3b82f6',
  '#8b5cf6',
  '#ec4899',
  '#92400e',
];

export const DEFAULT_QUICK_PALETTE_CONFIG: QuickPaletteConfig = {
  showColors: true,
  colorMode: 'recent',
  customColors: [...DEFAULT_QUICK_PALETTE_CUSTOM_COLORS],
  showSizeSlider: true,
  showOpacitySlider: false,
  actionIds: ['undo', 'redo', 'flip-h'],
};

export interface AppSettings {
  // User Profile & Language
  userName: string;
  hasPromptedName: boolean;
  language: AppLanguage;

  // Appearance & Theme
  themePreset: ThemePreset;
  modernAccent: ModernAccentColor;
  modernCustomColor: string;
  uiTone?: 'slate' | 'oled' | 'charcoal';
  appearance: AppearanceConfig;
  interfaceScale: number;
  showCheckerboard: boolean;
  showCanvasShadow: boolean;
  showCursorCoordinates: boolean;
  showPressureInStatusBar: boolean;
  confirmBeforeCloseApp: boolean;
  confirmBrushDeletion: boolean;
  startupMode: StartupMode;

  // Canvas Defaults
  defaultWidth: number;
  defaultHeight: number;
  defaultDpi: number;
  defaultColorMode: CanvasColorMode;
  defaultBgColor: string;
  defaultLockRatio: boolean;

  // Brush & Tools
  defaultBrushSize: number;
  defaultStabilization: number;
  usePressureByDefault: boolean;
  smoothingEnabled: boolean;
  quickShapeEnabled: boolean;
  /** Drawing on an empty animation frame adds a cel (a new layer) for it. */
  autoCreateAnimationCels: boolean;
  /** New cels go into a folder with the others instead of on top of the layer list. */
  groupAnimationCels: boolean;
  maxHistorySteps: number;

  // Shortcuts, Modifier Keys, Touch Gestures & Pen Pressure Calibration
  shortcuts: ShortcutOverrides;
  modifierKeys: ModifierKeySettings;
  touchGestures: TouchGestureSettings;
  pressureCurve: PressureCurveSettings;
  quickPalette: QuickPaletteConfig;

  // Performance, GPU, Memory & Scratch Disk
  autoOptimizePerformance: boolean;
  tileMemoryBudgetMb: number;
  memoryAllocationPercent: number;
  undoRamSteps: number;
  offloadInactiveTabs: boolean;
  renderBackend: RenderBackend;
  gpuPowerPreference: GpuPowerPreference;
  desktopGraphicsApi: DesktopGraphicsApi;
  /** Linux only: WebKitGTK DMA-BUF renderer (applied at the next start). */
  webkitDmabufRenderer: WebkitDmabufMode;
  gpuBrushAcceleration: boolean;
  gpuTexturePoolPreset: GpuTexturePoolPreset;
  layerStackCaching: boolean;
  viewportResolutionScale: ViewportResolutionScale;
  canvasFilteringQuality: CanvasFilteringQuality;
  scratchDiskPath: string;
  scratchDiskCompression: ScratchDiskCompression;
  cpuWorkerThreads: number; // 0 = Auto (all logical cores)
  /** Android only: when true, single-finger drawing on the canvas is blocked
   *  (palm/finger UI taps and two-finger pan/zoom still work). Defaults to
   *  true on Android at first load; ignored on desktop. */
  stylusOnlyDrawing: boolean;
  /** When true, single-finger touch on the canvas smoothly pans/scrolls the
   *  viewport instead of drawing (pen and mouse draw normally; two-finger
   *  pinch/zoom continues working). When undefined, defaults to `true` in
   *  notebook mode and `false` in canvas mode. */
  touchPanOnly?: boolean;
  /** Continuous Scroll view mode (Phase 1): notebook pages are laid out in
   *  one World Space frame — panning is unclamped across the full multi-page
   *  bounds and neighbor pages render around the active page. When undefined,
   *  defaults to `true` for notebook documents and `false` for single-page
   *  canvases (legacy Single-Page mode). */
  continuousScroll?: boolean;
  /** Continuous Scroll layout arrangement (Phase 2A): how notebook pages are
   *  arranged in World Space (`linear` | `spread` | `grid` | `cross`). When
   *  undefined, defaults to `'linear'`. Notebook-mode only — single-page
   *  canvases always resolve to `'linear'` (see resolveEffectiveLayoutMode). */
  layoutMode?: NotebookLayoutMode;
  /** Center block / grid size K for `grid`/`cross` arrangements (1 | 3 | 5).
   *  When undefined, defaults to 3 — preserves the Phase 1 `[n-1, n, n+1]`
   *  navigator strip (r = 1). Notebook-mode only. */
  centerSize?: NotebookGridSize;
  /** Stacking axis for the `linear` arrangement (`vertical` | `horizontal`).
   *  When undefined, defaults to `'vertical'`. Notebook-mode only. */
  layoutDirection?: NotebookLayoutDirection;
  useNativeRustAcceleration: boolean;
  preview3DMaxResolution: Preview3DMaxResolution;
  preview3DAntialias: boolean;

  // Auto-Updater (Desktop)
  autoCheckUpdates: boolean;
  skippedUpdateVersion: string;

  // Collaborative Drawing (Optional WebRTC Signaling & TURN)
  collabSignalingUrl: string;
  collabTurnUrl: string;
  collabTurnUsername: string;
  collabTurnCredential: string;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  userName: '',
  hasPromptedName: true,
  language: DEFAULT_APP_LANGUAGE,
  themePreset: 'modern',
  modernAccent: 'neutral',
  modernCustomColor: DEFAULT_ACCENT_HEX,
  uiTone: 'charcoal',
  appearance: { ...DEFAULT_APPEARANCE_CONFIG },
  interfaceScale: DEFAULT_INTERFACE_SCALE,
  showCheckerboard: true,
  showCanvasShadow: false,
  showCursorCoordinates: true,
  showPressureInStatusBar: true,
  confirmBeforeCloseApp: true,
  confirmBrushDeletion: true,
  startupMode: 'home',

  defaultWidth: 1920,
  defaultHeight: 1080,
  defaultDpi: 300,
  defaultColorMode: 'color',
  defaultBgColor: '#ffffff',
  defaultLockRatio: true,

  defaultBrushSize: 14,
  defaultStabilization: 0,
  usePressureByDefault: true,
  smoothingEnabled: true,
  quickShapeEnabled: false,
  autoCreateAnimationCels: true,
  groupAnimationCels: false,
  maxHistorySteps: 50,

  shortcuts: {},
  modifierKeys: { ...DEFAULT_MODIFIER_KEY_SETTINGS },
  touchGestures: { ...DEFAULT_TOUCH_GESTURE_SETTINGS },
  pressureCurve: {
    ...DEFAULT_PRESSURE_CURVE_SETTINGS,
    points: DEFAULT_PRESSURE_CURVE_SETTINGS.points.map(([x, y]) => [x, y] as PressureCurvePoint),
  },
  quickPalette: {
    ...DEFAULT_QUICK_PALETTE_CONFIG,
    customColors: [...DEFAULT_QUICK_PALETTE_CONFIG.customColors],
    actionIds: [...DEFAULT_QUICK_PALETTE_CONFIG.actionIds],
  },

  autoOptimizePerformance: true,
  tileMemoryBudgetMb: 1024,
  memoryAllocationPercent: 25,
  undoRamSteps: 15,
  offloadInactiveTabs: true,
  renderBackend: 'auto',
  gpuPowerPreference: 'high-performance',
  desktopGraphicsApi: 'auto',
  webkitDmabufRenderer: 'auto',
  gpuBrushAcceleration: true,
  gpuTexturePoolPreset: 'balanced',
  layerStackCaching: true,
  viewportResolutionScale: 'capped-2x',
  canvasFilteringQuality: 'auto',
  scratchDiskPath: '',
  scratchDiskCompression: 'lz4',
  cpuWorkerThreads: 0,
  stylusOnlyDrawing: false,
  useNativeRustAcceleration: true,
  preview3DMaxResolution: 1920,
  preview3DAntialias: true,

  autoCheckUpdates: true,
  skippedUpdateVersion: '',

  collabSignalingUrl: '',
  collabTurnUrl: '',
  collabTurnUsername: '',
  collabTurnCredential: '',
};

const VALID_MODIFIER_ACTIONS = new Set<ModifierAction>([
  'none',
  'pan',
  'rotate',
  'zoom-drag',
  'eyedropper',
  'brush-size',
  'straight-line',
  'temp-eraser',
  'undo',
  'swap-colors',
  'quick-palette',
]);

const VALID_MOUSE_WHEEL_ACTIONS = new Set<MouseWheelAction>(['zoom', 'scroll', 'brush-size']);
const VALID_QUICK_PALETTE_COMMAND_IDS = new Set<string>(COMMAND_CATALOG.map((c) => c.id));

export function sanitizeStartupMode(raw: unknown): StartupMode {
  if (raw === 'home' || raw === 'new-canvas' || raw === 'workspace') {
    return raw;
  }
  return 'home';
}

export function sanitizeQuickPaletteConfig(raw: unknown): QuickPaletteConfig {
  const defaults: QuickPaletteConfig = {
    ...DEFAULT_QUICK_PALETTE_CONFIG,
    customColors: [...DEFAULT_QUICK_PALETTE_CONFIG.customColors],
    actionIds: [...DEFAULT_QUICK_PALETTE_CONFIG.actionIds],
  };
  if (!raw || typeof raw !== 'object') return defaults;
  const obj = raw as Record<string, unknown>;
  const showColors =
    typeof obj.showColors === 'boolean' ? obj.showColors : defaults.showColors;
  const colorMode: QuickPaletteColorMode =
    obj.colorMode === 'custom' || obj.colorMode === 'recent' ? obj.colorMode : defaults.colorMode;

  let customColors = defaults.customColors;
  if (Array.isArray(obj.customColors)) {
    const seen = new Set<string>();
    const cleaned: string[] = [];
    for (const entry of obj.customColors) {
      if (typeof entry !== 'string') continue;
      const norm = normalizeHex6(entry, '');
      if (!norm) continue;
      const lower = norm.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        cleaned.push(lower);
      }
      if (cleaned.length >= 18) break;
    }
    customColors = cleaned;
  }

  const showSizeSlider =
    typeof obj.showSizeSlider === 'boolean' ? obj.showSizeSlider : defaults.showSizeSlider;
  const showOpacitySlider =
    typeof obj.showOpacitySlider === 'boolean'
      ? obj.showOpacitySlider
      : defaults.showOpacitySlider;

  let actionIds = defaults.actionIds;
  if (Array.isArray(obj.actionIds)) {
    const seen = new Set<string>();
    const cleaned: CommandActionId[] = [];
    for (const id of obj.actionIds) {
      if (typeof id === 'string' && VALID_QUICK_PALETTE_COMMAND_IDS.has(id) && !seen.has(id)) {
        seen.add(id);
        cleaned.push(id as CommandActionId);
      }
      if (cleaned.length >= 12) break;
    }
    actionIds = cleaned;
  }

  return {
    showColors,
    colorMode,
    customColors,
    showSizeSlider,
    showOpacitySlider,
    actionIds,
  };
}

export function sanitizeModifierKeys(raw: unknown): ModifierKeySettings {
  const result: ModifierKeySettings = { ...DEFAULT_MODIFIER_KEY_SETTINGS };
  if (!raw || typeof raw !== 'object') return result;
  const obj = raw as Record<string, unknown>;
  const slots: ModifierKeySlot[] = [
    'space',
    'shift',
    'ctrl',
    'alt',
    'ctrlSpace',
    'shiftSpace',
    'altSpace',
    'ctrlAlt',
    'shiftAlt',
    'rightClick',
    'middleClick',
    'stylusButton1',
    'stylusButton2',
  ];
  for (const slot of slots) {
    if (typeof obj[slot] === 'string' && VALID_MODIFIER_ACTIONS.has(obj[slot] as ModifierAction)) {
      result[slot] = obj[slot] as ModifierAction;
    }
  }
  if (
    typeof obj.mouseWheel === 'string' &&
    VALID_MOUSE_WHEEL_ACTIONS.has(obj.mouseWheel as MouseWheelAction)
  ) {
    result.mouseWheel = obj.mouseWheel as MouseWheelAction;
  }
  return result;
}

function sanitizeShortcuts(raw: unknown): ShortcutOverrides {
  const result: ShortcutOverrides = {};
  if (!raw || typeof raw !== 'object') return result;
  const obj = raw as Record<string, unknown>;
  for (const [key, val] of Object.entries(obj)) {
    if (typeof key === 'string' && typeof val === 'string') {
      result[key] = val;
    }
  }
  return result;
}

function sanitizePressureCurve(raw: unknown): PressureCurveSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_PRESSURE_CURVE_SETTINGS,
      points: DEFAULT_PRESSURE_CURVE_SETTINGS.points.map(([x, y]) => [x, y] as PressureCurvePoint),
    };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : true;
  const preset: PressureCurvePreset =
    obj.preset === 'linear' ||
    obj.preset === 'soft' ||
    obj.preset === 'hard' ||
    obj.preset === 'custom'
      ? obj.preset
      : 'custom';
  const rawPts = Array.isArray(obj.points) ? obj.points : DEFAULT_PRESSURE_CURVE_SETTINGS.points;
  const validPts: PressureCurvePoint[] = [];
  for (const p of rawPts) {
    if (
      Array.isArray(p) &&
      p.length >= 2 &&
      typeof p[0] === 'number' &&
      typeof p[1] === 'number' &&
      Number.isFinite(p[0]) &&
      Number.isFinite(p[1])
    ) {
      validPts.push([
        Math.max(0, Math.min(1, p[0])),
        Math.max(0, Math.min(1, p[1])),
      ]);
    }
  }
  validPts.sort((a, b) => a[0] - b[0]);
  if (validPts.length < 2) {
    return {
      enabled,
      preset: 'linear',
      points: [
        [0, 0],
        [1, 1],
      ],
    };
  }
  return { enabled, preset, points: validPts };
}

const SETTINGS_KEY = 'ink_studio_app_settings';
export const LEGACY_PALM_REJECTION_STORAGE_KEY = 'ink_studio_palm_rejection_mode_v1';
export const NICKNAME_STORAGE_KEY = 'ink_studio_nickname';
export const NICKNAME_CUSTOMIZED_STORAGE_KEY = 'ink_nickname_customized';

function readLegacyPalmRejectionMode(): TouchPalmRejectionMode | null {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
      const raw = localStorage.getItem(LEGACY_PALM_REJECTION_STORAGE_KEY);
      if (raw === 'smart' || raw === 'pen-only' || raw === 'off') {
        return raw;
      }
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

/** Android WebView runtime (Tauri Android). Used for Android-only defaults. */
export function isAndroidRuntime(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android/i.test(navigator.userAgent || '');
}

export function loadAppSettings(): AppSettings {
  const legacyPalm = readLegacyPalmRejectionMode();
  try {
    if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') {
      return {
        ...DEFAULT_APP_SETTINGS,
        stylusOnlyDrawing: isAndroidRuntime(),
        appearance: { ...DEFAULT_APPEARANCE_CONFIG },
        shortcuts: {},
        modifierKeys: { ...DEFAULT_MODIFIER_KEY_SETTINGS },
        touchGestures: sanitizeTouchGestureSettings(undefined, legacyPalm),
        pressureCurve: {
          ...DEFAULT_PRESSURE_CURVE_SETTINGS,
          points: DEFAULT_PRESSURE_CURVE_SETTINGS.points.map(([x, y]) => [x, y] as PressureCurvePoint),
        },
        quickPalette: sanitizeQuickPaletteConfig(undefined),
      };
    }
    const raw = localStorage.getItem(SETTINGS_KEY);
    const storedNickname = localStorage.getItem(NICKNAME_STORAGE_KEY) || '';
    if (raw) {
      const parsedRaw = JSON.parse(raw);
      if (parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)) {
      const parsed = parsedRaw as Record<string, any>;
      const validLanguage: AppLanguage = sanitizeAppLanguage(parsed.language);
      const validTheme: ThemePreset = 'modern';
      const validAccent: ModernAccentColor = [
        'neutral',
        'blue',
        'burgundy',
        'green',
        'purple',
        'orange',
        'custom',
      ].includes(parsed.modernAccent)
        ? parsed.modernAccent
        : 'neutral';
      const validCustomColor: string =
        typeof parsed.modernCustomColor === 'string' && /^#[0-9a-fA-F]{6}$/i.test(parsed.modernCustomColor)
          ? parsed.modernCustomColor
          : DEFAULT_ACCENT_HEX;
      const validTone: 'slate' | 'oled' | 'charcoal' = ['slate', 'oled', 'charcoal'].includes(parsed.uiTone)
        ? parsed.uiTone
        : 'charcoal';
      const validAppearance: AppearanceConfig = sanitizeAppearanceConfig(parsed.appearance, {
        modernAccent: validAccent,
        modernCustomColor: validCustomColor,
        uiTone: validTone,
      });
      const validInterfaceScale: number = clampInterfaceScale(parsed.interfaceScale);
      const validAutoOptimizePerformance: boolean =
        typeof parsed.autoOptimizePerformance === 'boolean'
          ? parsed.autoOptimizePerformance
          : DEFAULT_APP_SETTINGS.autoOptimizePerformance;
      const validBudget: number =
        typeof parsed.tileMemoryBudgetMb === 'number' &&
        Number.isFinite(parsed.tileMemoryBudgetMb) &&
        parsed.tileMemoryBudgetMb >= 256 &&
        parsed.tileMemoryBudgetMb <= 32768
          ? Math.round(parsed.tileMemoryBudgetMb)
          : DEFAULT_APP_SETTINGS.tileMemoryBudgetMb;
      const validMemoryPercent: number =
        typeof parsed.memoryAllocationPercent === 'number' &&
        Number.isFinite(parsed.memoryAllocationPercent)
          ? Math.max(20, Math.min(85, Math.round(parsed.memoryAllocationPercent)))
          : DEFAULT_APP_SETTINGS.memoryAllocationPercent;
      const validMaxHistorySteps: number =
        typeof parsed.maxHistorySteps === 'number' && Number.isFinite(parsed.maxHistorySteps)
          ? Math.max(10, Math.min(200, Math.round(parsed.maxHistorySteps)))
          : DEFAULT_APP_SETTINGS.maxHistorySteps;
      const validQuickShapeEnabled: boolean =
        typeof parsed.quickShapeEnabled === 'boolean'
          ? parsed.quickShapeEnabled
          : DEFAULT_APP_SETTINGS.quickShapeEnabled;
      const validUndoRamSteps: number =
        typeof parsed.undoRamSteps === 'number' && Number.isFinite(parsed.undoRamSteps)
          ? Math.max(4, Math.min(50, Math.round(parsed.undoRamSteps)))
          : DEFAULT_APP_SETTINGS.undoRamSteps;
      const validOffloadInactiveTabs: boolean =
        typeof parsed.offloadInactiveTabs === 'boolean'
          ? parsed.offloadInactiveTabs
          : DEFAULT_APP_SETTINGS.offloadInactiveTabs;
      const validStylusOnlyDrawing: boolean =
        typeof parsed.stylusOnlyDrawing === 'boolean'
          ? parsed.stylusOnlyDrawing
          : DEFAULT_APP_SETTINGS.stylusOnlyDrawing;
      const validTouchPanOnly: boolean | undefined =
        typeof parsed.touchPanOnly === 'boolean' ? parsed.touchPanOnly : undefined;
      const validContinuousScroll: boolean | undefined =
        typeof parsed.continuousScroll === 'boolean' ? parsed.continuousScroll : undefined;
      const validLayoutMode: NotebookLayoutMode | undefined =
        parsed.layoutMode === 'linear' ||
        parsed.layoutMode === 'spread' ||
        parsed.layoutMode === 'grid' ||
        parsed.layoutMode === 'cross'
          ? parsed.layoutMode
          : undefined;
      const validCenterSize: NotebookGridSize | undefined =
        parsed.centerSize === 1 || parsed.centerSize === 3 || parsed.centerSize === 5
          ? parsed.centerSize
          : undefined;
      const validLayoutDirection: NotebookLayoutDirection | undefined =
        parsed.layoutDirection === 'vertical' || parsed.layoutDirection === 'horizontal'
          ? parsed.layoutDirection
          : undefined;
      // 'webgl2' is a legacy WebGL-renderer value; the DX12 engine treats it exactly like 'auto'.
      const validRenderBackend: RenderBackend = ['auto', 'canvas2d'].includes(
        parsed.renderBackend
      )
        ? parsed.renderBackend
        : DEFAULT_APP_SETTINGS.renderBackend;
      const validGpuPowerPreference: GpuPowerPreference = [
        'high-performance',
        'low-power',
        'default',
      ].includes(parsed.gpuPowerPreference)
        ? parsed.gpuPowerPreference
        : DEFAULT_APP_SETTINGS.gpuPowerPreference;
      const validDesktopGraphicsApi: DesktopGraphicsApi = [
        'auto',
        'd3d11',
        'vulkan',
        'gl',
        'warp',
      ].includes(parsed.desktopGraphicsApi)
        ? // Older builds stored software mode as canvas2d + 'warp', which also forced the whole
          // interface onto ANGLE WARP. Software mode now only moves the canvas engine to the CPU.
          validRenderBackend === 'canvas2d' && parsed.desktopGraphicsApi === 'warp'
          ? 'auto'
          : parsed.desktopGraphicsApi
        : DEFAULT_APP_SETTINGS.desktopGraphicsApi;
      const validWebkitDmabufRenderer: WebkitDmabufMode =
        parsed.webkitDmabufRenderer === 'disable' ? 'disable' : 'auto';
      const validGpuBrushAcceleration: boolean =
        typeof parsed.gpuBrushAcceleration === 'boolean'
          ? parsed.gpuBrushAcceleration
          : DEFAULT_APP_SETTINGS.gpuBrushAcceleration;
      const validGpuTexturePoolPreset: GpuTexturePoolPreset = [
        'low',
        'balanced',
        'high',
        'ultra',
      ].includes(parsed.gpuTexturePoolPreset)
        ? parsed.gpuTexturePoolPreset
        : DEFAULT_APP_SETTINGS.gpuTexturePoolPreset;
      const validLayerStackCaching: boolean =
        typeof parsed.layerStackCaching === 'boolean'
          ? parsed.layerStackCaching
          : DEFAULT_APP_SETTINGS.layerStackCaching;
      const validViewportResolutionScale: ViewportResolutionScale = [
        'native',
        'capped-2x',
        '1x',
        '0.75x',
      ].includes(parsed.viewportResolutionScale)
        ? parsed.viewportResolutionScale
        : DEFAULT_APP_SETTINGS.viewportResolutionScale;
      const validCanvasFilteringQuality: CanvasFilteringQuality = [
        'auto',
        'smooth',
        'pixelated',
      ].includes(parsed.canvasFilteringQuality)
        ? parsed.canvasFilteringQuality
        : DEFAULT_APP_SETTINGS.canvasFilteringQuality;
      const validScratchDiskPath: string =
        typeof parsed.scratchDiskPath === 'string' && !parsed.scratchDiskPath.includes('\0')
          ? parsed.scratchDiskPath.trim()
          : DEFAULT_APP_SETTINGS.scratchDiskPath;
      const validScratchDiskCompression: ScratchDiskCompression = ['lz4', 'none'].includes(
        parsed.scratchDiskCompression
      )
        ? parsed.scratchDiskCompression
        : DEFAULT_APP_SETTINGS.scratchDiskCompression;
      const validCpuWorkerThreads: number =
        typeof parsed.cpuWorkerThreads === 'number' && Number.isFinite(parsed.cpuWorkerThreads)
          ? Math.max(0, Math.min(64, Math.round(parsed.cpuWorkerThreads)))
          : DEFAULT_APP_SETTINGS.cpuWorkerThreads;
      const validUseNativeRustAcceleration: boolean =
        typeof parsed.useNativeRustAcceleration === 'boolean'
          ? parsed.useNativeRustAcceleration
          : DEFAULT_APP_SETTINGS.useNativeRustAcceleration;
      const validPreview3DMaxResolution: Preview3DMaxResolution = [1024, 1920, 2560].includes(
        parsed.preview3DMaxResolution
      )
        ? parsed.preview3DMaxResolution
        : DEFAULT_APP_SETTINGS.preview3DMaxResolution;
      const validPreview3DAntialias: boolean =
        typeof parsed.preview3DAntialias === 'boolean'
          ? parsed.preview3DAntialias
          : DEFAULT_APP_SETTINGS.preview3DAntialias;
      const validAutoCheckUpdates: boolean =
        typeof parsed.autoCheckUpdates === 'boolean'
          ? parsed.autoCheckUpdates
          : DEFAULT_APP_SETTINGS.autoCheckUpdates;
      const validConfirmBeforeCloseApp: boolean =
        typeof parsed.confirmBeforeCloseApp === 'boolean'
          ? parsed.confirmBeforeCloseApp
          : DEFAULT_APP_SETTINGS.confirmBeforeCloseApp;
      const validConfirmBrushDeletion: boolean =
        typeof parsed.confirmBrushDeletion === 'boolean'
          ? parsed.confirmBrushDeletion
          : DEFAULT_APP_SETTINGS.confirmBrushDeletion;
      const validStartupMode: StartupMode = sanitizeStartupMode(parsed.startupMode);
      const validSkippedUpdateVersion: string =
        typeof parsed.skippedUpdateVersion === 'string'
          ? parsed.skippedUpdateVersion.trim()
          : DEFAULT_APP_SETTINGS.skippedUpdateVersion;
      const validCollabSignalingUrl: string =
        typeof parsed.collabSignalingUrl === 'string' && !parsed.collabSignalingUrl.includes('\0')
          ? parsed.collabSignalingUrl.trim().slice(0, 512)
          : DEFAULT_APP_SETTINGS.collabSignalingUrl;
      const validCollabTurnUrl: string =
        typeof parsed.collabTurnUrl === 'string' && !parsed.collabTurnUrl.includes('\0')
          ? parsed.collabTurnUrl.trim().slice(0, 512)
          : DEFAULT_APP_SETTINGS.collabTurnUrl;
      const validCollabTurnUsername: string =
        typeof parsed.collabTurnUsername === 'string' && !parsed.collabTurnUsername.includes('\0')
          ? parsed.collabTurnUsername.trim().slice(0, 256)
          : DEFAULT_APP_SETTINGS.collabTurnUsername;
      const validCollabTurnCredential: string =
        typeof parsed.collabTurnCredential === 'string' && !parsed.collabTurnCredential.includes('\0')
          ? parsed.collabTurnCredential.trim().slice(0, 256)
          : DEFAULT_APP_SETTINGS.collabTurnCredential;
      const validDefaultWidth: number =
        typeof parsed.defaultWidth === 'number' && Number.isFinite(parsed.defaultWidth) && parsed.defaultWidth >= 1
          ? Math.round(parsed.defaultWidth)
          : DEFAULT_APP_SETTINGS.defaultWidth;
      const validDefaultHeight: number =
        typeof parsed.defaultHeight === 'number' && Number.isFinite(parsed.defaultHeight) && parsed.defaultHeight >= 1
          ? Math.round(parsed.defaultHeight)
          : DEFAULT_APP_SETTINGS.defaultHeight;
      const validDefaultDpi: number =
        typeof parsed.defaultDpi === 'number' && Number.isFinite(parsed.defaultDpi) && parsed.defaultDpi >= 1
          ? Math.round(parsed.defaultDpi)
          : DEFAULT_APP_SETTINGS.defaultDpi;
      const validDefaultColorMode: CanvasColorMode =
        parsed.defaultColorMode === 'color' ||
        parsed.defaultColorMode === 'grayscale' ||
        parsed.defaultColorMode === 'monochrome'
          ? parsed.defaultColorMode
          : DEFAULT_APP_SETTINGS.defaultColorMode;
      const validDefaultBgColor: string =
        typeof parsed.defaultBgColor === 'string' && parsed.defaultBgColor.trim().length > 0
          ? parsed.defaultBgColor
          : DEFAULT_APP_SETTINGS.defaultBgColor;
      return {
        ...DEFAULT_APP_SETTINGS,
        ...parsed,
        userName: typeof parsed.userName === 'string' ? parsed.userName : storedNickname,
        hasPromptedName: typeof parsed.hasPromptedName === 'boolean' ? parsed.hasPromptedName : true,
        language: validLanguage,
        themePreset: validTheme,
        modernAccent: validAccent,
        modernCustomColor: validCustomColor,
        uiTone: validTone,
        appearance: validAppearance,
        interfaceScale: validInterfaceScale,
        defaultWidth: validDefaultWidth,
        defaultHeight: validDefaultHeight,
        defaultDpi: validDefaultDpi,
        defaultColorMode: validDefaultColorMode,
        defaultBgColor: validDefaultBgColor,
        quickShapeEnabled: validQuickShapeEnabled,
        autoCreateAnimationCels: parsed.autoCreateAnimationCels !== false,
        groupAnimationCels: parsed.groupAnimationCels === true,
        maxHistorySteps: validMaxHistorySteps,
        collabSignalingUrl: validCollabSignalingUrl,
        collabTurnUrl: validCollabTurnUrl,
        collabTurnUsername: validCollabTurnUsername,
        collabTurnCredential: validCollabTurnCredential,
        autoOptimizePerformance: validAutoOptimizePerformance,
        tileMemoryBudgetMb: validBudget,
        memoryAllocationPercent: validMemoryPercent,
        undoRamSteps: validUndoRamSteps,
        offloadInactiveTabs: validOffloadInactiveTabs,
        renderBackend: validRenderBackend,
        gpuPowerPreference: validGpuPowerPreference,
        desktopGraphicsApi: validDesktopGraphicsApi,
        webkitDmabufRenderer: validWebkitDmabufRenderer,
        gpuBrushAcceleration: validGpuBrushAcceleration,
        gpuTexturePoolPreset: validGpuTexturePoolPreset,
        layerStackCaching: validLayerStackCaching,
        viewportResolutionScale: validViewportResolutionScale,
        canvasFilteringQuality: validCanvasFilteringQuality,
        scratchDiskPath: validScratchDiskPath,
        scratchDiskCompression: validScratchDiskCompression,
        cpuWorkerThreads: validCpuWorkerThreads,
        stylusOnlyDrawing: validStylusOnlyDrawing,
        ...(validTouchPanOnly !== undefined ? { touchPanOnly: validTouchPanOnly } : {}),
        ...(validContinuousScroll !== undefined ? { continuousScroll: validContinuousScroll } : {}),
        ...(validLayoutMode !== undefined ? { layoutMode: validLayoutMode } : {}),
        ...(validCenterSize !== undefined ? { centerSize: validCenterSize } : {}),
        ...(validLayoutDirection !== undefined ? { layoutDirection: validLayoutDirection } : {}),
        useNativeRustAcceleration: validUseNativeRustAcceleration,
        preview3DMaxResolution: validPreview3DMaxResolution,
        preview3DAntialias: validPreview3DAntialias,
        autoCheckUpdates: validAutoCheckUpdates,
        confirmBeforeCloseApp: validConfirmBeforeCloseApp,
        confirmBrushDeletion: validConfirmBrushDeletion,
        startupMode: validStartupMode,
        skippedUpdateVersion: validSkippedUpdateVersion,
        shortcuts: sanitizeShortcuts(parsed.shortcuts),
        modifierKeys: sanitizeModifierKeys(parsed.modifierKeys),
        touchGestures: sanitizeTouchGestureSettings(parsed.touchGestures, legacyPalm),
        pressureCurve: sanitizePressureCurve(parsed.pressureCurve),
        quickPalette: sanitizeQuickPaletteConfig(parsed.quickPalette),
      };
      }
    } else if (storedNickname) {
      return {
        ...DEFAULT_APP_SETTINGS,
        stylusOnlyDrawing: isAndroidRuntime(),
        appearance: { ...DEFAULT_APPEARANCE_CONFIG },
        userName: storedNickname,
        hasPromptedName: true,
        shortcuts: {},
        modifierKeys: { ...DEFAULT_MODIFIER_KEY_SETTINGS },
        touchGestures: sanitizeTouchGestureSettings(undefined, legacyPalm),
        pressureCurve: {
          ...DEFAULT_PRESSURE_CURVE_SETTINGS,
          points: DEFAULT_PRESSURE_CURVE_SETTINGS.points.map(([x, y]) => [x, y] as PressureCurvePoint),
        },
        quickPalette: sanitizeQuickPaletteConfig(undefined),
      };
    }
  } catch (err) {
    console.warn('Failed to load settings from localStorage:', err);
  }
  return {
    ...DEFAULT_APP_SETTINGS,
    stylusOnlyDrawing: isAndroidRuntime(),
    appearance: { ...DEFAULT_APPEARANCE_CONFIG },
    shortcuts: {},
    modifierKeys: { ...DEFAULT_MODIFIER_KEY_SETTINGS },
    touchGestures: sanitizeTouchGestureSettings(undefined, legacyPalm),
    pressureCurve: {
      ...DEFAULT_PRESSURE_CURVE_SETTINGS,
      points: DEFAULT_PRESSURE_CURVE_SETTINGS.points.map(([x, y]) => [x, y] as PressureCurvePoint),
    },
    quickPalette: sanitizeQuickPaletteConfig(undefined),
  };
}

/**
 * Keeps legacy `modernAccent` / `modernCustomColor` / `uiTone` settings and the new
 * `appearance` config bidirectionally synchronized while legacy settings UI still exists.
 */
export function reconcileAppearanceSettings(
  prev: AppSettings,
  next: AppSettings
): AppSettings {
  const appearanceChanged = next.appearance !== prev.appearance;
  const legacyAccentChanged =
    next.modernAccent !== prev.modernAccent || next.modernCustomColor !== prev.modernCustomColor;
  const legacyToneChanged = next.uiTone !== prev.uiTone;

  if (!appearanceChanged && (legacyAccentChanged || legacyToneChanged)) {
    let nextAppearance: AppearanceConfig = { ...prev.appearance };

    if (legacyToneChanged) {
      if (next.uiTone === 'oled') {
        nextAppearance = createAppearanceFromPreset('obsidian-oled', {
          accent: nextAppearance.accent,
          customAccentHex: nextAppearance.customAccentHex,
          scrollbarSize: nextAppearance.scrollbarSize,
        });
      } else if (next.uiTone === 'slate') {
        nextAppearance = createAppearanceFromPreset('graphite-atelier', {
          lookPreset: 'custom',
          baseLookPreset: 'graphite-atelier',
          surfaceWarmth: -24,
          accent: nextAppearance.accent,
          customAccentHex: nextAppearance.customAccentHex,
          scrollbarSize: nextAppearance.scrollbarSize,
        });
      } else {
        nextAppearance = createAppearanceFromPreset('graphite-atelier', {
          accent: nextAppearance.accent,
          customAccentHex: nextAppearance.customAccentHex,
          scrollbarSize: nextAppearance.scrollbarSize,
        });
      }
    }

    if (legacyAccentChanged) {
      nextAppearance = {
        ...nextAppearance,
        accent: migrateLegacyAccentToPigment(next.modernAccent),
        customAccentHex: normalizeHex6(next.modernCustomColor, nextAppearance.customAccentHex),
      };
    }

    return {
      ...next,
      appearance: sanitizeAppearanceConfig(nextAppearance),
    };
  }

  const sanitizedAppearance = sanitizeAppearanceConfig(next.appearance, {
    modernAccent: next.modernAccent,
    modernCustomColor: next.modernCustomColor,
    uiTone: next.uiTone,
  });

  if (appearanceChanged) {
    return {
      ...next,
      appearance: sanitizedAppearance,
      modernCustomColor:
        sanitizedAppearance.accent === 'custom'
          ? sanitizedAppearance.customAccentHex
          : next.modernCustomColor,
    };
  }

  return {
    ...next,
    appearance: sanitizedAppearance,
  };
}

export function resolveEffectiveTouchPanOnly(
  touchPanOnly: boolean | undefined,
  isNotebookMode: boolean
): boolean {
  return typeof touchPanOnly === 'boolean' ? touchPanOnly : isNotebookMode;
}

/** Continuous Scroll defaults to ON for notebook documents (Phase 1). */
export function resolveEffectiveContinuousScroll(
  continuousScroll: boolean | undefined,
  isNotebookMode: boolean
): boolean {
  return typeof continuousScroll === 'boolean' ? continuousScroll : isNotebookMode;
}

/**
 * Continuous Scroll layout arrangement (Phase 2A). Defaults to `'linear'`.
 * Single-page canvases always resolve to `'linear'` — the layout controls are
 * no-ops outside notebook mode. Runtime-guarded against invalid stored
 * values (the `...parsed` spread can leak them).
 */
export function resolveEffectiveLayoutMode(
  layoutMode: NotebookLayoutMode | undefined,
  isNotebookMode: boolean
): NotebookLayoutMode {
  if (!isNotebookMode) return DEFAULT_NOTEBOOK_LAYOUT_MODE;
  return layoutMode === 'linear' || layoutMode === 'spread' || layoutMode === 'grid' || layoutMode === 'cross'
    ? layoutMode
    : DEFAULT_NOTEBOOK_LAYOUT_MODE;
}

/**
 * Center block / grid size K (Phase 2A). Defaults to 3 — preserves the Phase 1
 * `[n-1, n, n+1]` navigator strip (r = 1). Runtime-guarded against invalid
 * stored values.
 */
export function resolveEffectiveCenterSize(
  centerSize: NotebookGridSize | undefined
): NotebookGridSize {
  return centerSize === 1 || centerSize === 3 || centerSize === 5
    ? centerSize
    : DEFAULT_NOTEBOOK_GRID_SIZE;
}

/**
 * Mode-aware center size (Focus Cross refinement). The `cross` arrangement
 * defaults to a 1×1 focus center (K = 1) when no explicit size is stored;
 * every other arrangement keeps the Phase 1 default (3). An explicitly stored
 * size always wins (the layout switcher writes it on pick).
 */
export function resolveEffectiveCenterSizeForMode(
  layoutMode: NotebookLayoutMode,
  centerSize: NotebookGridSize | undefined
): NotebookGridSize {
  if (layoutMode === 'cross') {
    return centerSize === 1 || centerSize === 3 || centerSize === 5 ? centerSize : 1;
  }
  return resolveEffectiveCenterSize(centerSize);
}

/**
 * Stacking axis for the `linear` arrangement. Defaults to `'vertical'`.
 * Runtime-guarded against invalid stored values.
 */
export function resolveEffectiveLayoutDirection(
  layoutDirection: NotebookLayoutDirection | undefined
): NotebookLayoutDirection {
  return layoutDirection === 'horizontal' ? 'horizontal' : 'vertical';
}

export function saveAppSettings(settings: AppSettings): void {
  const sanitizedTouch = sanitizeTouchGestureSettings(settings.touchGestures);
  const sanitizedQuickPalette = sanitizeQuickPaletteConfig(settings.quickPalette);
  const sanitizedStartupMode = sanitizeStartupMode(settings.startupMode);
  safeLocalStorageSetItem(
    SETTINGS_KEY,
    JSON.stringify({
      ...settings,
      startupMode: sanitizedStartupMode,
      touchGestures: sanitizedTouch,
      quickPalette: sanitizedQuickPalette,
    }),
    'app settings'
  );
  safeLocalStorageSetItem(
    LEGACY_PALM_REJECTION_STORAGE_KEY,
    sanitizedTouch.palmRejection,
    'palm rejection mode'
  );
}
