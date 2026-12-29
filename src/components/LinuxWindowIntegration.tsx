/**
 * WebKit desktop window integration; renders nothing on Windows and the web.
 * On Linux (WebKitGTK):
 * - The pen position for palm rejection (see `penActivity`).
 * - Eight invisible resize zones along the edges and corners of the frameless window
 *   (`decorations: false`), shown while the window is neither maximized nor fullscreen.
 * On Linux and macOS (where AppKit resizes the frameless window by itself):
 * - The bridge for presses the native input path took over (see `nativeCanvasPointerDown`).
 *
 * Double-click on the header's drag region already toggles maximize through Tauri's own drag
 * script (`internal_toggle_maximize`, part of `core:window:default`).
 */
import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ensureLinuxDisplayScaleSync,
  getActiveNativeWebviewZoom,
  INTERFACE_SCALE_APPLIED_EVENT,
  isMacWkWebViewRuntime,
  isWebKitGtkRuntime,
} from '../utils/interfaceScale';
import { installNativeCanvasPointerDownBridge } from '../utils/nativeCanvasPointerDown';
import { installNativePenActivityBridge } from '../utils/penActivity';

export type ResizeDirection =
  | 'North'
  | 'South'
  | 'East'
  | 'West'
  | 'NorthEast'
  | 'NorthWest'
  | 'SouthEast'
  | 'SouthWest';

const EDGE_PX = 4;
const CORNER_PX = 8;

/**
 * Builds the 8 frameless resize edge/corner hit zones scaled inversely by active UI zoom so
 * borders stay ~4px physical at 125%–200% UI scale and never cover the header's top-right
 * Minimize / Maximize / Close buttons (which sit 6px from top and 8px from right).
 */
export function buildScaledResizeZones(
  zoom: number = 1
): ReadonlyArray<{ direction: ResizeDirection; cursor: string; style: React.CSSProperties }> {
  const safeZoom = Number.isFinite(zoom) && zoom > 0.25 ? zoom : 1;
  const edge = Math.max(2, Math.min(EDGE_PX, Math.round((EDGE_PX / safeZoom) * 10) / 10));
  const corner = Math.max(4, Math.min(CORNER_PX, Math.round((CORNER_PX / safeZoom) * 10) / 10));
  // Keep top edge and top-right corner tight so WindowControls buttons remain 100% clickable.
  const topEdge = Math.min(edge, 3.5);
  const neCorner = Math.min(edge, 4);
  return [
    { direction: 'North', cursor: 'n-resize', style: { top: 0, left: corner, right: neCorner, height: topEdge } },
    { direction: 'South', cursor: 's-resize', style: { bottom: 0, left: corner, right: corner, height: edge } },
    { direction: 'West', cursor: 'w-resize', style: { left: 0, top: corner, bottom: corner, width: edge } },
    { direction: 'East', cursor: 'e-resize', style: { right: 0, top: neCorner, bottom: corner, width: edge } },
    { direction: 'NorthWest', cursor: 'nw-resize', style: { top: 0, left: 0, width: corner, height: corner } },
    { direction: 'NorthEast', cursor: 'ne-resize', style: { top: 0, right: 0, width: neCorner, height: neCorner } },
    { direction: 'SouthWest', cursor: 'sw-resize', style: { bottom: 0, left: 0, width: corner, height: corner } },
    { direction: 'SouthEast', cursor: 'se-resize', style: { bottom: 0, right: 0, width: corner, height: corner } },
  ];
}

export const RESIZE_ZONES = buildScaledResizeZones(1);

async function startResize(direction: ResizeDirection): Promise<void> {
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().startResizeDragging(direction);
  } catch (err) {
    console.warn('startResizeDragging failed:', err);
  }
}

export const WindowResizeEdges: React.FC<{ enabled: boolean }> = ({ enabled }) => {
  // The main window starts maximized: stay hidden until the real state is known.
  const [state, setState] = useState({ maximized: true, fullscreen: false });
  const [zoom, setZoom] = useState(() => getActiveNativeWebviewZoom());

  useEffect(() => {
    if (!enabled) return;
    const onScale = () => setZoom(getActiveNativeWebviewZoom());
    window.addEventListener(INTERFACE_SCALE_APPLIED_EVENT, onScale);
    return () => window.removeEventListener(INTERFACE_SCALE_APPLIED_EVENT, onScale);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let syncWin: (() => Promise<void>) | null = null;
    const onDomSync = () => {
      void syncWin?.();
    };
    window.addEventListener('resize', onDomSync);
    window.addEventListener('focus', onDomSync);
    void (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        const sync = async () => {
          const [maximized, fullscreen] = await Promise.all([
            win.isMaximized().catch(() => true),
            win.isFullscreen().catch(() => false),
          ]);
          if (!disposed) setState({ maximized, fullscreen });
        };
        syncWin = sync;
        await sync();
        const off = await win.onResized(() => void sync());
        if (disposed) off();
        else unlisten = off;
      } catch (err) {
        console.warn('Window resize edges unavailable:', err);
      }
    })();
    return () => {
      disposed = true;
      window.removeEventListener('resize', onDomSync);
      window.removeEventListener('focus', onDomSync);
      unlisten?.();
    };
  }, [enabled]);

  const zones = useMemo(() => buildScaledResizeZones(zoom), [zoom]);

  if (!enabled || state.maximized || state.fullscreen || typeof document === 'undefined') return null;
  return createPortal(
    <div data-window-resize-edges="true" aria-hidden="true">
      {zones.map(({ direction, cursor, style }) => (
        <div
          key={direction}
          data-resize-direction={direction}
          // The native input path must never take presses here, even over the canvas.
          data-native-occluder="true"
          data-tauri-drag-region="false"
          style={{ position: 'fixed', zIndex: 2147483647, cursor, ...style }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            void startResize(direction);
          }}
        />
      ))}
    </div>,
    document.body
  );
};

export const LinuxWindowIntegration: React.FC = () => {
  const [linux] = useState(() => isWebKitGtkRuntime());
  const [nativeInput] = useState(() => linux || isMacWkWebViewRuntime());

  useEffect(() => {
    if (!nativeInput) return;
    void ensureLinuxDisplayScaleSync();
    return installNativeCanvasPointerDownBridge();
  }, [nativeInput]);

  useEffect(() => {
    if (!linux) return;
    return installNativePenActivityBridge();
  }, [linux]);

  return <WindowResizeEdges enabled={linux} />;
};
