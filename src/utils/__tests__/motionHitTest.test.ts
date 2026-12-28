import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../types/editor';
import { createDefaultAnimationTimeline } from '../animationEngine';
import { applyMotionPose, createLayerMotion, setMotionKey, undoMotionPose } from '../layerMotion';
import { findMotionAt } from '../motionHitTest';
import type { NativeLayerPoint } from '../nativeEngineBridge';

const getPainted = vi.hoisted(() => vi.fn());
vi.mock('../nativeEngineBridge', async (original) => ({
  ...(await original<typeof import('../nativeEngineBridge')>()),
  getPaintedNativeLayers: getPainted,
}));

const layer = (id: string, parentId: string | null = null, extra: Partial<LayerItem> = {}): LayerItem => ({
  id,
  name: id,
  type: 'raster',
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  parentId,
  ...extra,
});
const folder = (id: string, parentId: string | null = null) => layer(id, parentId, { type: 'folder' });
const at = { x: 0, y: 0 };

/** Moved by `x` on every frame */
const moved = (layerId: string, x: number, scale = 1, rotation = 0) =>
  setMotionKey(createLayerMotion(layerId, 0, at), 0, { x, scale, rotation });

const layers = [
  layer('rain'),
  folder('arm'),
  folder('hand', 'arm'),
  layer('open', 'hand'),
  layer('fist', 'hand'),
  layer('sleeve', 'arm'),
  layer('pupil', null, { clipped: true }),
  layer('eye'),
];
const timeline: AnimationTimeline = {
  ...createDefaultAnimationTimeline(),
  motions: [moved('arm', 100, 2), moved('hand', 10, 1, 90), moved('pupil', 5)],
  symbols: [{ layerId: 'hand', keys: [{ frame: 0, drawing: 'open', easing: 'hold' }] }],
};
/** Clicks where these layers are painted */
const click = (...painted: string[]) => {
  getPainted.mockImplementation(async (points: NativeLayerPoint[]) =>
    points.map((p) => p.layerId).filter((id) => painted.includes(id))
  );
  return findMotionAt(timeline, layers, 'doc', { x: 120, y: 40 }, 4);
};

describe('clicking a moving part', () => {
  beforeEach(() => {
    getPainted.mockReset();
  });

  it('looks for its paint where it was drawn', async () => {
    await click();
    const points: NativeLayerPoint[] = getPainted.mock.calls[0][0];
    expect(points.map((p) => p.layerId)).toEqual(['rain', 'open', 'sleeve', 'pupil', 'eye']);
    const place = (id: string) => points.find((p) => p.layerId === id)!;
    expect(place('rain')).toEqual({ layerId: 'rain', x: 120, y: 40, radius: 4 });
    // The arm is twice as large and 100 px further right
    expect(place('sleeve')).toMatchObject({ x: 10, y: 20, radius: 2 });
    // In it, the hand is 10 px further right and turned
    expect(place('open').x).toBeCloseTo(20);
    expect(place('open').y).toBeCloseTo(0);
    expect(place('pupil')).toMatchObject({ x: 115, y: 40 });
  });

  it('takes the innermost motion of the topmost drawing', async () => {
    expect(await click('open', 'sleeve')).toBe('hand');
    expect(await click('sleeve', 'eye')).toBe('arm');
    // What doesn't move is no obstacle
    expect(await click('rain', 'sleeve')).toBe('arm');
    expect(await click('rain', 'eye')).toBeNull();
    expect(await click()).toBeNull();
  });

  it('finds clipped paint only where it can be seen', async () => {
    expect(await click('pupil')).toBeNull();
    expect(await click('pupil', 'eye')).toBe('pupil');
  });

  it('reverses a pose', () => {
    const motion = createLayerMotion('arm', 0, { x: 30, y: 40 });
    const pose = { x: 12, y: -7, scale: 1.7, rotation: 33 };
    const place = applyMotionPose(motion, pose, { x: 5, y: 9 });
    const back = undoMotionPose(motion, pose, place);
    expect(back.x).toBeCloseTo(5);
    expect(back.y).toBeCloseTo(9);
  });
});
