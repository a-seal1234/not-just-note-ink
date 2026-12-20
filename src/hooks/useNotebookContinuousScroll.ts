/**
 * Continuous Scroll — Phase 1 (Commit C): notebook World-Space orchestration.
 *
 * Wires the pure layout/camera modules (utils/notebookLayout,
 * utils/notebookWorldCamera) into the live app:
 *
 *  - Computes the deterministic World Space layout of the notebook pages and
 *    keeps `useCanvasNavigation`'s pan clamp World-aware via `worldClampRef`
 *    (single-page mode never sets it → zero overhead, byte-identical behavior).
 *  - Tracks the ANCHOR page separately from the ACTIVE page: panning updates
 *    the anchor via `resolveAnchorPage` (hysteresis) to drive the neighbor
 *    ghost slots + the NotebookPageNav indicator WITHOUT resetting the camera.
 *  - Pushes active-page-relative `WorldLayoutBounds` + neighbor ghost slots
 *    (and their preview textures) to the engine through the Commit B bridge.
 *    Re-pushes after every engine-side page switch (`notebookSwitchEpoch`),
 *    because the switch REPLACES the engine Document (wiping display-only
 *    ghost state).
 *  - Seamless active-page handoff: `beginHandoffToPage` compensates the camera
 *    pan by the page-center delta (`handoffPanCompensation`) so the viewport
 *    stays 0-px visually frozen while the active page switches.
 *  - `jumpToPage` (NotebookPageNav click) pans the camera to the target
 *    page's World rect center, then selects it.
 *
 * All engine pushes are display-only and never serialized; with no notebook
 * (or Continuous Scroll disabled) every effect short-circuits and the engine
 * world layout is cleared, restoring single-page behavior exactly.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NotebookDocumentMeta, NoteinkSourceMeta } from '../types/editor';
import {
  clearNativeNeighborPageSlots,
  clearNativeWorldLayout,
  setNativeNeighborPageSlots,
  setNativeNeighborSlotTexture,
  setNativeWorldLayout,
} from '../utils/nativeEngineBridge';
import {
  computeNotebookSlotLayout,
  getVisiblePages,
  hitTestPageAtWorldPoint,
  resolveAnchorPage,
  type NotebookWorldLayout,
  type PageWorldRect,
} from '../utils/notebookLayout';
import {
  buildEngineNeighborSlots,
  buildEngineWorldLayout,
  computeDynamicMinZoom,
  computeViewportWorldRect,
  handoffPanCompensation,
  pageWorldCenter,
  panToCenterWorldPoint,
  screenToWorldPoint,
  viewportCenterToWorld,
  type EngineNeighborSlot,
  type NotebookWorldClamp,
  type WorldCameraState,
} from '../utils/notebookWorldCamera';
import { computeFocusWindowBounds } from '../utils/notebookNavigator';
import type { NotebookGridSize, NotebookLayoutMode } from '../utils/notebookContracts';
import { getPdfRendererClient } from '../services/pdf/pdfRendererClient';
import { webDocumentStorage } from '../utils/webStorage/webDocumentStorage';
import { decodePngToRgba, extractInkPreviewPng } from '../utils/webThumbnail';
import { useDocumentStore } from '../stores';
import type { CanvasNavigationHandle } from './useCanvasNavigation';

/** Low-res PDF tile tier for ghost previews (same tier the base quad uses). */
const GHOST_PDF_ZOOM_TIER = 1;
/** White paper backdrop for every ghost slot (Phase 1: template lines omitted). */
const GHOST_BACKDROP: [number, number, number, number] = [1, 1, 1, 1];
/** Anchor hysteresis deadzone ratio (matches notebookLayout's default). */
const ANCHOR_HYSTERESIS_RATIO = 0.12;
/** Ghost opacity — fully opaque paper ghosts (Phase 1). */
const GHOST_OPACITY = 1;

export interface UseNotebookContinuousScrollParams {
  /** Active document's notebook meta (`DocumentTab.notebook`), or null. */
  notebook: NotebookDocumentMeta | null;
  /** Camera handle from useCanvasNavigation (pan/zoom/rotation + subscribe). */
  navigation: CanvasNavigationHandle;
  /** Engine session id (= active DocumentTab.id), or null when no document. */
  docId: string | null;
  /** The canvas viewport element (for pointer hit-testing + size). */
  viewportRef: React.RefObject<HTMLDivElement | null>;
  /** Resolved Continuous Scroll setting (resolveEffectiveContinuousScroll). */
  enabled: boolean;
  /** Resolved layout arrangement (resolveEffectiveLayoutMode; default 'linear'). */
  layoutMode?: NotebookLayoutMode;
  /** Resolved center block / grid size K (resolveEffectiveCenterSize; default 3). */
  centerSize?: NotebookGridSize;
  /** Shared with useCanvasNavigation's clampPan (World-aware clamp when set). */
  worldClampRef: React.MutableRefObject<NotebookWorldClamp | null>;
  /** Page selection callback (AppShell's handleSelectNotebookPage). */
  onSelectPage?: (index: number) => void;
}

export interface NotebookContinuousScrollApi {
  enabled: boolean;
  worldLayout: NotebookWorldLayout | null;
  activeRect: PageWorldRect | null;
  /** Anchor page id (hysteresis-resolved during pans; null when inactive). */
  anchorPageId: string | null;
  /** Anchor page index for the NotebookPageNav indicator (null → fallback). */
  anchorPageIndex: number | null;
  /** Seamless handoff: activate `targetIndex` with a 0-px frozen viewport. */
  beginHandoffToPage: (targetIndex: number) => boolean;
  /** Pan to a page's World rect center, then select it (nav click). */
  jumpToPage: (index: number) => void;
  /**
   * Pointerdown interception: returns true when the point landed inside a
   * visible NEIGHBOR page and a seamless handoff was initiated (the caller
   * should consume the event).
   */
  handleNeighborPointerDown: (clientX: number, clientY: number) => boolean;
  /**
   * Canvas Navigator strip: per-page preview thumbnail (PDF tier-1 tile or
   * flattened ink preview), or null when no preview exists yet (the strip
   * then renders the paper backdrop only).
   */
  loadPagePreview: (pageId: string) => Promise<{ width: number; height: number; rgba: Uint8Array } | null>;
}

interface GhostTexture {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/**
 * Loads one neighbor page's ghost preview: a low-res PDF tile when the page
 * maps into the notebook's PDF source, otherwise the serializer's flattened
 * `preview.png` from `pages/<pageId>.ink`. Returns null when no preview
 * exists yet (first visit) — the ghost then renders backdrop-only.
 */
async function loadGhostTexture(
  docId: string,
  pageId: string,
  notebook: NotebookDocumentMeta,
  pdfSource: NoteinkSourceMeta | null
): Promise<GhostTexture | null> {
  const pageIndex = notebook.pages.findIndex((p) => p.id === pageId);
  if (pageIndex < 0) return null;

  // PDF-backed page: render through the existing PDF worker client (stays
  // lazy — only reached when a PDF source exists; Invariant 1 preserved).
  if (pdfSource && (pdfSource.pageCount === undefined || pageIndex < pdfSource.pageCount)) {
    try {
      const tile = await getPdfRendererClient().renderTile(docId, {
        sourceId: pdfSource.id,
        pageIndex,
        cropRect: null,
        zoomTier: GHOST_PDF_ZOOM_TIER,
        renderBg: 'opaque',
      });
      if (tile.width > 0 && tile.height > 0 && tile.rgba) {
        return { width: tile.width, height: tile.height, rgba: tile.rgba };
      }
    } catch {
      // Fall through to the ink preview (or backdrop-only).
    }
  }

  // Ink page: decode the stored snapshot's flattened preview.
  try {
    const inkBytes = await webDocumentStorage.readPageInk(docId, pageId);
    if (!inkBytes || inkBytes.byteLength === 0) return null;
    const png = extractInkPreviewPng(inkBytes);
    if (!png) return null;
    const snap = decodePngToRgba(png);
    if (!snap) return null;
    return { width: snap.width, height: snap.height, rgba: snap.rgba };
  } catch {
    return null;
  }
}

export function useNotebookContinuousScroll(
  params: UseNotebookContinuousScrollParams
): NotebookContinuousScrollApi {
  const { notebook, navigation, docId, viewportRef, enabled, layoutMode, centerSize, worldClampRef, onSelectPage } =
    params;

  // Engine-side page-switch completion signal (the engine Document is
  // REPLACED by a switch, wiping display-only ghost slots/textures).
  const switchEpoch = useDocumentStore((s) => s.notebookSwitchEpoch);

  // ---------------------------------------------------------------- layout
  // Phase 2A: arrangement strategy + center size come from the resolved
  // settings (defaults 'linear'/3 → Phase 1 geometry byte-for-byte).
  const worldLayout = useMemo<NotebookWorldLayout | null>(() => {
    if (!enabled || !notebook || notebook.pages.length === 0) return null;
    return computeNotebookSlotLayout(notebook.pages, { arrangement: layoutMode, centerSize });
  }, [enabled, notebook, layoutMode, centerSize]);

  const activeRect = useMemo<PageWorldRect | null>(() => {
    if (!worldLayout || !notebook) return null;
    const idx = notebook.activePageIndex;
    if (!Number.isInteger(idx) || idx < 0 || idx >= worldLayout.rects.length) return null;
    return worldLayout.rects[idx];
  }, [worldLayout, notebook]);

  // Latest-value refs for the camera subscription callback (stable identity).
  const layoutRef = useRef(worldLayout);
  layoutRef.current = worldLayout;
  const activeRectRef = useRef(activeRect);
  activeRectRef.current = activeRect;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const onSelectPageRef = useRef(onSelectPage);
  onSelectPageRef.current = onSelectPage;

  // ------------------------------------------------- anchor + visible pages
  const [anchorPageId, setAnchorPageId] = useState<string | null>(null);
  const [visiblePageIds, setVisiblePageIds] = useState<string[]>([]);
  const anchorPageIdRef = useRef<string | null>(null);
  const visibleKeyRef = useRef<string>('');

  const getViewportSize = useCallback((): { width: number; height: number } => {
    if (navigation.getViewportSize) return navigation.getViewportSize();
    const el = viewportRef.current;
    return { width: el?.clientWidth ?? 0, height: el?.clientHeight ?? 0 };
  }, [navigation, viewportRef]);

  /**
   * Resolves the anchor page (hysteresis) + visible neighbor set from the
   * current camera. Pure state updates — never touches the camera itself.
   */
  const resolveViewport = useCallback(
    (camera: WorldCameraState) => {
      const layout = layoutRef.current;
      const active = activeRectRef.current;
      if (!enabledRef.current || !layout || !active) return;
      const vp = getViewportSize();
      if (vp.width <= 0 || vp.height <= 0) return;

      const center = viewportCenterToWorld(camera, active, vp.width, vp.height);
      const nextAnchor = resolveAnchorPage(
        center,
        layout,
        anchorPageIdRef.current,
        ANCHOR_HYSTERESIS_RATIO
      );
      if (nextAnchor !== anchorPageIdRef.current) {
        anchorPageIdRef.current = nextAnchor;
        setAnchorPageId(nextAnchor);
      }

      const viewRect = computeViewportWorldRect(camera, active, vp.width, vp.height);
      const safeZoom = Number.isFinite(camera.zoom) && camera.zoom > 0 ? camera.zoom : 1;
      // Half a viewport of overscan so ghosts are ready before they scroll in.
      const overscan = Math.max(vp.width, vp.height) / safeZoom / 2;
      const visible = getVisiblePages(viewRect, layout, overscan);
      const ids = visible.map((r) => r.pageId);
      const key = ids.join(',');
      if (key !== visibleKeyRef.current) {
        visibleKeyRef.current = key;
        setVisiblePageIds(ids);
      }
    },
    [getViewportSize]
  );

  // Subscribe to camera changes; re-resolve immediately on layout/active
  // changes (camera unchanged) and reset the tracking state when disabled.
  useEffect(() => {
    if (!enabled || !worldLayout || !activeRect) {
      anchorPageIdRef.current = null;
      visibleKeyRef.current = '';
      setAnchorPageId(null);
      setVisiblePageIds([]);
      return;
    }
    resolveViewport(navigation.getCameraState());
    return navigation.subscribeCamera((camera) => resolveViewport(camera));
  }, [enabled, worldLayout, activeRect, navigation, resolveViewport]);

  const anchorPageIndex = useMemo<number | null>(() => {
    if (!worldLayout || !anchorPageId) return null;
    const rect = worldLayout.rects.find((r) => r.pageId === anchorPageId);
    return rect ? rect.index : null;
  }, [worldLayout, anchorPageId]);

  /**
   * Builds the World clamp object shared with useCanvasNavigation: bounds +
   * active rect (Phase 1) plus the Phase 2A additions — the dynamic minZoom
   * floor (focus-window AABB vs viewport, so notebook mode never zooms out to
   * 1%), the arrangement strategy, and the slot list (arm-aware clamp for
   * `cross`). Single-page mode never sets the clamp (zero overhead).
   */
  const buildWorldClamp = useCallback(
    (
      layout: NotebookWorldLayout,
      active: PageWorldRect,
      anchorIndex: number | null
    ): NotebookWorldClamp => {
      const focus = computeFocusWindowBounds(layout, anchorIndex ?? active.index);
      const vp = getViewportSize();
      return {
        bounds: layout.bounds,
        activeRect: active,
        minZoom:
          vp.width > 0 && vp.height > 0
            ? computeDynamicMinZoom(focus.width, focus.height, vp.width, vp.height)
            : undefined,
        arrangement: layout.arrangement,
        slots: layout.slots,
      };
    },
    [getViewportSize]
  );

  // ------------------------------------------------------ world clamp sync
  useEffect(() => {
    worldClampRef.current =
      enabled && worldLayout && activeRect
        ? buildWorldClamp(worldLayout, activeRect, anchorPageIndex)
        : null;
    return () => {
      worldClampRef.current = null;
    };
  }, [enabled, worldLayout, activeRect, anchorPageIndex, buildWorldClamp, worldClampRef]);

  // ------------------------------------------------- engine: world layout
  // EngineCore-level state (survives engine Document replacement) — pushed
  // whenever the layout or the active page's relative origin changes.
  useEffect(() => {
    if (!enabled || !worldLayout || !activeRect) {
      void clearNativeWorldLayout().catch(() => {});
      return;
    }
    void setNativeWorldLayout(buildEngineWorldLayout(worldLayout.bounds, activeRect)).catch(
      () => {}
    );
  }, [enabled, worldLayout, activeRect]);

  // ------------------------------------------------ engine: ghost slots
  const neighborSlots = useMemo<EngineNeighborSlot[]>(() => {
    if (!enabled || !worldLayout || !activeRect) return [];
    const visibleSet = new Set(visiblePageIds);
    const visible = worldLayout.rects.filter((r) => visibleSet.has(r.pageId));
    return buildEngineNeighborSlots(visible, activeRect, () => GHOST_BACKDROP, GHOST_OPACITY);
  }, [enabled, worldLayout, activeRect, visiblePageIds]);

  useEffect(() => {
    if (!enabled || !docId) {
      if (docId) void clearNativeNeighborPageSlots(docId).catch(() => {});
      return;
    }
    if (neighborSlots.length === 0) {
      void clearNativeNeighborPageSlots(docId).catch(() => {});
      return;
    }
    void setNativeNeighborPageSlots({ docId, slots: neighborSlots }).catch(() => {});
    // switchEpoch: re-push after the engine Document was replaced by a switch.
  }, [enabled, docId, neighborSlots, switchEpoch]);

  // --------------------------------------------- engine: ghost textures
  // Cache keyed per (docId, switchEpoch): the engine Document replacement
  // wipes uploaded textures, so the cache must not survive a switch.
  const textureCacheRef = useRef<Map<string, GhostTexture>>(new Map());
  const cacheKeyRef = useRef<string>('');
  const textureGenRef = useRef(0);

  useEffect(() => {
    const key = `${docId ?? ''}:${switchEpoch}`;
    if (cacheKeyRef.current !== key) {
      cacheKeyRef.current = key;
      textureCacheRef.current.clear();
    }
  }, [docId, switchEpoch]);

  useEffect(() => {
    const gen = ++textureGenRef.current;
    if (!enabled || !docId || !notebook) return;
    const pdfSource = notebook.sources?.find((s) => s.kind === 'pdf') ?? null;
    for (const slot of neighborSlots) {
      const pageId = slot.pageId;
      if (textureCacheRef.current.has(pageId)) continue;
      void loadGhostTexture(docId, pageId, notebook, pdfSource).then((tex) => {
        // Drop stale results (layout/switch changed while loading).
        if (gen !== textureGenRef.current || !tex) return;
        textureCacheRef.current.set(pageId, tex);
        void setNativeNeighborSlotTexture({
          docId,
          pageId,
          width: tex.width,
          height: tex.height,
          bytes: tex.rgba,
        }).catch(() => {});
      });
    }
  }, [enabled, docId, notebook, neighborSlots, switchEpoch]);

  // ------------------------------------------------------- handoff & jump
  const applyPan = useCallback(
    (nextPan: { x: number; y: number }) => {
      if (navigation.setCameraLive) {
        navigation.setCameraLive({ pan: nextPan }, true, 'programmatic');
      } else {
        navigation.setPanLive?.(nextPan, true);
      }
    },
    [navigation]
  );

  const beginHandoffToPage = useCallback(
    (targetIndex: number): boolean => {
      const layout = layoutRef.current;
      const active = activeRectRef.current;
      if (!enabledRef.current || !layout || !active) return false;
      if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= layout.rects.length) {
        return false;
      }
      const target = layout.rects[targetIndex];
      if (target.pageId === active.pageId) return false;

      const camera = navigation.getCameraState();
      // Update the clamp to the TARGET page's rect BEFORE applying the
      // compensated pan, so clampPan validates against the new origin.
      const anchorIdx = layout.rects.find((r) => r.pageId === anchorPageIdRef.current)?.index ?? null;
      worldClampRef.current = buildWorldClamp(layout, target, anchorIdx);
      // 0-px frozen viewport: pan += zoom·R·flip·(newCenter − oldCenter).
      applyPan(handoffPanCompensation(active, target, camera));
      onSelectPageRef.current?.(targetIndex);
      return true;
    },
    [navigation, worldClampRef, applyPan, buildWorldClamp]
  );

  const jumpToPage = useCallback(
    (index: number): void => {
      const layout = layoutRef.current;
      if (!enabledRef.current || !layout) return;
      if (!Number.isInteger(index) || index < 0 || index >= layout.rects.length) return;
      const target = layout.rects[index];
      const camera = navigation.getCameraState();
      worldClampRef.current = buildWorldClamp(layout, target, null);
      const vp = getViewportSize();
      if (vp.width > 0 && vp.height > 0) {
        applyPan(panToCenterWorldPoint(pageWorldCenter(target), camera, target, vp.width, vp.height));
      }
      onSelectPageRef.current?.(index);
    },
    [navigation, worldClampRef, getViewportSize, applyPan, buildWorldClamp]
  );

  const handleNeighborPointerDown = useCallback(
    (clientX: number, clientY: number): boolean => {
      const layout = layoutRef.current;
      const active = activeRectRef.current;
      if (!enabledRef.current || !layout || !active) return false;
      const el = viewportRef.current;
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const camera = navigation.getCameraState();
      const world = screenToWorldPoint(
        { x: clientX - rect.left, y: clientY - rect.top },
        camera,
        active
      );
      const hit = hitTestPageAtWorldPoint(world.x, world.y, layout);
      if (!hit || hit.pageId === active.pageId) return false;
      return beginHandoffToPage(hit.index);
    },
    [navigation, viewportRef, beginHandoffToPage]
  );

  /**
   * Canvas Navigator strip preview loader: binds the module-level ghost-texture
   * loader (PDF tier-1 tile / flattened ink preview) to the active document.
   */
  const loadPagePreview = useCallback(
    (pageId: string): Promise<GhostTexture | null> => {
      if (!docId || !notebook) return Promise.resolve(null);
      const pdfSource = notebook.sources?.find((s) => s.kind === 'pdf') ?? null;
      return loadGhostTexture(docId, pageId, notebook, pdfSource);
    },
    [docId, notebook]
  );

  return {
    enabled,
    worldLayout,
    activeRect,
    anchorPageId,
    anchorPageIndex,
    beginHandoffToPage,
    jumpToPage,
    handleNeighborPointerDown,
    loadPagePreview,
  };
}