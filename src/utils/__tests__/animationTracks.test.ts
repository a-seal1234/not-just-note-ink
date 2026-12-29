import { describe, expect, it } from 'vitest';
import type { LayerItem } from '../../types/editor';
import {
  buildCelVisibilityOverrides,
  createDefaultAnimationTimeline,
  isActiveLayerHiddenOnEmptyFrame,
  sanitizeLoadedAnimationTimeline,
} from '../animationEngine';
import {
  addCelTrack,
  getCelTrackRows,
  getCelTracksSignature,
  selectCelTrack,
} from '../animationTracks';
import { planCelFolder } from '../celFolder';

const layer = (id: string): LayerItem => ({
  id,
  name: id,
  type: 'raster',
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  collapsed: false,
  parentId: null,
});

const start = () => {
  const layers = [layer('b'), layer('a')];
  const timeline = { ...createDefaultAnimationTimeline([]), cels: { 0: 'a', 1: 'b' } };
  return addCelTrack(layers, timeline)!;
};

describe('rows of cels', () => {
  it('puts the old cels into a folder and adds an empty row above it', () => {
    const { layers, timeline, activeLayerId } = start();
    const rows = getCelTrackRows(timeline, layers);

    expect(rows.map((row) => row.cels)).toEqual([{}, { 0: 'a', 1: 'b' }]);
    expect(activeLayerId).toBe(timeline.trackId);
    expect(layers[0].id).toBe(timeline.trackId);
    expect(layers.filter((l) => l.parentId === rows[1].id).map((l) => l.id)).toEqual(['b', 'a']);
    expect(planCelFolder(layers, timeline)).toMatchObject({ id: timeline.trackId, members: [] });
  });

  it('shows a cel of every row at once', () => {
    const { timeline } = start();
    const both = { ...timeline, cels: { 0: 'c' } };

    expect(buildCelVisibilityOverrides(both, 0)).toEqual({ a: true, b: false, c: true });
    expect(isActiveLayerHiddenOnEmptyFrame({ ...both, currentFrame: 1 }, 'a', [])).toBe(true);
  });

  it('selects a row without changing any cels, and keeps rows through saving', () => {
    const { layers, timeline } = start();
    const other = getCelTrackRows(timeline, layers)[1].id;
    const selected = selectCelTrack(timeline, other);

    expect(selected.cels).toEqual({ 0: 'a', 1: 'b' });
    expect(getCelTracksSignature(selected)).toBe(getCelTracksSignature(timeline));
    expect(sanitizeLoadedAnimationTimeline(selected)).toMatchObject({
      trackId: other,
      otherTracks: [{ id: timeline.trackId, cels: {} }],
    });
  });

  it('leaves out a row whose folder was deleted', () => {
    const { layers, timeline } = start();
    const without = layers.filter((l) => l.id !== timeline.trackId);

    expect(getCelTrackRows(timeline, without)).toHaveLength(1);
  });
});
