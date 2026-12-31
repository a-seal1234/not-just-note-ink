import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ComicFrame, DocumentTab, LayerItem, TextLayerData, VectorStroke } from '../../../types/editor';

const native = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  /** Holds drawings and undo steps back until it resolves. */
  gate: Promise.resolve(),
  undoResult: null as unknown,
  /** A layer that refuses to be drawn */
  locked: '',
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    if (cmd.endsWith('is_active')) return true;
    native.calls.push({ cmd: cmd.replace(/^native_(engine_)?/, ''), args });
    if (/rasterize_vector_layer|image_op|fill_color|undo|duplicate_layer|resize_canvas/.test(cmd)) await native.gate;
    if (native.locked && cmd.endsWith('rasterize_vector_layer') && args.layerId === native.locked) {
      throw new Error('Target layer is locked');
    }
    return cmd.endsWith('_undo') ? native.undoResult : null;
  },
}));

import { useDocumentLifecycle, type UseDocumentLifecycleParams } from '../../../components/DocumentLifecycleManager';
import { recoveryService, type DocumentManifest } from '../../../services/recoveryService';
import { documentStoreActions, useDocumentStore } from '../../../stores';
import { runLayerTreeDiffStep, type LayerTreeDiffSender } from '../../../utils/collabLayerTreeDiff';
import { registerLayerTreeFlusher } from '../../../utils/collabLayerTreeFlush';
import { serializeLayerForWire } from '../../../utils/collabSyncUtils';
import {
  initNativeEngineBridge,
  nativeRasterizeVectorLayer,
  runSerializedNativeCollabOp,
  syncNativeLayers,
} from '../../../utils/nativeEngineBridge';
import { strokeListChange } from '../../../utils/vectorEngine';
import { useDrawingHistory } from '../../drawing/useDrawingHistory';
import { useLayerCollabSync } from '../useLayerCollabSync';
import { useLayerCrud } from '../useLayerCrud';
import { useLayerEffects } from '../useLayerEffects';
import { useLayerResize } from '../useLayerResize';

const dims = { width: 1000, height: 1000, dpi: 72 };
const layer = (id: string, type: LayerItem['type'], content: Partial<LayerItem>): LayerItem => ({
  id,
  name: id,
  type,
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  parentId: null,
  ...content,
});
const stroke = (_id: string, x: number) =>
  ({ vecNum: 0, name: _id, baseWidth: 4, knots: [{ x, y: 20, width: 4 }], bounds: { minX: x, minY: 20, maxX: x, maxY: 20 } }) as VectorStroke;
const layers = () => [
  layer('text', 'text', { textData: { text: 'words', x: 10, y: 20, fontSize: 20 } as TextLayerData }),
  layer('lines', 'vector', { vectorStrokes: [stroke('a', 10)] }),
  layer('frames', 'frame-folder', {
    comicFrames: [{ id: 'f', layerId: 'frames', polygon: [{ x: 10, y: 20 }], borderWidth: 2 } as ComicFrame],
  }),
  layer('art', 'raster', {}),
];

function mount(list = layers()) {
  const layersRef = { current: list };
  const dimensionsRef = { current: dims };
  const activeLayerIdRef = { current: 'art' };
  const activeSessionIdRef = { current: 'doc' };
  const setLayers = vi.fn();
  let api!: ReturnType<typeof useDocumentLifecycle>;
  let history!: ReturnType<typeof useDrawingHistory>;
  let edit!: ReturnType<typeof useLayerResize> &
    ReturnType<typeof useLayerEffects> &
    ReturnType<typeof useLayerCrud> &
    ReturnType<typeof useLayerCollabSync>;
  const Harness = () => {
    const ctx = {
      dimensions: dims,
      dimensionsRef,
      activeSessionIdRef,
      layers: layersRef.current,
      layersRef,
      activeLayerId: 'art',
      activeLayerIdRef,
      defaultToneFrequencyRef: { current: 60 },
      setLayers,
      setActiveLayerId: vi.fn(),
      recordLayerHistory: vi.fn(),
    } as unknown as Parameters<typeof useLayerResize>[0];
    const resize = useLayerResize(ctx);
    edit = {
      ...resize,
      ...useLayerEffects(ctx, { updateLayerThumbnail: vi.fn() }),
      ...useLayerCrud(ctx),
      ...useLayerCollabSync(ctx),
    };
    history = useDrawingHistory({
      activeSessionId: 'doc',
      activeLayerId: 'art',
      dimensionsRef,
      activeLayerIdRef,
      layersRef,
      isDrawingRef: { current: false },
      lastStrokeEndRef: { current: null },
      abortActiveStrokeRef: { current: () => {} },
    } as unknown as Parameters<typeof useDrawingHistory>[0]);
    api = useDocumentLifecycle({
      layers: layersRef.current,
      activeLayerId: 'art',
      ...resize,
      runAfterHistory: history.runAfterHistory,
      resetZoomAndCenter: vi.fn(),
      showToast: vi.fn(),
    } as unknown as UseDocumentLifecycleParams);
    return null;
  };
  renderToString(<Harness />);
  return { api, history, edit, layersRef, activeSessionIdRef, setLayers };
}

const places = (list: Partial<LayerItem>[]) => ({
  text: list.find((l) => l.textData)?.textData,
  knot: list.find((l) => l.vectorStrokes)?.vectorStrokes?.[0].knots[0],
  corner: list.find((l) => l.comicFrames)?.comicFrames?.[0].polygon[0],
});
/** Keeps the engine waiting until the returned function is called. */
function holdEngine() {
  let open = () => {};
  native.gate = new Promise((resolve) => {
    open = resolve;
  });
  return open;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const resizeCall = () => native.calls.find((c) => c.cmd === 'resize_canvas')!;

beforeEach(async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  native.calls = [];
  native.gate = Promise.resolve();
  native.undoResult = null;
  native.locked = '';
  documentStoreActions.setDocuments([{ id: 'doc', dimensions: dims } as unknown as DocumentTab]);
  documentStoreActions.setActiveDocumentId('doc');
  documentStoreActions.setDimensions(dims, 'doc');
  await initNativeEngineBridge();
});
afterEach(() => {
  useDocumentStore.reset();
  vi.unstubAllGlobals();
});

it('moves text, strokes and frames with a crop, in the app and in the engine step', async () => {
  const { api, layersRef, setLayers } = mount();
  const art = layersRef.current[3];
  api.handleResizeCanvas({ width: 1200, height: 1100, offsetX: 100, offsetY: 50 });
  await vi.waitFor(() => expect(resizeCall()).toBeDefined());

  const moved = {
    text: expect.objectContaining({ x: 110, y: 70, fontSize: 20 }),
    knot: expect.objectContaining({ x: 110, y: 70, width: 4 }),
    corner: { x: 110, y: 70 },
  };
  const contents = resizeCall().args.contents as Array<Partial<LayerItem> & { layerId: string }>;
  expect(places(contents)).toEqual(moved);
  expect(contents.map((c) => c.layerId)).toEqual(['text', 'lines', 'frames']);
  expect(places(layersRef.current)).toEqual(moved);
  expect(layersRef.current[3]).toBe(art);
  expect(setLayers).toHaveBeenCalledWith(layersRef.current);
  // No second step and nothing drawn again
  expect(native.calls.filter((c) => /sync_layers|rasterize|commit|ingest|clear/.test(c.cmd))).toEqual([]);
});

it('scales font size, line width and frames with the content', async () => {
  const { api, layersRef } = mount();
  api.handleResizeCanvas({ width: 2000, height: 2000, scaleContent: true });
  await vi.waitFor(() => expect(resizeCall()).toBeDefined());
  expect(places(layersRef.current)).toEqual({
    text: expect.objectContaining({ x: 20, y: 40, fontSize: 40 }),
    knot: expect.objectContaining({ x: 20, y: 40, width: 8 }),
    corner: { x: 20, y: 40 },
  });
});

it('sends nothing when the place stays the same', async () => {
  const { api, layersRef, setLayers } = mount();
  const before = layersRef.current;
  api.handleResizeCanvas({ width: 1200, height: 1000, anchor: 'top-left' });
  await vi.waitFor(() => expect(resizeCall()).toBeDefined());
  expect(resizeCall().args.contents).toEqual([]);
  expect(layersRef.current).toBe(before);
  expect(setLayers).not.toHaveBeenCalled();
});

it('resizes after the strokes before it and before the layer list after it', async () => {
  const open = holdEngine();
  const { api, layersRef } = mount();
  const drawn = [stroke('a', 10), stroke('b', 30)];
  void nativeRasterizeVectorLayer('lines', [], true, 'doc', { before: drawn.slice(0, 1), after: drawn });
  layersRef.current[1].vectorStrokes = drawn;
  api.handleResizeCanvas({ width: 1200, height: 1000, offsetX: 100, offsetY: 0 });
  void syncNativeLayers('doc', layersRef.current);
  await settle();
  const sent = () => native.calls.map((c) => c.cmd).filter((c) => /resize|sync_layers|rasterize/.test(c));
  expect(sent()).toEqual(['rasterize_vector_layer']);
  open();
  await vi.waitFor(() => expect(sent()).toEqual(['rasterize_vector_layer', 'resize_canvas', 'sync_layers']));
  const contents = resizeCall().args.contents as Partial<LayerItem>[];
  expect(contents[1].vectorStrokes!.map((s) => s.knots[0].x)).toEqual([110, 130]);
});

/** Records what goes out to the collaborators, who know the present layers. */
function joinRoom(layersRef: { current: LayerItem[] }) {
  const sent: unknown[][] = [];
  const sender = new Proxy(
    {},
    { get: (_, name) => (...args: unknown[]) => sent.push([name, ...args]) }
  ) as LayerTreeDiffSender;
  const session = {
    isLive: () => true,
    canMutate: () => true,
    sourceRef: { current: layersRef.current },
    wireRef: { current: layersRef.current.map(serializeLayerForWire) },
  };
  const unregister = registerLayerTreeFlusher((next, options) =>
    runLayerTreeDiffStep(next, session, sender, options)
  );
  /** The regular comparison after a render */
  const render = () => runLayerTreeDiffStep([...layersRef.current], session, sender);
  return { sent, render, unregister };
}

it('leaves moving the content to the collaborators', () => {
  const { api, layersRef } = mount();
  const { sent, render, unregister } = joinRoom(layersRef);
  // A change that is not sent yet still goes out
  layersRef.current = layersRef.current.map((l) => (l.id === 'art' ? { ...l, name: 'new' } : l));
  api.handleResizeCanvas({ width: 1200, height: 1000, offsetX: 100, offsetY: 0 });
  render();
  unregister();
  expect(sent.map(([name]) => name)).toEqual(['sendLayerRename']);
});

it('sends an undone stroke to the collaborators before the resize', () => {
  const { api, layersRef } = mount();
  const lines = layersRef.current[1];
  lines.vectorStrokes = [stroke('a', 10), stroke('b', 30)];
  const { sent, render, unregister } = joinRoom(layersRef);
  // An undo changes the layer in place
  lines.vectorStrokes = lines.vectorStrokes.slice(0, 1);
  api.handleResizeCanvas({ width: 1200, height: 1000, offsetX: 100, offsetY: 0 });
  render();
  unregister();
  expect(sent).toEqual([['sendLayerUpdate', 'lines', { vectorStrokes: [stroke('a', 10)] }]]);
});

it('resizes what a running undo leaves, and a second time after that', async () => {
  const open = holdEngine();
  const { api, history, layersRef } = mount();
  const [kept, undone] = [stroke('a', 10), stroke('b', 30)];
  layersRef.current[1].vectorStrokes = [kept, undone];
  const before = { width: 800, height: 1000, dpi: 72 };
  native.undoResult = {
    doc: { id: 'doc', dimensions: before, layers: [], history: { entries: [], index: 0 } },
    layersChanged: false,
    dimensionsChanged: true,
    changedLayerIds: ['lines'],
    strokeChanges: [{ layerId: 'lines', change: strokeListChange([kept, undone], [kept]) }],
  };
  history.undo();
  await settle();
  api.handleResizeCanvas({ width: 1000, height: 1000, anchor: 'right' });
  api.handleResizeCanvas({ width: 1100, height: 1000, anchor: 'right' });
  await settle();
  expect(resizeCall()).toBeUndefined();
  open();
  const resizes = () => native.calls.filter((c) => c.cmd === 'resize_canvas').map((c) => c.args);
  await vi.waitFor(() => expect(resizes()).toHaveLength(2));
  const strokes = resizes().map((r) => (r.contents as Partial<LayerItem>[])[1].vectorStrokes!);
  expect(strokes.map((list) => list.map((s) => [s.name ?? s.vecNum, s.knots[0].x]))).toEqual([
    [['a', 210]],
    [['a', 310]],
  ]);
  expect(layersRef.current[1].vectorStrokes).toHaveLength(1);
  expect(useDocumentStore.getState().dimensions.width).toBe(1100);
});

it('leaves another document alone when the tab changes during an undo', async () => {
  const open = holdEngine();
  const { api, history } = mount();
  history.undo();
  await settle();
  api.handleResizeCanvas({ width: 1200, height: 1000 });
  documentStoreActions.setActiveDocumentId('other');
  open();
  await settle();
  expect(resizeCall()).toBeUndefined();
});

type Edit = ReturnType<typeof mount>['edit'];
const colored = { layerColorEnabled: true };
it.each<[string, (edit: Edit) => void, Partial<LayerItem>]>([
  ['a conversion', (e) => e.convertLayer('art', 'gray'), { expressionColor: 'gray' }],
  ['a baked layer colour', (e) => e.applyLayerColorPermanently('art'), { layerColorEnabled: false }],
  ['a tone in a selection', (e) => e.toggleTone('art', {} as never), { toneEnabled: true }],
  ['a change of a collaborator', (e) => e.applyRemoteLayerUpdate('art', { name: 'peer' }), { name: 'peer' }],
])('keeps the moved content when %s ends after the resize', async (_, change, own) => {
  const open = holdEngine();
  const { api, edit } = mount(layers().map((l) => (l.id === 'art' ? { ...l, ...colored } : l)));
  if (own.name) void runSerializedNativeCollabOp(() => native.gate);
  change(edit);
  await settle();
  api.handleResizeCanvas({ width: 1200, height: 1100, offsetX: 100, offsetY: 50 });
  open();
  const syncs = () => native.calls.filter((c) => c.cmd === 'sync_layers');
  await vi.waitFor(() => expect(syncs()).toHaveLength(1));
  const list = syncs()[0].args.layers as LayerItem[];
  expect(places(list)).toMatchObject({ text: { x: 110, y: 70 }, knot: { x: 110 }, corner: { x: 110 } });
  expect(list[3]).toMatchObject(own);
  const order = native.calls.map((c) => c.cmd);
  expect(order.indexOf('sync_layers')).toBeGreaterThan(order.indexOf('resize_canvas'));
});

it('draws the strokes where an own resize during that of a collaborator puts them', async () => {
  const open = holdEngine();
  const { api, edit } = mount();
  const first = { width: 1200, height: 1000, offsetX: 100, offsetY: 0 };
  edit.resizeCanvas({ ...dims, width: 1200 }, first);
  await settle();
  api.handleResizeCanvas({ ...first, width: 1300 });
  open();
  const drawn = () => native.calls.find((c) => c.cmd === 'rasterize_vector_layer');
  await vi.waitFor(() => expect(drawn()).toBeDefined());
  const sync = native.calls.find((c) => c.cmd === 'sync_layers')!;
  expect(places(sync.args.layers as LayerItem[])).toMatchObject({ text: { x: 210 }, knot: { x: 210 } });
  expect(JSON.stringify(drawn()!.args)).toContain('"x":210');
});

it('sends a late change to its own document after a change of tab', async () => {
  const open = holdEngine();
  const { edit, layersRef, activeSessionIdRef } = mount();
  edit.convertLayer('art', 'gray');
  await settle();
  documentStoreActions.setDocuments([
    { id: 'doc', dimensions: dims, layers: layersRef.current } as unknown as DocumentTab,
  ]);
  activeSessionIdRef.current = 'other';
  layersRef.current = [layer('elsewhere', 'raster', {})];
  open();
  await vi.waitFor(() => expect(native.calls.some((c) => c.cmd === 'sync_layers')).toBe(true));
  const { args } = native.calls.find((c) => c.cmd === 'sync_layers')!;
  expect((args.layers as LayerItem[]).map((l) => l.id)).toEqual(['text', 'lines', 'frames', 'art']);
});

it('copies a folder in one call, before a resize that follows', async () => {
  const open = holdEngine();
  const { api, edit } = mount([
    layer('folder', 'folder', {}),
    ...layers().map((l) => ({ ...l, parentId: 'folder' })),
  ]);
  edit.duplicateLayer('folder');
  await settle();
  api.handleResizeCanvas({ width: 1200, height: 1000, offsetX: 100, offsetY: 0 });
  open();
  await settle();
  const sent = native.calls.filter((c) => /duplicate|sync_layers|resize_canvas/.test(c.cmd));
  expect(sent.map((c) => c.cmd)).toEqual(['sync_layers', 'resize_canvas']);
  const sources = (sent[0].args.duplicates as [string, string][]).map(([source]) => source);
  expect(sources).toEqual(['text', 'lines', 'art']);
  expect(sent[1].args.contents).toHaveLength(6);
});

it('draws the other layers of a collaborator when one is locked', async () => {
  const { edit, layersRef } = mount([
    layer('locked', 'vector', { locked: true, vectorStrokes: [stroke('a', 10)] }),
    layer('open', 'vector', { vectorStrokes: [stroke('b', 10)] }),
  ]);
  native.locked = 'locked';
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  edit.applyRemoteLayerTree(
    layersRef.current.map((l) => serializeLayerForWire({ ...l, vectorStrokes: [stroke('c', 40)] }))
  );
  await settle();
  const drawn = native.calls.filter((c) => c.cmd === 'rasterize_vector_layer');
  expect(drawn.map((c) => c.args.layerId)).toEqual(['locked', 'open']);
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});

it('removes a mask in the engine when a collaborator deletes it', async () => {
  const masked = () => [layer('a', 'raster', { hasMask: true }), layer('b', 'raster', { hasMask: true })];
  const removed = () =>
    native.calls.filter((c) => /remove_mask|sync_layers/.test(c.cmd)).map((c) => c.args.layerId ?? c.cmd);
  const { edit, layersRef } = mount(masked());
  const without = { ...layersRef.current[0], hasMask: false };
  edit.applyRemoteLayerTree([without, layersRef.current[1]].map((l) => serializeLayerForWire(l)));
  await settle();
  expect(layersRef.current.map((l) => Boolean(l.hasMask))).toEqual([false, true]);
  expect(removed()).toEqual(['a', 'sync_layers']);
  const call = native.calls.find((c) => c.cmd === 'remove_mask')!;
  expect(call.args).toMatchObject({ applyToRaster: false, recordHistory: false });
});

it('writes a recovery checkpoint with the moved content after a resize and after its undo', async () => {
  const { api, history, layersRef } = mount();
  const old = layersRef.current;
  await recoveryService.initSession('doc', () => ({ layers: layersRef.current }) as DocumentManifest);
  const checkpoints = () =>
    native.calls
      .filter((c) => c.cmd === 'recovery_checkpoint')
      .map((c) => places((JSON.parse(c.args.manifestJson as string) as DocumentManifest).layers).text?.x);
  api.handleResizeCanvas({ width: 1200, height: 1100, offsetX: 100, offsetY: 50 });
  await vi.waitFor(() => expect(checkpoints()).toEqual([110]), 2000);
  const order = native.calls.map((c) => c.cmd);
  expect(order.indexOf('recovery_checkpoint')).toBeGreaterThan(order.indexOf('resize_canvas'));

  native.undoResult = {
    doc: { id: 'doc', dimensions: dims, layers: old, history: { entries: [], index: 0 } },
    layersChanged: true,
    dimensionsChanged: true,
    changedLayerIds: ['text'],
  };
  history.undo();
  await vi.waitFor(() => expect(checkpoints()).toEqual([110, 10]), 2000);
  await recoveryService.closeSession('doc');
});
