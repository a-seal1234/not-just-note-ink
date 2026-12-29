import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Droplets,
  Paintbrush,
  Palette,
  PenTool,
  Pencil,
  Plus,
  Copy,
  Download,
  Trash2,
  Loader2,
  FolderDown,
  FolderPlus,
  Folder,
  Gauge,
  ChevronDown,
  ChevronRight,
  Sliders,
  AlertTriangle,
  Star,
  Sparkles,
  Layers,
  MoreHorizontal,
  Keyboard,
  PencilLine,
  ArrowLeft,
  ArrowRight,
  Check,
  X,
  Undo2,
  RotateCcw,
  GripVertical,
  Eraser,
} from 'lucide-react';
import {
  BrushCategory,
  BrushPresetId,
  BrushSettings,
  CspBrush,
  DecorationCategory,
  isBrushLikeTool,
} from '../types/editor';
import type { BrushListStyle, DensityPreset } from '../types/appearance';
import {
  buildExportableBrush,
  exportBrushToInkbFile,
  describeBrushPackImport,
  importBrushFile,
  importBrushPack,
  isBrushPackFileName,
  isSupportedBrushFileName,
} from '../utils/inkbBrushFormat';
import {
  deleteBuiltinBrush,
  deleteCustomBrush,
  deleteCustomBrushes,
  getCustomBrushPreviewUrl,
  getDeletedBuiltinBrushIds,
  restoreAllBuiltinBrushes,
  saveCustomBrush,
  subscribeDeletedBuiltinBrushesChanged,
} from '../utils/brushStorage';
import { acquireWorkspaceInteractionLock } from '../utils/workspacePointerGuard';
import { notifyOccludersDirty } from './focus/focusHudUtils';
import {
  ALL_BUILTIN_BRUSHES,
  ALL_BUILTIN_BRUSH_SECTIONS,
  BUILTIN_BRUSHES,
  BUILTIN_BRUSH_SECTIONS,
  DECORATION_BRUSHES,
  DECORATION_BRUSH_SECTIONS,
  DEFAULT_DECORATION_PRESET_ID,
  BuiltinBrushDefinition,
  isDecorationCategory,
  resolveStaticBrushAssetUrl,
} from '../utils/presetBrushes';
import {
  DEFAULT_BRUSH_PRESET_ID,
  ERASER_PRESET_ID,
  getFallbackEraserPresetId,
  deleteSavedBrushSettings,
  getFallbackBrushPresetId,
  migrateLegacyPresetId,
  saveActiveDecorationPresetId,
  saveActivePresetId,
} from '../utils/brushPresetManager';
import {
  selectActiveSubToolPresetId,
  useToolStore,
  useUiStore,
  uiStoreActions,
  useWorkspaceStore,
  workspaceStoreActions,
  useSubToolGroupStore,
  subToolGroupStoreActions,
} from '../stores';
import {
  BuiltinTargetGroupId,
  CustomSubToolGroup,
  SUBTOOL_GROUP_COLOR_SWATCHES,
  SubToolGroupIconId,
  getEffectiveBrushGroupId,
  getFactoryGroupIdForBrush,
  getGroupDisplayLabel,
  getOrderedBrushIdsInBuiltinGroup,
  isBuiltinGroupTab,
  isBuiltinTargetGroupId,
  isDecorationCustomGroup,
} from '../utils/subToolGroups';
import { activateSubToolPreset } from '../utils/subToolNavigation';
import {
  DEFAULT_COMMANDS,
  buildSubToolShortcutCommands,
  formatShortcutLabel,
  getSubToolCommandId,
  getSubToolGroupCommandId,
} from '../utils/shortcutManager';
import { SubToolShortcutModal } from './SubToolShortcutModal';
import { BrushPreview } from './BrushPreview';
import { IconButton } from './ui';
import { resolveAppearanceTokens } from '../utils/themeEngine';
import { NEUTRAL_BRUSH_DEFAULTS } from '../utils/brushPresetManager';
import { isImeComposing, useI18n } from '../i18n';
import { localizeCspImportWarning } from '../utils/cspImportWarnings';

export interface SubToolListProps {
  customBrushes: CspBrush[];
  setCustomBrushes: React.Dispatch<React.SetStateAction<CspBrush[]>>;
}

type BrushPointerDropTarget =
  | { kind: 'create-group' }
  | { kind: 'group-tab'; groupId: string }
  | { kind: 'group-section'; groupId: string }
  | {
      kind: 'brush-row';
      groupId: string;
      targetPresetId: BrushPresetId;
      position: 'before' | 'after';
    }
  | { kind: 'quick-brush-panel' };

interface ActiveBrushPointerDrag {
  presetId: BrushPresetId;
  name: string;
  sourceGroupId: string;
  pointerX: number;
  pointerY: number;
  target: BrushPointerDropTarget | null;
}

interface ActiveGroupTabPointerDrag {
  groupId: string;
  name: string;
  pointerX: number;
  pointerY: number;
  targetGroupId: string | null;
}

function resolveBuiltinTipThumbnailUrl(
  builtin: BuiltinBrushDefinition,
  allowRibbon = false
): string | undefined {
  const firstStaticTip = Array.isArray(builtin.staticTips) ? builtin.staticTips[0] : undefined;
  if (firstStaticTip?.assetPath) {
    return resolveStaticBrushAssetUrl(firstStaticTip.assetPath);
  }
  if (builtin.settings.isRibbon && !allowRibbon) {
    return undefined;
  }
  if (builtin.tipGenerator) {
    try {
      const url = builtin.tipGenerator();
      if (url) return url;
    } catch {
      // Fallback gracefully to Lucide icon when canvas context is unavailable
    }
  }
  if (builtin.subTipGenerators && builtin.subTipGenerators.length > 0) {
    try {
      const url = builtin.subTipGenerators[0]();
      if (url) return url;
    } catch {
      // Fallback gracefully to Lucide icon when canvas context is unavailable
    }
  }
  return undefined;
}

/**
 * High-contrast brush tip dab renderer for the icon-only Tips Grid display mode.
 * Renders real bitmap/procedural tips when present, and crisp analytical SVG dabs
 * (hard round, soft radial feather, elliptical, or aliased dot) for round/procedural brushes.
 */
const SubToolTipDab: React.FC<{
  builtin?: BuiltinBrushDefinition;
  custom?: CspBrush;
  isLightScheme: boolean;
  sizePx: number;
}> = React.memo(({ builtin, custom, isLightScheme, sizePx }) => {
  const gradId = useId();

  if (custom) {
    const customTipUrl = getCustomBrushPreviewUrl(custom);
    const thickness = custom.thickness ?? 1;
    const thicknessVertical = Boolean(custom.thicknessVertical);
    const angleDynamics = custom.angleDynamics;
    const staticAngle =
      !angleDynamics || angleDynamics === 'none' ? (custom.angle ?? 0) : 0;

    if (customTipUrl) {
      const scaleX = thicknessVertical ? Math.max(0.28, Math.min(1, thickness)) : 1;
      const scaleY = !thicknessVertical ? Math.max(0.28, Math.min(1, thickness)) : 1;
      const transformParts: string[] = [];
      if (staticAngle) transformParts.push(`rotate(${staticAngle}deg)`);
      if (scaleX !== 1 || scaleY !== 1) transformParts.push(`scale(${scaleX}, ${scaleY})`);

      return (
        <img
          data-testid={`subtool-tip-dab-${custom.id}`}
          src={customTipUrl}
          alt=""
          draggable={false}
          style={{
            width: sizePx,
            height: sizePx,
            transform: transformParts.length > 0 ? transformParts.join(' ') : undefined,
          }}
          className={`object-contain shrink-0 pointer-events-none select-none ${
            custom.isColorTip
              ? ''
              : isLightScheme
                ? 'invert'
                : 'brightness-125 drop-shadow-[0_1px_2px_rgba(0,0,0,0.5)]'
          }`}
        />
      );
    }

    const clampedHardness = Math.max(0, Math.min(1, custom.hardness ?? 1));
    const rx = thicknessVertical ? Math.max(14, Math.round(42 * Math.min(1, thickness))) : 42;
    const ry = !thicknessVertical ? Math.max(14, Math.round(42 * Math.min(1, thickness))) : 42;
    const isSoft = clampedHardness < 0.92;
    const coreStop = Math.round(clampedHardness * 78);

    return (
      <svg
        data-testid={`subtool-tip-dab-${custom.id}`}
        width={sizePx}
        height={sizePx}
        viewBox="0 0 100 100"
        aria-hidden="true"
        className="pointer-events-none select-none overflow-visible text-ui-primary"
      >
        {isSoft && (
          <defs>
            <radialGradient id={gradId} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="currentColor" stopOpacity="1" />
              <stop offset={`${coreStop}%`} stopColor="currentColor" stopOpacity="0.92" />
              <stop
                offset={`${Math.min(98, coreStop + Math.round((100 - coreStop) * 0.52))}%`}
                stopColor="currentColor"
                stopOpacity="0.34"
              />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
            </radialGradient>
          </defs>
        )}
        <g transform={staticAngle ? `rotate(${staticAngle} 50 50)` : undefined}>
          <ellipse
            cx="50"
            cy="50"
            rx={rx}
            ry={ry}
            fill={isSoft ? `url(#${gradId})` : 'currentColor'}
          />
        </g>
      </svg>
    );
  }

  if (builtin) {
    const tipThumbUrl = resolveBuiltinTipThumbnailUrl(builtin, true);
    const thickness = builtin.settings.thickness ?? 1;
    const thicknessVertical = Boolean(builtin.settings.thicknessVertical);
    const angleDynamics = builtin.settings.customTipAngleDynamics;
    const staticAngle =
      !angleDynamics || angleDynamics === 'none'
        ? (builtin.settings.customTipAngle ?? 0)
        : 0;

    if (tipThumbUrl) {
      const scaleX = thicknessVertical ? Math.max(0.28, Math.min(1, thickness)) : 1;
      const scaleY = !thicknessVertical ? Math.max(0.28, Math.min(1, thickness)) : 1;
      const transformParts: string[] = [];
      if (staticAngle) transformParts.push(`rotate(${staticAngle}deg)`);
      if (scaleX !== 1 || scaleY !== 1) transformParts.push(`scale(${scaleX}, ${scaleY})`);

      return (
        <img
          data-testid={`subtool-tip-dab-${builtin.id}`}
          src={tipThumbUrl}
          alt=""
          draggable={false}
          style={{
            width: sizePx,
            height: sizePx,
            transform: transformParts.length > 0 ? transformParts.join(' ') : undefined,
          }}
          className={`object-contain shrink-0 pointer-events-none select-none ${
            builtin.settings.isColorTip
              ? ''
              : isLightScheme
                ? 'invert'
                : 'brightness-125 drop-shadow-[0_1px_2px_rgba(0,0,0,0.5)]'
          }`}
        />
      );
    }

    const isPixelDot = builtin.id === 'dot-pen' || builtin.settings.antiAlias === 0;
    const clampedHardness = Math.max(0, Math.min(1, builtin.settings.hardness ?? 1));
    const rx = thicknessVertical ? Math.max(14, Math.round(42 * Math.min(1, thickness))) : 42;
    const ry = !thicknessVertical ? Math.max(14, Math.round(42 * Math.min(1, thickness))) : 42;
    const isSoft = !isPixelDot && clampedHardness < 0.92;
    const coreStop = Math.round(clampedHardness * 78);

    return (
      <svg
        data-testid={`subtool-tip-dab-${builtin.id}`}
        width={sizePx}
        height={sizePx}
        viewBox="0 0 100 100"
        aria-hidden="true"
        className="pointer-events-none select-none overflow-visible text-ui-primary"
      >
        {isSoft && (
          <defs>
            <radialGradient id={gradId} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="currentColor" stopOpacity="1" />
              <stop offset={`${coreStop}%`} stopColor="currentColor" stopOpacity="0.92" />
              <stop
                offset={`${Math.min(98, coreStop + Math.round((100 - coreStop) * 0.52))}%`}
                stopColor="currentColor"
                stopOpacity="0.34"
              />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
            </radialGradient>
          </defs>
        )}
        <g transform={staticAngle ? `rotate(${staticAngle} 50 50)` : undefined}>
          {isPixelDot ? (
            <rect
              x="24"
              y="24"
              width="52"
              height="52"
              rx="10"
              fill="currentColor"
              shapeRendering="crispEdges"
            />
          ) : (
            <ellipse
              cx="50"
              cy="50"
              rx={rx}
              ry={ry}
              fill={isSoft ? `url(#${gradId})` : 'currentColor'}
            />
          )}
        </g>
      </svg>
    );
  }

  return <Paintbrush className="w-4 h-4 shrink-0 opacity-75" />;
});
SubToolTipDab.displayName = 'SubToolTipDab';

function renderBuiltinIcon(icon: BuiltinBrushDefinition['icon']) {
  if (icon === 'pen') return <PenTool className="w-3 h-3 shrink-0 opacity-80" />;
  if (icon === 'pencil') return <Pencil className="w-3 h-3 shrink-0 opacity-80" />;
  if (icon === 'droplets') return <Droplets className="w-3 h-3 shrink-0 text-sky-500" />;
  if (icon === 'palette') return <Palette className="w-3 h-3 shrink-0 text-rose-500" />;
  if (icon === 'eraser') return <Eraser className="w-3 h-3 shrink-0 text-ui-muted" />;
  if (icon === 'sparkles') return <Sparkles className="w-3 h-3 shrink-0 text-violet-500" />;
  return <Paintbrush className="w-3 h-3 shrink-0 opacity-80" />;
}

function buildCustomBrushPreviewSettings(custom: CspBrush): Partial<BrushSettings> {
  const tipDataUrl = custom.tipDataUrl || getCustomBrushPreviewUrl(custom);
  return {
    ...NEUTRAL_BRUSH_DEFAULTS,
    preset: custom.id,
    brushName: custom.name,
    size: custom.size,
    minSizeFactor: custom.minSizeFactor,
    usePressure: custom.usePressure,
    pressureCurve: custom.pressureCurve,
    pressureCurveGamma: custom.pressureCurveGamma,
    pressureInputMin: custom.pressureInputMin,
    pressureInputMax: custom.pressureInputMax,
    ignoreGlobalPressureCurve: custom.ignoreGlobalPressureCurve,
    sizeSensor: custom.sizeSensor,
    opacitySensor: custom.opacitySensor,
    densitySensor: custom.densitySensor,
    flow: custom.flow,
    opacity: custom.opacity,
    spacing: custom.spacing,
    hardness: custom.hardness,
    thickness: custom.thickness,
    thicknessVertical: custom.thicknessVertical,
    customTipDataUrl: tipDataUrl,
    customTipAngle: custom.angle,
    customTipAngleDynamics: custom.angleDynamics,
    isColorTip: custom.isColorTip,
    isDualToneTip: custom.isDualToneTip,
    isRibbon: custom.isRibbon,
    ribbonRepeatMode: custom.ribbonRepeatMode,
    subTips: custom.subTips,
    subTipOrder: custom.subTipOrder,
    dynamics: custom.dynamics,
    spray: custom.spray,
    taper: custom.taper,
    paperTexture: custom.paperTexture,
    surfaceTextureId: custom.surfaceTextureId,
    grainMappingMode: custom.grainMappingMode,
    textureDensity: custom.textureDensity,
    colorMixing: custom.colorMixing,
    wetEdge: custom.wetEdge,
    dualBrush: custom.dualBrush,
    dualBrushConfig: custom.dualBrushConfig,
    dualBrushCompositeMode:
      (custom.dualBrushCompositeMode as BrushSettings['dualBrushCompositeMode']) || undefined,
    dualTipDataUrl: custom.secondaryTipDataUrl,
    dualSubTips: custom.dualSubTips,
    renderMode: custom.renderMode,
    bristle: custom.bristle,
    naturalPaint: custom.naturalPaint,
    impasto: custom.impasto,
  };
}

const STROKE_PREVIEW_METRICS: Record<
  DensityPreset,
  {
    rowClass: string;
    compactRowClass: string;
    /** Two-line row: the full name on top, the stroke preview under it. */
    stacked: boolean;
    nameClass: string;
    tipWellClass: string;
    strokeW: number;
    strokeH: number;
    gridPreviewH: number;
    tipGridClass: string;
    tipIconPx: number;
  }
> = {
  compact: {
    rowClass: 'min-h-[26px] pointer-coarse:min-h-[28px] py-0.5 px-1.5',
    compactRowClass: 'min-h-[22px] py-0.5 px-1.5',
    stacked: false,
    nameClass: 'text-[11px]',
    tipWellClass: 'w-5 h-5',
    strokeW: 58,
    strokeH: 20,
    gridPreviewH: 26,
    tipGridClass: 'grid-cols-[repeat(auto-fill,minmax(32px,1fr))]',
    tipIconPx: 20,
  },
  balanced: {
    rowClass: 'min-h-[40px] pointer-coarse:min-h-[46px] py-0.5 px-1.5',
    compactRowClass: 'min-h-[24px] pointer-coarse:min-h-[30px] py-0.5 px-1.5',
    stacked: true,
    nameClass: 'text-[12.5px]',
    tipWellClass: 'w-7 h-7',
    strokeW: 66,
    strokeH: 16,
    gridPreviewH: 30,
    tipGridClass:
      'grid-cols-[repeat(auto-fill,minmax(34px,1fr))] pointer-coarse:grid-cols-[repeat(auto-fill,minmax(38px,1fr))]',
    tipIconPx: 26,
  },
  comfortable: {
    rowClass: 'min-h-[56px] py-1.5 px-2',
    compactRowClass: 'min-h-[36px] py-1.5 px-2',
    stacked: true,
    nameClass: 'text-[13.5px]',
    tipWellClass: 'w-8 h-8',
    strokeW: 74,
    strokeH: 24,
    gridPreviewH: 36,
    tipGridClass: 'grid-cols-[repeat(auto-fill,minmax(46px,1fr))]',
    tipIconPx: 32,
  },
};

/** Window height under which the default density falls back to compact rows
 *  (1366×768 laptops, 1080p at 150% scaling). */
const SHORT_WINDOW_PX = 800;
/** Width of the brush and group menus (`w-52`). */
const CONTEXT_MENU_WIDTH = 208;

function subscribeWindowResize(onChange: () => void): () => void {
  if (typeof window === 'undefined' || !window.addEventListener) return () => {};
  window.addEventListener('resize', onChange);
  return () => window.removeEventListener('resize', onChange);
}

function isShortWindow(): boolean {
  return typeof window !== 'undefined' && window.innerHeight > 0 && window.innerHeight < SHORT_WINDOW_PX;
}

function renderGroupIcon(icon: SubToolGroupIconId | undefined, color?: string | null) {
  const style = color ? { color } : undefined;
  const cls = 'w-2.5 h-2.5 shrink-0';
  switch (icon) {
    case 'pen':
      return <PenTool className={cls} style={style} />;
    case 'pencil':
      return <Pencil className={cls} style={style} />;
    case 'paintbrush':
      return <Paintbrush className={cls} style={style} />;
    case 'droplets':
      return <Droplets className={cls} style={style} />;
    case 'palette':
      return <Palette className={cls} style={style} />;
    case 'sparkles':
      return <Sparkles className={cls} style={style} />;
    case 'star':
      return <Star className={cls} style={style} />;
    case 'layers':
      return <Layers className={cls} style={style} />;
    case 'folder':
    default:
      return <Folder className={cls} style={style} />;
  }
}

function shortBuiltinTabLabel(id: BrushCategory, fallback: string): string {
  if (id === 'natural-paint') return 'Natural';
  return fallback;
}

/** A shorter rest is part of a movement: before it no tabs scroll, and touch drags no group. */
const REST_MS = 350;

function pointInRect(x: number, y: number, rect: DOMRect): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function isOverTabBar(clientX: number, clientY: number, rootEl: HTMLElement): boolean {
  const tabBar = rootEl.querySelector?.('[data-subtool-tab-bar]');
  return Boolean(tabBar && pointInRect(clientX, clientY, tabBar.getBoundingClientRect()));
}

/**
 * Pure hit-test for pointer-driven brush drag-and-drop (works reliably in Tauri 2 WebView2,
 * browsers, mouse, and stylus without HTML5 drag-drop interference).
 */
function detectBrushDropTarget(
  clientX: number,
  clientY: number,
  draggedPresetId: BrushPresetId,
  rootEl: HTMLElement | null
): BrushPointerDropTarget | null {
  if (typeof document === 'undefined') return null;

  // 1. Check floating Quick Brush Panel first (outside SubToolList root)
  const quickPanel = document.querySelector?.('[data-testid="quick-brush-panel"]') as HTMLElement | null;
  if (quickPanel && pointInRect(clientX, clientY, quickPanel.getBoundingClientRect())) {
    return { kind: 'quick-brush-panel' };
  }

  if (!rootEl) return null;

  // 2. Check "New Group" button directly
  const createBtns = rootEl.querySelectorAll?.('[data-subtool-drop="create-group"]');
  if (createBtns) {
    for (let i = 0; i < createBtns.length; i++) {
      const el = createBtns[i] as HTMLElement;
      if (pointInRect(clientX, clientY, el.getBoundingClientRect())) {
        return { kind: 'create-group' };
      }
    }
  }

  // 3. Group tabs, only where the bar shows them: scrolled out tabs lie under other panels.
  // Empty space on the bar -> CSP drag-to-create new group! A row that is too long has none:
  // its gaps and its end belong to the nearest tab.
  if (isOverTabBar(clientX, clientY, rootEl)) {
    const strip = rootEl.querySelector?.('[data-testid="subtool-tab-strip"]');
    let reach = strip && strip.scrollWidth > strip.clientWidth ? Infinity : 0;
    let gid: string | null = null;
    const tabEls = rootEl.querySelectorAll?.('[data-active-tab]') ?? [];
    for (let i = 0; i < tabEls.length; i++) {
      const rect = tabEls[i].getBoundingClientRect();
      const distance = Math.max(rect.left - clientX, clientX - rect.right, 0);
      if (distance > reach) continue;
      reach = distance;
      gid = tabEls[i].getAttribute('data-subtool-drop-tab');
    }
    return gid ? { kind: 'group-tab', groupId: gid } : { kind: 'create-group' };
  }

  // 4. Check individual brush rows for precise before/after insertion
  const rowEls = rootEl.querySelectorAll?.('[data-subtool-drop-row]');
  if (rowEls) {
    for (let i = 0; i < rowEls.length; i++) {
      const el = rowEls[i] as HTMLElement;
      const rect = el.getBoundingClientRect();
      if (!pointInRect(clientX, clientY, rect)) continue;
      const raw = el.getAttribute('data-subtool-drop-row');
      if (!raw) continue;
      const sep = raw.indexOf('|');
      if (sep < 0) continue;
      const groupId = raw.slice(0, sep);
      const targetPresetId = raw.slice(sep + 1);
      if (targetPresetId === draggedPresetId) {
        return { kind: 'group-section', groupId };
      }
      const isHorizontalTile = el.getAttribute('data-brush-view') === 'tips';
      const position: 'before' | 'after' = isHorizontalTile
        ? clientX < rect.left + rect.width / 2
          ? 'before'
          : 'after'
        : clientY < rect.top + rect.height / 2
          ? 'before'
          : 'after';
      return {
        kind: 'brush-row',
        groupId,
        targetPresetId,
        position,
      };
    }
  }

  // 5. Check group section containers (headers, empty zones, bottom padding)
  const secEls = rootEl.querySelectorAll?.('[data-subtool-drop-section]');
  if (secEls) {
    for (let i = 0; i < secEls.length; i++) {
      const el = secEls[i] as HTMLElement;
      const gid = el.getAttribute('data-subtool-drop-section');
      if (gid && pointInRect(clientX, clientY, el.getBoundingClientRect())) {
        return { kind: 'group-section', groupId: gid };
      }
    }
  }

  return null;
}

function detectCustomGroupTabDropTarget(
  clientX: number,
  clientY: number,
  draggedGroupId: string,
  rootEl: HTMLElement | null
): string | null {
  if (!rootEl || !isOverTabBar(clientX, clientY, rootEl)) return null;
  const tabEls = rootEl.querySelectorAll?.('[data-subtool-custom-tab]');
  if (!tabEls) return null;
  for (let i = 0; i < tabEls.length; i++) {
    const el = tabEls[i] as HTMLElement;
    const gid = el.getAttribute('data-subtool-custom-tab');
    if (gid && gid !== draggedGroupId && pointInRect(clientX, clientY, el.getBoundingClientRect())) {
      return gid;
    }
  }
  return null;
}

export const SubToolList: React.FC<SubToolListProps> = React.memo(
  ({ customBrushes, setCustomBrushes }) => {
    const { t, td } = useI18n();
    const currentTool = useToolStore((s) => s.tool);
    const activePreset = useToolStore(selectActiveSubToolPresetId);
    const quickBrushIds = useWorkspaceStore((s) => s.quickBrushPanel.brushIds);
    const quickBrushVisible = useWorkspaceStore((s) => s.quickBrushPanel.visible);
    const customGroups = useSubToolGroupStore((s) => s.groups);
    const activeTab = useSubToolGroupStore((s) => s.activeTab);
    const activeDecorationTab = useSubToolGroupStore((s) => s.activeDecorationTab);
    const brushGroupOverrides = useSubToolGroupStore((s) => s.brushGroupOverrides);
    const builtinGroupOrders = useSubToolGroupStore((s) => s.builtinGroupOrders);
    const appSettings = useUiStore((s) => s.appSettings);
    const shortcuts = appSettings.shortcuts;
    const appearance = appSettings.appearance;
    const brushListStyle: BrushListStyle = appearance.brushListStyle ?? 'stroke';
    const density: DensityPreset = appearance.density ?? 'balanced';
    // An explicit Compact or Comfortable choice always wins over the window size.
    const shortWindow = useSyncExternalStore(subscribeWindowResize, isShortWindow, () => false);
    const rowSize: DensityPreset = density === 'balanced' && shortWindow ? 'compact' : density;
    const listMetrics = STROKE_PREVIEW_METRICS[rowSize] ?? STROKE_PREVIEW_METRICS.balanced;
    const resolvedTheme = useMemo(() => resolveAppearanceTokens(appearance), [appearance]);
    const isLightScheme = resolvedTheme.colorScheme === 'light';
    const previewInkColor = resolvedTheme.tokens['--ui-text-primary'];
    const previewSecondaryColor = resolvedTheme.tokens['--ui-text-muted'];
    const isDecorationMode = currentTool === 'decoration';

    const quickBrushSet = useMemo(
      () => new Set(quickBrushIds.map((id) => migrateLegacyPresetId(id))),
      [quickBrushIds]
    );

    const builtinById = useMemo(
      () => new Map<string, BuiltinBrushDefinition>(ALL_BUILTIN_BRUSHES.map((b) => [b.id, b])),
      []
    );

    const customById = useMemo(
      () => new Map<string, CspBrush>(customBrushes.map((b) => [b.id, b])),
      [customBrushes]
    );

    const customPreviewSettingsMap = useMemo(() => {
      const map = new Map<string, Partial<BrushSettings>>();
      for (const b of customBrushes) {
        map.set(b.id, buildCustomBrushPreviewSettings(b));
      }
      return map;
    }, [customBrushes]);

    const [deletedBuiltinIds, setDeletedBuiltinIds] = useState<string[]>(() =>
      getDeletedBuiltinBrushIds()
    );
    useEffect(
      () =>
        subscribeDeletedBuiltinBrushesChanged(() => {
          setDeletedBuiltinIds(getDeletedBuiltinBrushIds());
        }),
      []
    );
    const deletedBuiltinSet = useMemo(() => new Set(deletedBuiltinIds), [deletedBuiltinIds]);

    const allShortcutCommands = useMemo(
      () => [...DEFAULT_COMMANDS, ...buildSubToolShortcutCommands(customBrushes, customGroups)],
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [customBrushes, customGroups, deletedBuiltinIds]
    );

    const [isImportingSut, setIsImportingSut] = useState(false);
    const [isDraggingFileOver, setIsDraggingFileOver] = useState(false);
    const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
    const [isCreatingGroup, setIsCreatingGroup] = useState(false);
    const [newGroupName, setNewGroupName] = useState('');
    const [newGroupColor, setNewGroupColor] = useState<string | null>(
      SUBTOOL_GROUP_COLOR_SWATCHES[1]?.hex ?? null
    );
    const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
    const [renameDraft, setRenameDraft] = useState('');
    const [addBrushesGroupId, setAddBrushesGroupId] = useState<string | null>(null);

    // Pointer-event drag-and-drop state (works natively in Tauri 2 WebView2 & browsers)
    const [activeBrushDrag, setActiveBrushDrag] = useState<ActiveBrushPointerDrag | null>(null);
    const [activeGroupDrag, setActiveGroupDrag] = useState<ActiveGroupTabPointerDrag | null>(null);
    const suppressNextClickRef = useRef(false);
    /** A pressed brush moves instead of scrolling the list: Ctrl or Alt, or pen and touch that held it. */
    const isBrushHeldRef = useRef(false);

    /** Brushes picked to be deleted together. `null` when not picking. */
    const [pickedIds, setPickedIds] = useState<ReadonlySet<BrushPresetId> | null>(null);
    const pickAnchorRef = useRef<BrushPresetId | null>(null);

    const [brushContextMenu, setBrushContextMenu] = useState<{
      presetId: BrushPresetId;
      name: string;
      isCustom: boolean;
      customBrush?: CspBrush;
      x: number;
      y: number;
    } | null>(null);

    const [groupContextMenu, setGroupContextMenu] = useState<{
      group: CustomSubToolGroup;
      index: number;
      x: number;
      y: number;
    } | null>(null);

    const [importedMenu, setImportedMenu] = useState<{ x: number; y: number } | null>(null);

    const [shortcutModalTarget, setShortcutModalTarget] = useState<{
      commandId: string;
      label: string;
      kind: 'subtool' | 'group';
    } | null>(null);

    const rootRef = useRef<HTMLDivElement>(null);
    const scrollListRef = useRef<HTMLDivElement>(null);
    const tabStripRef = useRef<HTMLDivElement>(null);
    const stayingTabRef = useRef<Element | null>(null);
    const isTabHeldRef = useRef(false);
    const sutInputRef = useRef<HTMLInputElement>(null);
    const pendingImportTargetGroupRef = useRef<CustomSubToolGroup | null>(null);
    const contextMenuRef = useRef<HTMLDivElement>(null);
    // Moves a menu up until its last entry is inside the window
    useLayoutEffect(() => {
      const menu = contextMenuRef.current;
      const y = (brushContextMenu ?? groupContextMenu ?? importedMenu)?.y;
      if (!menu || y === undefined) return;
      const lowest = window.innerHeight - menu.getBoundingClientRect().height - 8;
      menu.style.top = `${Math.max(40, Math.min(lowest, y))}px`;
    }, [brushContextMenu, groupContextMenu, importedMenu]);

    // Keep latest data accessible inside window pointer drag listeners
    const customGroupsRef = useRef(customGroups);
    customGroupsRef.current = customGroups;
    const customBrushesRef = useRef(customBrushes);
    customBrushesRef.current = customBrushes;

    // Close context menus on outside click or Escape
    useEffect(() => {
      if (!brushContextMenu && !groupContextMenu && !importedMenu) return;
      const handleOutside = (e: MouseEvent) => {
        if (contextMenuRef.current?.contains(e.target as Node)) return;
        setBrushContextMenu(null);
        setGroupContextMenu(null);
        setImportedMenu(null);
      };
      const handleKey = (e: KeyboardEvent) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Escape') {
          setBrushContextMenu(null);
          setGroupContextMenu(null);
          setImportedMenu(null);
        }
      };
      window.addEventListener('mousedown', handleOutside);
      window.addEventListener('keydown', handleKey);
      return () => {
        window.removeEventListener('mousedown', handleOutside);
        window.removeEventListener('keydown', handleKey);
      };
    }, [brushContextMenu, groupContextMenu, importedMenu]);

    const brushCustomGroups = useMemo(
      () => customGroups.filter((g) => !isDecorationCustomGroup(g)),
      [customGroups]
    );
    const decorationCustomGroups = useMemo(
      () => customGroups.filter((g) => isDecorationCustomGroup(g)),
      [customGroups]
    );
    const scopedCustomGroups = isDecorationMode ? decorationCustomGroups : brushCustomGroups;

    // Ensure activeTab remains valid if a custom group was deleted externally
    const effectiveActiveTab = useMemo(() => {
      if (activeTab === 'all' || activeTab === 'custom' || isBuiltinGroupTab(activeTab)) {
        return activeTab;
      }
      return brushCustomGroups.some((g) => g.id === activeTab) ? activeTab : 'all';
    }, [activeTab, brushCustomGroups]);

    const effectiveActiveDecorationTab = useMemo(() => {
      if (activeDecorationTab === 'all' || isDecorationCategory(activeDecorationTab)) {
        return activeDecorationTab;
      }
      return decorationCustomGroups.some((g) => g.id === activeDecorationTab)
        ? activeDecorationTab
        : 'all';
    }, [activeDecorationTab, decorationCustomGroups]);

    const activeCustomGroup = useMemo(() => {
      const targetTab = isDecorationMode ? effectiveActiveDecorationTab : effectiveActiveTab;
      return scopedCustomGroups.find((g) => g.id === targetTab) ?? null;
    }, [isDecorationMode, effectiveActiveDecorationTab, effectiveActiveTab, scopedCustomGroups]);

    const builtinGroupMemberIds = useMemo(() => {
      const map: Record<BuiltinTargetGroupId, BrushPresetId[]> = {
        pen: [],
        sketch: [],
        brush: [],
        blend: [],
        'natural-paint': [],
        eraser: [],
        'deco-background': [],
        'deco-clothing': [],
        'deco-effect': [],
        custom: [],
      };
      for (const sec of ALL_BUILTIN_BRUSH_SECTIONS) {
        map[sec.id] = getOrderedBrushIdsInBuiltinGroup(
          sec.id,
          customGroups,
          customBrushes,
          brushGroupOverrides,
          builtinGroupOrders
        );
      }
      map.custom = getOrderedBrushIdsInBuiltinGroup(
        'custom',
        customGroups,
        customBrushes,
        brushGroupOverrides,
        builtinGroupOrders
      );
      return map;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [customGroups, customBrushes, brushGroupOverrides, builtinGroupOrders, deletedBuiltinIds]);

    const builtinGroupMemberIdsRef = useRef(builtinGroupMemberIds);
    builtinGroupMemberIdsRef.current = builtinGroupMemberIds;

    const handleTogglePinToQuickPanel = (
      presetId: BrushPresetId,
      brushName: string,
      e?: React.MouseEvent
    ) => {
      e?.stopPropagation();
      const added = workspaceStoreActions.toggleQuickBrush(presetId);
      if (added && !useWorkspaceStore.getState().quickBrushPanel.visible) {
        workspaceStoreActions.setQuickBrushPanelVisible(true);
      }
      uiStoreActions.showToast(
        added
          ? t('Added "{name}" to Quick Brush Panel', { name: td(brushName) })
          : t('Removed "{name}" from Quick Brush Panel', { name: td(brushName) })
      );
    };

    const toggleSection = (key: string) => {
      setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
    };

    const pickBrush = (presetId: BrushPresetId) => {
      pickAnchorRef.current = presetId;
      setPickedIds((prev) => {
        const next = new Set(prev);
        if (!next.delete(presetId)) next.add(presetId);
        return next.size > 0 ? next : null;
      });
    };

    /** Adds every brush between the last picked one and this one, in the order they are shown. */
    const pickBrushesUpTo = (presetId: BrushPresetId) => {
      const shown = Array.from(
        scrollListRef.current?.querySelectorAll?.('[data-subtool-drop-row]') ?? [],
        (el) => (el.getAttribute('data-subtool-drop-row') ?? '').split('|').slice(1).join('|')
      );
      const to = shown.indexOf(presetId);
      const anchor = shown.indexOf(pickAnchorRef.current ?? activePreset ?? presetId);
      const from = anchor < 0 ? to : anchor;
      setPickedIds(
        (prev) =>
          new Set([
            ...(prev ?? []),
            presetId,
            ...shown.slice(Math.min(from, to), Math.max(from, to) + 1),
          ])
      );
    };

    const handleBrushClick = (e: React.MouseEvent, presetId: BrushPresetId) => {
      if (suppressNextClickRef.current) return;
      if (e.shiftKey) pickBrushesUpTo(presetId);
      else if (pickedIds || e.ctrlKey || e.metaKey) pickBrush(presetId);
      else handleSelectBrushPreset(presetId);
    };

    const handleSelectBrushPreset = (presetId: BrushPresetId) => {
      activateSubToolPreset(presetId, customBrushes);
    };

    const updateShortcutOverride = (
      commandId: string,
      shortcut: string | null,
      clearConflictIds?: string[]
    ) => {
      const latest = useUiStore.getState().appSettings;
      const nextShortcuts = { ...latest.shortcuts };
      if (clearConflictIds) {
        for (const cid of clearConflictIds) {
          nextShortcuts[cid] = '';
        }
      }
      if (shortcut === null) {
        delete nextShortcuts[commandId];
      } else {
        nextShortcuts[commandId] = shortcut;
      }
      uiStoreActions.updateAppSettings({ ...latest, shortcuts: nextShortcuts });
      if (shortcut) {
        uiStoreActions.showToast(
          t('Shortcut assigned: {shortcut}', { shortcut: formatShortcutLabel(shortcut) })
        );
      } else {
        uiStoreActions.showToast(t('Shortcut cleared'));
      }
    };

    const removeOrphanShortcut = (commandId: string) => {
      const latest = useUiStore.getState().appSettings;
      if (Object.prototype.hasOwnProperty.call(latest.shortcuts, commandId)) {
        const nextShortcuts = { ...latest.shortcuts };
        delete nextShortcuts[commandId];
        uiStoreActions.updateAppSettings({ ...latest, shortcuts: nextShortcuts });
      }
    };

    const handleImportBrush = async (
      file: File,
      explicitTargetGroup?: CustomSubToolGroup | null
    ) => {
      setIsImportingSut(true);
      try {
        if (isBrushPackFileName(file.name)) {
          // A pack always lands in its own group, whichever group the import started from.
          const pack = await importBrushPack(file);
          saveActivePresetId(pack.brushes[0].id);
          uiStoreActions.showToast(describeBrushPackImport(pack));
          return;
        }
        const parsedBrush = await importBrushFile(file);
        setCustomBrushes((prev) => [
          parsedBrush,
          ...prev.filter(
            (b) =>
              b.name.toLowerCase() !== parsedBrush.name.toLowerCase() && b.id !== parsedBrush.id
          ),
        ]);
        const targetGroup = explicitTargetGroup
          ? (useSubToolGroupStore
              .getState()
              .groups.find((g) => g.id === explicitTargetGroup.id) ?? null)
          : activeCustomGroup;
        if (targetGroup) {
          subToolGroupStoreActions.moveBrushToGroup(parsedBrush.id, targetGroup.id);
          setCollapsedSections((prev) => {
            const key = `custom-group:${targetGroup.id}`;
            return prev[key] ? { ...prev, [key]: false } : prev;
          });
          if (isDecorationCustomGroup(targetGroup)) {
            saveActiveDecorationPresetId(parsedBrush.id);
          } else {
            saveActivePresetId(parsedBrush.id);
          }
        } else if (isDecorationMode) {
          const targetDecoGroup = isDecorationCategory(effectiveActiveDecorationTab)
            ? effectiveActiveDecorationTab
            : 'deco-effect';
          subToolGroupStoreActions.moveBrushToGroup(parsedBrush.id, targetDecoGroup);
          saveActiveDecorationPresetId(parsedBrush.id);
        } else if (isBuiltinGroupTab(effectiveActiveTab)) {
          subToolGroupStoreActions.moveBrushToGroup(parsedBrush.id, effectiveActiveTab);
          if (effectiveActiveTab === 'eraser') {
            activateSubToolPreset(parsedBrush.id);
          } else {
            saveActivePresetId(parsedBrush.id);
          }
        } else {
          saveActivePresetId(parsedBrush.id);
        }
        if (parsedBrush.importWarnings && parsedBrush.importWarnings.length > 0) {
          const count = parsedBrush.importWarnings.length;
          const first = localizeCspImportWarning(parsedBrush.importWarnings[0]);
          uiStoreActions.showToast(
            count === 1
              ? t('Imported "{name}" (Notice: {notice})', {
                  name: parsedBrush.name,
                  notice: first,
                })
              : t('Imported "{name}" with {count} CSP import notices — check inspector', {
                  name: parsedBrush.name,
                  count,
                })
          );
        } else {
          uiStoreActions.showToast(
            targetGroup
              ? t('Imported "{name}" into "{group}"', {
                  name: parsedBrush.name,
                  group: targetGroup.name,
                })
              : t('Imported brush "{name}"', { name: parsedBrush.name })
          );
        }
      } catch (err: unknown) {
        const msg =
          err instanceof Error ? err.message : t('Failed to import brush file.');
        void uiStoreActions.alertDialog({
          title: t('Brush Import Failed'),
          message: msg,
        });
      } finally {
        setIsImportingSut(false);
      }
    };

    const handleExportBrush = async (presetId: string) => {
      try {
        const liveSettings = useToolStore.getState().brushSettings;
        const brush = buildExportableBrush(presetId, customBrushes, liveSettings);
        const res = await exportBrushToInkbFile(brush);
        if (res.exported) {
          uiStoreActions.showToast(t('Saved brush "{fileName}"', { fileName: res.fileName }));
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : t('Failed to export brush.');
        void uiStoreActions.alertDialog({
          title: t('Brush Export Failed'),
          message: msg,
        });
      }
    };

    /** Removes what still points to deleted brushes and picks another brush if one was in use. */
    const cleanUpDeletedBrushes = (presetIds: BrushPresetId[], remainingCustom: CspBrush[]) => {
      const pinned = new Set(useWorkspaceStore.getState().quickBrushPanel.brushIds);
      for (const id of presetIds) {
        if (pinned.has(id) || pinned.has(migrateLegacyPresetId(id))) {
          workspaceStoreActions.removeQuickBrush(id);
        }
        subToolGroupStoreActions.removeBrushFromAllGroups(id);
        removeOrphanShortcut(getSubToolCommandId(id));
      }

      // The Imported tab goes away with its last brush
      const groupState = useSubToolGroupStore.getState();
      if (
        groupState.activeTab === 'custom' &&
        getOrderedBrushIdsInBuiltinGroup(
          'custom',
          groupState.groups,
          remainingCustom,
          groupState.brushGroupOverrides,
          groupState.builtinGroupOrders
        ).length === 0
      ) {
        subToolGroupStoreActions.setActiveTab('all');
      }

      const normalizedActive = migrateLegacyPresetId(activePreset);
      if (!presetIds.some((id) => id === activePreset || migrateLegacyPresetId(id) === normalizedActive)) {
        return;
      }
      const fallbackId = currentTool === 'eraser'
        ? getFallbackEraserPresetId(remainingCustom, normalizedActive)
        : isDecorationMode
        ? DECORATION_BRUSHES.find(
            (b) =>
              b.id !== normalizedActive &&
              !deletedBuiltinSet.has(b.id) &&
              !presetIds.includes(b.id)
          )?.id ||
          remainingCustom.find((b) => isDecorationCategory(b.category))?.id ||
          getFallbackBrushPresetId(remainingCustom, normalizedActive)
        : getFallbackBrushPresetId(remainingCustom, normalizedActive);
      if (fallbackId && fallbackId !== normalizedActive) {
        activateSubToolPreset(fallbackId, remainingCustom);
      }
    };

    const handleDeleteBrush = async (target: {
      presetId: BrushPresetId;
      name: string;
      custom?: CspBrush;
      builtin?: BuiltinBrushDefinition;
    }) => {
      const { presetId, name, custom, builtin } = target;
      const isCustomBrush = Boolean(custom);
      const displayName = isCustomBrush ? name : td(name, 'brushName');
      const subtitle = custom
        ? custom.badge
          ? t('{badge} brush', { badge: td(custom.badge) })
          : t('Imported custom brush')
        : builtin?.badge
          ? t('{badge} brush', { badge: td(builtin.badge) })
          : t('Default brush');
      const previewImageUrl = custom
        ? getCustomBrushPreviewUrl(custom)
        : builtin
          ? resolveBuiltinTipThumbnailUrl(builtin)
          : undefined;
      const confirmed = await uiStoreActions.confirmBrushDeletion({
        title: t('Delete Brush'),
        message: isCustomBrush
          ? t('Are you sure you want to delete this brush?')
          : t('Are you sure you want to delete default brush "{name}"?', { name: displayName }),
        detail: isCustomBrush
          ? t('This permanently removes the brush from your library and cannot be undone.')
          : t('You can restore deleted default brushes anytime from the Sub Tool panel.'),
        confirmLabel: t('Delete'),
        cancelLabel: t('Cancel'),
        preview: {
          imageUrl: previewImageUrl,
          title: displayName,
          subtitle,
        },
      });
      if (!confirmed) return;

      let remainingCustom = customBrushes;
      if (custom) {
        await deleteCustomBrush(custom.id);
        remainingCustom = customBrushes.filter((b) => b.id !== custom.id);
        setCustomBrushes(remainingCustom);
      } else {
        deleteBuiltinBrush(presetId);
        deleteSavedBrushSettings(presetId);
      }

      cleanUpDeletedBrushes([presetId], remainingCustom);
      uiStoreActions.showToast(t('Deleted brush "{name}"', { name: displayName }));
    };

    const resolveMemberEntry = (
      presetId: BrushPresetId
    ): { id: BrushPresetId; builtin?: BuiltinBrushDefinition; custom?: CspBrush } | null => {
      const custom = customById.get(presetId);
      if (custom) return { id: custom.id, custom };
      const norm = migrateLegacyPresetId(presetId);
      if (deletedBuiltinSet.has(norm)) return null;
      const builtin = builtinById.get(norm);
      if (builtin) return { id: builtin.id, builtin };
      return null;
    };

    const pickedBrushes = pickedIds
      ? [...pickedIds].map((id) => resolveMemberEntry(id)).filter((x) => x !== null)
      : [];

    const handleDeletePickedBrushes = async () => {
      if (pickedBrushes.length === 0) return;
      const customIds = pickedBrushes.filter((b) => b.custom).map((b) => b.id);
      const builtinIds = pickedBrushes.filter((b) => !b.custom).map((b) => b.id);
      const count = pickedBrushes.length;
      const confirmed = await uiStoreActions.confirmBrushDeletion({
        title: t('Delete Selected Brushes'),
        message: t('Delete the selected brushes ({count})?', { count }),
        detail: [
          customIds.length > 0 &&
            t('Your own and imported brushes ({count}) are removed permanently. This cannot be undone.', {
              count: customIds.length,
            }),
          builtinIds.length > 0 &&
            t('You can restore deleted default brushes anytime from the Sub Tool panel.'),
        ]
          .filter(Boolean)
          .join('\n'),
        confirmLabel: t('Delete'),
        cancelLabel: t('Cancel'),
      });
      if (!confirmed) return;
      setPickedIds(null);
      const remaining = customIds.length > 0 ? await deleteBrushesTogether(customIds) : customBrushes;
      for (const id of builtinIds) {
        deleteBuiltinBrush(id);
        deleteSavedBrushSettings(id);
      }
      cleanUpDeletedBrushes([...customIds, ...builtinIds], remaining);
      uiStoreActions.showToast(t('Deleted brushes: {count}', { count }));
    };

    const handleRestoreDefaultBrushes = async () => {
      if (deletedBuiltinIds.length === 0) return;
      const confirmed = await uiStoreActions.confirmDialog({
        title: t('Restore Default Brushes'),
        message: t('Restore all {count} deleted default brushes?', {
          count: deletedBuiltinIds.length,
        }),
        detail: t('Your custom brushes and groups will not be affected.'),
        confirmLabel: t('Restore'),
        cancelLabel: t('Cancel'),
      });
      if (!confirmed) return;
      restoreAllBuiltinBrushes();
      uiStoreActions.showToast(t('Restored default brushes'));
    };

    const handleCreateNewBrush = async () => {
      const id = `inkb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const base = buildExportableBrush(
        !isDecorationMode && effectiveActiveTab === 'eraser'
          ? ERASER_PRESET_ID
          : DEFAULT_BRUSH_PRESET_ID,
        customBrushes
      );
      const targetCategory: BrushCategory = isDecorationMode
        ? isDecorationCategory(effectiveActiveDecorationTab)
          ? effectiveActiveDecorationTab
          : 'deco-effect'
        : isBuiltinGroupTab(effectiveActiveTab) && !isDecorationCategory(effectiveActiveTab)
          ? effectiveActiveTab
          : 'pen';
      const newBrush: CspBrush = {
        ...base,
        id,
        name: isDecorationMode ? t('New Decoration Brush') : t('New Brush'),
        category: targetCategory,
        badge: isDecorationMode ? 'Decoration' : 'Studio',
        importedAt: Date.now(),
      };
      await saveCustomBrush(newBrush);
      setCustomBrushes((prev) => [newBrush, ...prev]);
      if (isDecorationMode) {
        subToolGroupStoreActions.moveBrushToGroup(
          newBrush.id,
          activeCustomGroup ? activeCustomGroup.id : targetCategory
        );
      } else if (activeCustomGroup) {
        subToolGroupStoreActions.moveBrushToGroup(newBrush.id, activeCustomGroup.id);
      } else if (isBuiltinGroupTab(effectiveActiveTab)) {
        subToolGroupStoreActions.moveBrushToGroup(newBrush.id, effectiveActiveTab);
      }
      activateSubToolPreset(newBrush.id, [newBrush, ...customBrushes]);
      uiStoreActions.setBrushStudioModalOpen(true);
    };

    const handleDuplicateActiveBrush = async (sourcePresetId?: BrushPresetId) => {
      const sourceId = sourcePresetId || activePreset || DEFAULT_BRUSH_PRESET_ID;
      const liveSettings = useToolStore.getState().brushSettings;
      const exported = buildExportableBrush(sourceId, customBrushes, liveSettings);
      const id = `inkb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const dupBrush: CspBrush = {
        ...exported,
        id,
        name: t('{name} Copy', { name: td(exported.name) }),
        badge: 'Studio',
        importedAt: Date.now(),
      };
      await saveCustomBrush(dupBrush);
      const nextList = [dupBrush, ...customBrushes];
      setCustomBrushes(nextList);
      const ownerGroupId = getEffectiveBrushGroupId(
        sourceId,
        customGroups,
        brushGroupOverrides,
        customBrushes
      );
      if (ownerGroupId && ownerGroupId !== 'custom') {
        subToolGroupStoreActions.moveBrushToGroup(dupBrush.id, ownerGroupId);
      }
      activateSubToolPreset(dupBrush.id, nextList);
      uiStoreActions.setBrushStudioModalOpen(true);
    };

    const handleCommitCreateGroup = () => {
      const created = subToolGroupStoreActions.createGroup({
        name: newGroupName.trim() || t('Custom Group {n}', { n: scopedCustomGroups.length + 1 }),
        color: newGroupColor,
        toolScope: isDecorationMode ? 'decoration' : 'brush',
        selectTab: true,
      });
      setIsCreatingGroup(false);
      setNewGroupName('');
      uiStoreActions.showToast(t('Created Sub Tool group "{name}"', { name: created.name }));
    };

    const handleCreateGroupFromBrush = useCallback((presetId: BrushPresetId, brushName: string) => {
      const decoScope = useToolStore.getState().tool === 'decoration';
      const existingCount = useSubToolGroupStore
        .getState()
        .groups.filter((g) => (decoScope ? isDecorationCustomGroup(g) : !isDecorationCustomGroup(g)))
        .length;
      const created = subToolGroupStoreActions.createGroup({
        name: t('Custom Group {n}', { n: existingCount + 1 }),
        color: SUBTOOL_GROUP_COLOR_SWATCHES[1]?.hex ?? null,
        toolScope: decoScope ? 'decoration' : 'brush',
        initialBrushIds: [presetId],
        selectTab: true,
      });
      setRenamingGroupId(created.id);
      setRenameDraft(created.name);
      uiStoreActions.showToast(
        t('Created "{group}" with "{brush}"', { group: created.name, brush: td(brushName) })
      );
    }, [t, td]);

    const removeGroup = (group: CustomSubToolGroup) => {
      subToolGroupStoreActions.deleteGroup(group.id);
      removeOrphanShortcut(getSubToolGroupCommandId(group.id));
      if (addBrushesGroupId === group.id) setAddBrushesGroupId(null);
    };

    const deleteBrushesTogether = async (brushIds: BrushPresetId[]): Promise<CspBrush[]> => {
      const ids = new Set<string>(brushIds);
      await deleteCustomBrushes(brushIds);
      const remaining = customBrushes.filter((b) => !ids.has(b.id));
      setCustomBrushes(remaining);
      return remaining;
    };

    const handleDeleteGroupWithBrushes = async (group: CustomSubToolGroup) => {
      const brushIds = group.brushIds.filter((id) => customById.has(id));
      const confirmed = await uiStoreActions.confirmDialog({
        variant: 'danger',
        title: t('Delete Group and Brushes'),
        message: t('Delete group "{name}" together with its brushes ({count})?', {
          name: group.name,
          count: brushIds.length,
        }),
        detail: t(
          'This permanently removes the brushes from your library and cannot be undone. Default brushes return to their sections.'
        ),
        confirmLabel: t('Delete'),
        cancelLabel: t('Cancel'),
      });
      if (!confirmed) return;
      const remaining = await deleteBrushesTogether(brushIds);
      removeGroup(group);
      cleanUpDeletedBrushes(brushIds, remaining);
      uiStoreActions.showToast(t('Deleted group "{name}"', { name: group.name }));
    };

    const handleDeleteImportedBrushes = async () => {
      const memberIds = builtinGroupMemberIds.custom;
      const brushIds = memberIds.filter((id) => customById.has(id));
      const confirmed = await uiStoreActions.confirmDialog({
        variant: 'danger',
        title: t('Delete All Imported Brushes'),
        message: t('Delete all brushes in "Imported" ({count})?', { count: brushIds.length }),
        detail: t(
          'This permanently removes them from your library and cannot be undone. Brushes in other groups are not affected.'
        ),
        confirmLabel: t('Delete'),
        cancelLabel: t('Cancel'),
      });
      if (!confirmed) return;
      const remaining = await deleteBrushesTogether(brushIds);
      // Default brushes that were moved here go back to their own sections
      for (const id of memberIds) {
        if (!customById.has(id)) subToolGroupStoreActions.removeBrushFromAllGroups(id);
      }
      cleanUpDeletedBrushes(brushIds, remaining);
      uiStoreActions.showToast(t('Deleted brushes: {count}', { count: brushIds.length }));
    };

    const handleDeleteCustomGroup = async (group: CustomSubToolGroup) => {
      const confirmed = await uiStoreActions.confirmDialog({
        variant: 'danger',
        title: t('Delete Sub Tool Group'),
        message: t('Delete custom group "{name}"?', { name: group.name }),
        detail: group.brushIds.some((id) => customById.has(id))
          ? t(
              'Its brushes are kept, and imported ones move to "Imported". To remove them too, use "Delete Group and Brushes".'
            )
          : group.brushIds.length === 1
            ? t('Its 1 sub tool will safely return to their default sections.')
            : group.brushIds.length > 1
              ? t('Its {count} sub tools will safely return to their default sections.', {
                  count: group.brushIds.length,
                })
              : t('This removes the empty custom Sub Tool group.'),
        confirmLabel: t('Delete Group'),
        cancelLabel: t('Cancel'),
      });
      if (confirmed) {
        removeGroup(group);
        uiStoreActions.showToast(t('Deleted group "{name}"', { name: group.name }));
      }
    };

    const handleCommitRenameGroup = (groupId: string) => {
      const trimmed = renameDraft.trim();
      if (trimmed) {
        subToolGroupStoreActions.renameGroup(groupId, trimmed);
      }
      setRenamingGroupId(null);
      setRenameDraft('');
    };

    // Beside the pointer, not under it: a second click must not hit a menu entry
    const besidePointer = (clientX: number) =>
      clientX + 4 + CONTEXT_MENU_WIDTH <= window.innerWidth - 8
        ? Math.max(8, clientX + 4)
        : Math.max(8, clientX - 4 - CONTEXT_MENU_WIDTH);

    const openBrushMenu = (
      e: React.MouseEvent,
      presetId: BrushPresetId,
      name: string,
      customBrush?: CspBrush
    ) => {
      e.preventDefault();
      e.stopPropagation();
      setGroupContextMenu(null);
      setImportedMenu(null);
      setBrushContextMenu({
        presetId,
        name,
        isCustom: Boolean(customBrush),
        customBrush,
        x: besidePointer(e.clientX),
        y: e.clientY,
      });
    };

    const openGroupMenu = (e: React.MouseEvent, group: CustomSubToolGroup, index: number) => {
      e.preventDefault();
      e.stopPropagation();
      setBrushContextMenu(null);
      setImportedMenu(null);
      setGroupContextMenu({
        group,
        index,
        x: besidePointer(e.clientX),
        y: e.clientY,
      });
    };

    const openImportedMenu = (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setBrushContextMenu(null);
      setGroupContextMenu(null);
      setImportedMenu({ x: besidePointer(e.clientX), y: e.clientY });
    };

    const activePointerDragCleanupRef = useRef<(() => void) | null>(null);
    const listScrollCleanupRef = useRef<(() => void) | null>(null);

    useEffect(() => {
      return () => {
        activePointerDragCleanupRef.current?.();
        activePointerDragCleanupRef.current = null;
        listScrollCleanupRef.current?.();
      };
    }, []);

    useEffect(() => {
      notifyOccludersDirty();
      return () => notifyOccludersDirty();
    }, [Boolean(brushContextMenu), Boolean(groupContextMenu), Boolean(importedMenu)]);

    const isPicking = pickedIds !== null;
    useEffect(() => {
      if (!isPicking) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key !== 'Escape' || isImeComposing(e) || e.defaultPrevented) return;
        // Escape first ends what is in front: a drag, a menu or a dialog
        if (activePointerDragCleanupRef.current || contextMenuRef.current) return;
        if (useUiStore.getState().appDialog.isOpen) return;
        setPickedIds(null);
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [isPicking]);

    // The tabs are one scrolling row: the active one stays in view. Nothing moves under a pressed
    // pointer, a click (a double-click must not hit the neighbour) or a group that was dropped.
    const shownTab = isDecorationMode ? activeDecorationTab : activeTab;
    // Brushes that are no longer shown must not be deleted along with the others
    useEffect(() => setPickedIds(null), [shownTab, isDecorationMode]);
    const hasImportedTab = builtinGroupMemberIds.custom.length > 0;
    const customTabs = JSON.stringify(scopedCustomGroups.map((g) => [g.id, g.name]));
    const showActiveTab = useCallback(() => {
      const strip = tabStripRef.current;
      const tab = strip?.querySelector?.('[data-active-tab="true"]');
      const isStaying = Boolean(tab) && tab === stayingTabRef.current;
      stayingTabRef.current = null;
      if (isStaying || strip?.matches?.(':active')) return;
      tab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }, []);
    useEffect(showActiveTab, [shownTab, isDecorationMode, hasImportedTab, customTabs, showActiveTab]);
    useEffect(() => {
      const strip = tabStripRef.current;
      if (!strip || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(showActiveTab);
      observer.observe(strip);
      return () => observer.disconnect();
    }, [isDecorationMode, showActiveTab]);

    // A swipe scrolls the row, unless it drags a held tab. React listens passively, too late for this
    useEffect(() => {
      const strip = tabStripRef.current;
      const onTouchMove = (ev: TouchEvent) => {
        if (isTabHeldRef.current && ev.cancelable) ev.preventDefault();
      };
      strip?.addEventListener?.('touchmove', onTouchMove, { passive: false });
      return () => strip?.removeEventListener?.('touchmove', onTouchMove);
    }, [isDecorationMode]);

    // The same for the brush list and a held brush
    useEffect(() => {
      const list = scrollListRef.current;
      const onTouchMove = (ev: TouchEvent) => {
        if (isBrushHeldRef.current && ev.cancelable) ev.preventDefault();
      };
      list?.addEventListener?.('touchmove', onTouchMove, { passive: false });
      return () => list?.removeEventListener?.('touchmove', onTouchMove);
    }, []);

    /** Dragging the list with the mouse or a pen scrolls it. Touch does that by itself. */
    const startListScrollDrag = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || e.pointerType === 'touch') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const list = e.currentTarget;
      const target = e.target as HTMLElement;
      // The brush picker of a group scrolls on its own
      if (target.closest?.('input, [data-testid^="subtool-group-brush-picker-"]')) return;
      const isScrollbar = target === list && e.nativeEvent.offsetX >= list.clientWidth;
      if (isScrollbar) return;

      listScrollCleanupRef.current?.();
      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      const releaseLock = acquireWorkspaceInteractionLock('subtool-list-scroll');
      let lastY = startY;
      let isScrolling = false;

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', cleanup);
        listScrollCleanupRef.current = null;
        releaseLock();
        if (!isScrolling) return;
        document.body.style.cursor = '';
        if (list.hasPointerCapture?.(pointerId)) list.releasePointerCapture(pointerId);
      };
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (isBrushHeldRef.current) {
          cleanup();
          return;
        }
        if (!isScrolling) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
          isScrolling = true;
          document.body.style.cursor = 'grabbing';
          try {
            list.setPointerCapture?.(pointerId);
          } catch {
            // The pointer is already gone
          }
        }
        list.scrollTop -= ev.clientY - lastY;
        lastY = ev.clientY;
      };
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const wasScrolling = isScrolling;
        cleanup();
        if (!wasScrolling) return;
        suppressNextClickRef.current = true;
        setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 0);
      };
      listScrollCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', cleanup);
    };

    /**
     * Scrolls the tabs once a drag rests over either end of the row, for as long as it stays
     * there. `onScroll` also runs when the wheel moves them under the pointer.
     */
    const createTabEdgeScroll = (onScroll: () => void) => {
      const scrolling = tabStripRef.current;
      scrolling?.addEventListener?.('scroll', onScroll);
      let frame = 0;
      let last = 0;
      let x = 0;
      let y = 0;
      let rest = { x: -Infinity, y: -Infinity, since: 0 };
      let direction = 0;
      const step = (now: number) => {
        frame = 0;
        const strip = tabStripRef.current;
        const rect = strip?.getBoundingClientRect();
        if (!strip || !rect) return;
        const isOver = pointInRect(x, y, rect);
        const end = !isOver ? 0 : x < rect.left + 22 ? -1 : x > rect.right - 22 ? 1 : 0;
        if (end !== direction) direction = now - rest.since < REST_MS ? 0 : end;
        if (!end) return;
        if (direction) {
          const before = strip.scrollLeft;
          strip.scrollLeft += direction * Math.max(1, Math.round(Math.min(now - last, 50) * 0.3));
          if (strip.scrollLeft === before) return;
        }
        start(now);
      };
      const start = (now: number) => {
        last = now;
        frame = window.requestAnimationFrame(step);
      };
      return {
        moveTo(clientX: number, clientY: number) {
          x = clientX;
          y = clientY;
          const now = performance.now();
          // A hand that trembles still rests
          if (Math.hypot(x - rest.x, y - rest.y) > 4) rest = { x, y, since: now };
          if (!frame) start(now);
        },
        stop() {
          window.cancelAnimationFrame(frame);
          scrolling?.removeEventListener?.('scroll', onScroll);
        },
      };
    };

    // Unified Pointer-Event Drag for Brush Rows (works in Tauri 2 Windows WebView2 + Browser + Stylus!)
    const startBrushPointerDrag = useCallback(
      (
        e: React.PointerEvent<HTMLDivElement>,
        presetId: BrushPresetId,
        name: string,
        sourceGroupId: string
      ) => {
        if (e.button !== 0) return;
        // Never hijack clicks on inner action buttons (Pin star, menu, export, delete)
        if ((e.target as HTMLElement | null)?.closest?.('button, input')) return;
        // A plain drag scrolls the list. Pen and touch can hold the brush instead of a key
        const hasMoveKey = e.ctrlKey || e.metaKey || e.altKey;
        const canHold = e.pointerType === 'pen' || e.pointerType === 'touch';
        if (!hasMoveKey && !canHold) return;

        activePointerDragCleanupRef.current?.();

        const dragEl = e.currentTarget;
        const pointerId = e.pointerId;
        const releaseLock = acquireWorkspaceInteractionLock('subtool-brush-drag');
        try {
          dragEl.setPointerCapture?.(pointerId);
        } catch {
          // Ignore synthetic events
        }

        const startX = e.clientX;
        const startY = e.clientY;
        let isDragging = false;
        let cleanedUp = false;
        let latestTarget: BrushPointerDropTarget | null = null;
        let pointerX = startX;
        let pointerY = startY;

        isBrushHeldRef.current = hasMoveKey;
        const holdTimer = setTimeout(() => {
          isBrushHeldRef.current = true;
        }, REST_MS);

        const updateTarget = () => {
          if (!isDragging) return;
          latestTarget = detectBrushDropTarget(pointerX, pointerY, presetId, rootRef.current);
          setActiveBrushDrag({
            presetId,
            name,
            sourceGroupId,
            pointerX,
            pointerY,
            target: latestTarget,
          });
        };
        const edgeScroll = createTabEdgeScroll(updateTarget);

        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          edgeScroll.stop();
          clearTimeout(holdTimer);
          isBrushHeldRef.current = false;
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
          window.removeEventListener('keydown', onKeyDown);
          dragEl.removeEventListener?.('lostpointercapture', onCancel);
          try {
            if (dragEl.hasPointerCapture?.(pointerId)) {
              dragEl.releasePointerCapture?.(pointerId);
            }
          } catch {
            // Ignore capture release failures
          }
          if (activePointerDragCleanupRef.current === cleanup) {
            activePointerDragCleanupRef.current = null;
          }
          releaseLock();
          if (typeof document !== 'undefined' && document.body?.style) {
            document.body.style.cursor = '';
          }
          setActiveBrushDrag(null);
        };

        const onKeyDown = (ev: KeyboardEvent) => {
          if (ev.key === 'Escape' && isDragging) {
            ev.preventDefault();
            ev.stopPropagation();
            cleanup();
          }
        };

        const onMove = (ev: PointerEvent) => {
          const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
          if (!isDragging) {
            if (dist < 6) return;
            if (!isBrushHeldRef.current) {
              cleanup();
              return;
            }
            isDragging = true;
            setBrushContextMenu(null);
            setGroupContextMenu(null);
            if (typeof document !== 'undefined' && document.body?.style) {
              document.body.style.cursor = 'grabbing';
            }
          }

          // Gentle auto-scroll near top/bottom of SubToolList scroll area
          const scrollEl = scrollListRef.current;
          if (scrollEl) {
            const sr = scrollEl.getBoundingClientRect();
            if (ev.clientX >= sr.left && ev.clientX <= sr.right) {
              if (ev.clientY >= sr.top && ev.clientY < sr.top + 22) {
                scrollEl.scrollTop -= 8;
              } else if (ev.clientY <= sr.bottom && ev.clientY > sr.bottom - 22) {
                scrollEl.scrollTop += 8;
              }
            }
          }

          pointerX = ev.clientX;
          pointerY = ev.clientY;
          updateTarget();
          edgeScroll.moveTo(pointerX, pointerY);
        };

        const onCancel = () => {
          cleanup();
        };

        const onUp = () => {
          updateTarget();
          const wasDragging = isDragging;
          const finalTarget = latestTarget;
          cleanup();
          if (!wasDragging) return;

          // Suppress the synthetic trailing click right after drag release
          suppressNextClickRef.current = true;
          setTimeout(() => {
            suppressNextClickRef.current = false;
          }, 0);

          if (!finalTarget) return;

          if (finalTarget.kind === 'create-group') {
            handleCreateGroupFromBrush(presetId, name);
            return;
          }

          if (finalTarget.kind === 'quick-brush-panel') {
            const added = workspaceStoreActions.addQuickBrush(presetId);
            const displayName = td(name);
            uiStoreActions.showToast(
              added
                ? t('Added "{name}" to Quick Brushes', { name: displayName })
                : t('"{name}" is already in Quick Brushes', { name: displayName })
            );
            return;
          }

          if (finalTarget.kind === 'brush-row') {
            const visibleIds = isBuiltinTargetGroupId(finalTarget.groupId)
              ? builtinGroupMemberIdsRef.current[finalTarget.groupId]
              : undefined;
            subToolGroupStoreActions.reorderBrushInGroup(
              finalTarget.groupId,
              presetId,
              finalTarget.targetPresetId,
              finalTarget.position,
              visibleIds
            );
            if (finalTarget.groupId !== sourceGroupId) {
              const targetLabel = td(
                getGroupDisplayLabel(finalTarget.groupId, customGroupsRef.current)
              );
              uiStoreActions.showToast(
                t('Moved "{name}" to "{group}"', { name: td(name), group: targetLabel })
              );
            }
            return;
          }

          if (finalTarget.kind === 'group-tab' || finalTarget.kind === 'group-section') {
            if (finalTarget.groupId === sourceGroupId) return;
            const visibleIds = isBuiltinTargetGroupId(finalTarget.groupId)
              ? builtinGroupMemberIdsRef.current[finalTarget.groupId]
              : undefined;
            const moved = subToolGroupStoreActions.moveBrushToGroup(
              presetId,
              finalTarget.groupId,
              undefined,
              visibleIds
            );
            if (moved) {
              const targetLabel = td(
                getGroupDisplayLabel(finalTarget.groupId, customGroupsRef.current)
              );
              uiStoreActions.showToast(
                t('Moved "{name}" to "{group}"', { name: td(name), group: targetLabel })
              );
            }
          }
        };

        activePointerDragCleanupRef.current = cleanup;
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
        window.addEventListener('keydown', onKeyDown);
        dragEl.addEventListener?.('lostpointercapture', onCancel);
      },
      [handleCreateGroupFromBrush, t, td]
    );

    // Unified Pointer-Event Drag for Reordering Custom Group Tabs
    const startCustomGroupTabDrag = useCallback(
      (e: React.PointerEvent<HTMLButtonElement>, group: CustomSubToolGroup) => {
        if (e.button !== 0) return;
        activePointerDragCleanupRef.current?.();

        const dragEl = e.currentTarget;
        const pointerId = e.pointerId;
        const releaseLock = acquireWorkspaceInteractionLock('subtool-group-drag');
        try {
          dragEl.setPointerCapture?.(pointerId);
        } catch {
          // Ignore synthetic events
        }

        const startX = e.clientX;
        const startY = e.clientY;
        let isDragging = false;
        let cleanedUp = false;
        let latestTargetGroupId: string | null = null;
        let pointerX = startX;
        let pointerY = startY;

        const updateTarget = () => {
          if (!isDragging) return;
          latestTargetGroupId = detectCustomGroupTabDropTarget(
            pointerX,
            pointerY,
            group.id,
            rootRef.current
          );
          setActiveGroupDrag({
            groupId: group.id,
            name: group.name,
            pointerX,
            pointerY,
            targetGroupId: latestTargetGroupId,
          });
        };
        const edgeScroll = createTabEdgeScroll(updateTarget);

        // Touch has to hold the tab first: a swipe scrolls the row
        isTabHeldRef.current = e.pointerType !== 'touch';
        const holdTimer = setTimeout(() => {
          isTabHeldRef.current = true;
        }, REST_MS);

        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          edgeScroll.stop();
          clearTimeout(holdTimer);
          isTabHeldRef.current = false;
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
          window.removeEventListener('keydown', onKeyDown);
          dragEl.removeEventListener?.('lostpointercapture', onCancel);
          try {
            if (dragEl.hasPointerCapture?.(pointerId)) {
              dragEl.releasePointerCapture?.(pointerId);
            }
          } catch {
            // Ignore capture release failures
          }
          if (activePointerDragCleanupRef.current === cleanup) {
            activePointerDragCleanupRef.current = null;
          }
          releaseLock();
          setActiveGroupDrag(null);
        };

        const onKeyDown = (ev: KeyboardEvent) => {
          if (ev.key === 'Escape' && isDragging) {
            ev.preventDefault();
            cleanup();
          }
        };

        const onMove = (ev: PointerEvent) => {
          if (!isDragging) {
            if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
            if (!isTabHeldRef.current) {
              cleanup();
              return;
            }
            isDragging = true;
            // Holding still opens the menu on some systems
            setGroupContextMenu(null);
          }
          pointerX = ev.clientX;
          pointerY = ev.clientY;
          updateTarget();
          edgeScroll.moveTo(pointerX, pointerY);
        };

        const onCancel = () => cleanup();

        const onUp = () => {
          updateTarget();
          const wasDragging = isDragging;
          const targetId = latestTargetGroupId;
          cleanup();
          if (!wasDragging) return;
          suppressNextClickRef.current = true;
          setTimeout(() => {
            suppressNextClickRef.current = false;
          }, 0);
          if (targetId && targetId !== group.id) {
            stayingTabRef.current =
              tabStripRef.current?.querySelector?.('[data-active-tab="true"]') ?? null;
            subToolGroupStoreActions.reorderGroup(group.id, targetId);
          }
        };

        activePointerDragCleanupRef.current = cleanup;
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
        window.addEventListener('keydown', onKeyDown);
        dragEl.addEventListener?.('lostpointercapture', onCancel);
      },
      []
    );

    const renderBrushTipIcon = (
      builtin?: BuiltinBrushDefinition,
      custom?: CspBrush,
      sizeClass = 'w-3.5 h-3.5'
    ) => {
      if (custom) {
        const customTipUrl = getCustomBrushPreviewUrl(custom);
        return customTipUrl ? (
          <img
            src={customTipUrl}
            alt=""
            draggable={false}
            className={`${sizeClass} object-contain shrink-0 pointer-events-none select-none ${
              custom.isColorTip
                ? ''
                : isLightScheme
                  ? 'invert'
                  : 'brightness-125 drop-shadow-[0_1px_1.5px_rgba(0,0,0,0.45)]'
            }`}
          />
        ) : (
          <Paintbrush className="w-3 h-3 shrink-0 opacity-75" />
        );
      }
      if (builtin) {
        const tipThumbUrl = resolveBuiltinTipThumbnailUrl(builtin);
        if (tipThumbUrl) {
          const thickness = builtin.settings.thickness ?? 1;
          const thicknessVertical = Boolean(builtin.settings.thicknessVertical);
          const angleDynamics = builtin.settings.customTipAngleDynamics;
          const staticAngle =
            !angleDynamics || angleDynamics === 'none'
              ? (builtin.settings.customTipAngle ?? 0)
              : 0;
          const scaleX = thicknessVertical ? Math.max(0.35, Math.min(1, thickness)) : 1;
          const scaleY = !thicknessVertical ? Math.max(0.35, Math.min(1, thickness)) : 1;
          const transformParts: string[] = [];
          if (staticAngle) transformParts.push(`rotate(${staticAngle}deg)`);
          if (scaleX !== 1 || scaleY !== 1) transformParts.push(`scale(${scaleX}, ${scaleY})`);

          return (
            <img
              data-testid={`subtool-tip-thumb-${builtin.id}`}
              src={tipThumbUrl}
              alt=""
              draggable={false}
              style={
                transformParts.length > 0 ? { transform: transformParts.join(' ') } : undefined
              }
              className={`${sizeClass} object-contain shrink-0 pointer-events-none select-none ${
                builtin.settings.isColorTip
                  ? ''
                  : isLightScheme
                    ? 'invert'
                    : 'brightness-125 drop-shadow-[0_1px_1.5px_rgba(0,0,0,0.45)]'
              }`}
            />
          );
        }
        return renderBuiltinIcon(builtin.icon);
      }
      return <Paintbrush className="w-3 h-3 shrink-0 opacity-75" />;
    };

    const renderBrushRow = (
      presetId: BrushPresetId,
      options: {
        builtin?: BuiltinBrushDefinition;
        custom?: CspBrush;
        ownerGroupId: string;
      }
    ) => {
      const { builtin, custom, ownerGroupId } = options;
      const name = custom ? custom.name : builtin ? builtin.name : presetId;
      const displayName = custom ? custom.name : builtin ? td(builtin.name, 'brushName') : td(presetId, 'brushName');
      const isSelected =
        isBrushLikeTool(currentTool) &&
        (activePreset === presetId ||
          (!activePreset &&
            presetId ===
              (isDecorationMode ? DEFAULT_DECORATION_PRESET_ID : DEFAULT_BRUSH_PRESET_ID)));
      const isPicked = Boolean(pickedIds?.has(presetId));
      const pickedClass = isPicked ? ' ring-1 ring-inset ring-ui-accent' : '';
      const pickedMark = isPicked && (
        <span
          data-testid={`subtool-picked-${presetId}`}
          className="pointer-events-none absolute top-0.5 left-0.5 z-10 w-3.5 h-3.5 rounded-full bg-ui-accent text-ui-accent-contrast flex items-center justify-center"
        >
          <Check className="w-2.5 h-2.5" />
        </span>
      );
      const isPinned = quickBrushSet.has(migrateLegacyPresetId(presetId));
      const boundShortcut = shortcuts[getSubToolCommandId(presetId)] || '';
      const previewSettings = custom
        ? customPreviewSettingsMap.get(custom.id)
        : builtin?.settings;

      const isBeingDragged = activeBrushDrag?.presetId === presetId;
      const dropRowMatch =
        activeBrushDrag?.target?.kind === 'brush-row' &&
        activeBrushDrag.target.groupId === ownerGroupId &&
        activeBrushDrag.target.targetPresetId === presetId
          ? activeBrushDrag.target.position
          : null;

      const shortcutSuffix = boundShortcut ? ` (${formatShortcutLabel(boundShortcut)})` : '';
      const rowTitle = builtin
        ? t('{name} — {desc}{shortcut} · Ctrl+drag to move or reorder', {
            name: displayName,
            desc: td(builtin.desc),
            shortcut: shortcutSuffix,
          })
        : t('{name}{shortcut} · Ctrl+drag to move or reorder', {
            name: displayName,
            shortcut: shortcutSuffix,
          });

      // 0. TIPS MODE: Compact icon-only square brush tip tiles grouped by category
      if (brushListStyle === 'tips') {
        return (
          <div
            key={presetId}
            data-testid={`subtool-row-${presetId}`}
            data-brush-view="tips"
            data-selected={isSelected ? 'true' : 'false'}
            data-subtool-drop-row={`${ownerGroupId}|${presetId}`}
            onPointerDown={(e) => startBrushPointerDrag(e, presetId, name, ownerGroupId)}
            onClick={(e) => handleBrushClick(e, presetId)}
            onContextMenu={(e) => openBrushMenu(e, presetId, name, custom)}
            title={rowTitle}
            aria-label={displayName}
            className={`relative group aspect-square p-[3px] rounded-ui-xs border flex items-center justify-center transition-colors cursor-pointer select-none ${
              isBeingDragged
                ? 'opacity-40 bg-ui-control-hover border-ui-subtle'
                : isSelected
                  ? 'bg-ui-control-active/85 border-ui-accent-border shadow-xs'
                  : 'bg-ui-input/25 border-transparent hover:bg-ui-control-hover/80 hover:border-ui-default'
            }${pickedClass}`}
          >
            {pickedMark}
            {/* Full-height vertical left accent bar for active selection */}
            {isSelected && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-0 top-0 bottom-0 w-[2.5px] rounded-l-ui-xs bg-ui-accent"
              />
            )}

            {/* Vertical left/right insertion bar for horizontal tile reordering */}
            {dropRowMatch === 'before' && (
              <div
                data-testid={`subtool-drop-indicator-before-${presetId}`}
                className="pointer-events-none absolute -left-[3px] top-1 bottom-1 w-[2px] rounded-full bg-ui-accent z-20"
              />
            )}
            {dropRowMatch === 'after' && (
              <div
                data-testid={`subtool-drop-indicator-after-${presetId}`}
                className="pointer-events-none absolute -right-[3px] top-1 bottom-1 w-[2px] rounded-full bg-ui-accent z-20"
              />
            )}

            {/* Recessed inner dab stage so soft radial brushes stand out cleanly */}
            <div
              className={`w-full h-full rounded-[2px] flex items-center justify-center overflow-hidden transition-colors ${
                isSelected ? 'bg-ui-input/90' : 'bg-transparent'
              }`}
            >
              <SubToolTipDab
                builtin={builtin}
                custom={custom}
                isLightScheme={isLightScheme}
                sizePx={listMetrics.tipIconPx}
              />
            </div>

            {custom?.importWarnings && custom.importWarnings.length > 0 && (
              <span
                title={custom.importWarnings.map(localizeCspImportWarning).join('\n')}
                className="pointer-events-none absolute top-0.5 left-1 text-ui-warning"
                aria-label={t('Import warning')}
              >
                <AlertTriangle className="w-2.5 h-2.5" />
              </span>
            )}

            {/* Pin star (visible when pinned or on hover) */}
            <button
              type="button"
              data-testid={`subtool-quick-pin-${presetId}`}
              onClick={(e) => handleTogglePinToQuickPanel(presetId, name, e)}
              title={
                isPinned
                  ? t('Remove {name} from Quick Brush Panel', { name: displayName })
                  : t('Add {name} to Quick Brush Panel', { name: displayName })
              }
              aria-label={
                isPinned
                  ? t('Remove {name} from Quick Brush Panel', { name: displayName })
                  : t('Add {name} to Quick Brush Panel', { name: displayName })
              }
              aria-pressed={isPinned}
              className={`absolute top-0.5 right-0.5 w-3.5 h-3.5 rounded-ui-xs flex items-center justify-center cursor-pointer transition-opacity ${
                isPinned
                  ? 'opacity-95 text-ui-warning bg-ui-panel/80'
                  : 'opacity-0 group-hover:opacity-100 focus:opacity-100 text-ui-muted hover:text-ui-warning bg-ui-panel/90'
              }`}
            >
              <Star className="w-2 h-2" fill={isPinned ? 'currentColor' : 'none'} />
            </button>

            {/* Hover-only options trigger for pen/touch accessibility */}
            <button
              type="button"
              data-testid={`subtool-menu-btn-${presetId}`}
              onClick={(e) => openBrushMenu(e, presetId, name, custom)}
              title={t('Sub Tool options for {name} (move group, shortcut, export)', {
                name: displayName,
              })}
              aria-label={t('Options for {name}', { name: displayName })}
              className="opacity-0 group-hover:opacity-100 focus:opacity-100 absolute bottom-0.5 right-0.5 w-3.5 h-3.5 rounded-ui-xs bg-ui-panel/90 text-ui-muted hover:text-ui-primary flex items-center justify-center cursor-pointer transition-opacity"
            >
              <MoreHorizontal className="w-2.5 h-2.5" />
            </button>

            {boundShortcut && (
              <span
                data-testid={`subtool-shortcut-badge-${presetId}`}
                className="pointer-events-none absolute bottom-0.5 left-1 text-[7.5px] leading-none font-ui-mono tabular-nums px-0.5 py-[1px] rounded-[2px] bg-ui-panel/90 text-ui-accent border border-ui-subtle"
                title={t('Shortcut: {shortcut}', {
                  shortcut: formatShortcutLabel(boundShortcut),
                })}
              >
                {formatShortcutLabel(boundShortcut)}
              </span>
            )}
          </div>
        );
      }

      // 1. GRID MODE: Clean 2-column visual brush cards with stroke preview + name below
      if (brushListStyle === 'grid') {
        return (
          <div
            key={presetId}
            data-testid={`subtool-row-${presetId}`}
            data-brush-view="grid"
            data-selected={isSelected ? 'true' : 'false'}
            data-subtool-drop-row={`${ownerGroupId}|${presetId}`}
            onPointerDown={(e) => startBrushPointerDrag(e, presetId, name, ownerGroupId)}
            onClick={(e) => handleBrushClick(e, presetId)}
            onContextMenu={(e) => openBrushMenu(e, presetId, name, custom)}
            title={rowTitle}
            className={`relative group flex flex-col gap-0.5 p-1 rounded-ui-sm border text-left transition-colors cursor-pointer select-none overflow-hidden ${
              isBeingDragged
                ? 'opacity-40 bg-ui-control-hover border-ui-subtle'
                : isSelected
                  ? 'bg-ui-accent-subtle text-ui-primary font-medium border-ui-accent-border'
                  : 'bg-ui-header/70 text-ui-secondary border-ui-subtle hover:text-ui-primary hover:bg-ui-control-hover hover:border-ui-default'
            }${pickedClass}`}
          >
            {pickedMark}
            {isSelected && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-full bg-ui-accent"
              />
            )}

            {dropRowMatch === 'before' && (
              <div
                data-testid={`subtool-drop-indicator-before-${presetId}`}
                className="pointer-events-none absolute left-1 right-1 -top-[1px] h-[2px] rounded-full bg-ui-accent z-20"
              />
            )}
            {dropRowMatch === 'after' && (
              <div
                data-testid={`subtool-drop-indicator-after-${presetId}`}
                className="pointer-events-none absolute left-1 right-1 -bottom-[1px] h-[2px] rounded-full bg-ui-accent z-20"
              />
            )}

            {/* Stroke Preview Stage */}
            <div className="relative w-full rounded-ui-xs bg-ui-input/75 border border-ui-subtle/80 flex items-center justify-center px-1 overflow-hidden">
              <BrushPreview
                preset={presetId}
                settings={previewSettings}
                strokeColor={previewInkColor}
                secondaryColor={previewSecondaryColor}
                height={listMetrics.gridPreviewH}
                lazy
                className="w-full"
              />

              {/* Miniature tip silhouette top-left */}
              <span className="pointer-events-none absolute top-1 left-1 w-4 h-4 rounded-ui-xs bg-ui-panel/75 border border-ui-subtle/60 flex items-center justify-center">
                {renderBrushTipIcon(builtin, custom, 'w-3 h-3')}
              </span>

              {/* Quick star & menu overlay top-right */}
              <div className="absolute top-0.5 right-0.5 flex items-center gap-0.5">
                <button
                  type="button"
                  data-testid={`subtool-quick-pin-${presetId}`}
                  onClick={(e) => handleTogglePinToQuickPanel(presetId, name, e)}
                  title={
                    isPinned
                      ? t('Remove {name} from Quick Brush Panel', { name: displayName })
                      : t('Add {name} to Quick Brush Panel', { name: displayName })
                  }
                  aria-label={
                    isPinned
                      ? t('Remove {name} from Quick Brush Panel', { name: displayName })
                      : t('Add {name} to Quick Brush Panel', { name: displayName })
                  }
                  aria-pressed={isPinned}
                  className={`w-4 h-4 rounded-ui-xs flex items-center justify-center cursor-pointer transition-opacity ${
                    isPinned
                      ? 'opacity-95 text-ui-warning bg-ui-panel/80'
                      : 'opacity-0 group-hover:opacity-100 focus:opacity-100 text-ui-muted hover:text-ui-warning bg-ui-panel/90'
                  }`}
                >
                  <Star className="w-2.5 h-2.5" fill={isPinned ? 'currentColor' : 'none'} />
                </button>
                <button
                  type="button"
                  data-testid={`subtool-menu-btn-${presetId}`}
                  onClick={(e) => openBrushMenu(e, presetId, name, custom)}
                  title={t('Sub Tool options for {name} (move group, shortcut, export)', {
                    name: displayName,
                  })}
                  aria-label={t('Options for {name}', { name: displayName })}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 w-4 h-4 rounded-ui-xs bg-ui-panel/90 text-ui-muted hover:text-ui-primary flex items-center justify-center cursor-pointer transition-opacity"
                >
                  <MoreHorizontal className="w-2.5 h-2.5" />
                </button>
              </div>
            </div>

            {/* Label & Shortcut Footer */}
            <div className="flex flex-col gap-0.5 min-w-0 px-0.5">
              <div className="flex items-center justify-between gap-1 min-w-0">
                <span className={`${listMetrics.nameClass} leading-tight line-clamp-2 break-words flex-1 min-w-0`}>
                  {displayName}
                </span>
                {custom?.importWarnings && custom.importWarnings.length > 0 && (
                  <span
                    title={custom.importWarnings.map(localizeCspImportWarning).join('\n')}
                    className="text-ui-warning shrink-0"
                    aria-label={t('Import warning')}
                  >
                    <AlertTriangle className="w-2.5 h-2.5" />
                  </span>
                )}
              </div>
              {boundShortcut && (
                <div className="flex items-center justify-end gap-1 min-w-0">
                  <span
                    data-testid={`subtool-shortcut-badge-${presetId}`}
                    className="text-[8px] font-ui-mono tabular-nums px-1 py-px rounded-ui-xs bg-ui-input text-ui-accent border border-ui-subtle shrink-0 ml-auto"
                    title={t('Shortcut: {shortcut}', {
                      shortcut: formatShortcutLabel(boundShortcut),
                    })}
                  >
                    {formatShortcutLabel(boundShortcut)}
                  </span>
                </div>
              )}
            </div>
          </div>
        );
      }

      // 2. COMPACT MODE: Ultra-dense single-line high-capacity brush browser
      if (brushListStyle === 'compact') {
        return (
          <div
            key={presetId}
            data-testid={`subtool-row-${presetId}`}
            data-brush-view="compact"
            data-selected={isSelected ? 'true' : 'false'}
            data-subtool-drop-row={`${ownerGroupId}|${presetId}`}
            onPointerDown={(e) => startBrushPointerDrag(e, presetId, name, ownerGroupId)}
            onClick={(e) => handleBrushClick(e, presetId)}
            onContextMenu={(e) => openBrushMenu(e, presetId, name, custom)}
            title={rowTitle}
            className={`relative group w-full flex items-center gap-1.5 ${listMetrics.compactRowClass} rounded-ui-xs border text-left transition-colors cursor-pointer select-none ${
              isBeingDragged
                ? 'opacity-40 bg-ui-control-hover border-transparent'
                : isSelected
                  ? 'bg-ui-accent-subtle text-ui-primary font-medium border-ui-accent-border/45'
                  : 'text-ui-secondary border-transparent hover:text-ui-primary hover:bg-ui-control-hover'
            }${pickedClass}`}
          >
            {pickedMark}
            {isSelected && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-0 top-1 bottom-1 w-[2px] rounded-full bg-ui-accent"
              />
            )}

            {dropRowMatch === 'before' && (
              <div
                data-testid={`subtool-drop-indicator-before-${presetId}`}
                className="pointer-events-none absolute left-1 right-1 -top-[1px] h-[2px] rounded-full bg-ui-accent z-20"
              />
            )}
            {dropRowMatch === 'after' && (
              <div
                data-testid={`subtool-drop-indicator-after-${presetId}`}
                className="pointer-events-none absolute left-1 right-1 -bottom-[1px] h-[2px] rounded-full bg-ui-accent z-20"
              />
            )}

            <span className="w-4 h-4 rounded-ui-xs bg-ui-input/45 flex items-center justify-center shrink-0">
              {renderBrushTipIcon(builtin, custom, 'w-3 h-3')}
            </span>

            <span className={`${listMetrics.nameClass} leading-tight line-clamp-2 break-words flex-1 min-w-0`}>
              {displayName}
            </span>

            {custom?.importWarnings && custom.importWarnings.length > 0 && (
              <span
                title={custom.importWarnings.map(localizeCspImportWarning).join('\n')}
                className="text-ui-warning shrink-0"
                aria-label={t('Import warning')}
              >
                <AlertTriangle className="w-2.5 h-2.5" />
              </span>
            )}

            {boundShortcut && (
              <span
                data-testid={`subtool-shortcut-badge-${presetId}`}
                className="text-[8.5px] font-ui-mono tabular-nums px-1 py-px rounded-ui-xs bg-ui-input text-ui-accent border border-ui-subtle shrink-0"
                title={t('Shortcut: {shortcut}', {
                  shortcut: formatShortcutLabel(boundShortcut),
                })}
              >
                {formatShortcutLabel(boundShortcut)}
              </span>
            )}

            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                data-testid={`subtool-quick-pin-${presetId}`}
                onClick={(e) => handleTogglePinToQuickPanel(presetId, name, e)}
                title={
                  isPinned
                    ? t('Remove {name} from Quick Brush Panel', { name: displayName })
                    : t('Add {name} to Quick Brush Panel', { name: displayName })
                }
                aria-label={
                  isPinned
                    ? t('Remove {name} from Quick Brush Panel', { name: displayName })
                    : t('Add {name} to Quick Brush Panel', { name: displayName })
                }
                aria-pressed={isPinned}
                className={`shrink-0 cursor-pointer transition-opacity ${
                  isPinned
                    ? 'opacity-95 text-ui-warning'
                    : isSelected
                      ? 'opacity-55 hover:opacity-100 text-ui-muted hover:text-ui-warning'
                      : 'opacity-0 group-hover:opacity-100 focus:opacity-100 text-ui-muted hover:text-ui-warning'
                }`}
              >
                <Star className="w-2.5 h-2.5" fill={isPinned ? 'currentColor' : 'none'} />
              </button>
              <button
                type="button"
                data-testid={`subtool-menu-btn-${presetId}`}
                onClick={(e) => openBrushMenu(e, presetId, name, custom)}
                title={t('Sub Tool options for {name} (move group, shortcut, export)', {
                  name: displayName,
                })}
                aria-label={t('Options for {name}', { name: displayName })}
                className="opacity-0 group-hover:opacity-100 focus:opacity-100 text-ui-muted hover:text-ui-primary shrink-0 cursor-pointer"
              >
                <MoreHorizontal className="w-2.5 h-2.5" />
              </button>
            </div>
          </div>
        );
      }

      // 3. STROKE MODE (Atelier default): Miniature tip icon left, clean truncated name,
      // subtle favorite star on hover/active, and crisp live stroke-curve preview on the right
      return (
        <div
          key={presetId}
          data-testid={`subtool-row-${presetId}`}
          data-brush-view="stroke"
          data-selected={isSelected ? 'true' : 'false'}
          data-subtool-drop-row={`${ownerGroupId}|${presetId}`}
          onPointerDown={(e) => startBrushPointerDrag(e, presetId, name, ownerGroupId)}
          onClick={(e) => handleBrushClick(e, presetId)}
          onContextMenu={(e) => openBrushMenu(e, presetId, name, custom)}
          title={rowTitle}
          className={`relative group w-full flex items-center gap-1.5 ${listMetrics.rowClass} rounded-ui-xs border text-left transition-colors cursor-pointer select-none ${
            isBeingDragged
              ? 'opacity-40 bg-ui-control-hover border-transparent'
              : isSelected
                ? 'bg-ui-accent-subtle text-ui-primary font-medium border-ui-accent-border/45'
                : 'text-ui-secondary border-transparent hover:text-ui-primary hover:bg-ui-control-hover'
          }${pickedClass}`}
        >
          {pickedMark}
          {isSelected && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-0 top-1 bottom-1 w-[2px] rounded-full bg-ui-accent"
            />
          )}

          {/* Crisp CSP-style insertion indicator bar */}
          {dropRowMatch === 'before' && (
            <div
              data-testid={`subtool-drop-indicator-before-${presetId}`}
              className="pointer-events-none absolute left-1 right-1 -top-[1px] h-[2px] rounded-full bg-ui-accent z-20"
            />
          )}
          {dropRowMatch === 'after' && (
            <div
              data-testid={`subtool-drop-indicator-after-${presetId}`}
              className="pointer-events-none absolute left-1 right-1 -bottom-[1px] h-[2px] rounded-full bg-ui-accent z-20"
            />
          )}

          {/* Miniature tip silhouette well */}
          <span
            className={`${listMetrics.tipWellClass} rounded-ui-xs bg-ui-input/55 flex items-center justify-center shrink-0 ${
              isSelected ? 'text-ui-primary' : 'text-ui-icon-muted group-hover:text-ui-primary'
            }`}
          >
            {renderBrushTipIcon(builtin, custom, 'w-3.5 h-3.5')}
          </span>

          {/* Clean name + optional shortcut & star */}
          <div
            className={
              listMetrics.stacked
                ? 'flex-1 min-w-0 flex flex-col justify-center gap-0.5'
                : 'flex-1 min-w-0 flex items-center gap-1.5'
            }
          >
          <div className="flex-1 min-w-0 flex flex-col justify-center gap-0.5">
            <div className="flex items-center gap-1 min-w-0">
              <span className={`${listMetrics.nameClass} leading-tight line-clamp-2 break-words min-w-0`}>
                {displayName}
              </span>

              {custom?.importWarnings && custom.importWarnings.length > 0 && (
                <span
                  title={custom.importWarnings.map(localizeCspImportWarning).join('\n')}
                  className="text-ui-warning shrink-0"
                  aria-label={t('Import warning')}
                >
                  <AlertTriangle className="w-2.5 h-2.5" />
                </span>
              )}

              <button
                type="button"
                data-testid={`subtool-quick-pin-${presetId}`}
                onClick={(e) => handleTogglePinToQuickPanel(presetId, name, e)}
                title={
                  isPinned
                    ? t('Remove {name} from Quick Brush Panel', { name: displayName })
                    : t('Add {name} to Quick Brush Panel', { name: displayName })
                }
                aria-label={
                  isPinned
                    ? t('Remove {name} from Quick Brush Panel', { name: displayName })
                    : t('Add {name} to Quick Brush Panel', { name: displayName })
                }
                aria-pressed={isPinned}
                className={`shrink-0 cursor-pointer transition-opacity ${
                  isPinned
                    ? 'opacity-95 text-ui-warning'
                    : isSelected
                      ? 'opacity-50 hover:opacity-100 text-ui-muted hover:text-ui-warning'
                      : 'opacity-0 group-hover:opacity-100 focus:opacity-100 text-ui-muted hover:text-ui-warning'
                }`}
              >
                <Star className="w-2.5 h-2.5" fill={isPinned ? 'currentColor' : 'none'} />
              </button>
            </div>

            {boundShortcut && (
              <div className="flex items-center gap-1 min-w-0">
                <span
                  data-testid={`subtool-shortcut-badge-${presetId}`}
                  className="text-[8px] font-ui-mono tabular-nums px-1 py-px rounded-ui-xs bg-ui-input text-ui-accent border border-ui-subtle shrink-0"
                  title={t('Shortcut: {shortcut}', {
                    shortcut: formatShortcutLabel(boundShortcut),
                  })}
                >
                  {formatShortcutLabel(boundShortcut)}
                </span>
              </div>
            )}
          </div>

          {/* Crisp Theme-Adaptive Stroke Curve Preview */}
          <div
            className={`flex items-center justify-end relative ${
              listMetrics.stacked ? 'w-full min-w-0' : 'shrink-0'
            }`}
          >
            <BrushPreview
              preset={presetId}
              settings={previewSettings}
              strokeColor={previewInkColor}
              secondaryColor={previewSecondaryColor}
              width={listMetrics.stacked ? undefined : listMetrics.strokeW}
              height={listMetrics.strokeH}
              lazy
              className={isSelected ? 'opacity-100' : 'opacity-80 group-hover:opacity-100 transition-opacity'}
            />

            {/* Hover action pill overlaid cleanly over right edge (zero layout shift) */}
            <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity absolute right-0 top-1/2 -translate-y-1/2 flex items-center gap-0.5 px-1 py-0.5 rounded-ui-xs bg-ui-elevated/95 border border-ui-subtle shadow-sm">
              <button
                type="button"
                data-testid={`subtool-menu-btn-${presetId}`}
                onClick={(e) => openBrushMenu(e, presetId, name, custom)}
                title={t('Sub Tool options for {name} (move group, shortcut, export)', {
                  name: displayName,
                })}
                aria-label={t('Options for {name}', { name: displayName })}
                className="p-0.5 rounded-ui-xs text-ui-muted hover:text-ui-primary cursor-pointer"
              >
                <MoreHorizontal className="w-2.5 h-2.5" />
              </button>
            </div>
          </div>
          </div>
        </div>
      );
    };

    const renderBrushCollection = (
      items: Array<{ id: BrushPresetId; builtin?: BuiltinBrushDefinition; custom?: CspBrush }>,
      ownerGroupId: string
    ) => (
      <div
        className={
          brushListStyle === 'tips'
            ? `grid gap-1 pb-0.5 ${listMetrics.tipGridClass}`
            : brushListStyle === 'grid'
              ? 'grid grid-cols-2 gap-1'
              : 'space-y-px'
        }
      >
        {items.map((m) =>
          renderBrushRow(m.id, {
            builtin: m.builtin,
            custom: m.custom,
            ownerGroupId,
          })
        )}
      </div>
    );

    const renderCustomGroupSection = (
      group: CustomSubToolGroup,
      groupIndex: number,
      isFocusedSingleView: boolean
    ) => {
      const sectionKey = `custom-group:${group.id}`;
      const isCollapsed = !isFocusedSingleView && Boolean(collapsedSections[sectionKey]);
      const groupShortcut = shortcuts[getSubToolGroupCommandId(group.id)] || '';
      const isRenaming = renamingGroupId === group.id;
      const isAddingBrushes = addBrushesGroupId === group.id;
      const isSectionHighlighted =
        activeBrushDrag?.target?.kind === 'group-section' &&
        activeBrushDrag.target.groupId === group.id;

      const resolvedMembers = group.brushIds
        .map((bid) => resolveMemberEntry(bid))
        .filter((x): x is NonNullable<typeof x> => x !== null);

      return (
        <div
          key={group.id}
          data-testid={`subtool-custom-group-section-${group.id}`}
          data-subtool-drop-section={group.id}
          className={`space-y-0.5 rounded-ui-xs transition-colors ${
            !isFocusedSingleView ? 'border-t border-ui-subtle first:border-t-0 pt-1 first:pt-0' : ''
          } ${
            isSectionHighlighted
              ? 'bg-ui-accent-subtle ring-1 ring-ui-accent p-0.5'
              : ''
          }`}
        >
          {/* Custom Group Header */}
          <div className="group/grp flex items-center justify-between gap-1 px-1 pointer-coarse:py-0.5">
            {isRenaming ? (
              <div className="flex items-center gap-1 flex-1 min-w-0">
                <input
                  type="text"
                  data-testid={`subtool-group-rename-input-${group.id}`}
                  autoFocus
                  value={renameDraft}
                  maxLength={32}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') handleCommitRenameGroup(group.id);
                    if (e.key === 'Escape') {
                      setRenamingGroupId(null);
                      setRenameDraft('');
                    }
                  }}
                  onBlur={() => handleCommitRenameGroup(group.id)}
                  className="flex-1 min-w-0 bg-ui-input px-1.5 py-0.5 rounded-ui-xs text-[10px] text-ui-primary border border-ui-focus"
                />
              </div>
            ) : (
              <button
                type="button"
                onClick={() =>
                  isFocusedSingleView ? undefined : toggleSection(sectionKey)
                }
                onDoubleClick={() => {
                  setRenamingGroupId(group.id);
                  setRenameDraft(group.name);
                }}
                onContextMenu={(e) => openGroupMenu(e, group, groupIndex)}
                className={`flex items-center gap-1 min-w-0 flex-1 text-left select-none cursor-pointer ${
                  brushListStyle === 'tips'
                    ? 'pointer-coarse:py-0.5 text-[11px] leading-[15px] text-ui-secondary hover:text-ui-primary'
                    : 'text-[9.5px] uppercase tracking-[0.06em] text-ui-secondary hover:text-ui-primary'
                }`}
                title={t('{name} (double-click to rename, right-click for options)', {
                  name: group.name,
                })}
              >
                {!isFocusedSingleView &&
                  (isCollapsed ? (
                    <ChevronRight
                      className={`${brushListStyle === 'tips' ? 'w-3 h-3' : 'w-2.5 h-2.5'} shrink-0 text-ui-icon-muted`}
                    />
                  ) : (
                    <ChevronDown
                      className={`${brushListStyle === 'tips' ? 'w-3 h-3' : 'w-2.5 h-2.5'} shrink-0 text-ui-icon-muted`}
                    />
                  ))}
                {group.color ? (
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: group.color }}
                  />
                ) : (
                  renderGroupIcon(group.icon, group.color)
                )}
                <span className="truncate font-medium">{group.name}</span>
                <span
                  className={`${
                    brushListStyle === 'tips' ? 'text-[10px] ml-auto pr-1' : 'text-[9px]'
                  } text-ui-muted font-ui-mono tabular-nums shrink-0`}
                >
                  {resolvedMembers.length}
                </span>
              </button>
            )}

            <div className="flex items-center gap-0.5 shrink-0">
              {groupShortcut && (
                <span
                  data-testid={`subtool-group-shortcut-badge-${group.id}`}
                  className="text-[8.5px] font-ui-mono px-1 py-px rounded-ui-xs bg-ui-input text-ui-accent border border-ui-subtle"
                  title={t('Group shortcut: {shortcut}', {
                    shortcut: formatShortcutLabel(groupShortcut),
                  })}
                >
                  {formatShortcutLabel(groupShortcut)}
                </span>
              )}
              <button
                type="button"
                data-testid={`subtool-group-add-brushes-btn-${group.id}`}
                onClick={() =>
                  setAddBrushesGroupId((cur) => (cur === group.id ? null : group.id))
                }
                title={t('Add or manage brushes in "{name}"', { name: group.name })}
                className={`p-0.5 rounded-ui-xs cursor-pointer transition-colors ${
                  isAddingBrushes
                    ? 'text-ui-accent bg-ui-control-active'
                    : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
                }`}
              >
                <Plus className="w-2.5 h-2.5" />
              </button>
              <button
                type="button"
                data-testid={`subtool-group-menu-btn-${group.id}`}
                onClick={(e) => openGroupMenu(e, group, groupIndex)}
                title={t('Options for "{name}"', { name: group.name })}
                className="p-0.5 rounded-ui-xs text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
              >
                <MoreHorizontal className="w-2.5 h-2.5" />
              </button>
            </div>
          </div>

          {/* Inline Add Brushes Picker for this custom group */}
          {isAddingBrushes && (
            <div
              data-testid={`subtool-group-brush-picker-${group.id}`}
              className="mx-0.5 p-1.5 rounded-ui-sm bg-ui-input border border-ui-subtle space-y-1"
            >
              <div className="flex items-center justify-between text-[9.5px] text-ui-secondary">
                <span>{t('Assign brushes to \u201c{name}\u201d', { name: group.name })}</span>
                <button
                  type="button"
                  onClick={() => setAddBrushesGroupId(null)}
                  className="text-ui-muted hover:text-ui-primary cursor-pointer"
                  aria-label={t('Close brush picker')}
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
              <div className="max-h-32 overflow-y-auto space-y-0.5 pr-0.5">
                {customBrushes.map((cb) => {
                  const inThisGroup = group.brushIds.includes(cb.id);
                  return (
                    <button
                      key={cb.id}
                      type="button"
                      data-testid={`subtool-group-pick-${group.id}-${cb.id}`}
                      onClick={() => {
                        if (inThisGroup) {
                          subToolGroupStoreActions.removeBrushFromAllGroups(cb.id);
                        } else {
                          subToolGroupStoreActions.moveBrushToGroup(cb.id, group.id);
                        }
                      }}
                      className={`w-full flex items-center justify-between gap-1 px-1.5 py-0.5 rounded-ui-xs text-[10px] cursor-pointer ${
                        inThisGroup
                          ? 'bg-ui-control-active text-ui-primary'
                          : 'text-ui-muted hover:bg-ui-control-hover hover:text-ui-primary'
                      }`}
                    >
                      <span className="truncate">{cb.name}</span>
                      {inThisGroup ? (
                        <Check className="w-2.5 h-2.5 text-ui-accent shrink-0" />
                      ) : (
                        <Plus className="w-2.5 h-2.5 opacity-60 shrink-0" />
                      )}
                    </button>
                  );
                })}
                {(isDecorationMode ? DECORATION_BRUSHES : BUILTIN_BRUSHES)
                  .filter((bb) => !deletedBuiltinSet.has(bb.id))
                  .map((bb) => {
                  const inThisGroup = group.brushIds.includes(bb.id);
                  return (
                    <button
                      key={bb.id}
                      type="button"
                      data-testid={`subtool-group-pick-${group.id}-${bb.id}`}
                      onClick={() => {
                        if (inThisGroup) {
                          subToolGroupStoreActions.removeBrushFromAllGroups(bb.id);
                        } else {
                          subToolGroupStoreActions.moveBrushToGroup(bb.id, group.id);
                        }
                      }}
                      className={`w-full flex items-center justify-between gap-1 px-1.5 py-0.5 rounded-ui-xs text-[10px] cursor-pointer ${
                        inThisGroup
                          ? 'bg-ui-control-active text-ui-primary'
                          : 'text-ui-muted hover:bg-ui-control-hover hover:text-ui-primary'
                      }`}
                    >
                      <span className="truncate">{td(bb.name)}</span>
                      {inThisGroup ? (
                        <Check className="w-2.5 h-2.5 text-ui-accent shrink-0" />
                      ) : (
                        <Plus className="w-2.5 h-2.5 opacity-60 shrink-0" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {!isCollapsed &&
            (resolvedMembers.length === 0 ? (
              <div className="mx-0.5 px-2 py-2 rounded-ui-sm border border-dashed border-ui-default bg-ui-input text-center space-y-1">
                <div className="text-[10px] text-ui-muted">
                  {t('Ctrl+drag any brush here or add sub tools')}
                </div>
                <button
                  type="button"
                  onClick={() => setAddBrushesGroupId(group.id)}
                  className="px-2 py-0.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-primary cursor-pointer"
                >
                  {t('+ Add Sub Tools')}
                </button>
              </div>
            ) : (
              renderBrushCollection(resolvedMembers, group.id)
            ))}
        </div>
      );
    };

    const getDragGhostHint = (drag: ActiveBrushPointerDrag): string | null => {
      const target = drag.target;
      if (!target) return null;
      if (target.kind === 'create-group') return t('+ Create New Group');
      if (target.kind === 'quick-brush-panel') return t('+ Pin to Quick Brushes');
      if (target.kind === 'group-tab' || target.kind === 'group-section') {
        if (target.groupId === drag.sourceGroupId) return null;
        return t('Move to {group}', {
          group: td(getGroupDisplayLabel(target.groupId, customGroups)),
        });
      }
      if (target.kind === 'brush-row') {
        const grpLabel = td(getGroupDisplayLabel(target.groupId, customGroups));
        return target.groupId === drag.sourceGroupId
          ? target.position === 'before'
            ? t('Reorder (before)')
            : t('Reorder (after)')
          : t('Move to {group}', { group: grpLabel });
      }
      return null;
    };

    const deletesPicked =
      pickedBrushes.length > 1 &&
      Boolean(brushContextMenu && pickedIds?.has(brushContextMenu.presetId));
    const importedMemberIds = builtinGroupMemberIds.custom;
    const isCreateGroupDropActive = activeBrushDrag?.target?.kind === 'create-group';
    const tabBarClass = `pb-0.5 shrink-0 bg-ui-header border-b transition-colors ${
      isCreateGroupDropActive ? 'border-ui-accent bg-ui-accent-subtle' : 'border-ui-subtle'
    }`;
    // Both ends fade out, so tabs that continue beyond them can be noticed
    const tabStripProps = {
      ref: tabStripRef,
      'data-testid': 'subtool-tab-strip',
      onWheel: (e: React.WheelEvent<HTMLDivElement>) => {
        // The browser itself scrolls by sideways movement
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
      },
      onContextMenuCapture: (e: React.MouseEvent<HTMLDivElement>) => {
        // Holding also asks for the menu: not when the drag has begun
        if (!activeGroupDrag) return;
        e.preventDefault();
        e.stopPropagation();
      },
      onClickCapture: (e: React.MouseEvent<HTMLDivElement>) => {
        // A click by keyboard has detail 0
        const tab = (e.target as Element).closest('[data-active-tab="false"]');
        stayingTabRef.current = e.detail && !suppressNextClickRef.current ? tab : null;
      },
      className:
        'pl-2 pr-4 scroll-px-4 flex items-center gap-0.5 overflow-x-auto overflow-y-hidden no-scrollbar [mask-image:linear-gradient(to_right,transparent,black_8px,black_calc(100%-16px),transparent)]',
    };

    return (
      <div
        ref={rootRef}
        data-testid="subtool-list-root"
        data-brush-list-style={brushListStyle}
        data-density={density}
        data-row-size={rowSize}
        className="flex flex-col flex-1 min-h-0 overflow-hidden bg-ui-panel text-ui-primary"
      >
        {/* Top Action Bar */}
        <div className="px-1.5 pt-0.5 flex items-center justify-between gap-0.5 shrink-0 bg-ui-header">
          <div className="flex items-center gap-0.5">
            {!activeBrushDrag && (
              <IconButton
                size="xs"
                onClick={handleCreateNewBrush}
                title={t('Create New Brush in Brush Studio')}
                icon={<Plus className="w-3 h-3" />}
                label={t('New')}
              />
            )}
            {/* Makes room for its label while a brush is dragged: it is a drop target too */}
            <IconButton
              size="xs"
              data-testid="subtool-create-group-btn"
              data-subtool-drop="create-group"
              active={isCreatingGroup || isCreateGroupDropActive}
              onClick={() => {
                setIsCreatingGroup((v) => !v);
                setNewGroupName('');
              }}
              title={t('Create Custom Sub Tool Group (click or Ctrl+drag any brush here)')}
              aria-label={t('Create Custom Sub Tool Group')}
              icon={<FolderPlus className="w-3 h-3" />}
              label={activeBrushDrag ? t('New Group') : undefined}
              className={activeBrushDrag ? 'border-dashed border-ui-accent-border' : undefined}
            />
            {!activeBrushDrag && (
              <>
                <IconButton
                  size="xs"
                  onClick={() => void handleDuplicateActiveBrush()}
                  title={t('Duplicate Active Brush')}
                  icon={<Copy className="w-2.5 h-2.5" />}
                />
                <IconButton
                  size="xs"
                  onClick={() => uiStoreActions.setBrushStudioModalOpen(true)}
                  title={t('Edit Active Brush in Brush Studio')}
                  icon={<Sliders className="w-2.5 h-2.5" />}
                />
              </>
            )}
          </div>
          <div className="flex items-center gap-0.5">
            {deletedBuiltinIds.length > 0 && (
              <IconButton
                size="xs"
                data-testid="subtool-restore-defaults-btn"
                onClick={() => void handleRestoreDefaultBrushes()}
                title={t('Restore Default Brushes ({count} deleted)', {
                  count: deletedBuiltinIds.length,
                })}
                icon={<RotateCcw className="w-2.5 h-2.5" />}
              />
            )}
            <IconButton
              size="xs"
              variant="warning"
              data-testid="subtool-toggle-quick-brush-panel"
              active={quickBrushVisible}
              onClick={() => workspaceStoreActions.toggleQuickBrushPanelVisible()}
              title={
                quickBrushVisible
                  ? t('Hide Quick-Access Brush Panel (Shift+B)')
                  : t('Show Quick-Access Brush Panel (Shift+B)')
              }
              aria-pressed={quickBrushVisible}
              icon={<Star className="w-2.5 h-2.5" fill={quickBrushVisible ? 'currentColor' : 'none'} />}
            />
            <IconButton
              size="xs"
              onClick={() => {
                pendingImportTargetGroupRef.current = null;
                sutInputRef.current?.click();
              }}
              title={t('Import Brush (.inkb, .sut, .sutg)')}
              icon={<FolderDown className="w-2.5 h-2.5" />}
            />
            <IconButton
              size="xs"
              onClick={() =>
                handleExportBrush(
                  activePreset ||
                    (isDecorationMode
                      ? DEFAULT_DECORATION_PRESET_ID || DEFAULT_BRUSH_PRESET_ID
                      : DEFAULT_BRUSH_PRESET_ID)
                )
              }
              title={t('Export Active Brush (.inkb)')}
              icon={<Download className="w-2.5 h-2.5" />}
            />
          </div>
        </div>

        {/* CSP-Style Sub Tool Group Tabs on one scrolling row (scoped to Decoration when Decoration tool is active) */}
        {isDecorationMode ? (
          <div
            data-testid="subtool-decoration-tab-bar"
            data-subtool-tab-bar
            className={tabBarClass}
          >
          <div {...tabStripProps}>
            <button
              type="button"
              data-testid="subtool-deco-tab-all"
              data-active-tab={effectiveActiveDecorationTab === 'all'}
              onClick={() => subToolGroupStoreActions.setActiveDecorationTab('all')}
              className={`relative h-5 px-1.5 rounded-ui-xs text-[10px] shrink-0 transition-colors cursor-pointer border ${
                effectiveActiveDecorationTab === 'all'
                  ? 'bg-ui-accent-subtle text-ui-primary font-medium border-ui-accent-border/45'
                  : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover border-transparent'
              }`}
              title={t('Show all Decoration sub tools')}
            >
              {t('All')}
              {effectiveActiveDecorationTab === 'all' && (
                <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-ui-accent rounded-full" />
              )}
            </button>

            {/* User Custom Decoration SubTool Group Tabs */}
            {decorationCustomGroups.map((group, idx) => {
              const isTabActive = effectiveActiveDecorationTab === group.id;
              const grpShortcut = shortcuts[getSubToolGroupCommandId(group.id)];
              const isBrushDropOver =
                activeBrushDrag?.target?.kind === 'group-tab' &&
                activeBrushDrag.target.groupId === group.id;
              const isGroupReorderOver = activeGroupDrag?.targetGroupId === group.id;

              return (
                <button
                  key={group.id}
                  type="button"
                  data-testid={`subtool-group-tab-${group.id}`}
                  data-active-tab={isTabActive}
                  data-subtool-drop-tab={group.id}
                  data-subtool-custom-tab={group.id}
                  onPointerDown={(e) => startCustomGroupTabDrag(e, group)}
                  onClick={() => {
                    if (suppressNextClickRef.current) return;
                    subToolGroupStoreActions.setActiveDecorationTab(group.id);
                  }}
                  onDoubleClick={() => {
                    subToolGroupStoreActions.setActiveDecorationTab(group.id);
                    setRenamingGroupId(group.id);
                    setRenameDraft(group.name);
                  }}
                  onContextMenu={(e) => openGroupMenu(e, group, idx)}
                  title={t('{name}{shortcut} — Ctrl+drag brushes here or right-click for options', {
                    name: group.name,
                    shortcut: grpShortcut ? ` (${formatShortcutLabel(grpShortcut)})` : '',
                  })}
                  className={`relative h-5 px-1.5 rounded-ui-xs flex items-center gap-1 text-[10px] shrink-0 max-w-[100px] touch-pan-x transition-colors cursor-pointer border ${
                    isBrushDropOver || isGroupReorderOver
                      ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent ring-1 ring-ui-accent'
                      : isTabActive
                        ? 'bg-ui-accent-subtle text-ui-primary font-medium border-ui-accent-border/45'
                        : 'text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover border-transparent'
                  }`}
                >
                  {group.color ? (
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{ backgroundColor: group.color }}
                    />
                  ) : (
                    renderGroupIcon(group.icon, group.color)
                  )}
                  <span className="truncate">{group.name}</span>
                  {isTabActive && !isBrushDropOver && !isGroupReorderOver && (
                    <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-ui-accent rounded-full" />
                  )}
                </button>
              );
            })}

            {DECORATION_BRUSH_SECTIONS.map((sec) => {
              const isTabActive = effectiveActiveDecorationTab === sec.id;
              const isBrushDropOver =
                activeBrushDrag?.target?.kind === 'group-tab' &&
                activeBrushDrag.target.groupId === sec.id;
              const secLabel = td(sec.label);
              return (
                <button
                  key={sec.id}
                  type="button"
                  data-testid={`subtool-group-tab-${sec.id}`}
                  data-active-tab={isTabActive}
                  data-subtool-drop-tab={sec.id}
                  onClick={() =>
                    subToolGroupStoreActions.setActiveDecorationTab(sec.id as DecorationCategory)
                  }
                  title={t(
                    '{label} decoration brushes — Ctrl+drag any brush here to move it into {label}',
                    { label: secLabel }
                  )}
                  className={`relative h-5 px-1.5 rounded-ui-xs text-[10px] shrink-0 transition-colors cursor-pointer border ${
                    isBrushDropOver
                      ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent ring-1 ring-ui-accent'
                      : isTabActive
                        ? 'bg-ui-accent-subtle text-ui-primary font-medium border-ui-accent-border/45'
                        : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover border-transparent'
                  }`}
                >
                  {secLabel}
                  {isTabActive && !isBrushDropOver && (
                    <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-ui-accent rounded-full" />
                  )}
                </button>
              );
            })}
          </div>
          </div>
        ) : (
        <div
          data-testid="subtool-group-tab-bar"
          data-subtool-tab-bar
          className={tabBarClass}
        >
        <div {...tabStripProps}>
          <button
            type="button"
            data-testid="subtool-group-tab-all"
            data-active-tab={effectiveActiveTab === 'all'}
            onClick={() => subToolGroupStoreActions.setActiveTab('all')}
            className={`relative h-5 px-1.5 rounded-ui-xs text-[10px] shrink-0 transition-colors cursor-pointer border ${
              effectiveActiveTab === 'all'
                ? 'bg-ui-accent-subtle text-ui-primary font-medium border-ui-accent-border/45'
                : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover border-transparent'
            }`}
            title={t('Show all Sub Tool groups')}
          >
            {t('All')}
            {effectiveActiveTab === 'all' && (
              <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-ui-accent rounded-full" />
            )}
          </button>

          {/* User Custom SubTool Group Tabs */}
          {brushCustomGroups.map((group, idx) => {
            const isTabActive = effectiveActiveTab === group.id;
            const grpShortcut = shortcuts[getSubToolGroupCommandId(group.id)];
            const isBrushDropOver =
              activeBrushDrag?.target?.kind === 'group-tab' &&
              activeBrushDrag.target.groupId === group.id;
            const isGroupReorderOver = activeGroupDrag?.targetGroupId === group.id;

            return (
              <button
                key={group.id}
                type="button"
                data-testid={`subtool-group-tab-${group.id}`}
                data-active-tab={isTabActive}
                data-subtool-drop-tab={group.id}
                data-subtool-custom-tab={group.id}
                onPointerDown={(e) => startCustomGroupTabDrag(e, group)}
                onClick={() => {
                  if (suppressNextClickRef.current) return;
                  subToolGroupStoreActions.setActiveTab(group.id);
                }}
                onDoubleClick={() => {
                  subToolGroupStoreActions.setActiveTab(group.id);
                  setRenamingGroupId(group.id);
                  setRenameDraft(group.name);
                }}
                onContextMenu={(e) => openGroupMenu(e, group, idx)}
                title={t('{name}{shortcut} — Ctrl+drag brushes here or right-click for options', {
                  name: group.name,
                  shortcut: grpShortcut ? ` (${formatShortcutLabel(grpShortcut)})` : '',
                })}
                className={`relative h-5 px-1.5 rounded-ui-xs flex items-center gap-1 text-[10px] shrink-0 max-w-[100px] touch-pan-x transition-colors cursor-pointer border ${
                  isBrushDropOver || isGroupReorderOver
                    ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent ring-1 ring-ui-accent'
                    : isTabActive
                      ? 'bg-ui-accent-subtle text-ui-primary font-medium border-ui-accent-border/45'
                      : 'text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover border-transparent'
                }`}
              >
                {group.color ? (
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: group.color }}
                  />
                ) : (
                  renderGroupIcon(group.icon, group.color)
                )}
                <span className="truncate">{group.name}</span>
                {isTabActive && !isBrushDropOver && !isGroupReorderOver && (
                  <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-ui-accent rounded-full" />
                )}
              </button>
            );
          })}

          {/* Built-in Category Tabs (now full drop targets so you can move ANY brush into ANY group!) */}
          {BUILTIN_BRUSH_SECTIONS.map((sec) => {
            const isTabActive = effectiveActiveTab === sec.id;
            const isBrushDropOver =
              activeBrushDrag?.target?.kind === 'group-tab' &&
              activeBrushDrag.target.groupId === sec.id;
            const secLabel = td(sec.label);
            return (
              <button
                key={sec.id}
                type="button"
                data-testid={`subtool-group-tab-${sec.id}`}
                data-active-tab={isTabActive}
                data-subtool-drop-tab={sec.id}
                onClick={() => subToolGroupStoreActions.setActiveTab(sec.id)}
                title={t('{label} sub tools — Ctrl+drag any brush here to move it into {label}', {
                  label: secLabel,
                })}
                className={`relative h-5 px-1.5 rounded-ui-xs text-[10px] shrink-0 transition-colors cursor-pointer border ${
                  isBrushDropOver
                    ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent ring-1 ring-ui-accent'
                    : isTabActive
                      ? 'bg-ui-accent-subtle text-ui-primary font-medium border-ui-accent-border/45'
                      : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover border-transparent'
                }`}
              >
                {td(shortBuiltinTabLabel(sec.id, sec.label))}
                {isTabActive && !isBrushDropOver && (
                  <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-ui-accent rounded-full" />
                )}
              </button>
            );
          })}

          {importedMemberIds.length > 0 && (
            <button
              type="button"
              data-testid="subtool-group-tab-custom"
              data-active-tab={effectiveActiveTab === 'custom'}
              data-subtool-drop-tab="custom"
              onClick={() => subToolGroupStoreActions.setActiveTab('custom')}
              onContextMenu={openImportedMenu}
              title={t('Imported & custom brushes — Ctrl+drag any brush here to move it into Imported')}
              className={`relative h-5 px-1.5 rounded-ui-xs text-[10px] shrink-0 transition-colors cursor-pointer border ${
                activeBrushDrag?.target?.kind === 'group-tab' &&
                activeBrushDrag.target.groupId === 'custom'
                  ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent ring-1 ring-ui-accent'
                  : effectiveActiveTab === 'custom'
                    ? 'bg-ui-accent-subtle text-ui-primary font-medium border-ui-accent-border/45'
                    : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover border-transparent'
              }`}
            >
              {t('Imported')}
              {effectiveActiveTab === 'custom' &&
                !(activeBrushDrag?.target?.kind === 'group-tab' && activeBrushDrag.target.groupId === 'custom') && (
                  <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-ui-accent rounded-full" />
                )}
            </button>
          )}
        </div>
        </div>
        )}

        {/* Inline New Custom Group Creator */}
        {isCreatingGroup && (
          <div
            data-testid="subtool-create-group-form"
            className="px-2 py-1.5 bg-ui-header border-b border-ui-subtle space-y-1.5 shrink-0"
          >
            <div className="flex items-center gap-1">
              <input
                type="text"
                data-testid="subtool-create-group-input"
                autoFocus
                value={newGroupName}
                maxLength={32}
                placeholder={t('Custom Group {n}', { n: scopedCustomGroups.length + 1 })}
                onChange={(e) => setNewGroupName(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleCommitCreateGroup();
                  } else if (e.key === 'Escape') {
                    setIsCreatingGroup(false);
                  }
                }}
                className="flex-1 min-w-0 h-6 px-2 rounded-ui-sm bg-ui-input text-[11px] text-ui-primary placeholder:text-ui-muted border border-ui-default"
              />
              <button
                type="button"
                data-testid="subtool-create-group-confirm"
                onClick={handleCommitCreateGroup}
                className="h-6 px-2 rounded-ui-sm bg-ui-accent text-ui-accent-contrast text-[10px] font-medium cursor-pointer shrink-0"
              >
                {t('Create')}
              </button>
              <button
                type="button"
                onClick={() => setIsCreatingGroup(false)}
                aria-label={t('Cancel creating group')}
                className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer shrink-0"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-[9.5px] text-ui-muted">{t('Tag:')}</span>
              {SUBTOOL_GROUP_COLOR_SWATCHES.map((sw) => {
                const selected = newGroupColor === sw.hex;
                const swLabel = td(sw.label);
                return (
                  <button
                    key={sw.id}
                    type="button"
                    onClick={() => setNewGroupColor(sw.hex)}
                    title={swLabel}
                    aria-label={t('Color {label}', { label: swLabel })}
                    className={`w-3.5 h-3.5 rounded-full flex items-center justify-center cursor-pointer transition-transform ${
                      selected ? 'ring-1 ring-ui-primary scale-110' : 'opacity-70 hover:opacity-100'
                    }`}
                    style={{
                      backgroundColor: sw.hex || 'var(--ui-bg-control-active)',
                    }}
                  />
                );
              })}
            </div>
          </div>
        )}

        <input
          type="file"
          ref={sutInputRef}
          data-testid="subtool-import-file-input"
          accept=".inkb,.sut,.sutg"
          multiple
          className="hidden"
          onChange={(e) => {
            const targetGroup = pendingImportTargetGroupRef.current;
            pendingImportTargetGroupRef.current = null;
            const files = Array.from(e.target.files ?? []);
            if (files.length > 0) {
              void (async () => {
                for (const file of files) {
                  await handleImportBrush(file, targetGroup);
                }
              })();
            }
            e.target.value = '';
          }}
        />

        {/* Compact High-Density Sectioned Sub-Tool List */}
        <div
          ref={scrollListRef}
          data-testid="subtool-scroll-list"
          onPointerDown={startListScrollDrag}
          onClickCapture={(e) => {
            // The click that ends a drag must not fold a section
            if (suppressNextClickRef.current) e.stopPropagation();
          }}
          onContextMenuCapture={(e) => {
            // Holding also asks for the menu: not when the drag has begun
            if (!activeBrushDrag) return;
            e.preventDefault();
            e.stopPropagation();
          }}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              setIsDraggingFileOver(true);
            }
          }}
          onDragLeave={() => setIsDraggingFileOver(false)}
          onDrop={(e) => {
            if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
              e.preventDefault();
              setIsDraggingFileOver(false);
              const files = Array.from(e.dataTransfer.files).filter((f) =>
                isSupportedBrushFileName(f.name)
              );
              for (const f of files) handleImportBrush(f);
            } else {
              setIsDraggingFileOver(false);
            }
          }}
          className="flex-1 overflow-y-auto px-1.5 pb-1 space-y-1 relative min-h-[84px]"
        >
          {isDraggingFileOver && (
            <div className="absolute inset-1 bg-ui-elevated/95 border border-ui-accent-border rounded-ui-sm flex flex-col items-center justify-center p-2 text-center z-30 pointer-events-none">
              <FolderDown className="w-4 h-4 text-ui-accent mb-1" />
              <span className="text-[10px] text-ui-primary">{t('Drop .inkb / .sut / .sutg')}</span>
            </div>
          )}

          {isImportingSut && (
            <div className="px-2 py-1 rounded-ui-sm bg-ui-control border border-ui-subtle text-[10px] text-ui-primary flex items-center gap-1.5">
              <Loader2 className="w-3 h-3 animate-spin" />
              <span className="truncate">{t('Importing...')}</span>
            </div>
          )}

          {/* Focused Single Custom Group View (works in both Brush and Decoration modes) */}
          {activeCustomGroup &&
            renderCustomGroupSection(
              activeCustomGroup,
              scopedCustomGroups.findIndex((g) => g.id === activeCustomGroup.id),
              true
            )}

          {/* 'All' View: User Custom Groups at top (scoped to active tool mode) */}
          {((isDecorationMode && effectiveActiveDecorationTab === 'all') ||
            (!isDecorationMode && effectiveActiveTab === 'all')) &&
            scopedCustomGroups.map((group, idx) => renderCustomGroupSection(group, idx, false))}

          {/* Decoration Tool Group Sections (Background, Clothing, Effect — CSP-style) */}
          {isDecorationMode &&
            effectiveActiveDecorationTab === 'all' &&
            decorationCustomGroups.length === 0 &&
            !activeBrushDrag &&
            DECORATION_BRUSH_SECTIONS.every((sec) => builtinGroupMemberIds[sec.id].length === 0) && (
              <div
                data-testid="subtool-decoration-empty-state"
                className="px-2 py-4 text-[10px] text-ui-muted text-center border border-dashed border-ui-default rounded-ui-sm"
              >
                {t('No decoration brushes. Import (.inkb / .sut / .sutg) or click New to add one.')}
              </div>
            )}

          {isDecorationMode &&
            (effectiveActiveDecorationTab === 'all' ||
              isDecorationCategory(effectiveActiveDecorationTab)) &&
            DECORATION_BRUSH_SECTIONS.filter(
              (sec) =>
                effectiveActiveDecorationTab === 'all' || sec.id === effectiveActiveDecorationTab
            ).map((section) => {
              const memberIds = builtinGroupMemberIds[section.id];
              const resolvedItems = memberIds
                .map((id) => resolveMemberEntry(id))
                .filter((x): x is NonNullable<typeof x> => x !== null);
              if (
                resolvedItems.length === 0 &&
                effectiveActiveDecorationTab === 'all' &&
                !activeBrushDrag
              ) {
                return null;
              }
              const isCollapsed =
                effectiveActiveDecorationTab === 'all' && Boolean(collapsedSections[section.id]);
              const isSectionHighlighted =
                activeBrushDrag?.target?.kind === 'group-section' &&
                activeBrushDrag.target.groupId === section.id;

              return (
                <div
                  key={section.id}
                  data-testid={`subtool-builtin-section-${section.id}`}
                  data-subtool-drop-section={section.id}
                  className={`space-y-0.5 rounded-ui-xs transition-colors ${
                    effectiveActiveDecorationTab === 'all'
                      ? 'border-t border-ui-subtle first:border-t-0 pt-1 first:pt-0'
                      : ''
                  } ${
                    isSectionHighlighted
                      ? 'bg-ui-accent-subtle ring-1 ring-ui-accent p-0.5'
                      : ''
                  }`}
                >
                  {effectiveActiveDecorationTab === 'all' && (
                    <button
                      type="button"
                      onClick={() => toggleSection(section.id)}
                      className={`w-full flex items-center justify-between gap-1 px-1 select-none cursor-pointer ${
                        brushListStyle === 'tips'
                          ? 'pointer-coarse:py-1 text-[11px] leading-[15px] text-ui-secondary hover:text-ui-primary rounded-ui-xs hover:bg-ui-control-hover/40'
                          : 'py-0.5 pointer-coarse:py-1 text-[9px] leading-[11px] uppercase tracking-[0.06em] text-ui-muted hover:text-ui-primary'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        {isCollapsed ? (
                          <ChevronRight
                            className={`${brushListStyle === 'tips' ? 'w-3 h-3' : 'w-2.5 h-2.5'} shrink-0 text-ui-icon-muted`}
                          />
                        ) : (
                          <ChevronDown
                            className={`${brushListStyle === 'tips' ? 'w-3 h-3' : 'w-2.5 h-2.5'} shrink-0 text-ui-icon-muted`}
                          />
                        )}
                        <span className="truncate font-medium">{td(section.label)}</span>
                      </span>
                      <span
                        className={`${
                          brushListStyle === 'tips' ? 'text-[10px]' : 'text-[9px]'
                        } text-ui-muted font-ui-mono tabular-nums shrink-0`}
                      >
                        {resolvedItems.length}
                      </span>
                    </button>
                  )}

                  {!isCollapsed &&
                    (resolvedItems.length === 0 ? (
                      <div className="px-2 py-2 text-[10px] text-ui-muted text-center border border-dashed border-ui-default rounded-ui-sm">
                        {t('Ctrl+drag any brush here to add to {label}', { label: td(section.label) })}
                      </div>
                    ) : (
                      renderBrushCollection(resolvedItems, section.id)
                    ))}
                </div>
              );
            })}

          {/* Empty state when all brushes in Brush mode have been deleted */}
          {!isDecorationMode &&
            effectiveActiveTab === 'all' &&
            brushCustomGroups.length === 0 &&
            !activeBrushDrag &&
            importedMemberIds.length === 0 &&
            BUILTIN_BRUSH_SECTIONS.every((sec) => builtinGroupMemberIds[sec.id].length === 0) && (
              <div
                data-testid="subtool-brush-empty-state"
                className="px-2 py-4 text-[10px] text-ui-muted text-center border border-dashed border-ui-default rounded-ui-sm space-y-2"
              >
                <div>{t('No brushes available. Import (.inkb / .sut / .sutg), click New, or restore default brushes.')}</div>
                {deletedBuiltinIds.length > 0 && (
                  <button
                    type="button"
                    data-testid="subtool-empty-restore-defaults-btn"
                    onClick={() => void handleRestoreDefaultBrushes()}
                    className="px-2 py-1 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-primary cursor-pointer"
                  >
                    {t('Restore Default Brushes')}
                  </button>
                )}
              </div>
            )}

          {/* Built-in Sections (full drop targets for cross-group drag & reorder!) */}
          {!isDecorationMode &&
            (effectiveActiveTab === 'all' || isBuiltinGroupTab(effectiveActiveTab)) &&
            BUILTIN_BRUSH_SECTIONS.filter(
              (sec) => effectiveActiveTab === 'all' || sec.id === effectiveActiveTab
            ).map((section) => {
              const memberIds = builtinGroupMemberIds[section.id];
              const resolvedItems = memberIds
                .map((id) => resolveMemberEntry(id))
                .filter((x): x is NonNullable<typeof x> => x !== null);
              if (resolvedItems.length === 0 && effectiveActiveTab === 'all' && !activeBrushDrag) {
                return null;
              }
              const isCollapsed =
                effectiveActiveTab === 'all' && Boolean(collapsedSections[section.id]);
              const isSectionHighlighted =
                activeBrushDrag?.target?.kind === 'group-section' &&
                activeBrushDrag.target.groupId === section.id;

              return (
                <div
                  key={section.id}
                  data-testid={`subtool-builtin-section-${section.id}`}
                  data-subtool-drop-section={section.id}
                  className={`space-y-0.5 rounded-ui-xs transition-colors ${
                    effectiveActiveTab === 'all'
                      ? 'border-t border-ui-subtle first:border-t-0 pt-1 first:pt-0'
                      : ''
                  } ${
                    isSectionHighlighted
                      ? 'bg-ui-accent-subtle ring-1 ring-ui-accent p-0.5'
                      : ''
                  }`}
                >
                  {effectiveActiveTab === 'all' && (
                    <button
                      type="button"
                      onClick={() => toggleSection(section.id)}
                      className={`w-full flex items-center justify-between gap-1 px-1 select-none cursor-pointer ${
                        brushListStyle === 'tips'
                          ? 'pointer-coarse:py-1 text-[11px] leading-[15px] text-ui-secondary hover:text-ui-primary rounded-ui-xs hover:bg-ui-control-hover/40'
                          : 'py-0.5 pointer-coarse:py-1 text-[9px] leading-[11px] uppercase tracking-[0.06em] text-ui-muted hover:text-ui-primary'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        {isCollapsed ? (
                          <ChevronRight
                            className={`${brushListStyle === 'tips' ? 'w-3 h-3' : 'w-2.5 h-2.5'} shrink-0 text-ui-icon-muted`}
                          />
                        ) : (
                          <ChevronDown
                            className={`${brushListStyle === 'tips' ? 'w-3 h-3' : 'w-2.5 h-2.5'} shrink-0 text-ui-icon-muted`}
                          />
                        )}
                        <span className="truncate font-medium">{td(section.label)}</span>
                      </span>
                      <span
                        className={`${
                          brushListStyle === 'tips' ? 'text-[10px]' : 'text-[9px]'
                        } text-ui-muted font-ui-mono tabular-nums shrink-0`}
                      >
                        {resolvedItems.length}
                      </span>
                    </button>
                  )}

                  {!isCollapsed &&
                    (resolvedItems.length === 0 ? (
                      <div className="px-2 py-2 text-[10px] text-ui-muted text-center border border-dashed border-ui-default rounded-ui-sm">
                        {t('Ctrl+drag any brush here to add to {label}', { label: td(section.label) })}
                      </div>
                    ) : (
                      renderBrushCollection(resolvedItems, section.id)
                    ))}
                </div>
              );
            })}

          {/* Imported / Custom Brushes Section */}
          {!isDecorationMode &&
            (effectiveActiveTab === 'all' || effectiveActiveTab === 'custom') &&
            (importedMemberIds.length > 0 || (effectiveActiveTab === 'custom' && activeBrushDrag)) &&
            (() => {
              const resolvedImported = importedMemberIds
                .map((id) => resolveMemberEntry(id))
                .filter((x): x is NonNullable<typeof x> => x !== null);
              return (
                <div
                  data-testid="subtool-builtin-section-custom"
                  data-subtool-drop-section="custom"
                  className={`space-y-0.5 rounded-ui-xs transition-colors ${
                    effectiveActiveTab === 'all'
                      ? 'border-t border-ui-subtle first:border-t-0 pt-1 first:pt-0'
                      : ''
                  } ${
                    activeBrushDrag?.target?.kind === 'group-section' &&
                    activeBrushDrag.target.groupId === 'custom'
                      ? 'bg-ui-accent-subtle ring-1 ring-ui-accent p-0.5'
                      : ''
                  }`}
                >
                  <div className="flex items-center gap-0.5 pr-1">
                    <button
                      type="button"
                      onClick={() =>
                        effectiveActiveTab === 'all' ? toggleSection('custom') : undefined
                      }
                      onContextMenu={openImportedMenu}
                      className={`flex-1 min-w-0 flex items-center justify-between gap-1 px-1 select-none cursor-pointer ${
                        brushListStyle === 'tips'
                          ? 'pointer-coarse:py-1 text-[11px] leading-[15px] text-ui-secondary hover:text-ui-primary rounded-ui-xs hover:bg-ui-control-hover/40'
                          : 'py-0.5 pointer-coarse:py-1 text-[9px] leading-[11px] uppercase tracking-[0.06em] text-ui-muted hover:text-ui-primary'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        {effectiveActiveTab !== 'all' ? null : collapsedSections.custom ? (
                          <ChevronRight
                            className={`${brushListStyle === 'tips' ? 'w-3 h-3' : 'w-2.5 h-2.5'} shrink-0 text-ui-icon-muted`}
                          />
                        ) : (
                          <ChevronDown
                            className={`${brushListStyle === 'tips' ? 'w-3 h-3' : 'w-2.5 h-2.5'} shrink-0 text-ui-icon-muted`}
                          />
                        )}
                        <span className="truncate font-medium">{t('Imported')}</span>
                      </span>
                      <span
                        className={`${
                          brushListStyle === 'tips' ? 'text-[10px]' : 'text-[9px]'
                        } text-ui-muted font-ui-mono tabular-nums shrink-0`}
                      >
                        {resolvedImported.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid="subtool-imported-menu-btn"
                      onClick={openImportedMenu}
                      title={t('Options for "{name}"', { name: t('Imported') })}
                      className="p-0.5 rounded-ui-xs text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer shrink-0"
                    >
                      <MoreHorizontal className="w-2.5 h-2.5" />
                    </button>
                  </div>

                  {(effectiveActiveTab === 'custom' || !collapsedSections.custom) &&
                    renderBrushCollection(resolvedImported, 'custom')}
                </div>
              );
            })()}
        </div>

        {/* Under the list, so that the brushes stay in place when it appears */}
        {pickedBrushes.length > 0 && (
          <div
            data-testid="subtool-picked-bar"
            className="px-2 py-1 flex items-center gap-1 shrink-0 bg-ui-accent-subtle border-t border-ui-subtle text-[11px] text-ui-primary"
          >
            <span className="flex-1 min-w-0 truncate">
              {t('Selected: {count}', { count: pickedBrushes.length })}
            </span>
            <IconButton
              size="xs"
              variant="danger"
              data-testid="subtool-picked-delete"
              onClick={() => void handleDeletePickedBrushes()}
              title={t('Delete Selected Brushes')}
              icon={<Trash2 className="w-3 h-3" />}
            />
            <IconButton
              size="xs"
              data-testid="subtool-picked-clear"
              onClick={() => setPickedIds(null)}
              title={t('Cancel Brush Selection (Esc)')}
              icon={<X className="w-3 h-3" />}
            />
          </div>
        )}

        {/* Portaled Floating Drag Ghost (Brush Move / Reorder / Create Group) */}
        {activeBrushDrag &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              data-testid="subtool-drag-ghost"
              style={{
                position: 'fixed',
                left: activeBrushDrag.pointerX + 14,
                top: activeBrushDrag.pointerY + 12,
                zIndex: 1200,
              }}
              className="pointer-events-none select-none flex items-center gap-1.5 px-2.5 py-1 rounded-ui-md bg-ui-floating border border-ui-accent shadow-ui-floating text-[11px] text-ui-primary"
            >
              <GripVertical className="w-3 h-3 text-ui-accent shrink-0" />
              <span className="font-medium max-w-[140px] truncate">{td(activeBrushDrag.name)}</span>
              {getDragGhostHint(activeBrushDrag) && (
                <span className="text-[10px] text-ui-accent border-l border-ui-subtle pl-1.5 whitespace-nowrap">
                  {getDragGhostHint(activeBrushDrag)}
                </span>
              )}
            </div>,
            document.body
          )}

        {/* Portaled Floating Drag Ghost (Custom Group Tab Reorder) */}
        {activeGroupDrag &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              style={{
                position: 'fixed',
                left: activeGroupDrag.pointerX + 12,
                top: activeGroupDrag.pointerY + 10,
                zIndex: 1200,
              }}
              className="pointer-events-none select-none flex items-center gap-1.5 px-2 py-1 rounded-ui-sm bg-ui-floating border border-ui-accent shadow-ui-floating text-[10px] text-ui-primary"
            >
              <Folder className="w-3 h-3 text-ui-accent" />
              <span>{activeGroupDrag.name}</span>
            </div>,
            document.body
          )}

        {/* Portaled Brush Right-Click / Options Context Menu */}
        {brushContextMenu &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={contextMenuRef}
              data-testid="subtool-brush-context-menu"
              data-native-occluder="true"
              style={{
                position: 'fixed',
                left: brushContextMenu.x,
                top: brushContextMenu.y,
                zIndex: 1000,
              }}
              onPointerDown={(e) => e.stopPropagation()}
              className="w-52 max-h-[80vh] overflow-y-auto rounded-ui-md bg-ui-elevated border border-ui-default shadow-ui-popover p-1 text-[11px] text-ui-primary select-none"
            >
              <div className="px-2 py-0.5 text-[10px] text-ui-muted truncate font-medium">
                {td(brushContextMenu.name)}
              </div>
              <div className="my-0.5 border-t border-ui-subtle" />

              <button
                type="button"
                data-testid="subtool-ctx-set-shortcut"
                onClick={() => {
                  const target = brushContextMenu;
                  setBrushContextMenu(null);
                  setShortcutModalTarget({
                    commandId: getSubToolCommandId(target.presetId),
                    label: target.name,
                    kind: 'subtool',
                  });
                }}
                className="w-full flex items-center justify-between gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
              >
                <span className="flex items-center gap-1.5">
                  <Keyboard className="w-3 h-3 text-ui-accent" />
                  <span>{t('Set Shortcut...')}</span>
                </span>
                {shortcuts[getSubToolCommandId(brushContextMenu.presetId)] && (
                  <span className="text-[9px] font-ui-mono text-ui-muted">
                    {formatShortcutLabel(shortcuts[getSubToolCommandId(brushContextMenu.presetId)])}
                  </span>
                )}
              </button>

              {shortcuts[getSubToolCommandId(brushContextMenu.presetId)] && (
                <button
                  type="button"
                  onClick={() => {
                    updateShortcutOverride(getSubToolCommandId(brushContextMenu.presetId), null);
                    setBrushContextMenu(null);
                  }}
                  className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover text-ui-secondary hover:text-ui-primary cursor-pointer text-left"
                >
                  <X className="w-3 h-3" />
                  <span>{t('Clear Shortcut')}</span>
                </button>
              )}

              <div className="my-0.5 border-t border-ui-subtle" />
              <div className="px-2 py-0.5 text-[9.5px] uppercase tracking-wider text-ui-muted">
                {t('Move to Sub Tool Group')}
              </div>

              {(() => {
                const currentGroupId = getEffectiveBrushGroupId(
                  brushContextMenu.presetId,
                  customGroups,
                  brushGroupOverrides,
                  customBrushes
                );
                const factoryGroupId = getFactoryGroupIdForBrush(
                  brushContextMenu.presetId,
                  customBrushes
                );

                return (
                  <>
                    {scopedCustomGroups.map((g) => {
                      const isMember = currentGroupId === g.id;
                      return (
                        <button
                          key={g.id}
                          type="button"
                          data-testid={`subtool-ctx-move-group-${g.id}`}
                          onClick={() => {
                            subToolGroupStoreActions.moveBrushToGroup(
                              brushContextMenu.presetId,
                              g.id
                            );
                            uiStoreActions.showToast(
                              t('Moved "{name}" to "{group}"', {
                                name: td(brushContextMenu.name),
                                group: g.name,
                              })
                            );
                            setBrushContextMenu(null);
                          }}
                          className="w-full flex items-center justify-between gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
                        >
                          <span className="flex items-center gap-1.5 min-w-0">
                            <span
                              className="w-1.5 h-1.5 rounded-full shrink-0"
                              style={{ backgroundColor: g.color || 'var(--ui-icon-muted)' }}
                            />
                            <span className="truncate">{g.name}</span>
                          </span>
                          {isMember && <Check className="w-3 h-3 text-ui-accent shrink-0" />}
                        </button>
                      );
                    })}

                    {(isDecorationMode ? DECORATION_BRUSH_SECTIONS : BUILTIN_BRUSH_SECTIONS).map(
                      (sec) => {
                      const isMember = currentGroupId === sec.id;
                      const secLabel = td(sec.label);
                      return (
                        <button
                          key={sec.id}
                          type="button"
                          data-testid={`subtool-ctx-move-group-${sec.id}`}
                          onClick={() => {
                            subToolGroupStoreActions.moveBrushToGroup(
                              brushContextMenu.presetId,
                              sec.id,
                              undefined,
                              builtinGroupMemberIds[sec.id]
                            );
                            uiStoreActions.showToast(
                              t('Moved "{name}" to "{group}"', {
                                name: td(brushContextMenu.name),
                                group: secLabel,
                              })
                            );
                            setBrushContextMenu(null);
                          }}
                          className="w-full flex items-center justify-between gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover text-ui-secondary hover:text-ui-primary cursor-pointer text-left"
                        >
                          <span className="truncate">{secLabel}</span>
                          {isMember && <Check className="w-3 h-3 text-ui-accent shrink-0" />}
                        </button>
                      );
                    })}

                    <button
                      type="button"
                      data-testid="subtool-ctx-new-group-with-brush"
                      onClick={() => {
                        const target = brushContextMenu;
                        setBrushContextMenu(null);
                        handleCreateGroupFromBrush(target.presetId, target.name);
                      }}
                      className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover text-ui-accent cursor-pointer text-left"
                    >
                      <FolderPlus className="w-3 h-3 shrink-0" />
                      <span>{t('New Group with Brush...')}</span>
                    </button>

                    {currentGroupId !== factoryGroupId && (
                      <button
                        type="button"
                        data-testid="subtool-ctx-return-default"
                        onClick={() => {
                          subToolGroupStoreActions.removeBrushFromAllGroups(
                            brushContextMenu.presetId
                          );
                          uiStoreActions.showToast(
                            t('Returned "{name}" to default section', {
                              name: td(brushContextMenu.name),
                            })
                          );
                          setBrushContextMenu(null);
                        }}
                        className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover text-ui-secondary hover:text-ui-primary cursor-pointer text-left"
                      >
                        <Undo2 className="w-3 h-3 shrink-0" />
                        <span>{t('Return to Default Section')}</span>
                      </button>
                    )}
                  </>
                );
              })()}

              <div className="my-0.5 border-t border-ui-subtle" />

              <button
                type="button"
                onClick={() => {
                  handleTogglePinToQuickPanel(brushContextMenu.presetId, brushContextMenu.name);
                  setBrushContextMenu(null);
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
              >
                <Star className="w-3 h-3 text-ui-warning" />
                <span>
                  {quickBrushSet.has(migrateLegacyPresetId(brushContextMenu.presetId))
                    ? t('Unpin from Quick Brushes')
                    : t('Pin to Quick Brushes')}
                </span>
              </button>

              <button
                type="button"
                data-testid="subtool-ctx-pressure"
                onClick={() => {
                  const target = brushContextMenu;
                  setBrushContextMenu(null);
                  activateSubToolPreset(target.presetId, customBrushes);
                  uiStoreActions.setBrushStudioModalOpen(true, 'pressure');
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
              >
                <Gauge className="w-3 h-3 text-ui-accent" />
                <span>{t('Pressure Sensitivity...')}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  const target = brushContextMenu;
                  setBrushContextMenu(null);
                  activateSubToolPreset(target.presetId, customBrushes);
                  uiStoreActions.setBrushStudioModalOpen(true);
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
              >
                <Sliders className="w-3 h-3 text-ui-muted" />
                <span>{t('Edit in Brush Studio')}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  const target = brushContextMenu;
                  setBrushContextMenu(null);
                  void handleDuplicateActiveBrush(target.presetId);
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
              >
                <Copy className="w-3 h-3 text-ui-muted" />
                <span>{t('Duplicate')}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  const target = brushContextMenu;
                  setBrushContextMenu(null);
                  void handleExportBrush(target.presetId);
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
              >
                <Download className="w-3 h-3 text-ui-muted" />
                <span>{t('Export (.inkb)')}</span>
              </button>

              <div className="my-0.5 border-t border-ui-subtle" />
              {!pickedIds?.has(brushContextMenu.presetId) && (
                <button
                  type="button"
                  data-testid="subtool-ctx-pick-brush"
                  onClick={() => {
                    pickBrush(brushContextMenu.presetId);
                    setBrushContextMenu(null);
                  }}
                  title={t('Ctrl+click or Shift+click brushes to select several')}
                  className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
                >
                  <Check className="w-3 h-3 text-ui-muted" />
                  <span>{t('Select Several Brushes')}</span>
                </button>
              )}
              <button
                type="button"
                data-testid="subtool-ctx-delete-brush"
                onClick={() => {
                  const target = brushContextMenu;
                  if (deletesPicked) {
                    setBrushContextMenu(null);
                    void handleDeletePickedBrushes();
                    return;
                  }
                  const builtinTarget = !target.customBrush
                    ? builtinById.get(migrateLegacyPresetId(target.presetId))
                    : undefined;
                  setBrushContextMenu(null);
                  void handleDeleteBrush({
                    presetId: target.presetId,
                    name: target.name,
                    custom: target.customBrush,
                    builtin: builtinTarget,
                  });
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-danger/15 text-ui-danger cursor-pointer text-left"
              >
                <Trash2 className="w-3 h-3" />
                <span>{deletesPicked ? t('Delete Selected Brushes') : t('Delete Brush')}</span>
              </button>
            </div>,
            document.body
          )}

        {/* Portaled Custom Group Right-Click / Options Menu */}
        {groupContextMenu &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={contextMenuRef}
              data-testid="subtool-group-context-menu"
              data-native-occluder="true"
              style={{
                position: 'fixed',
                left: groupContextMenu.x,
                top: groupContextMenu.y,
                zIndex: 1000,
              }}
              onPointerDown={(e) => e.stopPropagation()}
              className="w-52 max-h-[80vh] overflow-y-auto rounded-ui-md bg-ui-elevated border border-ui-default shadow-ui-popover p-1 text-[11px] text-ui-primary select-none"
            >
              <div className="px-2 py-0.5 text-[10px] text-ui-muted truncate font-medium">
                {t('Group: {name}', { name: groupContextMenu.group.name })}
              </div>
              <div className="my-0.5 border-t border-ui-subtle" />

              <button
                type="button"
                data-testid="subtool-grp-ctx-rename"
                onClick={() => {
                  const grp = groupContextMenu.group;
                  setGroupContextMenu(null);
                  setRenamingGroupId(grp.id);
                  setRenameDraft(grp.name);
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
              >
                <PencilLine className="w-3 h-3 text-ui-muted" />
                <span>{t('Rename Group')}</span>
              </button>

              <button
                type="button"
                data-testid="subtool-grp-ctx-add-brushes"
                onClick={() => {
                  const grp = groupContextMenu.group;
                  setGroupContextMenu(null);
                  if (isDecorationCustomGroup(grp)) {
                    subToolGroupStoreActions.setActiveDecorationTab(grp.id);
                  } else {
                    subToolGroupStoreActions.setActiveTab(grp.id);
                  }
                  setAddBrushesGroupId(grp.id);
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
              >
                <Plus className="w-3 h-3 text-ui-accent" />
                <span>{t('Manage Brushes...')}</span>
              </button>

              <button
                type="button"
                data-testid="subtool-grp-ctx-shortcut"
                onClick={() => {
                  const grp = groupContextMenu.group;
                  setGroupContextMenu(null);
                  setShortcutModalTarget({
                    commandId: getSubToolGroupCommandId(grp.id),
                    label: t('Group: {name}', { name: grp.name }),
                    kind: 'group',
                  });
                }}
                className="w-full flex items-center justify-between gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
              >
                <span className="flex items-center gap-1.5">
                  <Keyboard className="w-3 h-3 text-ui-accent" />
                  <span>{t('Set Shortcut...')}</span>
                </span>
                {shortcuts[getSubToolGroupCommandId(groupContextMenu.group.id)] && (
                  <span className="text-[9px] font-ui-mono text-ui-muted">
                    {formatShortcutLabel(
                      shortcuts[getSubToolGroupCommandId(groupContextMenu.group.id)]
                    )}
                  </span>
                )}
              </button>

              <div className="px-2 py-1 space-y-1">
                <div className="text-[9.5px] text-ui-muted">{t('Group Tag Color')}</div>
                <div className="flex items-center gap-1.5">
                  {SUBTOOL_GROUP_COLOR_SWATCHES.map((sw) => (
                    <button
                      key={sw.id}
                      type="button"
                      onClick={() => {
                        subToolGroupStoreActions.updateGroupAppearance(
                          groupContextMenu.group.id,
                          { color: sw.hex }
                        );
                        setGroupContextMenu(null);
                      }}
                      title={td(sw.label)}
                      className={`w-3.5 h-3.5 rounded-full cursor-pointer ${
                        groupContextMenu.group.color === sw.hex
                          ? 'ring-1 ring-ui-primary scale-110'
                          : 'opacity-75 hover:opacity-100'
                      }`}
                      style={{ backgroundColor: sw.hex || 'var(--ui-bg-control-active)' }}
                    />
                  ))}
                </div>
              </div>

              <div className="my-0.5 border-t border-ui-subtle" />

              <button
                type="button"
                data-testid="subtool-grp-ctx-import-brush"
                onClick={() => {
                  const grp = groupContextMenu.group;
                  setGroupContextMenu(null);
                  pendingImportTargetGroupRef.current = grp;
                  sutInputRef.current?.click();
                }}
                title={t('Import Brush (.inkb, .sut, .sutg)')}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
              >
                <FolderDown className="w-3 h-3 text-ui-accent shrink-0" />
                <span>{t('Import Brush...')}</span>
              </button>

              <button
                type="button"
                data-testid="subtool-grp-ctx-export-brush"
                onClick={() => {
                  const grp = groupContextMenu.group;
                  setGroupContextMenu(null);
                  void handleExportBrush(
                    activePreset ||
                      grp.brushIds[0] ||
                      (isDecorationMode
                        ? DEFAULT_DECORATION_PRESET_ID || DEFAULT_BRUSH_PRESET_ID
                        : DEFAULT_BRUSH_PRESET_ID)
                  );
                }}
                title={t('Export Active Brush (.inkb)')}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover cursor-pointer text-left"
              >
                <Download className="w-3 h-3 text-ui-muted shrink-0" />
                <span>{t('Export Brush (.inkb)')}</span>
              </button>

              <div className="my-0.5 border-t border-ui-subtle" />

              <button
                type="button"
                disabled={groupContextMenu.index <= 0}
                onClick={() => {
                  subToolGroupStoreActions.moveGroup(groupContextMenu.group.id, -1);
                  setGroupContextMenu(null);
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer text-left"
              >
                <ArrowLeft className="w-3 h-3 text-ui-muted" />
                <span>{t('Move Group Left')}</span>
              </button>

              <button
                type="button"
                disabled={groupContextMenu.index >= scopedCustomGroups.length - 1}
                onClick={() => {
                  subToolGroupStoreActions.moveGroup(groupContextMenu.group.id, 1);
                  setGroupContextMenu(null);
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer text-left"
              >
                <ArrowRight className="w-3 h-3 text-ui-muted" />
                <span>{t('Move Group Right')}</span>
              </button>

              <div className="my-0.5 border-t border-ui-subtle" />

              <button
                type="button"
                data-testid="subtool-grp-ctx-delete"
                onClick={() => {
                  const grp = groupContextMenu.group;
                  setGroupContextMenu(null);
                  void handleDeleteCustomGroup(grp);
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-danger/15 text-ui-danger cursor-pointer text-left"
              >
                <Trash2 className="w-3 h-3" />
                <span>{t('Delete Group')}</span>
              </button>

              {groupContextMenu.group.brushIds.some((id) => customById.has(id)) && (
                <button
                  type="button"
                  data-testid="subtool-grp-ctx-delete-with-brushes"
                  onClick={() => {
                    const grp = groupContextMenu.group;
                    setGroupContextMenu(null);
                    void handleDeleteGroupWithBrushes(grp);
                  }}
                  className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-danger/15 text-ui-danger cursor-pointer text-left"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>{t('Delete Group and Brushes')}</span>
                </button>
              )}
            </div>,
            document.body
          )}

        {/* Portaled Imported Section Menu */}
        {importedMenu &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={contextMenuRef}
              data-testid="subtool-imported-context-menu"
              data-native-occluder="true"
              style={{
                position: 'fixed',
                left: importedMenu.x,
                top: importedMenu.y,
                zIndex: 1000,
              }}
              onPointerDown={(e) => e.stopPropagation()}
              className="w-52 max-h-[80vh] overflow-y-auto rounded-ui-md bg-ui-elevated border border-ui-default shadow-ui-popover p-1 text-[11px] text-ui-primary select-none"
            >
              <div className="px-2 py-0.5 text-[10px] text-ui-muted truncate font-medium">
                {t('Group: {name}', { name: t('Imported') })}
              </div>
              <div className="my-0.5 border-t border-ui-subtle" />
              <button
                type="button"
                data-testid="subtool-imported-ctx-delete-all"
                disabled={!importedMemberIds.some((id) => customById.has(id))}
                onClick={() => {
                  setImportedMenu(null);
                  void handleDeleteImportedBrushes();
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm hover:bg-ui-danger/15 text-ui-danger disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer text-left"
              >
                <Trash2 className="w-3 h-3" />
                <span>{t('Delete All Imported Brushes')}</span>
              </button>
            </div>,
            document.body
          )}

        {/* Inline SubTool / Custom Group Shortcut Recorder Modal */}
        {shortcutModalTarget && (
          <SubToolShortcutModal
            commandId={shortcutModalTarget.commandId}
            targetLabel={shortcutModalTarget.label}
            targetKind={shortcutModalTarget.kind}
            currentShortcut={shortcuts[shortcutModalTarget.commandId] || ''}
            shortcuts={shortcuts}
            allCommands={allShortcutCommands}
            onAssign={(cmdId, shortcut, conflictIds) =>
              updateShortcutOverride(cmdId, shortcut, conflictIds)
            }
            onClear={(cmdId) => updateShortcutOverride(cmdId, null)}
            onClose={() => setShortcutModalTarget(null)}
          />
        )}
      </div>
    );
  }
);

SubToolList.displayName = 'SubToolList';
