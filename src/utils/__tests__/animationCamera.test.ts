import { describe, expect, it } from 'vitest';
import type { AnimationCamera, AnimationEasing, CameraPose } from '../../types/editor';
import {
  createAnimationCamera,
  getActiveCamera,
  getCameraFlattenView,
  getCameraPose,
  getCameraView,
  resizeCameraPicture,
  sanitizeAnimationCamera,
  setCameraKey,
  transformCameraForResize,
} from '../animationCamera';
import { clampKeyFrame, moveKey, removeKey } from '../animationKeys';
import {
  createDefaultAnimationTimeline,
  createDisabledAnimationTimelineMarker,
  parkLoadedAnimationTimeline,
  restoreParkedAnimationTimeline,
  sanitizeLoadedAnimationTimeline,
} from '../animationEngine';
import { getCameraFrame } from '../../components/CameraFrameOverlay';
import { canvasToScreen } from '../canvasUtils';
import { sanitizeAnimationTimeline } from '../collabSyncUtils';

const canvas = { width: 1000, height: 500 };

/** Corners of the picture on the canvas, clockwise from the top left */
function getCameraCorners(camera: AnimationCamera, pose: CameraPose) {
  const { left, top, right, bottom } = getCameraFrame(camera, pose);
  const rad = (pose.rotation * Math.PI) / 180;
  return [
    [left, top],
    [right, top],
    [right, bottom],
    [left, bottom],
  ].map(([x, y]) => ({
    x: pose.x + x * Math.cos(rad) - y * Math.sin(rad),
    y: pose.y + x * Math.sin(rad) + y * Math.cos(rad),
  }));
}

/** From the whole canvas on F1 to a point at 4× on F11 */
function zoomIn(easing: AnimationEasing = 'linear'): AnimationCamera {
  const camera = setCameraKey(createAnimationCamera(canvas), 0, { easing }, canvas);
  return setCameraKey(camera, 10, { x: 800, y: 100, zoom: 4, rotation: 90 }, canvas);
}

describe('camera movement', () => {
  it('shows the whole canvas until something is changed', () => {
    const camera = createAnimationCamera(canvas);
    expect(getCameraPose(camera, 0)).toEqual({ x: 500, y: 250, zoom: 1, rotation: 0 });
    expect(getCameraFlattenView(camera, 7, canvas, canvas)).toEqual({
      ...canvas,
      camera: { panX: 500, panY: 250, zoom: 1, rotation: -0, flipX: false, flipY: false },
    });
    expect(getActiveCamera({ camera })).toBe(camera);
    expect(getActiveCamera({ camera: { ...camera, enabled: false } })).toBeNull();
    expect(getActiveCamera({})).toBeNull();
  });

  it('stays at the first and last key outside of them', () => {
    const camera = { ...zoomIn(), keys: zoomIn().keys.map((k) => ({ ...k, frame: k.frame + 5 })) };
    expect(getCameraPose(camera, 0)).toEqual(getCameraPose(camera, 5));
    expect(getCameraPose(camera, 99)).toMatchObject({ x: 800, y: 100, zoom: 4, rotation: 90 });
  });

  it('zooms by the same factor every frame, with the corners on straight lines', () => {
    const camera = zoomIn();
    const zooms = Array.from({ length: 11 }, (_, f) => getCameraPose(camera, f).zoom);
    for (let f = 1; f < zooms.length; f++) {
      expect(zooms[f] / zooms[f - 1]).toBeCloseTo(4 ** 0.1, 6);
    }

    const still = { ...camera, keys: camera.keys.map((key) => ({ ...key, rotation: 0 })) };
    const corner = (f: number) => getCameraCorners(still, getCameraPose(still, f))[0];
    const [from, mid, to] = [corner(0), corner(5), corner(10)];
    expect((mid.x - from.x) * (to.y - from.y)).toBeCloseTo((mid.y - from.y) * (to.x - from.x), 4);
  });

  it('keeps a point in place that both keys show at the same place', () => {
    // The top left corner of the picture is at 0,0 on both keys
    let camera = setCameraKey(createAnimationCamera(canvas), 0, { easing: 'ease' }, canvas);
    camera = setCameraKey(camera, 10, { x: 100, y: 50, zoom: 5 }, canvas);
    for (let f = 0; f <= 10; f++) {
      const corner = getCameraCorners(camera, getCameraPose(camera, f))[0];
      expect(corner.x).toBeCloseTo(0, 6);
      expect(corner.y).toBeCloseTo(0, 6);
    }
  });

  it('follows the easing of the key it comes from', () => {
    const turn = (easing: AnimationEasing, frame: number) => getCameraPose(zoomIn(easing), frame).rotation;
    expect(turn('linear', 5)).toBeCloseTo(45);
    expect(turn('ease', 5)).toBeCloseTo(45);
    expect(turn('ease', 1)).toBeLessThan(turn('linear', 1));
    expect(turn('ease', 9)).toBeGreaterThan(turn('linear', 9));
    expect(turn('ease-in', 5)).toBeLessThan(45);
    expect(turn('ease-out', 5)).toBeGreaterThan(45);
    expect(turn('hold', 9)).toBe(0);
    expect(turn('hold', 10)).toBe(90);
  });
});

describe('camera keys', () => {
  it('adds a key where the camera already is, and changes an existing one', () => {
    const camera = zoomIn('ease-in');
    const pose = getCameraPose(camera, 4);
    const added = setCameraKey(camera, 4, {}, canvas);
    expect(added.keys.map((k) => k.frame)).toEqual([0, 4, 10]);
    expect(added.keys[1]).toEqual({ frame: 4, easing: 'ease-in', ...pose });

    const changed = setCameraKey(added, 4, { x: 5000, zoom: 0 }, canvas);
    expect(changed.keys).toHaveLength(3);
    expect(changed.keys[1]).toMatchObject({ x: 1000, y: pose.y, zoom: 0.02 });
  });

  it('adds a key before the first one', () => {
    const camera = moveKey(createAnimationCamera(canvas), 0, 8, 24);
    expect(setCameraKey(camera, 2, { x: 1 }, canvas).keys.map((k) => k.frame)).toEqual([2, 8]);
  });

  it('moves a key only between its neighbors and inside the timeline', () => {
    const camera = setCameraKey(zoomIn(), 5, {}, canvas);
    expect(clampKeyFrame(camera, 5, 99, 24)).toBe(9);
    expect(clampKeyFrame(camera, 5, -3, 24)).toBe(1);
    expect(clampKeyFrame(camera, 10, 99, 24)).toBe(23);
    expect(moveKey(camera, 5, 7, 24).keys.map((k) => k.frame)).toEqual([0, 7, 10]);
    expect(moveKey(camera, 0, -4, 24)).toBe(camera);
  });

  it('never deletes the last key', () => {
    const camera = removeKey(zoomIn(), 0);
    expect(camera.keys.map((k) => k.frame)).toEqual([10]);
    expect(removeKey(camera, 10)).toBe(camera);
    expect(removeKey(camera, 3)).toBe(camera);
  });
});

describe('camera and canvas', () => {
  it('shows the same part after a change of the picture size and back', () => {
    const camera = createAnimationCamera({ width: 3840, height: 2160 });
    const uhd = { width: 3840, height: 2160 };
    const hd = resizeCameraPicture(camera, { width: 1920, height: 1080 }, uhd);
    expect(getCameraCorners(hd, getCameraPose(hd, 0))).toEqual(
      getCameraCorners(camera, getCameraPose(camera, 0))
    );
    const portrait = resizeCameraPicture(hd, { width: 1080, height: 1920 }, uhd);
    const [topLeft, , bottomRight] = getCameraCorners(portrait, getCameraPose(portrait, 0));
    expect(topLeft.y).toBeCloseTo(0);
    expect(bottomRight.y).toBeCloseTo(2160);
    expect(resizeCameraPicture(portrait, uhd, uhd).keys[0].zoom).toBeCloseTo(1);
  });

  it('stays on the same part of the drawing when the canvas is cropped or scaled', () => {
    const key = (camera: AnimationCamera) => camera.keys[1];
    const cropped = transformCameraForResize(
      zoomIn(), { width: 700, height: 500 }, false, -200, 0, 0.7, 1
    );
    expect(key(cropped)).toMatchObject({ x: 600, y: 100, zoom: 4, rotation: 90 });
    const doubled = transformCameraForResize(
      zoomIn(), { width: 2000, height: 1000 }, true, 0, 0, 2, 2
    );
    expect(key(doubled)).toMatchObject({ x: 1600, y: 200, zoom: 2 });
    expect(doubled).toMatchObject({ width: 1000, height: 500 });
  });

  it('gives a view that puts the corners of the picture into the corners of the box', () => {
    const camera = zoomIn();
    const pose = getCameraPose(camera, 3);
    const view = getCameraView(camera, pose, canvas, { center: { x: 400, y: 300 }, width: 200 });
    const corners = getCameraCorners(camera, pose).map(({ x, y }) =>
      canvasToScreen(x, y, view.pan, view.zoom, view.rotation, { ...canvas, dpi: 72 })
    );
    const expected = [[300, 250], [500, 250], [500, 350], [300, 350]];
    corners.forEach((corner, i) => {
      expect(corner.x).toBeCloseTo(expected[i][0], 6);
      expect(corner.y).toBeCloseTo(expected[i][1], 6);
    });
  });
});

describe('camera from a file or another person', () => {
  it('drops broken keys, sorts the rest and refuses a camera without any', () => {
    const [first, second] = zoomIn().keys;
    const camera = sanitizeAnimationCamera({
      width: 1e9,
      height: 720.4,
      keys: [second, null, { ...first, x: NaN }, { ...first, easing: 'bounce' }, { frame: 3 }],
    });
    expect(camera).toEqual({
      enabled: true,
      width: 20000,
      height: 720,
      keys: [{ ...first, easing: 'linear' }, second],
    });
    expect(sanitizeAnimationCamera({ width: 1, height: 1, keys: [] })).toBeUndefined();
    expect(sanitizeAnimationCamera('camera')).toBeUndefined();
  });

  it('survives saving, sharing and turning the timeline off', () => {
    const camera = { ...zoomIn(), enabled: false };
    const timeline = { ...createDefaultAnimationTimeline(), camera };
    const loaded = sanitizeLoadedAnimationTimeline(JSON.parse(JSON.stringify(timeline)));
    expect(loaded?.camera).toEqual(camera);
    expect(sanitizeAnimationTimeline(JSON.parse(JSON.stringify(timeline)))?.camera).toEqual(camera);
    expect(sanitizeLoadedAnimationTimeline(createDefaultAnimationTimeline())).not.toHaveProperty(
      'camera'
    );

    parkLoadedAnimationTimeline('doc', createDisabledAnimationTimelineMarker(timeline));
    const restored = restoreParkedAnimationTimeline('doc', createDefaultAnimationTimeline(), []);
    expect(restored.camera).toEqual(camera);
  });
});
