import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DocumentTab, LayerItem } from '../../../types/editor';

vi.mock('react', async (importOriginal) =>
  (await import('../../../utils/__tests__/hookRunner')).mockReact(await importOriginal())
);
const native = vi.hoisted(() => ({
  /** The document as Rust has it, with the pixels of its layers */
  layers: [] as Array<{ id: string; pixels?: string } & Record<string, unknown>>,
  activeId: null as unknown,
  made: Promise.resolve(),
  slow: Promise.resolve(),
  isClipboardEmpty: false,
}));
const document = (activeLayerId = 'art') => ({ id: 'doc', layers: native.layers.map((l) => ({ ...l })), activeLayerId });
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args: Record<string, unknown>, options?: { headers: Record<string, string> }) => {
    if (cmd.endsWith('is_active')) return true;
    if (/selection_paste|move_to_new_layer|import_image_layer/.test(cmd)) {
      if (native.isClipboardEmpty) return null;
      const id = (args.newLayerId as string) ?? options!.headers['x-layer-id'];
      const at = cmd.endsWith('import_image_layer') ? 0 : native.layers.findIndex((l) => l.id === 'art');
      const parentId = at ? native.layers[at].parentId : null;
      native.layers.splice(at, 0, { id, name: 'made', type: 'raster', parentId, pixels: 'ink' });
      native.activeId = id;
      const doc = document(id);
      await native.made;
      return doc;
    }
    if (cmd.endsWith('rasterize_vector_layer')) await native.slow;
    if (cmd.endsWith('reorder_layers')) {
      // As in Rust: layers that the order leaves out go to the bottom
      const place = (l: { id: string }) => (args.orderedIds as string[]).indexOf(l.id) >>> 0;
      native.layers.sort((a, b) => place(a) - place(b));
    }
    if (cmd.endsWith('add_layer')) {
      native.layers.splice(args.insertIndex as number, 0, args.layer as LayerItem & Record<string, unknown>);
    }
    if (cmd.endsWith('sync_layers')) {
      native.activeId = args.activeLayerId ?? native.activeId;
      const pixels = new Map(native.layers.map((l) => [l.id, l.pixels]));
      native.layers = (args.layers as LayerItem[]).map((l) => ({ ...l, pixels: pixels.get(l.id) }));
    }
    if (/(reorder|sync)_layers|add_layer/.test(cmd)) return document();
    if (cmd.endsWith('_undo')) {
      native.layers = native.layers.filter((l) => l.name !== 'made');
      return { doc: document(), layersChanged: true };
    }
    return null;
  },
}));

import { useDocumentStore } from '../../../stores';
import { insertLayerFromSnapshot } from '../../../utils/layerSnapshot';
import {
  addNativeLayer,
  initNativeEngineBridge,
  nativeRasterizeVectorLayer,
  nativeSelectionMoveToNewLayer,
  reorderNativeLayers,
  syncNativeLayers,
  nativeUndo,
} from '../../../utils/nativeEngineBridge';
import { renderHook, resetHooks } from '../../../utils/__tests__/hookRunner';
import { useLayerClipboard } from '../useLayerClipboard';

const layer = (id: string, parentId: string | null = null) =>
  ({ id, name: id, type: id.startsWith('folder') ? 'folder' : 'raster', parentId }) as LayerItem;
const ids = (layers: Array<{ id: string }>) => layers.map((l) => (/^(raster|layer)-/.test(l.id) ? 'new' : l.id));
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function mount() {
  resetHooks();
  const layers = [layer('top'), layer('folder'), layer('art', 'folder'), layer('paper')];
  native.layers = layers.map((l) => ({ ...l, pixels: l.id }));
  const ctx = {
    layersRef: { current: layers },
    activeLayerIdRef: { current: 'art' },
    activeSessionIdRef: { current: 'doc' as string | null },
    dimensionsRef: { current: { width: 400, height: 400 } },
    defaultToneFrequencyRef: { current: 60 },
    setLayers: vi.fn(),
    setActiveLayerId: vi.fn(),
  };
  const api = renderHook(() => useLayerClipboard(ctx as unknown as Parameters<typeof useLayerClipboard>[0]));
  const png = { name: 'a.png', arrayBuffer: async () => new ArrayBuffer(4) } as File;
  const make = {
    paste: async () => (await api.pasteLayer()).layerId!,
    'import an image': async () => (await api.importImageFileAsLayer(png)).id,
    'move a selection': async () => {
      const doc = await nativeSelectionMoveToNewLayer('layer-1', 'art', 'doc');
      return api.adoptEngineLayer(doc!, 'layer-1')!.id;
    },
  };
  return { ...ctx, api, make };
}
/** Keeps the answer of the engine back until the returned function is called. */
function holdAnswer() {
  let release = () => {};
  native.made = new Promise((resolve) => {
    release = resolve;
  });
  return () => release();
}

beforeEach(async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  native.made = Promise.resolve();
  native.slow = Promise.resolve();
  native.isClipboardEmpty = false;
  await initNativeEngineBridge();
});
afterEach(() => {
  vi.unstubAllGlobals();
  useDocumentStore.reset();
});

const ways = ['paste', 'import an image', 'move a selection'] as const;

it.each(ways)('%s: keeps an edit that is made before the engine answers', async (way) => {
  const release = holdAnswer();
  const { layersRef, make, setLayers, setActiveLayerId } = mount();
  const made = make[way]();
  await settle();
  layersRef.current = [
    { ...layersRef.current[0], name: 'renamed' },
    ...layersRef.current.slice(1),
    layer('added'),
  ];
  // Sent before the app knows the new layer, which Rust would delete with its pixels
  void syncNativeLayers('doc', layersRef.current, 'art');
  release();
  const id = await made;
  await settle();
  const order =
    way === 'import an image'
      ? ['new', 'top', 'folder', 'art', 'paper', 'added']
      : ['top', 'folder', 'new', 'art', 'paper', 'added'];
  expect(ids(layersRef.current)).toEqual(order);
  expect(layersRef.current.find((l) => l.id === 'top')?.name).toBe('renamed');
  expect(ids(native.layers)).toEqual(order);
  expect(native.layers.find((l) => l.id === id)?.pixels).toBe('ink');
  expect(native.activeId).toBe(id);
  expect(setLayers).toHaveBeenCalledWith(layersRef.current);
  expect(setActiveLayerId).toHaveBeenCalledWith(id);
});

it('does not bring back a new layer that the user deletes afterwards', async () => {
  const { layersRef, make } = mount();
  const id = await make.paste();
  await settle();
  layersRef.current = layersRef.current.filter((l) => l.id !== id);
  await syncNativeLayers('doc', layersRef.current, 'art');
  expect(ids(native.layers)).toEqual(['top', 'folder', 'art', 'paper']);
});

it('does not bring back a new layer after an undo that was waiting for it', async () => {
  const release = holdAnswer();
  const { layersRef, make } = mount();
  const before = layersRef.current;
  const made = make.paste();
  await settle();
  void nativeUndo('doc');
  void syncNativeLayers('doc', before, 'art');
  release();
  await made;
  await settle();
  expect(ids(native.layers)).toEqual(['top', 'folder', 'art', 'paper']);
});

it('adds the layer to its own document after a change of tab', async () => {
  const release = holdAnswer();
  const { layersRef, activeSessionIdRef, make, setLayers, setActiveLayerId } = mount();
  const made = make.paste();
  await settle();
  const other = [layer('elsewhere')];
  useDocumentStore.setState({ documents: [{ id: 'doc', layers: layersRef.current } as unknown as DocumentTab] });
  activeSessionIdRef.current = 'other';
  layersRef.current = other;
  release();
  const id = await made;
  expect(layersRef.current).toBe(other);
  expect(setLayers).not.toHaveBeenCalled();
  expect(setActiveLayerId).not.toHaveBeenCalled();
  const [doc] = useDocumentStore.getState().documents;
  expect(ids(doc.layers)).toEqual(['top', 'folder', 'new', 'art', 'paper']);
  expect(doc).toMatchObject({ activeLayerId: id, isDirty: true });
});

it('changes nothing when there is nothing to paste', async () => {
  native.isClipboardEmpty = true;
  const { api, layersRef } = mount();
  const before = layersRef.current;
  expect((await api.pasteLayer()).success).toBe(false);
  expect(layersRef.current).toBe(before);
});

it('finds a place when the layers around the new one are gone or moved', () => {
  const snapshot = [layer('top'), layer('folder'), layer('new', 'folder'), layer('art', 'folder'), layer('paper')];
  const place = (list: LayerItem[]) => insertLayerFromSnapshot(list, snapshot, 'new');
  expect(ids(place([layer('top'), layer('folder'), layer('paper')]))).toEqual(['top', 'folder', 'new', 'paper']);
  expect(ids(place([layer('art'), layer('folder'), layer('b', 'folder')]))).toEqual(['art', 'folder', 'new', 'b']);
  const [, inRoot] = place([layer('top'), layer('paper')]);
  expect(inRoot).toMatchObject({ id: 'new', parentId: null });
  expect(place([])).toHaveLength(1);
  const known = [layer('new')];
  expect(place(known)).toBe(known);
});

it.each<[string, string[], () => Promise<unknown>]>([
  ['a reorder', ['paper', 'top', 'folder', 'art'], () => reorderNativeLayers('doc', ['paper', 'top', 'folder', 'art'])],
  ['a layer above', ['added', 'top', 'folder', 'art', 'paper'], () => addNativeLayer('doc', layer('added'), 0)],
  ['a layer below', ['top', 'folder', 'art', 'added', 'paper'], () => addNativeLayer('doc', layer('added'), 3)],
])('gives the engine the same order as the app with %s during a paste', async (_, order, send) => {
  const release = holdAnswer();
  const { layersRef, make } = mount();
  const known = new Map([...layersRef.current, layer('added')].map((l) => [l.id, l]));
  const made = make.paste();
  await settle();
  layersRef.current = order.map((id) => known.get(id)!);
  void send();
  release();
  await made;
  await settle();
  expect(ids(layersRef.current)).toContain('new');
  expect(ids(native.layers)).toEqual(ids(layersRef.current));
});

it('keeps the order when two layers are added during a paste', async () => {
  const release = holdAnswer();
  const { layersRef, make } = mount();
  const [top, ...rest] = layersRef.current;
  const made = make['import an image']();
  await settle();
  layersRef.current = [layer('x'), layer('y'), top, ...rest];
  void addNativeLayer('doc', layer('x'), 0);
  void addNativeLayer('doc', layer('y'), 1);
  release();
  await made;
  await settle();
  expect(ids(layersRef.current)).toEqual(['x', 'y', 'new', 'top', 'folder', 'art', 'paper']);
  expect(ids(native.layers)).toEqual(ids(layersRef.current));
});

it('leaves a list alone that is sent after the app has the new layer, even if it waits', async () => {
  const release = holdAnswer();
  const { layersRef, make } = mount();
  const before = layersRef.current;
  const made = make.paste();
  await settle();
  // Something slow that waits behind the paste
  let finish = () => {};
  native.slow = new Promise((resolve) => (finish = () => resolve()));
  void nativeRasterizeVectorLayer('art', [], false, 'doc');
  void syncNativeLayers('doc', before, 'art');
  release();
  const id = await made;
  layersRef.current = layersRef.current.filter((l) => l.id !== id);
  void syncNativeLayers('doc', layersRef.current, 'art');
  void addNativeLayer('doc', layer('added'), 2);
  finish();
  await settle();
  expect(ids(native.layers)).toEqual(['top', 'folder', 'added', 'art', 'paper']);
});
