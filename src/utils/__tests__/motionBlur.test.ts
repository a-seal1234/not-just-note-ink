import { describe, expect, it } from 'vitest';
import type {
  AnimationCamera,
  AnimationTimeline,
  LayerItem,
  LayerMotion,
  LayerType,
} from '../../types/editor';
import { createAnimationCamera, setCameraKey } from '../animationCamera';
import { createDefaultAnimationTimeline } from '../animationEngine';
import { createLayerMotion, setMotionKey } from '../layerMotion';
import {
  MAX_MOMENTS,
  SHUTTER_ANGLES,
  getMotionBlurMoments,
  type MotionBlurShot,
} from '../motionBlur';

const canvas = { width: 1000, height: 500 };

const layer = (id: string, parentId: string | null = null, type = 'raster') =>
  ({ id, name: id, type: type as LayerType, visible: true, parentId }) as LayerItem;

const layers = [layer('folder', null, 'group'), layer('ball', 'folder'), layer('sky')];

/** Evenly from F1 to F11 */
function move(layerId: string, pose: { x?: number; scale?: number; rotation?: number }): LayerMotion {
  const motion = createLayerMotion(layerId, 0, { x: 500, y: 250 });
  motion.keys[0].easing = 'linear';
  return setMotionKey(motion, 10, pose);
}

function moments(
  parts: { motions?: LayerMotion[]; camera?: AnimationCamera },
  frame: number,
  angle: number = SHUTTER_ANGLES.normal,
  picture = canvas,
  isHidden?: (id: string) => boolean,
  bounds?: MotionBlurShot['bounds']
) {
  const timeline: AnimationTimeline = { ...createDefaultAnimationTimeline(), ...parts };
  const shot = { timeline, layers, canvas, picture, shutterAngle: angle, bounds };
  return getMotionBlurMoments(shot, frame, isHidden);
}

describe('motion blur', () => {
  it('spreads the moments evenly around the frame while the shutter is open', () => {
    // 40 px per frame, of which the shutter sees the middle 20
    const taken = moments({ motions: [move('sky', { x: 400 })] }, 5);
    const xs = taken.map(({ layerPoses }) => layerPoses.sky.x);
    expect(xs).toHaveLength(10);
    expect(xs[0]).toBeCloseTo(191);
    expect(xs[9]).toBeCloseTo(209);
    expect(xs.reduce((sum, x) => sum + x, 0) / 10).toBeCloseTo(200);
    expect(taken[0]).not.toHaveProperty('view');
    // Twice as long, twice as many
    expect(moments({ motions: [move('sky', { x: 400 })] }, 5, SHUTTER_ANGLES.strong)).toHaveLength(20);
  });

  it('takes a single picture of what stands still', () => {
    const sky = move('sky', { x: 400 });
    expect(moments({}, 5)).toEqual([]);
    expect(moments({ motions: [sky] }, 11)).toEqual([]);
    expect(moments({ motions: [sky] }, 5, SHUTTER_ANGLES.off)).toEqual([]);
    expect(moments({ motions: [createLayerMotion('sky', 0, { x: 0, y: 0 })] }, 5)).toEqual([]);
    expect(moments({ camera: createAnimationCamera(canvas) }, 5)).toEqual([]);
    // Hidden, in a hidden folder, deleted
    expect(moments({ motions: [sky] }, 5, 180, canvas, (id) => id === 'sky')).toEqual([]);
    expect(moments({ motions: [move('ball', { x: 400 })] }, 5, 180, canvas, (id) => id === 'folder')).toEqual([]);
    expect(moments({ motions: [move('gone', { x: 400 })] }, 5)).toEqual([]);
  });

  it('takes as many pictures as the fastest movement in the finished frame needs', () => {
    const count = (motions: LayerMotion[], picture = canvas) => moments({ motions }, 5, 180, picture).length;
    expect(count([move('sky', { x: 100 }), move('ball', { x: 400 })])).toBe(10);
    // In a folder that moves along or the other way
    expect(count([move('folder', { x: 400 }), move('ball', { x: 400 })])).toBe(20);
    expect(count([move('folder', { x: -400 }), move('ball', { x: 400 })])).toBe(10);
    // Half the size
    expect(count([move('sky', { x: 400 })], { width: 500, height: 250 })).toBe(5);
    // The corners go around a circle of 559 px, 9° of it while the shutter is open
    expect(count([move('sky', { rotation: 180 })])).toBe(Math.ceil((559.02 * Math.PI) / 20 / 2));
    expect(count([move('sky', { rotation: 3600 })])).toBe(MAX_MOMENTS);
  });

  it('counts only the way of what is drawn and can be seen', () => {
    const turning = [move('sky', { rotation: 3600 })];
    const drawn = (x: number, y: number, width: number, height: number) =>
      moments({ motions: turning }, 5, 180, canvas, undefined, new Map([['sky', { x, y, width, height }]]));
    // 5 px around the pivot, half a turn while the shutter is open
    expect(drawn(497, 246, 6, 8)).toHaveLength(8);
    // Far outside of the picture it is not worth more than the corners of the picture
    expect(drawn(-90000, 0, 10, 10)).toHaveLength(MAX_MOMENTS);
    const slow = move('sky', { rotation: 90 });
    const count = (bounds?: MotionBlurShot['bounds']) =>
      moments({ motions: [slow] }, 5, 180, canvas, undefined, bounds).length;
    expect(count(new Map([['sky', { x: -90000, y: 0, width: 10, height: 10 }]]))).toBe(count());
  });

  it('follows the camera', () => {
    let camera = setCameraKey(createAnimationCamera(canvas), 0, { easing: 'linear' }, canvas);
    camera = setCameraKey(camera, 10, { x: 900 }, canvas);
    const taken = moments({ camera, motions: [move('sky', { x: 400 })] }, 5);
    expect(taken.map(({ view }) => view?.camera.panX)).toEqual(
      Array.from({ length: 10 }, (_, i) => expect.closeTo(309 - 2 * i, 6))
    );
    // The sky stays in the middle of the picture, everything else passes by
    expect(taken[0].layerPoses.sky.x).toBeCloseTo(191);
  });

  it('does not mix two shots at a cut', () => {
    let camera = setCameraKey(createAnimationCamera(canvas), 0, { easing: 'hold' }, canvas);
    camera = setCameraKey(camera, 5, { x: 900, easing: 'hold' }, canvas);
    for (const frame of [4, 5, 6]) expect(moments({ camera }, frame, SHUTTER_ANGLES.strong)).toEqual([]);
    // Something that moves meanwhile sees only the new shot
    const views = moments({ camera, motions: [move('sky', { x: 400 })] }, 5).map(({ view }) => view?.camera.panX);
    expect(new Set(views).size).toBe(1);
  });
});
