import { BrushCategory, BrushPresetId, BrushSettings, CspBrush } from '../types/editor';
import {
  ALL_BUILTIN_BRUSHES,
  getBuiltinBrushConfig,
  isDecorationCategory,
  isDecorationPresetId,
} from './presetBrushes';
import {
  NEUTRAL_BRUSH_DEFAULTS,
  getEffectiveBrushSettings,
  getSavedBrushSettings,
  mergeDualBrushConfigPreservingAssets,
  migrateLegacyPresetId,
  saveActiveDecorationPresetId,
  saveActivePresetId,
} from './brushPresetManager';
import {
  getCustomBrushPreviewUrl,
  isBuiltinBrushDeleted,
  prepareBrushSettingsForCsp,
} from './brushStorage';
import { isEraserSubTool } from './subToolGroups';
import { toolStoreActions, useSubToolGroupStore } from '../stores';

export const DND_BRUSH_MIME = 'application/x-inkstudio-brush';
export const DND_QUICK_BRUSH_REORDER_MIME = 'application/x-inkstudio-quick-brush-reorder';

export type QuickBrushCategory = BrushCategory | 'custom';

export interface ResolvedQuickBrush {
  id: BrushPresetId;
  name: string;
  category: QuickBrushCategory;
  desc?: string;
  tipDataUrl?: string;
  isColorTip?: boolean;
  hardness: number;
  thickness: number;
  thicknessVertical: boolean;
  angle: number;
  isEraser?: boolean;
  isCustom?: boolean;
  customBrush?: CspBrush;
  previewSettings?: Partial<BrushSettings>;
}

export interface CategoryAccentStyle {
  barColor: string | null;
  cardTint: string | null;
  label: string;
}

export function getCategoryAccentStyle(category: QuickBrushCategory): CategoryAccentStyle {
  switch (category) {
    case 'pen':
      return {
        barColor: null,
        cardTint: null,
        label: 'Pen',
      };
    case 'sketch':
      return {
        barColor: '#d9a45b',
        cardTint: 'rgba(217, 164, 91, 0.08)',
        label: 'Sketch',
      };
    case 'brush':
      return {
        barColor: '#6ea8d8',
        cardTint: 'rgba(110, 168, 216, 0.08)',
        label: 'Brush',
      };
    case 'blend':
      return {
        barColor: '#9b87c4',
        cardTint: 'rgba(155, 135, 196, 0.14)',
        label: 'Blend',
      };
    case 'natural-paint':
      return {
        barColor: '#5ab4a8',
        cardTint: 'rgba(90, 180, 168, 0.15)',
        label: 'Natural Paint',
      };
    case 'deco-background':
      return {
        barColor: '#34d399',
        cardTint: 'rgba(52, 211, 153, 0.12)',
        label: 'Background',
      };
    case 'deco-clothing':
      return {
        barColor: '#f472b6',
        cardTint: 'rgba(244, 114, 182, 0.12)',
        label: 'Clothing',
      };
    case 'deco-effect':
      return {
        barColor: '#a78bfa',
        cardTint: 'rgba(167, 139, 250, 0.14)',
        label: 'Effect',
      };
    case 'eraser':
      return {
        barColor: '#e58aa3',
        cardTint: 'rgba(229, 138, 163, 0.11)',
        label: 'Eraser',
      };
    case 'custom':
    default:
      return {
        barColor: '#8d99ae',
        cardTint: 'rgba(141, 153, 174, 0.10)',
        label: 'Imported',
      };
  }
}

export function resolveQuickBrush(
  presetId: BrushPresetId,
  customBrushes: CspBrush[]
): ResolvedQuickBrush | null {
  const resolvedId = migrateLegacyPresetId(presetId);

  const { groups, brushGroupOverrides } = useSubToolGroupStore.getState();
  const isEraser = isEraserSubTool(resolvedId, groups, brushGroupOverrides, customBrushes);

  const builtin = ALL_BUILTIN_BRUSHES.find((b) => b.id === resolvedId);
  if (builtin) {
    if (isBuiltinBrushDeleted(builtin.id)) {
      return null;
    }
    let cfg: Partial<BrushSettings> | null = null;
    try {
      cfg = getBuiltinBrushConfig(builtin.id);
    } catch {
      cfg = null;
    }
    const tipDataUrl = cfg?.customTipDataUrl || cfg?.subTips?.[0]?.dataUrl;
    const angleDynamics = builtin.settings.customTipAngleDynamics;
    const staticAngle =
      !angleDynamics || angleDynamics === 'none' ? (builtin.settings.customTipAngle ?? 0) : 0;
    return {
      id: builtin.id,
      name: builtin.name,
      category: builtin.category,
      desc: builtin.desc,
      tipDataUrl,
      isColorTip: Boolean(builtin.settings.isColorTip),
      hardness: builtin.settings.hardness ?? 1.0,
      thickness: builtin.settings.thickness ?? 1.0,
      thicknessVertical: Boolean(builtin.settings.thicknessVertical),
      angle: staticAngle,
      isEraser,
      previewSettings: cfg ?? builtin.settings,
    };
  }

  const custom = customBrushes.find((b) => b.id === presetId || b.id === resolvedId);
  if (custom) {
    const tipDataUrl = getCustomBrushPreviewUrl(custom);
    const staticAngle =
      !custom.angleDynamics || custom.angleDynamics === 'none' ? (custom.angle ?? 0) : 0;
    const rawCustomCategory = custom.category as string | undefined;
    const normalizedCategory: QuickBrushCategory =
      rawCustomCategory === 'texture-fx' ? 'brush' : custom.category || 'custom';
    return {
      id: custom.id,
      name: custom.name,
      category: normalizedCategory,
      desc: custom.badge ? `${custom.badge} brush` : 'Custom brush',
      tipDataUrl,
      isColorTip: Boolean(custom.isColorTip),
      hardness: custom.hardness ?? 0.9,
      thickness: custom.thickness ?? 1.0,
      thicknessVertical: Boolean(custom.thicknessVertical),
      angle: staticAngle,
      isEraser,
      isCustom: true,
      customBrush: custom,
      previewSettings: {
        ...NEUTRAL_BRUSH_DEFAULTS,
        preset: custom.id,
        brushName: custom.name,
        size: custom.size,
        minSizeFactor: custom.minSizeFactor,
        flow: custom.flow,
        opacity: custom.opacity,
        spacing: custom.spacing,
        hardness: custom.hardness,
        thickness: custom.thickness,
        thicknessVertical: custom.thicknessVertical,
        customTipDataUrl: custom.tipDataUrl || tipDataUrl,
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
        dualTipDataUrl: custom.secondaryTipDataUrl,
        dualSubTips: custom.dualSubTips,
        renderMode: custom.renderMode,
        bristle: custom.bristle,
        naturalPaint: custom.naturalPaint,
        impasto: custom.impasto,
      },
    };
  }

  return null;
}

export async function activateQuickBrush(
  resolved: ResolvedQuickBrush,
  customBrushes: CspBrush[]
): Promise<void> {
  if (resolved.isEraser) {
    toolStoreActions.selectEraserPreset(resolved.id);
    return;
  }

  const targetIsDeco =
    isDecorationPresetId(resolved.id) || isDecorationCategory(resolved.category);

  if (resolved.customBrush) {
    toolStoreActions.selectTool(targetIsDeco ? 'decoration' : 'brush');
    if (targetIsDeco) {
      saveActiveDecorationPresetId(resolved.customBrush.id);
    } else {
      saveActivePresetId(resolved.customBrush.id);
    }
    const prepared = await prepareBrushSettingsForCsp(resolved.customBrush);
    const saved = getSavedBrushSettings(resolved.customBrush.id);
    const mergedDual = mergeDualBrushConfigPreservingAssets(
      prepared.dualBrushConfig,
      saved?.dualBrushConfig
    );
    toolStoreActions.updateBrushSettings({
      ...NEUTRAL_BRUSH_DEFAULTS,
      ...prepared,
      ...saved,
      ...(mergedDual !== undefined ? { dualBrushConfig: mergedDual } : {}),
      preset: resolved.customBrush.id,
    });
    return;
  }

  toolStoreActions.selectTool(targetIsDeco ? 'decoration' : 'brush');
  if (targetIsDeco) {
    saveActiveDecorationPresetId(resolved.id);
  } else {
    saveActivePresetId(resolved.id);
  }
  const effective = getEffectiveBrushSettings(resolved.id, customBrushes);
  toolStoreActions.updateBrushSettings({
    ...NEUTRAL_BRUSH_DEFAULTS,
    ...effective,
    preset: resolved.id,
  });
}

export function clampQuickBrushPosition(
  x: number,
  y: number,
  panelWidth: number,
  panelHeight: number,
  viewport?: { width: number; height: number }
): { x: number; y: number } {
  const vw = viewport?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
  const vh = viewport?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 800);
  const minX = 8;
  const minY = 40;
  const maxX = Math.max(minX, vw - Math.max(48, panelWidth) - 8);
  const maxY = Math.max(minY, vh - Math.max(48, panelHeight) - 8);
  return {
    x: Math.max(minX, Math.min(maxX, Math.round(x))),
    y: Math.max(minY, Math.min(maxY, Math.round(y))),
  };
}
