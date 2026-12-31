import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DocumentTab, LayerItem, TextLayerData } from '../../../types/editor';

const native = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: unknown }>,
  fails: false,
  /** Holds text commits back until it resolves. */
  gate: Promise.resolve(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args: unknown, options?: { headers?: Record<string, string> }) => {
    if (cmd.endsWith('is_active')) return true;
    native.calls.push({ cmd: cmd.replace('native_engine_', ''), args: options?.headers ?? args });
    if (/commit_text_layer|rasterize_layer/.test(cmd)) {
      await native.gate;
      if (native.fails) throw new Error('refused');
    }
    return null;
  },
}));
// Two chunks wide; only the first one has ink
vi.mock('../../../utils/mangaTextEngine', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  computeMangaTextLayout: () => ({ width: 1500, height: 40 }),
  renderMangaTextToCanvas: () => {},
}));

import { documentStoreActions, uiStoreActions, useDocumentStore } from '../../../stores';
import {
  addNativeLayer,
  initNativeEngineBridge,
  nativeUndo,
  syncNativeLayers,
} from '../../../utils/nativeEngineBridge';
import { syncVectorObjectLayerToGrid } from '../../../utils/vectorLayerRenderer';
import { useLayerSpecialLayers } from '../useLayerSpecialLayers';

const textData = (text: string) => ({ text, x: 0, y: 0, fontSize: 20 }) as TextLayerData;
const textLayer = (id: string, data?: TextLayerData): LayerItem => ({
  id,
  name: 'old',
  type: 'text',
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  parentId: null,
  ...(data ? { textData: data } : {}),
});

/** Commands that change the document, without thumbnails and the like. */
const changes = () =>
  native.calls.filter((c) => /layer|dirty_rect/.test(c.cmd) && !c.cmd.includes('thumbnail'));

function unpackCommit(args: unknown) {
  const body = args as Uint8Array;
  const length = new DataView(body.buffer).getUint32(0, true);
  const json = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)));
  return { json, pixels: body.subarray(4 + length) };
}

function mount(layers: LayerItem[]) {
  const layersRef = { current: layers };
  const sessionRef = { current: 'doc' };
  let api!: ReturnType<typeof useLayerSpecialLayers>;
  const addLayer = (_type?: string, _parentId?: string | null, name = '') => {
    const created = { ...textLayer('created'), name };
    layersRef.current = [created, ...layersRef.current];
    return created;
  };
  const Harness = () => {
    api = useLayerSpecialLayers(
      {
        layersRef,
        activeLayerIdRef: { current: 't' },
        activeSessionIdRef: sessionRef,
        dimensionsRef: { current: { width: 4000, height: 4000, dpi: 72 } },
        suppressHistoryDepthRef: { current: 0 },
        setLayers: vi.fn(),
        recordLayerHistory: vi.fn(),
      } as unknown as Parameters<typeof useLayerSpecialLayers>[0],
      addLayer,
      vi.fn()
    );
    return null;
  };
  renderToString(<Harness />);
  return { api, layersRef, sessionRef };
}

beforeEach(async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  vi.stubGlobal('document', {
    createElement: () => {
      let offset = 0;
      return {
        width: 0,
        height: 0,
        getContext: () => ({
          clearRect() {},
          save() {},
          restore() {},
          translate: (x: number) => {
            offset = x;
          },
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            data: new Uint8ClampedArray(w * h * 4).fill(offset === 0 ? 255 : 0),
          }),
        }),
      };
    },
  });
  await initNativeEngineBridge();
  native.calls = [];
});
afterEach(() => {
  native.fails = false;
  native.gate = Promise.resolve();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('sends an edited text and its drawing in one call', async () => {
  const { api } = mount([textLayer('t', textData('old'))]);
  api.upsertTextLayer(textData('new ä 文'), 't');
  await vi.waitFor(() => expect(changes()).not.toEqual([]));
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Nothing may reach the engine before: it would be the state that undo goes back to
  expect(changes().map((c) => c.cmd)).toEqual(['commit_text_layer']);
  const { json, pixels } = unpackCommit(changes()[0].args);
  expect(json).toMatchObject({ docId: 'doc', layerId: 't', name: 'new ä 文' });
  expect(json.textData).toEqual(textData('new ä 文'));
  // The chunk without ink is left out
  expect(json.rects).toHaveLength(1);
  expect(pixels.byteLength).toBe(json.rects[0].width * json.rects[0].height * 4);
});

it('shows the old text again when the engine refuses the new one', async () => {
  native.fails = true;
  const showToast = vi.spyOn(uiStoreActions, 'showToast').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { api, layersRef } = mount([textLayer('t', textData('old'))]);
  api.upsertTextLayer(textData('new'), 't');
  expect(layersRef.current[0].name).toBe('new');
  await vi.waitFor(() => expect(showToast).toHaveBeenCalledOnce());
  expect(layersRef.current[0]).toEqual(textLayer('t', textData('old')));
});

it('returns to the text the engine has when two edits in a row are refused', async () => {
  native.fails = true;
  const showToast = vi.spyOn(uiStoreActions, 'showToast').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { api, layersRef } = mount([textLayer('t', textData('old'))]);
  api.upsertTextLayer(textData('second'), 't');
  api.upsertTextLayer(textData('third'), 't');
  await vi.waitFor(() => expect(showToast).toHaveBeenCalledTimes(2));
  expect(layersRef.current[0]).toEqual(textLayer('t', textData('old')));
});

/** Lets text commits and rasterizing wait until the returned function is called. */
function holdEngine() {
  let open = () => {};
  native.gate = new Promise((resolve) => {
    open = resolve;
  });
  return () => open();
}
const sent = () =>
  native.calls.map((c) => c.cmd).filter((c) => /commit|sync|rasterize|undo|add_layer/.test(c));
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

it('sends everything that follows a text edit in the order it was called', async () => {
  const release = holdEngine();
  const { api, layersRef } = mount([textLayer('t', textData('old'))]);
  void syncNativeLayers('doc', layersRef.current);
  api.upsertTextLayer(textData('new'), 't');
  void syncNativeLayers('doc', layersRef.current);
  void addNativeLayer('doc', textLayer('later'));
  void syncNativeLayers('doc', layersRef.current);
  api.rasterizeLayer('t');
  void nativeUndo('doc');
  await settle();
  expect(sent()).toEqual(['sync_layers', 'commit_text_layer']);
  release();
  await vi.waitFor(() =>
    expect(sent().slice(2)).toEqual(['sync_layers', 'add_layer', 'sync_layers', 'rasterize_layer', 'undo'])
  );
});

it('commits a new text before an edit that follows at once', async () => {
  const { api } = mount([]);
  const { id } = api.upsertTextLayer(textData('first'));
  api.upsertTextLayer(textData('second'), id);
  await vi.waitFor(() => expect(changes()).toHaveLength(3));
  const texts = changes().slice(1).map((c) => unpackCommit(c.args).json.textData.text);
  expect(texts).toEqual(['first', 'second']);
});

it('sends the old text again after a refused edit, also from another tab', async () => {
  native.fails = true;
  vi.spyOn(uiStoreActions, 'showToast').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const release = holdEngine();
  const old = textLayer('t', textData('old'));
  const { api, layersRef, sessionRef } = mount([old]);
  api.upsertTextLayer(textData('new'), 't');
  documentStoreActions.setDocuments([{ id: 'doc', layers: layersRef.current } as unknown as DocumentTab]);
  void syncNativeLayers('doc', layersRef.current);
  sessionRef.current = 'other';
  layersRef.current = [];
  release();
  await vi.waitFor(() => expect(sent()).toEqual(['commit_text_layer', 'sync_layers', 'sync_layers']));
  const [stored] = useDocumentStore.getState().documents;
  expect(stored.layers[0]).toEqual(old);
  expect(changes()[2].args).toMatchObject({ layers: [{ textData: textData('old') }] });
  expect(layersRef.current).toEqual([]);
  useDocumentStore.reset();
});

it('makes a layer editable again when the engine cannot rasterize it', async () => {
  native.fails = true;
  const showToast = vi.spyOn(uiStoreActions, 'showToast').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { api, layersRef } = mount([textLayer('t', textData('old'))]);
  api.rasterizeLayer('t');
  await vi.waitFor(() => expect(showToast).toHaveBeenCalledOnce());
  expect(layersRef.current[0]).toMatchObject({ type: 'text', textData: textData('old') });
});

it('adds a new text with its drawing', async () => {
  const { api } = mount([textLayer('t', textData('old'))]);
  api.upsertTextLayer(textData('first'));
  await vi.waitFor(() =>
    expect(changes().map((c) => c.cmd)).toEqual(['sync_layers', 'commit_text_layer'])
  );
  expect(changes()[0].args).toMatchObject({ recordHistory: false });
  expect(unpackCommit(changes()[1].args).json).toMatchObject({ layerId: 'created', name: 'first' });
});

it('rasterizes a text layer in one undo step and keeps its pixels', async () => {
  const { api, layersRef } = mount([textLayer('t', textData('old'))]);
  expect(api.rasterizeLayer('t')).toBe(true);
  await vi.waitFor(() => expect(changes()).not.toEqual([]));
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(changes()).toEqual([{ cmd: 'rasterize_layer', args: { docId: 'doc', layerId: 't' } }]);
  expect(layersRef.current[0].type).toBe('raster');
  expect(layersRef.current[0].textData).toBeUndefined();
});

it('draws the text of a collaborator without an undo step', async () => {
  const dims = { width: 4000, height: 4000, dpi: 72 };
  await syncVectorObjectLayerToGrid(textLayer('t', textData('theirs')), dims, 'doc');
  expect(changes().map((c) => c.cmd)).toEqual(['clear_layer', 'ingest_dirty_rect']);
  expect(changes()[0].args).toMatchObject({ recordHistory: false });
  expect(changes()[1].args).toMatchObject({ 'x-record-history': '0' });
});
