import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  CAMERA_CHANGE_EVENT,
  CameraTransformState,
  CanvasNavigationHandle,
} from '../hooks/useCanvasNavigation';
import { useTextFont } from '../hooks/usePrivateFonts';
import { useDocumentStore } from '../stores';
import { findPageIndexOfDocument, useProjectStore } from '../stores/useProjectStore';
import { CanvasDimensions } from '../types/editor';
import { getCanvasToViewportMatrix } from '../utils/canvasUtils';
import { mmToPixels } from '../utils/frameEngine';
import { getPageMarks, placeNumber, renderNumberImage } from '../utils/pageNumbers';

export interface PrintGuidesOverlayProps {
  dimensions: CanvasDimensions;
  livePan: { x: number; y: number };
  liveZoom: number;
  liveRotation: number;
  liveFlipX: boolean;
  liveFlipY: boolean;
  navigation?: CanvasNavigationHandle | null;
}

/**
 * Trim, bleed, inner frame and page number of the open project page, drawn in document space.
 * Follows the camera without React re-renders and is never part of the artwork.
 */
export const PrintGuidesOverlay: React.FC<PrintGuidesOverlayProps> = React.memo(
  ({ dimensions, livePan, liveZoom, liveRotation, liveFlipX, liveFlipY, navigation }) => {
    const guides = useProjectStore((s) => (s.showPrintGuides ? s.project?.page.guides : null));
    const project = useProjectStore((s) => s.project);
    const pageIndex = useDocumentStore((s) =>
      findPageIndexOfDocument(
        project,
        s.documents.find((d) => d.id === s.activeDocumentId)
      )
    );
    const numbers = project?.pageNumbers;
    const fontVersion = useTextFont(numbers?.enabled ? numbers.fontFamily : '');
    const marks = useMemo(() => {
      if (!project || !numbers || pageIndex < 0) return [];
      return getPageMarks(numbers, project.pages, project.layout)[pageIndex].flatMap((mark) => {
        const image = renderNumberImage(mark.text, numbers, dimensions.dpi ?? 300);
        return image ? [{ ...mark, image }] : [];
      });
    }, [project, numbers, pageIndex, dimensions.dpi, fontVersion]);
    const visible = pageIndex >= 0 && Boolean(guides || marks.length);
    const groupRef = useRef<SVGGElement>(null);
    const dimsRef = useRef(dimensions);
    dimsRef.current = dimensions;

    const applyCamera = useCallback((cam: CameraTransformState) => {
      const m = getCanvasToViewportMatrix(
        cam.pan,
        cam.zoom,
        cam.rotation,
        dimsRef.current,
        1,
        1,
        cam.flipX,
        cam.flipY
      );
      groupRef.current?.setAttribute('transform', `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`);
    }, []);

    useLayoutEffect(() => {
      if (!visible) return;
      applyCamera(
        navigation
          ? navigation.getCameraState()
          : { pan: livePan, zoom: liveZoom, rotation: liveRotation, flipX: liveFlipX, flipY: liveFlipY }
      );
    });

    useEffect(() => {
      if (!visible) return;
      const unsubscribe = navigation?.subscribeCamera?.(applyCamera);
      const handleCamera = (ev: Event) => {
        const detail = (ev as CustomEvent<CameraTransformState>).detail;
        if (detail) applyCamera(detail);
      };
      window.addEventListener(CAMERA_CHANGE_EVENT, handleCamera);
      return () => {
        unsubscribe?.();
        window.removeEventListener(CAMERA_CHANGE_EVENT, handleCamera);
      };
    }, [visible, navigation, applyCamera]);

    if (!visible || !project) return null;

    // A spread has the guides of both of its pages.
    const centers = project.pages[pageIndex].spread ? [0.25, 0.75] : [0.5];
    const rect = (center: number, widthMm: number, heightMm: number) => {
      const dpi = dimensions.dpi ?? 300;
      const width = mmToPixels(widthMm, dpi);
      const height = mmToPixels(heightMm, dpi);
      return {
        x: dimensions.width * center - width / 2,
        y: (dimensions.height - height) / 2,
        width,
        height,
        vectorEffect: 'non-scaling-stroke' as const,
      };
    };

    return (
      <svg
        data-testid="print-guides-overlay"
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-[24] w-full h-full overflow-hidden select-none"
      >
        <g ref={groupRef} fill="none" strokeWidth={1}>
          {numbers &&
            marks.map((mark) => (
              <image
                key={mark.text}
                href={mark.image.url}
                width={mark.image.width}
                height={mark.image.height}
                {...placeNumber(numbers, mark, dimensions, project.page.guides, mark.image)}
              />
            ))}
          {guides &&
            centers.map((center) => (
              <React.Fragment key={center}>
                {guides.bleedMm > 0 && (
                  <rect
                    {...rect(
                      center,
                      guides.trimWidthMm + 2 * guides.bleedMm,
                      guides.trimHeightMm + 2 * guides.bleedMm
                    )}
                    stroke="rgba(226, 72, 72, 0.9)"
                    strokeDasharray="6 4"
                  />
                )}
                <rect
                  {...rect(center, guides.trimWidthMm, guides.trimHeightMm)}
                  stroke="rgba(56, 132, 255, 0.95)"
                />
                <rect
                  {...rect(center, guides.innerWidthMm, guides.innerHeightMm)}
                  stroke="rgba(38, 166, 118, 0.95)"
                />
              </React.Fragment>
            ))}
        </g>
      </svg>
    );
  }
);

PrintGuidesOverlay.displayName = 'PrintGuidesOverlay';
