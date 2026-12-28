import { describe, expect, it } from 'vitest';
import { createFolderLayer } from '../../hooks/layerManager/layerTreeOps';
import type { AnimationTimeline, LayerItem } from '../../types/editor';
import { createDefaultAnimationTimeline } from '../animationEngine';
import { addCelLayer, createCelFolder, planCelFolder } from '../celFolder';

const layer = (id: string, props: Partial<LayerItem> = {}): LayerItem => ({
  id,
  name: id,
  type: 'raster',
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  parentId: null,
  ...props,
});

const timeline = (cels: string[], props: Partial<AnimationTimeline> = {}): AnimationTimeline => ({
  ...createDefaultAnimationTimeline(),
  cels: Object.fromEntries(cels.map((id, frame) => [frame, id])),
  ...props,
});

const tree = (layers: LayerItem[]) =>
  layers.map((l) => (l.parentId ? `${l.parentId}/${l.id}` : l.id));

describe('cel folder', () => {
  it('collects the cels that are next to each other, with what is clipped to them', () => {
    const layers = [
      layer('ink'),
      layer('three'),
      layer('shade', { clipped: true }),
      layer('two'),
      layer('sketch'),
      layer('one'),
      layer('layer-bg'),
    ];
    const folder = planCelFolder(layers, timeline(['one', 'two', 'three', 'layer-bg']));
    folder.id = 'cels';
    // `one` is below another layer, so it would come out on top of it
    expect(tree(createCelFolder(layers, folder))).toEqual([
      'ink',
      'cels',
      'cels/three',
      'cels/shade',
      'cels/two',
      'sketch',
      'one',
      'layer-bg',
    ]);
  });

  it('adds new cels to the folder with the others', () => {
    let layers = [layer('ink'), layer('one'), layer('layer-bg')];
    const folder = planCelFolder(layers, timeline(['one']));
    expect(folder.members).toEqual(['one']);
    layers = addCelLayer(layers, layer('two'), folder);
    expect(tree(layers)).toEqual([
      'ink',
      folder.id,
      `${folder.id}/two`,
      `${folder.id}/one`,
      'layer-bg',
    ]);

    const next = planCelFolder(layers, timeline(['one', 'two']));
    expect(next).toEqual({ id: folder.id, name: folder.name, members: [] });
    layers = addCelLayer(layers, layer('three'), next);
    expect(tree(layers).slice(0, 3)).toEqual(['ink', folder.id, `${folder.id}/three`]);
  });

  it('keeps folders that are cels together', () => {
    const layers = [createFolderLayer('two', 'Two'), layer('line', { parentId: 'two' }), layer('one')];
    const folder = planCelFolder(layers, timeline(['one', 'two']));
    expect(tree(createCelFolder(layers, folder))).toEqual([
      folder.id,
      `${folder.id}/two`,
      'two/line',
      `${folder.id}/one`,
    ]);
  });

  it('starts a folder on top when there is nothing to collect', () => {
    const layers = [layer('ink')];
    const folder = planCelFolder(layers, timeline([]));
    expect(folder.members).toEqual([]);
    expect(tree(addCelLayer(layers, layer('one'), folder))).toEqual([
      folder.id,
      `${folder.id}/one`,
      'ink',
    ]);
    expect(tree(addCelLayer(layers, layer('one'), null))).toEqual(['one', 'ink']);
  });

  it('uses the folder of the nearest cel that one can draw in', () => {
    const layers = [
      createFolderLayer('a', 'A'),
      layer('one', { parentId: 'a' }),
      createFolderLayer('b', 'B'),
      layer('two', { parentId: 'b' }),
    ];
    const cels = ['one', 'two'];
    expect(planCelFolder(layers, timeline(cels)).id).toBe('a');
    expect(planCelFolder(layers, timeline(cels, { currentFrame: 5 })).id).toBe('b');

    const hidden = layers.map((l) => (l.id === 'b' ? { ...l, visible: false } : l));
    expect(planCelFolder(hidden, timeline(cels, { currentFrame: 5 })).id).toBe('a');

    // The drawings of a symbol are not cels
    const symbols = [{ layerId: 'a', keys: [] }];
    expect(planCelFolder(layers, timeline(cels, { symbols })).id).toBe('b');
  });
});
