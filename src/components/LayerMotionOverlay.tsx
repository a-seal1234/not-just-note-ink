import React, { useEffect } from 'react';
import type { CameraTransformState, CanvasNavigationHandle } from '../hooks/useCanvasNavigation';
import { getFolderDescendantIds } from '../hooks/layerManager/layerTreeOps';
import { useDocumentStore } from '../stores/useDocumentStore';
import { selectLayerMotion, useLayerMotionStore } from '../stores/useLayerMotionStore';
import type {
  AnimationTimeline,
  CanvasDimensions,
  LayerItem,
  LayerMotion,
  LayerMotionPose,
} from '../types/editor';
import {
  applyMotionPose,
  getMotionPose,
  replaceMotion,
  setMotionKey,
  setMotionPivot,
} from '../utils/layerMotion';
import { findMotionAt } from '../utils/motionHitTest';
import { getNativeLayerContentBounds, type NativeRectI32 } from '../utils/nativeEngineBridge';
import {
  FrameBackdrop,
  FrameOutline,
  type FrameChange,
  type FrameDragMode,
  type TransformFrame,
} from './FrameHandles';

type Rect = Pick<NativeRectI32, 'x' | 'y' | 'width' | 'height'>;

/** The box around what is painted on a layer, or in a folder, where the pose shows it */
export function getMotionFrame(
  motion: LayerMotion,
  pose: LayerMotionPose,
  bounds: Rect
): TransformFrame {
  const pivot = applyMotionPose(motion, pose, { x: motion.pivotX, y: motion.pivotY });
  const left = (bounds.x - motion.pivotX) * pose.scale;
  const top = (bounds.y - motion.pivotY) * pose.scale;
  return {
    ...pivot,
    rotation: pose.rotation,
    left,
    top,
    right: left + bounds.width * pose.scale,
    bottom: top + bounds.height * pose.scale,
    hasPivotHandle: true,
  };
}

/** The motion after a drag that changed its frame. */
export function dragMotion(
  motion: LayerMotion,
  frame: number,
  mode: FrameDragMode,
  { dx, dy, factor, rotation }: FrameChange
): LayerMotion {
  const pose = getMotionPose(motion, frame);
  if (mode === 'pivot') {
    // The pointer moves on the canvas, the pivot belongs to the layer below it
    const rad = (-pose.rotation * Math.PI) / 180;
    const x = (dx * Math.cos(rad) - dy * Math.sin(rad)) / pose.scale;
    const y = (dx * Math.sin(rad) + dy * Math.cos(rad)) / pose.scale;
    return setMotionPivot(motion, { x: motion.pivotX + x, y: motion.pivotY + y });
  }
  return setMotionKey(motion, frame, {
    x: pose.x + dx,
    y: pose.y + dy,
    scale: pose.scale * factor,
    rotation,
  });
}

/** The selected motion, as it is right now during a drag */
function useSelectedMotion(timeline: AnimationTimeline | null | undefined): LayerMotion | null {
  const layerId = useLayerMotionStore((s) => s.selectedLayerId);
  const draft = useLayerMotionStore((s) => s.draft);
  if (!layerId) return null;
  return draft ?? timeline?.motions?.find((motion) => motion.layerId === layerId) ?? null;
}

interface LayerMotionOverlayProps {
  timeline: AnimationTimeline | null | undefined;
  layers: LayerItem[];
  dimensions: CanvasDimensions;
  /** Zoom of the canvas view */
  zoom: number;
}

/** Box around the layer whose movement is selected. */
export const LayerMotionOverlay: React.FC<LayerMotionOverlayProps> = ({
  timeline,
  layers,
  dimensions,
  zoom,
}) => {
  const motion = useSelectedMotion(timeline);
  const bounds = useLayerMotionStore((s) => s.bounds);
  const docId = useDocumentStore((s) => s.activeDocumentId);
  const layerId = motion?.layerId;

  useEffect(() => {
    if (!layerId) return;
    let isCurrent = true;
    void getNativeLayerContentBounds([layerId, ...getFolderDescendantIds(layers, layerId)], docId)
      .catch(() => null)
      .then((next) => {
        if (isCurrent) useLayerMotionStore.setState({ bounds: next });
      });
    return () => {
      isCurrent = false;
    };
  }, [layerId, layers, docId]);

  if (!motion || !timeline || timeline.isPlaying || bounds === undefined) return null;
  return (
    <FrameOutline
      testId="layer-motion-overlay"
      frame={getMotionFrame(
        motion,
        getMotionPose(motion, timeline.currentFrame),
        bounds ?? { x: 0, y: 0, ...dimensions }
      )}
      dimensions={dimensions}
      zoom={zoom}
      hasHandles
    />
  );
};

/** How far from the paint a click still counts, in screen px */
const CLICK_RADIUS = 4;

interface LayerMotionBackdropProps {
  timeline: AnimationTimeline | null | undefined;
  layers: LayerItem[];
  onUpdateTimeline?: (timeline: AnimationTimeline) => void;
  dimensions: CanvasDimensions;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  view: CameraTransformState;
  navigation?: CanvasNavigationHandle;
  isNavigationActive: boolean;
}

/** Lets the pointer move, scale and turn the selected layer. A click selects another one. */
export const LayerMotionBackdrop: React.FC<LayerMotionBackdropProps> = ({
  timeline,
  layers,
  onUpdateTimeline,
  ...backdropProps
}) => {
  const motion = useSelectedMotion(timeline);
  const bounds = useLayerMotionStore((s) => s.bounds);
  const docId = useDocumentStore((s) => s.activeDocumentId);
  if (!motion || !timeline) return null;

  const frame = timeline.currentFrame;
  const selectAt = async (point: { x: number; y: number }, isInside: boolean) => {
    const zoom = backdropProps.navigation?.getCameraState().zoom ?? backdropProps.view.zoom;
    const radius = CLICK_RADIUS / Math.max(0.01, zoom);
    const found = await findMotionAt(timeline, layers, docId, point, radius).catch(() => null);
    // Something else was selected in the meantime
    if (useLayerMotionStore.getState().selectedLayerId !== motion.layerId) return;
    if (found) selectLayerMotion(found);
    else if (!isInside) selectLayerMotion(null);
  };
  const handleDragEnd = (save: boolean) => {
    const { draft } = useLayerMotionStore.getState();
    useLayerMotionStore.setState({ draft: null });
    if (save && draft) {
      onUpdateTimeline?.({ ...timeline, motions: replaceMotion(timeline.motions ?? [], draft) });
    }
  };

  return (
    <FrameBackdrop
      {...backdropProps}
      testId="layer-motion-backdrop"
      frame={getMotionFrame(
        motion,
        getMotionPose(motion, frame),
        bounds ?? { x: 0, y: 0, ...backdropProps.dimensions }
      )}
      isLocked={Boolean(timeline.isPlaying)}
      onDrag={(mode, change) =>
        useLayerMotionStore.setState({ draft: dragMotion(motion, frame, mode, change) })
      }
      onDragEnd={handleDragEnd}
      onClickOutside={(point) => void selectAt(point, false)}
      onClickInside={(point) => void selectAt(point, true)}
    />
  );
};
