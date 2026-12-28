import type { AnimationTimeline, CanvasDimensions, LayerItem, LayerMotion } from '../types/editor';
import { getActiveCamera, getCameraFlattenView } from './animationCamera';
import { getEasing, type KeyTrack } from './animationKeys';
import { applyMotionPose, getCarrierLayerIds, getLayerPoses, getMotionPose } from './layerMotion';
import type { NativeFlattenMoment } from './nativeEngineBridge';

type Size = Pick<CanvasDimensions, 'width' | 'height'>;
type Point = { x: number; y: number };
type Rect = Size & Point;
type Place = (point: Point) => Point;

/** How long the shutter stays open, in degrees: 360 is the whole time until the next frame. */
export const SHUTTER_ANGLES = { off: 0, light: 90, normal: 180, strong: 360 } as const;
export type MotionBlurStrength = keyof typeof SHUTTER_ANGLES;

/** The engine accepts no more than this */
export const MAX_MOMENTS = 64;
/** Pixels that anything may move from one moment to the next before thin lines fall apart */
const MOMENT_SPACING = 2;
/** Less movement than this can't be seen */
const MIN_PATH = 0.25;
const PATH_STEPS = [-0.5, -0.25, 0, 0.25, 0.5];

/** Time on a track `offset` frames away from `frame`. A jump out of a hold is never blurred. */
function getMomentFrame(track: KeyTrack, frame: number, offset: number): number {
  return offset < 0 && getEasing(track, frame + offset) === 'hold' ? frame : frame + offset;
}

const getCorners = ({ x = 0, y = 0, width, height }: Size & Partial<Point>): Point[] => [
  { x, y },
  { x: x + width, y },
  { x, y: y + height },
  { x: x + width, y: y + height },
];

/**
 * The longest way that any part of a drawing travels in the finished frame. `bounds` surround the
 * drawing where it was drawn, `places` are the ones that it passes one after the other.
 */
function getPathLength(places: Place[], bounds: Rect, picture: Size): number {
  const getLongest = (points: Point[]) =>
    Math.max(
      ...points.map((source) => {
        const path = places.map((place) => place(source));
        return path
          .slice(1)
          .reduce((sum, { x, y }, i) => sum + Math.hypot(x - path[i].x, y - path[i].y), 0);
      })
    );
  // Every place moves, turns and scales evenly, so two points are enough to reverse it
  const middle = places[places.length >> 1];
  const origin = middle({ x: 0, y: 0 });
  const unit = middle({ x: 1, y: 0 });
  const ux = unit.x - origin.x;
  const uy = unit.y - origin.y;
  const squared = ux * ux + uy * uy;
  const inPicture = getCorners(picture).map((corner) => {
    const dx = corner.x - origin.x;
    const dy = corner.y - origin.y;
    return { x: (dx * ux + dy * uy) / squared, y: (dy * ux - dx * uy) / squared };
  });
  // What lies outside of the picture can't be seen
  return Math.min(getLongest(getCorners(bounds)), getLongest(inPicture));
}

export interface MotionBlurShot {
  timeline: AnimationTimeline;
  layers: LayerItem[];
  canvas: Size;
  /** Size of the finished frame */
  picture: Size;
  shutterAngle: number;
  /** What is drawn on the layers of the motions. The whole canvas for those that are missing. */
  bounds?: ReadonlyMap<string, Rect>;
}

/** Where everything is while the shutter is open around `frame`. Empty when nothing moves then. */
export function getMotionBlurMoments(
  { timeline, layers, canvas, picture, shutterAngle, bounds }: MotionBlurShot,
  frame: number,
  isHidden: (layerId: string) => boolean = () => false
): NativeFlattenMoment[] {
  const shutter = shutterAngle / 360;
  const camera = getActiveCamera(timeline);
  const motions = timeline.motions ?? [];
  if (!(shutter > 0) || (!camera && motions.length === 0)) return [];

  const getView = (offset: number) =>
    camera
      ? getCameraFlattenView(camera, getMomentFrame(camera, frame, offset), canvas, picture)
      : undefined;
  const show = (offset: number): Place => {
    const view = getView(offset)?.camera;
    if (!view) {
      const scale = picture.width / canvas.width;
      return ({ x, y }) => ({ x: x * scale, y: y * scale });
    }
    const rad = (view.rotation * Math.PI) / 180;
    const cos = Math.cos(rad) * view.zoom;
    const sin = Math.sin(rad) * view.zoom;
    return ({ x, y }) => {
      const dx = x - canvas.width / 2;
      const dy = y - canvas.height / 2;
      return { x: view.panX + dx * cos - dy * sin, y: view.panY + dx * sin + dy * cos };
    };
  };
  const move = (motion: LayerMotion, offset: number): Place => {
    const pose = getMotionPose(motion, getMomentFrame(motion, frame, offset));
    return (point) => applyMotionPose(motion, pose, point);
  };

  const wholeCanvas: Rect = { x: 0, y: 0, ...canvas };
  // Layers without a motion only move along with the camera
  const chains: Array<{ chain: LayerMotion[]; drawn: Rect }> = [{ chain: [], drawn: wholeCanvas }];
  for (const { layerId } of motions) {
    // From the outermost folder down to the layer
    const carriers = [...getCarrierLayerIds(layers, [layerId])];
    if (carriers.length === 0 || carriers.some(isHidden)) continue;
    chains.push({
      chain: carriers.reverse().flatMap((id) => motions.find((m) => m.layerId === id) ?? []),
      drawn: bounds?.get(layerId) ?? wholeCanvas,
    });
  }
  const path = Math.max(
    ...chains.map(({ chain, drawn }) =>
      getPathLength(
        PATH_STEPS.map((step) => {
          const places = [...chain.map((motion) => move(motion, step * shutter)), show(step * shutter)];
          return (point) => places.reduce((moved, place) => place(moved), point);
        }),
        drawn,
        picture
      )
    )
  );
  if (!(path >= MIN_PATH)) return [];

  const count = Math.max(2, Math.min(MAX_MOMENTS, Math.ceil(path / MOMENT_SPACING)));
  return Array.from({ length: count }, (_, i) => {
    const offset = ((i + 0.5) / count - 0.5) * shutter;
    const view = getView(offset);
    return {
      ...(view ? { view } : {}),
      layerPoses: Object.assign(
        {},
        ...motions.map((motion) => getLayerPoses([motion], getMomentFrame(motion, frame, offset)))
      ),
    };
  });
}
