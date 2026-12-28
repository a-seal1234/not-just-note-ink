import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CspBrush } from '../../types/editor';
import type { NativeSutExtract } from '../nativeBackend';

const parseSutgSqliteNative = vi.hoisted(() => vi.fn());
vi.mock('../nativeBackend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../nativeBackend')>()),
  isNativeRustAvailable: () => true,
  parseSutgSqliteNative,
}));

import {
  subToolGroupStoreActions,
  toolStoreActions,
  useSubToolGroupStore,
  useToolStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../../stores';
import { getEffectiveBrushSettings, saveBrushSettingsImmediately } from '../brushPresetManager';
import {
  deleteCustomBrush,
  getCachedCustomBrushes,
  prepareBrushSettingsForCsp,
  resetBrushStorageCache,
  saveCustomBrush,
} from '../brushStorage';
import { importBrushItems, type BrushItem } from '../clipStudioImport';
import { buildExportableBrush, importBrushPack } from '../inkbBrushFormat';
import { resolveQuickBrush } from '../quickBrushUtils';
import { buildSubToolShortcutCommands, getSubToolCommandId } from '../shortcutManager';
import { parseSutgExtractedData } from '../sutParser';

/** A tool as it is in a file; without `uuid` only its content identifies it. */
const tool = (nodeName: string, size: number, uuid?: string): NativeSutExtract => ({
  nodeName,
  nodeUuid: uuid ?? null,
  variantId: 1,
  variantValues: new Map([['brushsize', size]]),
  materials: [],
});

async function importTools(tools: NativeSutExtract[], replace = false) {
  const item: BrushItem = {
    key: 'k',
    name: 'Inks',
    brushes: [],
    skipped: 0,
    parts: [
      {
        file: 'Pen.sut',
        load: async function* () {
          yield await parseSutgExtractedData({ groupName: 'Inks', brushes: tools });
        },
      },
    ],
  };
  return importBrushItems([item], {
    replace,
    signal: new AbortController().signal,
    onProgress: () => {},
  });
}

const inGroup = (): CspBrush[] => {
  const group = useSubToolGroupStore.getState().groups.find((g) => g.name === 'Inks');
  return (group?.brushIds ?? []).map((id) => getCachedCustomBrushes().find((b) => b.id === id)!);
};
const listed = () => inGroup().map((b) => [b.name, b.size]);

describe('identity of imported Clip Studio brushes', () => {
  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    });
    resetBrushStorageCache();
    subToolGroupStoreActions.resetAllGroups();
    useToolStore.reset();
    useWorkspaceStore.reset();
  });

  it('replaces a numbered brush that is imported alone later, and not its namesake', async () => {
    await importTools([tool('Pen', 5, 'a1'), tool('Pen', 9, 'b2')]);
    expect(listed()).toEqual([['Pen', 5], ['Pen (2)', 9]]);
    const ids = inGroup().map((b) => b.id);
    const report = await importTools([tool('Pen', 30, 'B2')], true);
    expect(report.imported).toBe(1);
    expect(listed()).toEqual([['Pen', 5], ['Pen (2)', 30]]);
    expect(inGroup().map((b) => b.id)).toEqual(ids);
  });

  it.each([false, true])('adds the Pen of a second author in a later import (replace: %s)', async (replace) => {
    await importTools([tool('Pen', 5)]);
    await importTools([tool('Pen', 9)], replace);
    expect(listed()).toEqual([['Pen', 5], ['Pen (2)', 9]]);
    // Both are known now
    expect((await importTools([tool('Pen', 9), tool('Pen', 5)])).alreadyThere).toBe(2);
    expect(inGroup()).toHaveLength(2);
  });

  it('never replaces the brush of another author that has the same UUID', async () => {
    await importTools([tool('Soft Pen', 5, 'a1')]);
    const [first] = inGroup();
    // The name in Clip Studio counts, not the current one
    await saveCustomBrush({ ...first, name: 'Hard Pen' });
    const report = await importTools([tool('Hard Pen', 9, 'a1')], true);
    expect([report.imported, report.alreadyThere]).toEqual([1, 0]);
    expect(listed()).toEqual([['Hard Pen', 5], ['Hard Pen (2)', 9]]);
    expect(inGroup()[0].id).toBe(first.id);
    // Same UUID and name with other settings: the same brush
    expect((await importTools([tool('Soft Pen', 7, 'a1')])).alreadyThere).toBe(1);
    await importTools([tool('Soft Pen', 7, 'a1')], true);
    expect(listed()).toEqual([['Hard Pen', 7], ['Hard Pen (2)', 9]]);
  });

  it('brings back a deleted brush beside its numbered namesake', async () => {
    const tools = [tool('Pen', 5, 'a1'), tool('Pen', 9, 'b2')];
    await importTools(tools);
    const [pen] = inGroup();
    subToolGroupStoreActions.removeBrushFromAllGroups(pen.id);
    await deleteCustomBrush(pen.id);
    const report = await importTools(tools);
    expect([report.imported, report.alreadyThere]).toEqual([1, 1]);
    expect(listed()).toEqual([['Pen (2)', 9], ['Pen', 5]]);
  });

  it('keeps the active brush, its shortcut and its Quick Brush entry when it is replaced', async () => {
    await importTools([tool('Pen', 5, 'a1')]);
    const { id } = inGroup()[0];
    toolStoreActions.selectTool('brush');
    toolStoreActions.updateBrushSettings({
      ...(await prepareBrushSettingsForCsp(inGroup()[0])),
      preset: id,
    });
    toolStoreActions.updateBrushSettings({ size: 77 });
    saveBrushSettingsImmediately(id, { size: 77 });
    workspaceStoreActions.addQuickBrush(id);

    await importTools([tool('Pen', 30, 'a1')], true);
    expect(useToolStore.getState().brushSettings).toMatchObject({ preset: id, size: 30 });
    expect(getEffectiveBrushSettings(id, getCachedCustomBrushes()).size).toBe(30);
    expect(useWorkspaceStore.getState().quickBrushPanel.brushIds).toContain(id);
    expect(resolveQuickBrush(id, getCachedCustomBrushes())?.name).toBe('Pen');
    const commands = buildSubToolShortcutCommands(getCachedCustomBrushes(), []);
    expect(commands.map((c) => c.id)).toContain(getSubToolCommandId(id));
  });

  it('recognizes an edited or renamed brush, but not a copy of it', async () => {
    await importTools([tool('Pen', 5, 'a1')]);
    const [pen] = inGroup();
    const edited = buildExportableBrush(pen.id, getCachedCustomBrushes());
    expect(edited.importSource).toBeUndefined();
    await saveCustomBrush({ ...edited, id: pen.id, name: 'My pen', size: 44 });
    await saveCustomBrush({ ...edited, id: 'copy', name: 'Copy' });
    expect(getCachedCustomBrushes().find((b) => b.id === 'copy')?.importSource).toBeUndefined();
    expect((await importTools([tool('Pen', 5, 'a1')])).alreadyThere).toBe(1);
    expect(listed()).toEqual([['My pen', 44]]);
    // Adjustments made while drawing are stored apart from the brush
    saveBrushSettingsImmediately(pen.id, { size: 77 });
    await importTools([tool('Pen', 5, 'a1')], true);
    expect(listed()).toEqual([['My pen', 5]]);
    expect(getEffectiveBrushSettings(pen.id, getCachedCustomBrushes()).size).toBe(5);
  });

  it('compares brushes from older versions by name and content', async () => {
    await importTools([tool('Pen', 5, 'a1'), tool('Ink', 6, 'b2')]);
    const old = inGroup().map(({ importSource: _source, ...brush }) => brush);
    resetBrushStorageCache();
    for (const brush of old) {
      await saveCustomBrush(brush.name === 'Ink' ? { ...brush, size: 60 } : brush);
    }
    expect(inGroup().some((b) => b.importSource)).toBe(false);
    const report = await importTools([tool('Pen', 5, 'a1'), tool('Ink', 6, 'b2')]);
    expect(report.alreadyThere).toBe(1);
    expect(listed()).toEqual([['Pen', 5], ['Ink', 60], ['Ink (2)', 6]]);
  });

  it('leaves the tools of a mixed .sutg out that are no brushes', async () => {
    const lasso = { ...tool('Lasso', 5, 'c3'), isBrush: false };
    parseSutgSqliteNative.mockResolvedValue({ groupName: 'Mixed', brushes: [tool('Pen', 5, 'a1'), lasso] });
    const file = { name: 'Mixed.sutg', arrayBuffer: async () => new ArrayBuffer(8) } as unknown as File;
    const result = await importBrushPack(file);
    expect(result.brushes.map((b) => b.name)).toEqual(['Pen']);
    expect(result.skippedCount).toBe(1);
  });
});
