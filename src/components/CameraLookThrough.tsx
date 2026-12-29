import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CameraTransformState, CanvasNavigationHandle } from '../hooks/useCanvasNavigation';
import type { AnimationCamera, CanvasDimensions } from '../types/editor';
import { useDocumentStore, useUiStore } from '../stores';
import { useAnimationCameraStore } from '../stores/useAnimationCameraStore';
import { getCameraPose, getCameraView } from '../utils/animationCamera';

/** Free space around the picture, px */
const MARGIN = 24;

interface CameraLookThroughProps {
  camera: AnimationCamera;
  frame: number;
  dimensions: Pick<CanvasDimensions, 'width' | 'height'>;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  /** The timeline covers the bottom of the viewport */
  timelineRef: React.RefObject<HTMLDivElement | null>;
  navigation: CanvasNavigationHandle;
}

/**
 * Turns the canvas view so that it shows what the camera sees, and covers everything around the
 * picture. Moving the view by hand ends it.
 */
export const CameraLookThrough: React.FC<CameraLookThroughProps> = ({
  camera,
  frame,
  dimensions,
  viewportRef,
  timelineRef,
  navigation,
}) => {
  const [area, setArea] = useState<{ width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const measure = () => {
      const width = viewport.clientWidth;
      const height = viewport.clientHeight - (timelineRef.current?.offsetHeight ?? 0);
      setArea((prev) =>
        prev?.width === width && prev.height === height ? prev : { width, height }
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    if (timelineRef.current) observer.observe(timelineRef.current);
    return () => observer.disconnect();
  }, [viewportRef, timelineRef]);

  const width = area
    ? Math.max(
        16,
        Math.min(
          area.width - MARGIN * 2,
          ((area.height - MARGIN * 2) * camera.width) / camera.height
        )
      )
    : 0;
  const height = (width * camera.height) / camera.width;

  const applyRef = useRef(() => {});
  applyRef.current = () => {
    if (!area) return;
    const box = { center: { x: area.width / 2, y: area.height / 2 }, width };
    const view = getCameraView(camera, getCameraPose(camera, frame), dimensions, box);
    navigation.setCameraLive?.({ ...view, flipX: false, flipY: false }, false, 'programmatic');
  };

  // Keep the view of before for the way back
  useLayoutEffect(() => {
    const docId = useDocumentStore.getState().activeDocumentId;
    const { pan, ...rest } = navigation.getCameraState();
    const before: CameraTransformState = { ...rest, pan: { ...pan } };
    let isMovedByHand = false;
    const unsubscribe = navigation.subscribeCamera((_view, meta) => {
      if (meta?.source === 'programmatic') return;
      if (meta?.source === 'resize') {
        applyRef.current();
        return;
      }
      isMovedByHand = true;
      useAnimationCameraStore.setState({ isLookingThrough: false });
    });
    return () => {
      unsubscribe();
      if (!isMovedByHand && useDocumentStore.getState().activeDocumentId === docId) {
        navigation.setCameraLive?.(before, true, 'programmatic');
      }
    };
  }, [navigation]);

  useLayoutEffect(() => applyRef.current(), [camera, frame, area, dimensions, navigation]);

  // Cropping needs the whole canvas
  const isCropping = useUiStore((s) => s.isResizeCanvasModalOpen);
  useLayoutEffect(() => {
    if (isCropping) useAnimationCameraStore.setState({ isLookingThrough: false });
  }, [isCropping]);

  if (!area || !viewportRef.current) return null;
  return createPortal(
    <div
      data-testid="camera-look-through"
      style={{ width: area.width, height: area.height }}
      className="absolute top-0 left-0 z-[21] overflow-hidden pointer-events-none"
    >
      <div
        style={{
          left: (area.width - width) / 2,
          top: (area.height - height) / 2,
          width,
          height,
          boxShadow: '0 0 0 100vmax var(--ui-canvas-matte)',
        }}
        className="absolute outline outline-1 outline-ui-accent"
      />
    </div>,
    viewportRef.current
  );
};
