import type {
  AnimationCamera,
  AnimationCameraKey,
  AnimationEasing,
  AnimationTimeline,
  CameraPose,
  CanvasDimensions,
} from '../types/editor';
import type { NativeFlattenView } from './nativeEngineBridge';
import { clamp, getEasing, getMovement, isNumber, putKey, sanitizeKeys } from './animationKeys';
import { MAX_CANVAS_DIM } from './canvasResizeCrop';

export const MIN_CAMERA_ZOOM = 0.02;
export const MAX_CAMERA_ZOOM = 32;
export const MIN_CAMERA_SIZE = 16;
export const MAX_CAMERA_SIZE = MAX_CANVAS_DIM;

const MAX_ROTATION = 36_000;

type Size = Pick<CanvasDimensions, 'width' | 'height'>;

/** A camera that shows the whole canvas, so that turning it on changes nothing yet. */
export function createAnimationCamera(canvas: Size): AnimationCamera {
  return {
    enabled: true,
    width: canvas.width,
    height: canvas.height,
    keys: [
      { frame: 0, x: canvas.width / 2, y: canvas.height / 2, zoom: 1, rotation: 0, easing: 'ease' },
    ],
  };
}

export function getActiveCamera(
  timeline: Pick<AnimationTimeline, 'camera'> | null | undefined
): AnimationCamera | null {
  const camera = timeline?.camera;
  return camera?.enabled && camera.keys.length > 0 ? camera : null;
}

/**
 * Where the camera is on a frame. The visible size changes by the same factor every frame, which
 * looks like a steady zoom, and the center follows it so that the corners of the picture move in
 * straight lines and a point that both keys show at the same place stays there.
 */
export function getCameraPose(camera: AnimationCamera, frame: number): CameraPose {
  const { from, to, t } = getMovement(camera, frame);
  const ratio = from.zoom / to.zoom;
  const s = Math.abs(ratio - 1) < 1e-4 ? t : (1 - ratio ** t) / (1 - ratio);
  return {
    x: from.x + (to.x - from.x) * s,
    y: from.y + (to.y - from.y) * s,
    zoom: from.zoom / ratio ** t,
    rotation: from.rotation + (to.rotation - from.rotation) * t,
  };
}

/** The center stays on the canvas, so the picture can't get lost next to it. */
export function clampCameraPose(pose: CameraPose, canvas: Size): CameraPose {
  return {
    x: clamp(pose.x, 0, canvas.width),
    y: clamp(pose.y, 0, canvas.height),
    zoom: clamp(pose.zoom, MIN_CAMERA_ZOOM, MAX_CAMERA_ZOOM),
    rotation: clamp(pose.rotation, -MAX_ROTATION, MAX_ROTATION),
  };
}

/** Changes the key on `frame`. Without one there, a new key keeps the rest of the movement. */
export function setCameraKey(
  camera: AnimationCamera,
  frame: number,
  patch: Partial<CameraPose & { easing: AnimationEasing }>,
  canvas: Size
): AnimationCamera {
  return putKey<AnimationCameraKey, AnimationCamera>(camera, {
    frame,
    ...clampCameraPose({ ...getCameraPose(camera, frame), ...patch }, canvas),
    easing: patch.easing ?? getEasing(camera, frame),
  });
}

/** Zoom at which a picture of this size just fits inside the canvas. */
function getFitZoom(size: Size, canvas: Size): number {
  return Math.max(size.width / canvas.width, size.height / canvas.height);
}

/** The largest upright picture inside the canvas. */
export function getFitPose(camera: AnimationCamera, canvas: Size): CameraPose {
  return {
    x: canvas.width / 2,
    y: canvas.height / 2,
    zoom: getFitZoom(camera, canvas),
    rotation: 0,
  };
}

/** Changes the size of the picture and zooms every key along, so it keeps showing the same part. */
export function resizeCameraPicture(
  camera: AnimationCamera,
  size: Size,
  canvas: Size
): AnimationCamera {
  const width = Math.round(clamp(size.width, MIN_CAMERA_SIZE, MAX_CAMERA_SIZE));
  const height = Math.round(clamp(size.height, MIN_CAMERA_SIZE, MAX_CAMERA_SIZE));
  if (width === camera.width && height === camera.height) return camera;
  const factor = getFitZoom({ width, height }, canvas) / getFitZoom(camera, canvas);
  return {
    ...camera,
    width,
    height,
    keys: camera.keys.map((key) => ({
      ...key,
      ...clampCameraPose({ ...key, zoom: key.zoom * factor }, canvas),
    })),
  };
}

/** Keeps the camera on the same part of the drawing when the canvas is cropped or scaled. */
export function transformCameraForResize(
  camera: AnimationCamera,
  canvas: Size,
  scaleContent: boolean,
  offsetX: number,
  offsetY: number,
  scaleX: number,
  scaleY: number
): AnimationCamera {
  const zoomFactor = scaleContent ? 1 / Math.sqrt(scaleX * scaleY) : 1;
  return {
    ...camera,
    keys: camera.keys.map((key) => ({
      ...key,
      ...clampCameraPose(
        {
          x: scaleContent ? key.x * scaleX : key.x + offsetX,
          y: scaleContent ? key.y * scaleY : key.y + offsetY,
          zoom: key.zoom * zoomFactor,
          rotation: key.rotation,
        },
        canvas
      ),
    })),
  };
}

export interface ViewTransform {
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
}

/**
 * Canvas view (see `formatArtboardTransform`) that shows the camera picture in a box of
 * `width` × `height` around `center`. The box must have the proportions of the picture.
 */
export function getCameraView(
  camera: AnimationCamera,
  pose: CameraPose,
  canvas: Size,
  box: { center: { x: number; y: number }; width: number }
): ViewTransform {
  const zoom = pose.zoom * (box.width / camera.width);
  const rad = (-pose.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = (pose.x - canvas.width / 2) * zoom;
  const dy = (pose.y - canvas.height / 2) * zoom;
  return {
    pan: {
      x: box.center.x - (dx * cos - dy * sin),
      y: box.center.y - (dx * sin + dy * cos),
    },
    zoom,
    rotation: -pose.rotation,
  };
}

/** The same view for rendering a frame of `width` × `height` px in the engine. */
export function getCameraFlattenView(
  camera: AnimationCamera,
  frame: number,
  canvas: Size,
  size: Size
): NativeFlattenView {
  const center = { x: size.width / 2, y: size.height / 2 };
  const { pan, zoom, rotation } = getCameraView(camera, getCameraPose(camera, frame), canvas, {
    center,
    width: size.width,
  });
  return {
    width: size.width,
    height: size.height,
    camera: { panX: pan.x, panY: pan.y, zoom, rotation, flipX: false, flipY: false },
  };
}

/** A camera from a file or another person's computer. */
export function sanitizeAnimationCamera(raw: unknown): AnimationCamera | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Record<string, unknown>;
  if (!isNumber(c.width) || !isNumber(c.height)) return undefined;
  const keys = sanitizeKeys<AnimationCameraKey>(c.keys, ({ x, y, zoom, rotation }) =>
    isNumber(x) && isNumber(y) && isNumber(zoom)
      ? clampCameraPose(
          { x, y, zoom, rotation: isNumber(rotation) ? rotation : 0 },
          { width: MAX_CANVAS_DIM, height: MAX_CANVAS_DIM }
        )
      : null
  );
  if (keys.length === 0) return undefined;
  return {
    enabled: c.enabled !== false,
    width: Math.round(clamp(c.width, MIN_CAMERA_SIZE, MAX_CAMERA_SIZE)),
    height: Math.round(clamp(c.height, MIN_CAMERA_SIZE, MAX_CAMERA_SIZE)),
    keys,
  };
}
