import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

const DEFAULT_FRAME_WIDTH = 30;
const MAX_FRAME_WIDTH = 120;
/** The rendered range moves in steps of this many pixels, not on every scroll event. */
const SCROLL_STEP = 256;
/** Assumed until the track has been measured */
const UNMEASURED_WIDTH = 2000;
const WHEEL_LINE_PX = 28;

interface UseTimelineZoomParams {
  totalFrames: number;
  currentFrame: number;
  isPlaying: boolean;
}

/**
 * Horizontal zoom and scrolling of the cel track: which frames need drawing, Ctrl+wheel zoom
 * around the pointer, and keeping the playhead in view.
 */
export function useTimelineZoom({ totalFrames, currentFrame, isPlaying }: UseTimelineZoomParams) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [zoomWidth, setZoomWidth] = useState(DEFAULT_FRAME_WIDTH);
  const [view, setView] = useState({ left: 0, width: 0 });

  // Zooming out stops when the whole timeline fits, so the track is never narrower than its box
  const fitWidth = view.width / Math.max(1, totalFrames);
  const maxWidth = Math.max(MAX_FRAME_WIDTH, fitWidth);
  const frameWidth = Math.max(zoomWidth, fitWidth);

  const latest = useRef({ frameWidth, fitWidth, maxWidth, currentFrame });
  latest.current = { frameWidth, fitWidth, maxWidth, currentFrame };
  /** Last requested zoom: several wheel events can arrive before the next render */
  const requestedWidth = useRef(zoomWidth);
  const pendingAnchor = useRef<{ frame: number; x: number } | null>(null);

  const syncView = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const left = Math.floor((el.scrollLeft || 0) / SCROLL_STEP) * SCROLL_STEP;
    const width = el.clientWidth || 0;
    setView((prev) => (prev.left === left && prev.width === width ? prev : { left, width }));
  }, []);

  /** Zooms so that the frame at `anchorX` (by default the playhead) stays where it is. */
  const zoomTo = useCallback((nextWidth: number, anchorX?: number) => {
    const el = viewportRef.current;
    if (!el) return;
    const { frameWidth: width, fitWidth: min, maxWidth: max, currentFrame: playhead } = latest.current;
    const clamped = Math.max(min, Math.min(max, nextWidth));
    if (clamped === requestedWidth.current) return;
    requestedWidth.current = clamped;

    const scrollLeft = el.scrollLeft || 0;
    let x = anchorX;
    if (x === undefined) {
      const playheadX = (playhead + 0.5) * width - scrollLeft;
      x = playheadX >= 0 && playheadX <= el.clientWidth ? playheadX : el.clientWidth / 2;
    }
    pendingAnchor.current ??= { frame: (scrollLeft + x) / width, x };
    setZoomWidth(clamped);
  }, []);

  const zoomBy = useCallback(
    (factor: number, anchorX?: number) =>
      zoomTo(Math.max(requestedWidth.current, latest.current.fitWidth) * factor, anchorX),
    [zoomTo]
  );

  useLayoutEffect(() => {
    syncView();
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncView);
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncView]);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    const anchor = pendingAnchor.current;
    pendingAnchor.current = null;
    if (!el || !anchor) return;
    el.scrollLeft = anchor.frame * latest.current.frameWidth - anchor.x;
    syncView();
  }, [zoomWidth, syncView]);

  // Follow the playhead: turn the page during playback, otherwise scroll just enough to show it
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el || !el.clientWidth) return;
    const left = currentFrame * latest.current.frameWidth;
    const right = left + latest.current.frameWidth;
    if (left >= el.scrollLeft && right <= el.scrollLeft + el.clientWidth) return;
    el.scrollLeft = isPlaying || left < el.scrollLeft ? left : right - el.clientWidth;
    syncView();
  }, [currentFrame, isPlaying, syncView]);

  // React attaches wheel listeners as passive, which can't stop the browser's own Ctrl+wheel zoom
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      const lines = e.deltaMode === 0 ? 1 : WHEEL_LINE_PX;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const x = e.clientX - el.getBoundingClientRect().left;
        zoomBy(Math.exp(-e.deltaY * lines * 0.002), x);
      } else if (!e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        // More sounds than fit: over their rows the wheel scrolls through them
        const overflows = el.scrollHeight > el.clientHeight + 1;
        if (overflows && (e.target as Element).closest?.('[data-testid="animation-audio-rows"]')) return;
        e.preventDefault();
        el.scrollLeft += e.deltaY * lines;
        syncView();
      }
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [zoomBy, syncView]);

  const zoomRange = Math.log(maxWidth / Math.max(fitWidth, 0.01));
  const visibleWidth = view.width || UNMEASURED_WIDTH;
  return {
    viewportRef,
    onScroll: syncView,
    /** Width of one frame on screen, px */
    frameWidth,
    /** Frames worth drawing: the visible ones plus a margin. `last` is exclusive. */
    firstVisibleFrame: Math.max(0, Math.floor((view.left - SCROLL_STEP) / frameWidth)),
    lastVisibleFrame: Math.min(
      totalFrames,
      Math.ceil((view.left + visibleWidth + SCROLL_STEP * 2) / frameWidth)
    ),
    trackMinWidth: totalFrames * zoomWidth,
    zoomBy,
    canZoomIn: frameWidth < maxWidth,
    canZoomOut: frameWidth > fitWidth,
    /** Slider position: 0 shows the whole timeline, 1 is the closest zoom */
    zoomPosition:
      zoomRange > 0 ? Math.log(frameWidth / Math.max(fitWidth, 0.01)) / zoomRange : 1,
    setZoomPosition: (position: number) =>
      zoomTo(Math.max(fitWidth, 0.01) * Math.exp(zoomRange * position)),
  };
}
