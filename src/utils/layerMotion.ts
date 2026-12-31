import type {
  AnimationTimeline,
  LayerItem,
  LayerMotion,
  LayerMotionKey,
  LayerMotionPose,
} from '../types/editor';
import { clamp, getEasing, getMovement, isNumber, putKey, sanitizeKeys } from './animationKeys';
import { MAX_CANVAS_DIM } from './canvasResizeCrop';
import { buildLayerTree, groupTreeNodesForCompositing, type LayerTreeNode } from './layerTree';
import type { NativeLayerPose } from './nativeEngineBridge';

type Point = { x: number; y: number };

export const MIN_MOTION_SCALE = 0.01;
export const MAX_MOTION_SCALE = 100;
export const MAX_MOTION_OFFSET = MAX_CANVAS_DIM * 4;
const MAX_ROTATION = 36_000;
export const MAX_LAYER_MOTIONS = 200;

/** Drawn exactly where the pixels are */
const RESTING_POSE: LayerMotionPose = { x: 0, y: 0, scale: 1, rotation: 0 };

/** A motion that starts with a key on `frame` and changes nothing yet. */
export function createLayerMotion(layerId: string, frame: number, pivot: Point): LayerMotion {
  return {
    layerId,
    pivotX: pivot.x,
    pivotY: pivot.y,
    keys: [{ frame, ...RESTING_POSE, easing: 'ease' }],
  };
}

export function getMotionPose(motion: LayerMotion, frame: number): LayerMotionPose {
  const { from, to, t } = getMovement(motion, frame);
  const between = (a: number, b: number) => a + (b - a) * t;
  return {
    x: between(from.x, to.x),
    y: between(from.y, to.y),
    scale: between(from.scale, to.scale),
    rotation: between(from.rotation, to.rotation),
  };
}

function clampMotionPose({ x, y, scale, rotation }: LayerMotionPose): LayerMotionPose {
  return {
    x: clamp(x, -MAX_MOTION_OFFSET, MAX_MOTION_OFFSET),
    y: clamp(y, -MAX_MOTION_OFFSET, MAX_MOTION_OFFSET),
    scale: clamp(scale, MIN_MOTION_SCALE, MAX_MOTION_SCALE),
    rotation: clamp(rotation, -MAX_ROTATION, MAX_ROTATION),
  };
}

/** Changes the key on `frame`. Without one there, a new key keeps the rest of the movement. */
export function setMotionKey(
  motion: LayerMotion,
  frame: number,
  patch: Partial<LayerMotionPose>
): LayerMotion {
  const pose = clampMotionPose({ ...getMotionPose(motion, frame), ...patch });
  return putKey<LayerMotionKey, LayerMotion>(motion, {
    frame,
    ...pose,
    easing: getEasing(motion, frame),
  });
}

/** Moves the point that the layer turns around. The layer itself stays where it is on every key. */
export function setMotionPivot(motion: LayerMotion, pivot: Point): LayerMotion {
  const dx = motion.pivotX - pivot.x;
  const dy = motion.pivotY - pivot.y;
  return {
    ...motion,
    pivotX: pivot.x,
    pivotY: pivot.y,
    keys: motion.keys.map((key) => {
      const rad = (key.rotation * Math.PI) / 180;
      const cos = Math.cos(rad) * key.scale;
      const sin = Math.sin(rad) * key.scale;
      const x = key.x + dx - (dx * cos - dy * sin);
      const y = key.y + dy - (dx * sin + dy * cos);
      return { ...key, ...clampMotionPose({ ...key, x, y }) };
    }),
  };
}

/** Point of the layer as it was drawn, at the place where the pose shows it. */
export function applyMotionPose(motion: LayerMotion, pose: LayerMotionPose, point: Point): Point {
  const rad = (pose.rotation * Math.PI) / 180;
  const cos = Math.cos(rad) * pose.scale;
  const sin = Math.sin(rad) * pose.scale;
  const dx = point.x - motion.pivotX;
  const dy = point.y - motion.pivotY;
  return {
    x: motion.pivotX + pose.x + dx * cos - dy * sin,
    y: motion.pivotY + pose.y + dx * sin + dy * cos,
  };
}

/** The reverse of `applyMotionPose`: which point of the drawing the pose shows at this place. */
export function undoMotionPose(motion: LayerMotion, pose: LayerMotionPose, place: Point): Point {
  const rad = (pose.rotation * Math.PI) / 180;
  const cos = Math.cos(rad) / pose.scale;
  const sin = Math.sin(rad) / pose.scale;
  const dx = place.x - motion.pivotX - pose.x;
  const dy = place.y - motion.pivotY - pose.y;
  return {
    x: motion.pivotX + dx * cos + dy * sin,
    y: motion.pivotY + dy * cos - dx * sin,
  };
}

/** What the engine needs to draw the moving layers of a frame. */
export function getLayerPoses(
  motions: readonly LayerMotion[] | undefined,
  frame: number,
  leftOut?: ReadonlySet<string>
): Record<string, NativeLayerPose> {
  const poses: Record<string, NativeLayerPose> = {};
  for (const motion of motions ?? []) {
    if (leftOut?.has(motion.layerId)) continue;
    poses[motion.layerId] = {
      ...getMotionPose(motion, frame),
      pivotX: motion.pivotX,
      pivotY: motion.pivotY,
    };
  }
  return poses;
}

/**
 * Layers whose movement also moves one of `layerIds`: themselves, their folders and what they are
 * clipped to.
 */
export function getCarrierLayerIds(
  layers: LayerItem[],
  layerIds: readonly string[]
): Set<string> {
  const carriers = new Set<string>();
  const wanted = new Set(layerIds);
  const visit = (topToBottom: LayerTreeNode[], outer: readonly string[]) => {
    for (const { baseNode, clippedNodes } of groupTreeNodesForCompositing(
      topToBottom.slice().reverse()
    )) {
      const base = [...outer, baseNode.layer.id];
      for (const node of [baseNode, ...clippedNodes]) {
        const path = node === baseNode ? base : [...base, node.layer.id];
        if (wanted.has(node.layer.id)) path.forEach((id) => carriers.add(id));
        visit(node.children, path);
      }
    }
  };
  visit(buildLayerTree(layers), []);
  return carriers;
}

/**
 * Poses for the canvas. The layers in `editedLayerIds` are shown where they were drawn, so that the
 * pen and every tool hit them, except while their motion is `selected` or the animation plays.
 */
export function getCanvasPoses(
  timeline: AnimationTimeline,
  layers: LayerItem[],
  editedLayerIds: readonly string[],
  selected: LayerMotion | null
): Record<string, NativeLayerPose> {
  const { motions, currentFrame, isPlaying } = timeline;
  if (!motions || motions.length === 0) return {};
  if (selected) return getLayerPoses(replaceMotion(motions, selected), currentFrame);
  return getLayerPoses(
    motions,
    currentFrame,
    isPlaying ? undefined : getCarrierLayerIds(layers, editedLayerIds)
  );
}

export function replaceMotion(motions: readonly LayerMotion[], next: LayerMotion): LayerMotion[] {
  return motions.map((motion) => (motion.layerId === next.layerId ? next : motion));
}

/** Keeps the movement on the same part of the drawing when the canvas is cropped or scaled. */
export function transformMotionsForResize(
  motions: readonly LayerMotion[],
  scaleContent: boolean,
  offsetX: number,
  offsetY: number,
  scaleX: number,
  scaleY: number
): LayerMotion[] {
  return motions.map((motion) =>
    scaleContent
      ? {
          ...motion,
          pivotX: motion.pivotX * scaleX,
          pivotY: motion.pivotY * scaleY,
          keys: motion.keys.map((key) => ({
            ...key,
            ...clampMotionPose({ ...key, x: key.x * scaleX, y: key.y * scaleY }),
          })),
        }
      : { ...motion, pivotX: motion.pivotX + offsetX, pivotY: motion.pivotY + offsetY }
  );
}

/** Motions from a file or another person's computer. `undefined` when there is no list at all. */
export function sanitizeLayerMotions(raw: unknown): LayerMotion[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byLayer = new Map<string, LayerMotion>();
  for (const item of raw.slice(0, MAX_LAYER_MOTIONS)) {
    if (!item || typeof item !== 'object') continue;
    const { layerId, pivotX, pivotY, keys: rawKeys } = item as Record<string, unknown>;
    if (typeof layerId !== 'string' || !layerId || layerId.length > 256) continue;
    if (!isNumber(pivotX) || !isNumber(pivotY)) continue;
    const keys = sanitizeKeys<LayerMotionKey>(rawKeys, ({ x, y, scale, rotation }) =>
      isNumber(x) && isNumber(y)
        ? clampMotionPose({
            x,
            y,
            scale: isNumber(scale) ? scale : 1,
            rotation: isNumber(rotation) ? rotation : 0,
          })
        : null
    );
    if (keys.length === 0) continue;
    byLayer.set(layerId, {
      layerId,
      pivotX: clamp(pivotX, -MAX_MOTION_OFFSET, MAX_MOTION_OFFSET),
      pivotY: clamp(pivotY, -MAX_MOTION_OFFSET, MAX_MOTION_OFFSET),
      keys,
    });
  }
  return [...byLayer.values()];
}

/** Motions of the timeline whose layer still exists. A deleted layer gets its motion back on undo. */
export function getShownMotions(
  timeline: Pick<AnimationTimeline, 'motions'>,
  layerIds: ReadonlySet<string>
): LayerMotion[] {
  return (timeline.motions ?? []).filter((motion) => layerIds.has(motion.layerId));
}
