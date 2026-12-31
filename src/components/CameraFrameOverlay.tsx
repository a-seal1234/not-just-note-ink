import React from 'react';
import type { CameraTransformState, CanvasNavigationHandle } from '../hooks/useCanvasNavigation';
import type {
  AnimationCamera,
  AnimationTimeline,
  CameraPose,
  CanvasDimensions,
} from '../types/editor';
import { useAnimationCameraStore } from '../stores/useAnimationCameraStore';
import { getActiveCamera, getCameraPose, setCameraKey } from '../utils/animationCamera';
import {
  FrameBackdrop,
  FrameOutline,
  type FrameChange,
  type TransformFrame,
} from './FrameHandles';

/** The part of the canvas that the camera shows */
export function getCameraFrame(camera: AnimationCamera, pose: CameraPose): TransformFrame {
  const right = camera.width / pose.zoom / 2;
  const bottom = camera.height / pose.zoom / 2;
  return { x: pose.x, y: pose.y, rotation: pose.rotation, left: -right, top: -bottom, right, bottom };
}

/** Camera to show and edit right now: `null` when it is off or already fills the view. */
function useShownCamera(timeline: AnimationTimeline | null | undefined): AnimationCamera | null {
  const draft = useAnimationCameraStore((s) => s.draft);
  const isLookingThrough = useAnimationCameraStore((s) => s.isLookingThrough);
  const camera = getActiveCamera(timeline);
  return camera && !isLookingThrough ? (draft ?? camera) : null;
}

interface CameraFrameOverlayProps {
  timeline: AnimationTimeline | null | undefined;
  dimensions: CanvasDimensions;
  /** Zoom of the canvas view */
  zoom: number;
}

export const CameraFrameOverlay: React.FC<CameraFrameOverlayProps> = ({
  timeline,
  dimensions,
  zoom,
}) => {
  const camera = useShownCamera(timeline);
  const isSelected = useAnimationCameraStore((s) => s.isSelected);
  if (!camera || !timeline) return null;

  const isEditable = isSelected && !timeline.isPlaying;
  return (
    <FrameOutline
      testId="camera-frame-overlay"
      frame={getCameraFrame(camera, getCameraPose(camera, timeline.currentFrame))}
      dimensions={dimensions}
      zoom={zoom}
      hasHandles={isEditable}
      // Only while editing: it would change the colors one draws with
      dimsOutside={isEditable}
    />
  );
};

interface CameraFrameBackdropProps {
  timeline: AnimationTimeline | null | undefined;
  onUpdateTimeline?: (timeline: AnimationTimeline) => void;
  dimensions: CanvasDimensions;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  view: CameraTransformState;
  navigation?: CanvasNavigationHandle;
  isNavigationActive: boolean;
}

export const CameraFrameBackdrop: React.FC<CameraFrameBackdropProps> = ({
  timeline,
  onUpdateTimeline,
  ...backdropProps
}) => {
  const camera = useShownCamera(timeline);
  const isSelected = useAnimationCameraStore((s) => s.isSelected);

  if (!camera || !timeline || !isSelected) return null;

  const frame = timeline.currentFrame;
  const pose = getCameraPose(camera, frame);

  const handleDrag = (_mode: unknown, { dx, dy, factor, rotation }: FrameChange) => {
    const next = { x: pose.x + dx, y: pose.y + dy, zoom: pose.zoom / factor, rotation };
    useAnimationCameraStore.setState({
      draft: setCameraKey(camera, frame, next, backdropProps.dimensions),
    });
  };

  const handleDragEnd = (save: boolean) => {
    const { draft } = useAnimationCameraStore.getState();
    useAnimationCameraStore.setState({ draft: null });
    if (save && draft) onUpdateTimeline?.({ ...timeline, camera: draft });
  };

  return (
    <FrameBackdrop
      {...backdropProps}
      testId="camera-frame-backdrop"
      frame={getCameraFrame(camera, pose)}
      isLocked={Boolean(timeline.isPlaying)}
      onDrag={handleDrag}
      onDragEnd={handleDragEnd}
      onClickOutside={() => useAnimationCameraStore.setState({ isSelected: false })}
    />
  );
};
