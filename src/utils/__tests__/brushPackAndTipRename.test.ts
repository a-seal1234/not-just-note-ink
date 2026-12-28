import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CspBrush } from '../../types/editor';
import type { NativeSutExtract } from '../nativeBackend';

const storage = vi.hoisted(() => ({ brushes: [] as Array<{ id: string; name: string }> }));

vi.mock('../brushStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../brushStorage')>()),
  loadCustomBrushes: async () => storage.brushes,
  getCachedCustomBrushes: () => storage.brushes,
  saveCustomBrush: async (b: CspBrush) => {
    storage.brushes = [...storage.brushes.filter((x) => x.id !== b.id), b];
  },
  deleteCustomBrush: async (id: string) => {
    storage.brushes = storage.brushes.filter((b) => b.id !== id);
  },
  prepareBrushSettingsForCsp: async () => ({}),
}));

const parseSutgSqliteNative = vi.hoisted(() => vi.fn());
vi.mock('../nativeBackend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../nativeBackend')>()),
  isNativeRustAvailable: () => true,
  parseSutgSqliteNative,
}));

import { parseSutgExtractedData } from '../sutParser';
import {
  describeBrushPackImport,
  importBrushPack,
  isBrushPackFileName,
  isSupportedBrushFileName,
} from '../inkbBrushFormat';
import { subToolGroupStoreActions, useSubToolGroupStore } from '../../stores';
import {
  addUserTip,
  getUserTips,
  renameUserTip,
  resetUserTipsCacheForTests,
} from '../brushTipLibrary';

const PNG = new Uint8Array(33);
PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function entry(nodeName: string, columns: Record<string, unknown>): NativeSutExtract {
  return {
    nodeName,
    variantId: 1,
    variantValues: new Map(Object.entries(columns).map(([k, v]) => [k.toLowerCase(), v])),
    materials: [
      {
        pwId: '1',
        originalPath: '',
        catalogPath: '.:01:02:other00001',
        fileData: new Uint8Array(),
        decodedPng: PNG,
        width: 8,
        height: 8,
        isPaperTexture: false,
        decodedFromLayer: true,
      },
    ],
  };
}

const packFile = (name = 'comic (1).sutg') =>
  ({ name, arrayBuffer: async () => new ArrayBuffer(8) }) as unknown as File;

describe('.sutg brush packs', () => {
  beforeEach(() => {
    storage.brushes = [];
    subToolGroupStoreActions.resetAllGroups();
    parseSutgSqliteNative.mockResolvedValue({
      groupName: 'Comic Pack',
      brushes: [
        entry('Ink', { BrushSize: 12 }),
        entry('Bucket', { FillTolerance: 10 }),
        entry('Pencil', { BrushSize: 8 }),
      ],
    });
  });

  it('is recognized next to .sut and .inkb', () => {
    expect(isBrushPackFileName('Pack.SUTG')).toBe(true);
    expect(isBrushPackFileName('Brush.sut')).toBe(false);
    expect(isSupportedBrushFileName('Pack.sutg')).toBe(true);
  });

  it('keeps brushes in order, skips other tools, and never borrows a neighbour’s tip', async () => {
    const parsed = await parseSutgExtractedData({
      groupName: null,
      brushes: [
        entry('Ink', { BrushSize: 12, BrushUsePatternImage: 1 }),
        entry('Bucket', { FillTolerance: 10 }),
      ],
    }, 'My Pack.sutg');
    expect(parsed.groupName).toBe('My Pack');
    expect(parsed.skippedCount).toBe(1);
    expect(parsed.brushes.map((b) => b.name)).toEqual(['Ink']);
    expect(parsed.brushes[0].desc).toBe('Clip Studio Paint Brush');
  });

  it('imports into its own group; importing again replaces only that group’s brushes', async () => {
    storage.brushes = [{ id: 'mine', name: 'Ink' }];
    const first = await importBrushPack(packFile());
    expect(describeBrushPackImport(first)).toBe(
      'Imported 2 brushes into "Comic Pack" (1 other tools skipped)'
    );
    const second = await importBrushPack(packFile());
    expect(second.groupId).toBe(first.groupId);
    const { groups } = useSubToolGroupStore.getState();
    expect(groups).toHaveLength(1);
    expect(groups[0].brushIds).toEqual(second.brushes.map((b) => b.id));
    expect(storage.brushes.map((b) => b.name)).toEqual(['Ink', 'Ink', 'Pencil']);
    expect(storage.brushes[0].id).toBe('mine');
  });

  it('reports a pack without brushes', async () => {
    parseSutgSqliteNative.mockResolvedValue({
      groupName: 'Fills',
      brushes: [entry('Bucket', { FillTolerance: 10 })],
    });
    await expect(importBrushPack(packFile())).rejects.toThrow('No brushes were found');
    expect(useSubToolGroupStore.getState().groups).toHaveLength(0);
  });
});

describe('renaming saved brush tips', () => {
  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    });
    resetUserTipsCacheForTests();
  });

  it('saves the new name and ignores a blank one', () => {
    const tip = addUserTip({ name: 'Canvas 1', dataUrl: 'data:image/png;base64,AA', source: 'canvas' })!;
    renameUserTip(tip.id, '  Leaf stamp ');
    renameUserTip(tip.id, '   ');
    resetUserTipsCacheForTests();
    expect(getUserTips()).toMatchObject([{ id: tip.id, name: 'Leaf stamp' }]);
  });
});
