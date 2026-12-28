import { describe, expect, it } from 'vitest';
import type { AnimationTimeline, LayerItem, LayerMotion, LayerType } from '../../types/editor';
import {
  createDefaultAnimationTimeline,
  createDisabledAnimationTimelineMarker,
  parkLoadedAnimationTimeline,
  restoreParkedAnimationTimeline,
  sanitizeLoadedAnimationTimeline,
} from '../animationEngine';
import { sanitizeAnimationTimeline } from '../collabSyncUtils';
import {
  applyMotionPose,
  createLayerMotion,
  getCanvasPoses,
  getCarrierLayerIds,
  getLayerPoses,
  getMotionPose,
  sanitizeLayerMotions,
  setMotionKey,
  setMotionPivot,
  transformMotionsForResize,
} from '../layerMotion';

function layer(id: string, parentId: string | null = null, extra: Partial<LayerItem> = {}): LayerItem {
  return {
    id,
    name: id,
    type: 'raster' as LayerType,
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId,
    ...extra,
  };
}

/** From its place on F1 to 100 px right, twice as large and turned on F11 */
function slide(layerId = 'ball'): LayerMotion {
  const motion = createLayerMotion(layerId, 0, { x: 50, y: 60 });
  motion.keys[0].easing = 'linear';
  return setMotionKey(motion, 10, { x: 100, scale: 2, rotation: 90 });
}

describe('movement of a layer', () => {
  it('changes nothing until it has a second key', () => {
    const motion = createLayerMotion('ball', 5, { x: 50, y: 60 });
    expect(getMotionPose(motion, 0)).toEqual({ x: 0, y: 0, scale: 1, rotation: 0 });
    expect(applyMotionPose(motion, getMotionPose(motion, 9), { x: 7, y: 8 })).toEqual({ x: 7, y: 8 });
  });

  it('goes from key to key and stays at the last one', () => {
    expect(getMotionPose(slide(), 5)).toEqual({ x: 50, y: 0, scale: 1.5, rotation: 45 });
    expect(getMotionPose(slide(), 99)).toEqual({ x: 100, y: 0, scale: 2, rotation: 90 });
    const eased = { ...slide(), keys: slide().keys.map((k) => ({ ...k, easing: 'hold' as const })) };
    expect(getMotionPose(eased, 9).x).toBe(0);
  });

  it('adds a key where the layer already is', () => {
    const added = setMotionKey(slide(), 4, {});
    expect(added.keys.map((k) => k.frame)).toEqual([0, 4, 10]);
    expect(getMotionPose(added, 4)).toEqual(getMotionPose(slide(), 4));
    expect(setMotionKey(slide(), 10, { scale: 0 }).keys[1].scale).toBe(0.01);
  });

  it('keeps the layer in place on every key when the pivot moves', () => {
    const before = slide();
    const after = setMotionPivot(before, { x: -20, y: 300 });
    expect(after).toMatchObject({ pivotX: -20, pivotY: 300 });
    for (const frame of [0, 10]) {
      const a = applyMotionPose(before, getMotionPose(before, frame), { x: 12, y: 34 });
      const b = applyMotionPose(after, getMotionPose(after, frame), { x: 12, y: 34 });
      expect(b.x).toBeCloseTo(a.x);
      expect(b.y).toBeCloseTo(a.y);
    }
  });

  it('stays on the drawing when the canvas is cropped or scaled', () => {
    const [cropped] = transformMotionsForResize([slide()], false, -10, 20, 1, 1);
    expect(cropped).toMatchObject({ pivotX: 40, pivotY: 80, keys: slide().keys });
    const [doubled] = transformMotionsForResize([slide()], true, 0, 0, 2, 2);
    expect(doubled).toMatchObject({ pivotX: 100, pivotY: 120 });
    expect(doubled.keys[1]).toMatchObject({ x: 200, scale: 2, rotation: 90 });
  });
});

describe('layers that move together', () => {
  // Top to bottom, like in the layers panel
  const layers = [
    layer('ink'),
    layer('shade', null, { clipped: true }),
    layer('body', null, { type: 'folder' }),
    layer('arm', 'body'),
    layer('sleeve', 'body', { clipped: true }),
    layer('hand', 'body'),
    layer('paper'),
  ];
  const carriers = (id: string) => [...getCarrierLayerIds(layers, [id])].sort();

  it('are the folders of a layer and what it is clipped to', () => {
    expect(carriers('ink')).toEqual(['ink']);
    expect(carriers('shade')).toEqual(['body', 'shade']);
    expect(carriers('arm')).toEqual(['arm', 'body']);
    expect(carriers('sleeve')).toEqual(['body', 'hand', 'sleeve']);
    expect(carriers('gone')).toEqual([]);
  });

  it('are shown where they were drawn while one draws on them', () => {
    const motions = [slide('body'), slide('hand'), slide('ink')];
    const timeline: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      currentFrame: 5,
      motions,
    };
    const shown = (activeId: string, selected: LayerMotion | null = null, tl = timeline) =>
      Object.keys(getCanvasPoses(tl, layers, [activeId], selected)).sort();
    expect(shown('paper')).toEqual(['body', 'hand', 'ink']);
    expect(shown('arm')).toEqual(['hand', 'ink']);
    expect(shown('sleeve')).toEqual(['ink']);
    expect(shown('arm', null, { ...timeline, isPlaying: true })).toEqual(['body', 'hand', 'ink']);
    expect(shown('arm', motions[0])).toEqual(['body', 'hand', 'ink']);

    // A drag on the canvas is shown right away
    const draft = setMotionKey(motions[0], 5, { x: -7 });
    expect(getCanvasPoses(timeline, layers, ['arm'], draft).body).toEqual({
      x: -7, y: 0, scale: 1.5, rotation: 45, pivotX: 50, pivotY: 60,
    });
    expect(getCanvasPoses(createDefaultAnimationTimeline(), layers, ['arm'], null)).toEqual({});
  });
});

describe('motions from a file or another person', () => {
  it('drops what is broken and keeps one motion per layer', () => {
    const [first, second] = slide().keys;
    expect(
      sanitizeLayerMotions([
        { ...slide(), keys: [second, null, { ...first, y: '1' }, { ...first, easing: 'bounce' }] },
        { ...slide('no-keys'), keys: [] },
        { ...slide('no-pivot'), pivotX: null },
        { ...slide(''), layerId: '' },
        'motion',
        { ...slide('short'), keys: [{ frame: 2.2, x: 1, y: 2 }] },
      ])
    ).toEqual([
      { ...slide(), keys: [{ ...first, easing: 'linear' }, second] },
      { ...slide('short'), keys: [{ frame: 2, x: 1, y: 2, scale: 1, rotation: 0, easing: 'linear' }] },
    ]);
    expect(sanitizeLayerMotions(undefined)).toBeUndefined();
    // Different from no list at all: every motion was deleted
    expect(sanitizeLayerMotions([])).toEqual([]);
  });

  it('survive saving, sharing and turning the timeline off', () => {
    const timeline = { ...createDefaultAnimationTimeline(), motions: [slide()] };
    const copy = () => JSON.parse(JSON.stringify(timeline));
    expect(sanitizeLoadedAnimationTimeline(copy())?.motions).toEqual([slide()]);
    expect(sanitizeAnimationTimeline(copy())?.motions).toEqual([slide()]);
    expect(sanitizeLoadedAnimationTimeline(createDefaultAnimationTimeline())).not.toHaveProperty(
      'motions'
    );

    parkLoadedAnimationTimeline('doc', createDisabledAnimationTimelineMarker(timeline));
    const restored = restoreParkedAnimationTimeline('doc', createDefaultAnimationTimeline(), []);
    expect(restored.motions).toEqual([slide()]);
  });

  it('give the engine a pose with the pivot', () => {
    expect(getLayerPoses([slide()], 10)).toEqual({
      ball: { x: 100, y: 0, scale: 2, rotation: 90, pivotX: 50, pivotY: 60 },
    });
    expect(getLayerPoses(undefined, 3)).toEqual({});
  });
});
