import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CspBrush } from '../../types/editor';
import {
  selectActiveSubToolPresetId,
  subToolGroupStoreActions,
  toolStoreActions,
  useSubToolGroupStore,
  useToolStore,
} from '../../stores';
import {
  STORAGE_KEY_ACTIVE_ERASER_PRESET,
  getActiveEraserPresetId,
  getActivePresetId,
  getEffectiveBrushSettings,
  getFallbackBrushPresetId,
  resetBrushSettingsCache,
  saveActivePresetId,
} from '../brushPresetManager';
import { deleteBuiltinBrush, resetBrushStorageCache, saveCustomBrush } from '../brushStorage';
import { BUILTIN_BRUSHES } from '../presetBrushes';
import { activateQuickBrush, resolveQuickBrush } from '../quickBrushUtils';
import { SPRING_LOADED_HOLD_MS, SpringLoadedSubToolController } from '../shortcutManager';
import { isEraserSubTool } from '../subToolGroups';
import { activateSubToolGroup, activateSubToolPreset, stepSubTool } from '../subToolNavigation';

function installLocalStorage(): void {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
  });
}

function customBrush(id: string, category?: CspBrush['category']): CspBrush {
  return {
    id,
    name: id,
    size: 22,
    opacity: 1,
    hardness: 1,
    minSizeFactor: 0.1,
    flow: 1,
    spacing: 0.05,
    thickness: 1,
    antiAlias: 2,
    stabilization: 0,
    angle: 0,
    smoothing: true,
    usePressure: true,
    importedAt: 1,
    category,
  };
}

const tool = () => useToolStore.getState();
const builtin = (id: string) => BUILTIN_BRUSHES.find((b) => b.id === id)!;

beforeEach(() => {
  installLocalStorage();
  resetBrushStorageCache();
  resetBrushSettingsCache();
  subToolGroupStoreActions.resetAllGroups();
  toolStoreActions.selectTool('brush');
  activateSubToolPreset('g-pen', []);
  useToolStore.setState({ activeEraserPresetId: 'tool-eraser', lastEraserSettings: null });
});

describe('eraser presets', () => {
  it('returns to the last used eraser and leaves the paint brush alone', () => {
    toolStoreActions.selectTool('eraser');
    expect(tool().brushSettings.preset).toBe('tool-eraser');

    activateSubToolPreset('kneaded-eraser', []);
    expect(tool().tool).toBe('eraser');
    expect(tool().brushSettings.preset).toBe('kneaded-eraser');
    expect(tool().activePresetId).toBe('g-pen');
    expect(selectActiveSubToolPresetId(tool())).toBe('kneaded-eraser');

    toolStoreActions.selectTool('brush');
    expect(tool().brushSettings.preset).toBe('g-pen');
    expect(selectActiveSubToolPresetId(tool())).toBe('g-pen');

    toolStoreActions.selectTool('eraser');
    expect(tool().brushSettings.preset).toBe('kneaded-eraser');
    expect(localStorage.getItem(STORAGE_KEY_ACTIVE_ERASER_PRESET)).toBe('kneaded-eraser');
    expect(getActiveEraserPresetId()).toBe('kneaded-eraser');
  });

  it('switches to the Eraser tool when an eraser is picked while painting', () => {
    activateSubToolPreset('soft-eraser', []);
    expect(tool().tool).toBe('eraser');
    expect(tool().brushSettings.preset).toBe('soft-eraser');
    activateSubToolPreset('hard-round', []);
    expect(tool().tool).toBe('brush');
    expect(tool().brushSettings.preset).toBe('hard-round');
  });

  it('keeps separate settings for each eraser', () => {
    activateSubToolPreset('soft-eraser', []);
    toolStoreActions.updateBrushSettings({ size: 123 });
    activateSubToolPreset('tool-eraser', []);
    expect(tool().brushSettings.size).toBe(builtin('tool-eraser').settings.size);
    toolStoreActions.updateBrushSettings({ size: 17 });
    activateSubToolPreset('soft-eraser', []);
    expect(tool().brushSettings.size).toBe(123);
    expect(getEffectiveBrushSettings('tool-eraser').size).toBe(17);
    expect(getEffectiveBrushSettings('g-pen').size).toBe(builtin('g-pen').settings.size);
  });

  it('never stores or falls back to an eraser as the paint brush', () => {
    saveActivePresetId('hard-round');
    saveActivePresetId('soft-eraser');
    saveActivePresetId('eraser');
    expect(getActivePresetId()).toBe('hard-round');
    for (const b of BUILTIN_BRUSHES) if (b.category !== 'eraser') deleteBuiltinBrush(b.id);
    expect(builtin(getFallbackBrushPresetId([])).category).not.toBe('eraser');
  });

  it('falls back to another eraser when the active one was deleted', () => {
    activateSubToolPreset('kneaded-eraser', []);
    toolStoreActions.selectTool('brush');
    deleteBuiltinBrush('kneaded-eraser');
    expect(getActiveEraserPresetId()).toBe('tool-eraser');
    toolStoreActions.selectTool('eraser');
    expect(tool().brushSettings.preset).toBe('tool-eraser');
    expect(tool().activeEraserPresetId).toBe('tool-eraser');
  });

  it('erases with custom erasers and with brushes moved into the Eraser section', async () => {
    const mine = customBrush('inkb-my-eraser', 'eraser');
    await saveCustomBrush(mine);
    activateSubToolPreset(mine.id, [mine]);
    expect(tool().tool).toBe('eraser');
    expect(tool().brushSettings.preset).toBe(mine.id);

    toolStoreActions.selectTool('brush');
    subToolGroupStoreActions.moveBrushToGroup('blender-ink-rough', 'eraser');
    const { groups, brushGroupOverrides } = useSubToolGroupStore.getState();
    expect(isEraserSubTool('blender-ink-rough', groups, brushGroupOverrides, [])).toBe(true);
    expect(isEraserSubTool('g-pen', groups, brushGroupOverrides, [])).toBe(false);
    activateSubToolPreset('blender-ink-rough', []);
    expect(tool().tool).toBe('eraser');
    expect(tool().brushSettings.preset).toBe('blender-ink-rough');
    expect(tool().activePresetId).toBe('g-pen');
  });

  it('activates erasers from the quick brush panel', async () => {
    const resolved = resolveQuickBrush('soft-eraser', [])!;
    expect(resolved).toMatchObject({ name: 'Soft Eraser', category: 'eraser', isEraser: true });
    expect(resolveQuickBrush('hard-round', [])!.isEraser).toBe(false);
    await activateQuickBrush(resolved, []);
    expect(tool().tool).toBe('eraser');
    expect(tool().activeEraserPresetId).toBe('soft-eraser');
  });

  it('steps through erasers and reopens the last one from the Eraser section', () => {
    subToolGroupStoreActions.setActiveTab('pen');
    toolStoreActions.selectTool('eraser');
    stepSubTool(1, []);
    expect(tool().brushSettings.preset).toBe('soft-eraser');
    stepSubTool(1, []);
    expect(tool().brushSettings.preset).toBe('kneaded-eraser');
    stepSubTool(-1, []);
    expect(tool().brushSettings.preset).toBe('soft-eraser');
    expect(tool().tool).toBe('eraser');

    toolStoreActions.selectTool('brush');
    activateSubToolGroup('eraser', []);
    expect(tool().brushSettings.preset).toBe('soft-eraser');
  });

  it('returns to the brush after an eraser shortcut is held', () => {
    let clock = 0;
    const spring = new SpringLoadedSubToolController(SPRING_LOADED_HOLD_MS, () => clock);
    expect(spring.handleSubToolKeyDown('Digit1', 'soft-eraser', 'brush', 'g-pen')).toBe(true);
    clock += SPRING_LOADED_HOLD_MS + 50;
    expect(spring.handleKeyUp('Digit1', 'eraser', 'soft-eraser')).toEqual({
      tool: 'brush',
      presetId: 'g-pen',
    });
  });
});

describe('everyday brushes', () => {
  it('Monoline and Flat Color ignore pressure and stay fully opaque', () => {
    for (const id of ['monoline-fineliner', 'flat-cel-color']) {
      const s = getEffectiveBrushSettings(id);
      expect(s, id).toMatchObject({ usePressure: false, opacity: 1, flow: 1 });
    }
  });

  it('Hard Round maps pressure to size and Soft Round maps it to opacity', () => {
    const hard = getEffectiveBrushSettings('hard-round');
    expect(hard).toMatchObject({ usePressure: true, hardness: 1 });
    expect(hard.minSizeFactor).toBeLessThan(0.2);
    expect(hard.opacitySensor?.usePressure ?? false).toBe(false);

    const soft = getEffectiveBrushSettings('soft-round-brush');
    expect(soft).toMatchObject({ usePressure: true, minSizeFactor: 1 });
    expect(soft.opacitySensor?.usePressure).toBe(true);
  });

  it('Simple Blender adds no paint and has no tip or paper texture', () => {
    const s = getEffectiveBrushSettings('simple-blender');
    expect(s.amountOfPaint).toBe(0);
    expect(s.customTipDataUrl).toBeFalsy();
    expect(s.paperTexture).toBeFalsy();
    expect(s.surfaceTextureId).toBeFalsy();
  });
});
