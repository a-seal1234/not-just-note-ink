import React, { useEffect, useRef } from 'react';
import { pageWorldCenter, worldPointToScreen } from '../utils/notebookWorldCamera';
import {
  getNotebookFocusOverlayProvider,
  subscribeNotebookFocusOverlay,
} from '../utils/notebookFocusOverlay';

/**
 * Continuous Scroll — Focus Cross focus highlight (display-only).
 *
 * A subtle border around the ACTIVE (focus) page in the canvas/world view,
 * rendered inside CanvasArea's viewport container. Positioned via direct DOM
 * style writes from camera + provider subscriptions — NO React state in the
 * camera hot path. Hidden outside `cross` arrangements and in single-page
 * mode (the hook never registers the provider → zero overhead).
 */
export const NotebookFocusOverlay: React.FC = React.memo(() => {
  const frameRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let unsubCamera: (() => void) | null = null;
    let lastNav: unknown = null;

    const position = () => {
      const frame = frameRef.current;
      if (!frame) return;
      const provider = getNotebookFocusOverlayProvider();
      const rect = provider?.getActiveRect() ?? null;
      const arrangement = provider?.getArrangement() ?? null;
      const nav = provider?.getNavigation() ?? null;
      if (!rect || arrangement !== 'cross' || !nav) {
        frame.style.display = 'none';
        return;
      }
      const camera = nav.getCameraState();
      if (!(Number.isFinite(camera.zoom) && camera.zoom > 0)) {
        frame.style.display = 'none';
        return;
      }
      const center = worldPointToScreen(pageWorldCenter(rect), camera, rect);
      const w = rect.width * camera.zoom;
      const h = rect.height * camera.zoom;
      frame.style.display = 'block';
      frame.style.left = `${center.x - w / 2}px`;
      frame.style.top = `${center.y - h / 2}px`;
      frame.style.width = `${w}px`;
      frame.style.height = `${h}px`;
      frame.style.transform = `rotate(${Number.isFinite(camera.rotation) ? camera.rotation : 0}deg)`;
    };

    const sync = () => {
      const nav = getNotebookFocusOverlayProvider()?.getNavigation() ?? null;
      if (nav !== lastNav) {
        lastNav = nav;
        unsubCamera?.();
        unsubCamera = nav ? nav.subscribeCamera(position) : null;
      }
      position();
    };

    const unsubProvider = subscribeNotebookFocusOverlay(sync);
    sync();
    return () => {
      unsubProvider();
      unsubCamera?.();
    };
  }, []);

  return (
    <div
      ref={frameRef}
      aria-hidden="true"
      data-testid="notebook-focus-overlay"
      data-notebook-focus-overlay=""
      className="absolute pointer-events-none rounded-[2px]"
      style={{
        display: 'none',
        border: '2px solid rgba(96, 165, 250, 0.85)',
        boxShadow: '0 0 0 1px rgba(15, 23, 42, 0.35), 0 0 18px rgba(96, 165, 250, 0.28)',
      }}
    />
  );
});
NotebookFocusOverlay.displayName = 'NotebookFocusOverlay';