import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';
import { useLayerSpecialLayers } from '../useLayerSpecialLayers';

const sync = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));
vi.mock('../../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  syncNativeLayers: sync,
}));

const layer = (id: string, type: LayerItem['type'], parentId: string | null): LayerItem => ({
  id,
  name: id,
  type,
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  parentId,
});

it('copies the layers of inner folders when a frame folder is divided in two', () => {
  const frame: LayerItem = {
    ...layer('frame', 'frame-folder', null),
    comicFrames: [
      {
        id: 'f1',
        layerId: 'frame',
        polygon: [
          { x: 0, y: 0 },
          { x: 400, y: 0 },
          { x: 400, y: 200 },
          { x: 0, y: 200 },
        ],
        borderWidth: 2,
        gutterVertical: 10,
        gutterHorizontal: 10,
        clipChildren: true,
      },
    ],
  };
  const layers = [
    frame,
    layer('speech', 'folder', 'frame'),
    layer('text', 'text', 'speech'),
    layer('balloon', 'vector', 'speech'),
    layer('art', 'raster', 'frame'),
    layer('outside', 'raster', null),
  ];
  const layersRef = { current: layers };
  let api!: ReturnType<typeof useLayerSpecialLayers>;
  const Harness = () => {
    api = useLayerSpecialLayers({
      layersRef,
      activeLayerIdRef: { current: 'art' },
      activeSessionIdRef: { current: 'doc' },
      setLayers: vi.fn(),
    } as unknown as Parameters<typeof useLayerSpecialLayers>[0], vi.fn(), vi.fn());
    return null;
  };
  renderToString(<Harness />);

  const cut = [{ x: 200, y: -10 }, { x: 200, y: 210 }] as const;
  const { divided, layerTreeDelta } = api.divideFrameFolder('frame', cut[0], cut[1], 600, 'split-folders');
  expect(divided).toBe(true);

  const [folder, speech, text, balloon, art, ...rest] = layerTreeDelta!.addedLayers!;
  expect(rest).toEqual([]);
  expect([speech, text, balloon, art].map((l) => l.name)).toEqual(['speech', 'text', 'balloon', 'art']);
  expect([speech.parentId, art.parentId]).toEqual([folder.id, folder.id]);
  expect([text.parentId, balloon.parentId]).toEqual([speech.id, speech.id]);
  // Without a stroke list the balloon keeps its pixels
  expect(balloon.vectorStrokes).toBeUndefined();
  expect(new Set(layersRef.current.map((l) => l.id)).size).toBe(layers.length + 5);
  // The engine copies the pixels of every copied layer
  const { duplicates } = sync.mock.calls[0][3] as { duplicates: [string, string][] };
  expect(duplicates).toEqual([
    ['speech', speech.id],
    ['text', text.id],
    ['balloon', balloon.id],
    ['art', art.id],
  ]);
});
