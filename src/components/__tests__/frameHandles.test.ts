import { describe, expect, it } from 'vitest';
import type { AnimationCamera, CameraPose, LayerMotion } from '../../types/editor';
import { applyMotionPose, createLayerMotion, getMotionPose, setMotionKey } from '../../utils/layerMotion';
import { getCameraFrame } from '../CameraFrameOverlay';
import { dragFrame, hitTestFrame, type TransformFrame } from '../FrameHandles';
import { dragMotion, getMotionFrame } from '../LayerMotionOverlay';

const camera: AnimationCamera = {
  enabled: true,
  width: 400,
  height: 200,
  keys: [{ frame: 0, x: 500, y: 300, zoom: 2, rotation: 0, easing: 'ease' }],
};
/** Shows 200 × 100 px of the canvas */
const pose: CameraPose = { x: 500, y: 300, zoom: 2, rotation: 0 };
const frame = getCameraFrame(camera, pose);

describe('frame on the canvas', () => {
  it('finds the corners, the rotate handle and the inside, also of a turned frame', () => {
    const hit = (x: number, y: number, f: TransformFrame = frame, viewZoom = 1) =>
      hitTestFrame(f, { x, y }, viewZoom);
    expect(hit(500, 300)).toBe('move');
    expect(hit(605, 355)).toBe('scale');
    expect(hit(400, 250)).toBe('scale');
    expect(hit(500, 222)).toBe('rotate');
    expect(hit(700, 300)).toBeNull();
    // The handles stay the same size on the screen
    expect(hit(605, 355, frame, 4)).toBeNull();
    expect(hit(500, 243, frame, 4)).toBe('rotate');

    // 20 × 10 px on the screen
    expect(hit(500, 300, frame, 0.1)).toBe('move');

    const turned = { ...frame, rotation: 90 };
    expect(hit(450, 400, turned)).toBe('scale');
    expect(hit(578, 300, turned)).toBe('rotate');
    expect(hit(590, 300, turned, 4)).toBeNull();
  });

  it('moves with the pointer, straight with Shift', () => {
    const from = { x: 510, y: 310 };
    const to = { x: 540, y: 320 };
    expect(dragFrame(frame, 'move', from, to, false)).toMatchObject({ dx: 30, dy: 10, factor: 1 });
    expect(dragFrame(frame, 'move', from, to, true)).toMatchObject({ dx: 30, dy: 0 });
  });

  it('gets smaller when a corner is pulled to the center', () => {
    const change = dragFrame(frame, 'scale', { x: 600, y: 350 }, { x: 550, y: 325 }, false);
    expect(change).toEqual({ dx: 0, dy: 0, factor: 0.5, rotation: 0 });
  });

  it('turns with the handle, in steps of 15° with Shift', () => {
    const turn = (x: number, y: number, constrain = false) =>
      dragFrame(frame, 'rotate', { x: 500, y: 200 }, { x, y }, constrain).rotation;
    expect(turn(600, 300)).toBeCloseTo(90);
    expect(turn(400, 300)).toBeCloseTo(-90);
    expect(turn(530, 210, true)).toBe(15);
  });
});

describe('frame of a moving layer', () => {
  const bounds = { x: 100, y: 100, width: 40, height: 80 };
  /** Turns around the middle of the bottom edge */
  const motion: LayerMotion = setMotionKey(
    createLayerMotion('leg', 0, { x: 120, y: 180 }),
    0,
    { x: 50, y: -20, scale: 2, rotation: 90 }
  );
  const legFrame = getMotionFrame(motion, getMotionPose(motion, 0), bounds);

  it('surrounds the drawing where the pose shows it, with a handle on the pivot', () => {
    expect(legFrame).toMatchObject({ x: 170, y: 160, left: -40, top: -160, right: 40, bottom: 0 });
    expect(hitTestFrame(legFrame, { x: 170, y: 160 }, 1)).toBe('pivot');
    expect(hitTestFrame(legFrame, { x: 250, y: 160 }, 1)).toBe('move');
    // Turned by 90° the top is on the right
    expect(hitTestFrame(legFrame, { x: 170 + 160 + 28, y: 160 }, 1)).toBe('rotate');
  });

  it('keeps the layer in place when the pivot is dragged, which follows the pointer', () => {
    const from = { x: 170, y: 160 };
    const to = { x: 330, y: 150 };
    const next = dragMotion(motion, 0, 'pivot', dragFrame(legFrame, 'pivot', from, to, false));
    const nextFrame = getMotionFrame(next, getMotionPose(next, 0), bounds);
    expect(nextFrame.x).toBeCloseTo(330);
    expect(nextFrame.y).toBeCloseTo(150);
    for (const point of [{ x: 100, y: 100 }, { x: 140, y: 180 }]) {
      const before = applyMotionPose(motion, getMotionPose(motion, 0), point);
      const after = applyMotionPose(next, getMotionPose(next, 0), point);
      expect(after.x).toBeCloseTo(before.x);
      expect(after.y).toBeCloseTo(before.y);
    }
  });

  it('changes only the key on its frame', () => {
    const change = { dx: 5, dy: 6, factor: 0.5, rotation: 100 };
    expect(dragMotion(motion, 4, 'move', change).keys).toEqual([
      motion.keys[0],
      { frame: 4, x: 55, y: -14, scale: 1, rotation: 100, easing: 'ease' },
    ]);
  });
});
