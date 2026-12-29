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
 *  - Phase 3 — slot-aware handoff: `beginHandoffToSlot` + the slot-based
 *    `handleNeighborPointerDown` hit-test ALL slots by exact rect (cross
 *    layouts repeat pageIds at different rects — compensating against the
 *    wrong rect jumps the viewport). The slot-anchored active rect is kept in
 *    `activeSlotOverride` (self-healing), and the engine-side switch
 *    completion (`notebookSwitchEpoch`) is exposed to the cross-page stroke
 *    replay through the module-level stroke-handoff seam
 *    (utils/notebookHandoff).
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
  resolveAnchorPage,
  type NotebookWorldLayout,
  type PageWorldRect,
} from '../utils/notebookLayout';
import {
  HANDOFF_COMPLETION_TIMEOUT_MS,
  hitTestSlotAtWorldPoint,
  isSameWorldRect,
  setNotebookStrokeHandoffContext,
  slotRectToPageWorldRect,
  type NotebookStrokeHandoffContext,
} from '../utils/notebookHandoff';
import {
  buildEngineWorldLayout,
  computeDynamicMinZoom,
  computeRecenteredCamera,
  handoffPanCompensation,
  pageWorldCenter,
  panToCenterWorldPoint,
  screenToWorldPoint,
  toActiveRelativeTuple,
  viewportCenterToWorld,
  type EngineNeighborSlot,
  type NotebookWorldClamp,
  type WorldCameraState,
} from '../utils/notebookWorldCamera';
import { computeFocusWindowBounds } from '../utils/notebookNavigator';
import { GhostRenderQueue, NotebookRingCache } from '../utils/notebookRingCache';
import { RING_TIER_CORE, type RingTier } from '../utils/notebookContracts';
import type {
  LayoutSlot,
  NotebookGridSize,
  NotebookLayoutDirection,
  NotebookLayoutMode,
} from '../utils/notebookContracts';
import {
  notifyNotebookFocusOverlay,
  setNotebookFocusOverlayProvider,
  type NotebookFocusOverlayProvider,
} from '../utils/notebookFocusOverlay';
import { getPdfRendererClient } from '../services/pdf/pdfRendererClient';
import { webDocumentStorage } from '../utils/webStorage/webDocumentStorage';
import { decodePngToRgba, extractInkPreviewPng } from '../utils/webThumbnail';
import { useDocumentStore } from '../stores';
import type { CanvasNavigationHandle } from './useCanvasNavigation';

/** Low-res PDF tile tier for ghost previews (same tier the base quad uses). */
const GHOST_PDF_ZOOM_TIER = 1;
/** Phase 2B outer-ring tier: half-res fast preview (PDF pages only — ink
 *  previews come from the serializer's fixed-resolution `preview.png`). */
const GHOST_PDF_ZOOM_TIER_OUTER = 0.5;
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
  /** Resolved linear stacking axis (resolveEffectiveLayoutDirection; default 'vertical'). */
  direction?: NotebookLayoutDirection;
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
  /**
   * Phase 3 — slot-anchored seamless handoff: activate the slot's page with
   * the 0-px frozen viewport compensated against the EXACT hit slot's rect
   * (never the page's primary rect — cross layouts repeat pageIds at
   * different rects). Also arms the switch-completion signal that the
   * cross-page stroke replay waits on.
   */
  beginHandoffToSlot: (slot: LayoutSlot | null | undefined) => boolean;
  /** Pan to a page's World rect center, then select it (nav click). */
  jumpToPage: (index: number) => void;
  /**
   * "Fit Current Page" (toolbar switcher): snap zoom/pan so the active focus
   * page fills the viewport (zoom clamped to the dynamic minZoom floor).
   */
  fitCurrentPage: () => void;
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
 * Phase 3 — slot-anchored handoff override: when the active page was
 * activated through a NON-primary slot (cross layouts repeat pageIds at
 * different rects), the camera is re-expressed around the SLOT's rect. The
 * slot is re-resolved by id in the CURRENT layout (self-healing across
 * layout changes); a missing slot falls back to the primary rect.
 */
interface ActiveSlotOverride {
  pageIndex: number;
  slotId: string;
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
  pdfSource: NoteinkSourceMeta | null,
  zoomTier: number = GHOST_PDF_ZOOM_TIER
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
        zoomTier,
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
  const { notebook, navigation, docId, viewportRef, enabled, layoutMode, centerSize, direction, worldClampRef, onSelectPage } =
    params;

  // Engine-side page-switch completion signal (the engine Document is
  // REPLACED by a switch, wiping display-only ghost slots/textures).
  const switchEpoch = useDocumentStore((s) => s.notebookSwitchEpoch);

  // ---------------------------------------------------------------- layout
  // Phase 2A: arrangement strategy + center size come from the resolved
  // settings (defaults 'linear'/3 → Phase 1 geometry byte-for-byte).
  // Focus Cross refinement: `cross` is focus-centered — the memo re-runs on
  // every active-page change (the notebook identity carries activePageIndex)
  // so the focus page always re-lays out at the cross center. Other
  // arrangements pass focusIndex=null → layout-stable across page switches.
  const worldLayout = useMemo<NotebookWorldLayout | null>(() => {
    if (!enabled || !notebook || notebook.pages.length === 0) return null;
    return computeNotebookSlotLayout(notebook.pages, {
      arrangement: layoutMode,
      centerSize,
      direction,
      focusIndex: layoutMode === 'cross' ? notebook.activePageIndex : null,
    });
  }, [enabled, notebook, layoutMode, centerSize, direction]);

  // Phase 3 — slot-anchored handoff override (see ActiveSlotOverride).
  const [activeSlotOverride, setActiveSlotOverride] = useState<ActiveSlotOverride | null>(null);

  const activeRect = useMemo<PageWorldRect | null>(() => {
    if (!worldLayout || !notebook) return null;
    const idx = notebook.activePageIndex;
    if (!Number.isInteger(idx) || idx < 0 || idx >= worldLayout.rects.length) return null;
    // Phase 3 — slot-anchored override: re-resolve the hit slot in the
    // CURRENT layout (self-healing across layout changes); a missing slot
    // falls back to the primary rect.
    const override = activeSlotOverride;
    if (override && override.pageIndex === idx) {
      const slot = worldLayout.slots.find((s) => s.slotId === override.slotId);
      // Focus-centered cross re-lays out on every page switch: the stored
      // slotId may now hold a DIFFERENT page. Only honor the override while
      // it still resolves to the active page's own geometry.
      if (slot && slot.pageId === worldLayout.rects[idx].pageId) {
        return slotRectToPageWorldRect(slot);
      }
    }
    return worldLayout.rects[idx];
  }, [worldLayout, notebook, activeSlotOverride]);

  // Latest-value refs for the camera subscription callback (stable identity).
  const layoutRef = useRef(worldLayout);
  layoutRef.current = worldLayout;
  const activeRectRef = useRef(activeRect);
  activeRectRef.current = activeRect;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const onSelectPageRef = useRef(onSelectPage);
  onSelectPageRef.current = onSelectPage;

  // ------------------------------------------- Phase 3: handoff completion
  // The engine-side switch completion signal: `notebookSwitchEpoch` bumps
  // after switchNotebookPage replaced the engine Document (the async
  // openNativeDocumentBytes flow). A pending cross-page stroke replay waits
  // on the deferred armed by beginHandoffToSlot; a superseded handoff fails
  // it (the pointer handler then drops the buffered replay).
  const handoffDeferredRef = useRef<{
    promise: Promise<'landed' | 'failed'>;
    resolve: (result: 'landed' | 'failed') => void;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);

  const settleHandoffDeferred = useCallback((result: 'landed' | 'failed') => {
    const pending = handoffDeferredRef.current;
    if (!pending) return;
    handoffDeferredRef.current = null;
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pending.resolve(result);
  }, []);

  const armHandoffCompletion = useCallback(() => {
    // A superseded handoff can never land for its own stroke — fail it.
    settleHandoffDeferred('failed');
    let resolve: (result: 'landed' | 'failed') => void = () => {};
    const promise = new Promise<'landed' | 'failed'>((res) => {
      resolve = res;
    });
    const timer = setTimeout(() => settleHandoffDeferred('failed'), HANDOFF_COMPLETION_TIMEOUT_MS);
    handoffDeferredRef.current = { promise, resolve, timer };
  }, [settleHandoffDeferred]);

  const awaitHandoffCompletion = useCallback(
    (): Promise<'landed' | 'failed'> => {
      const pending = handoffDeferredRef.current;
      return pending ? pending.promise : Promise.resolve('failed');
    },
    []
  );

  // The switch-completion signal: every epoch bump means the engine Document
  // was replaced — any pending stroke-handoff replay may now proceed.
  useEffect(() => {
    settleHandoffDeferred('landed');
  }, [switchEpoch, settleHandoffDeferred]);

  // Unmount: fail any pending handoff (drops buffered replays cleanly).
  useEffect(() => () => settleHandoffDeferred('failed'), [settleHandoffDeferred]);

  // ------------------------------------------------- anchor tracking
  const [anchorPageId, setAnchorPageId] = useState<string | null>(null);
  const anchorPageIdRef = useRef<string | null>(null);

  const getViewportSize = useCallback((): { width: number; height: number } => {
    if (navigation.getViewportSize) return navigation.getViewportSize();
    const el = viewportRef.current;
    return { width: el?.clientWidth ?? 0, height: el?.clientHeight ?? 0 };
  }, [navigation, viewportRef]);

  /**
   * Resolves the anchor page (hysteresis) from the current camera. Pure state
   * update — never touches the camera itself. (Phase 2B: the visible-neighbor
   * set moved to the anchor-centric ring cache — the per-pan visible-page scan
   * is gone, keeping the camera hot path allocation-light.)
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
    },
    [getViewportSize]
  );

  // Subscribe to camera changes; re-resolve immediately on layout/active
  // changes (camera unchanged) and reset the tracking state when disabled.
  useEffect(() => {
    if (!enabled || !worldLayout || !activeRect) {
      anchorPageIdRef.current = null;
      setAnchorPageId(null);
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
      // BUG #19 (cold start): always compute the dynamic minZoom — even on a
      // 0×0 viewport (computeDynamicMinZoom degrades to DYNAMIC_MIN_ZOOM_FLOOR),
      // so worldClampRef.current.minZoom is never `undefined` and zoomFloor()
      // never falls back to the global 0.001 MIN_ZOOM in notebook mode.
      const camera = navigation.getCameraState();
      return {
        bounds: layout.bounds,
        activeRect: active,
        minZoom: computeDynamicMinZoom(focus.width, focus.height, vp.width, vp.height),
        arrangement: layout.arrangement,
        slots: layout.slots,
        // BUG #19: carry the camera flip so the pan clamp mirrors correctly.
        flipX: camera.flipX ?? false,
        flipY: camera.flipY ?? false,
      };
    },
    [getViewportSize, navigation]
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

  // ------------------------------------------------- Focus Cross re-centering
  /**
   * Re-centers the camera on the active page's World rect (Focus Cross: the
   * focus page is always centered) and enforces the dynamic minZoom floor so
   * the viewport never gets stranded in empty matte. `fit` additionally
   * scales the page to fit the viewport ("Fit Current Page"). Pan + zoom are
   * applied atomically through setCameraLive, which clamps zoom to
   * [minZoom, MAX_ZOOM] and pan to the arm-aware world clamp.
   */
  const recenterCameraOnActive = useCallback(
    (fit = false) => {
      if (!enabledRef.current) return;
      const rect = activeRectRef.current;
      if (!rect) return;
      const vp = getViewportSize();
      const camera = navigation.getCameraState();
      // Pure math (centering + minZoom floor + fit) — see computeRecenteredCamera.
      const next = computeRecenteredCamera({
        rect,
        camera,
        currentZoom: navigation.zoomRef.current,
        minZoom: worldClampRef.current?.minZoom,
        viewport: vp,
        fit,
      });
      if (!next) return; // Invalid viewport — skip instead of producing NaN.
      if (navigation.setCameraLive) {
        navigation.setCameraLive({ pan: next.pan, zoom: next.zoom }, true, 'programmatic');
      } else {
        navigation.setPanLive?.(next.pan, true);
        if (Math.abs(next.zoom - navigation.zoomRef.current) > 1e-9) {
          navigation.setZoomLive?.(next.zoom, true);
        }
      }
    },
    [navigation, worldClampRef, getViewportSize]
  );

  // Focus Cross: the focus page is ALWAYS centered — re-center the camera
  // whenever the active rect changes (page switch / handoff / re-layout).
  const isCrossLayout = layoutMode === 'cross';
  useEffect(() => {
    if (!enabled || !isCrossLayout || !activeRect) return;
    recenterCameraOnActive(false);
  }, [enabled, isCrossLayout, activeRect, recenterCameraOnActive]);

  // Create-time centering (ALL arrangements, incl. linear): a freshly
  // created/opened notebook must not inherit the single-canvas camera
  // (zoom 1.0 / pan {0,0} default, or a window-estimate fit taken while the
  // viewport was still 0×0 during the home→workspace transition — the
  // "blank Notebook renders completely white" bug). Fit the active page's
  // world rect once the viewport reports a real size. Cross layout keeps
  // its always-center effect above; page switches within a doc keep the
  // user's camera (linear is free-pan). Once per docId.
  const createCenteredDocRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || !docId) {
      createCenteredDocRef.current = null;
      return;
    }
    if (createCenteredDocRef.current === docId) return;
    if (!worldLayout || !activeRect) return; // wait for the layout to resolve
    let disposed = false;
    let raf = 0;
    let ticks = 0;
    const attempt = () => {
      if (disposed) return;
      const vp = getViewportSize();
      if (vp.width > 0 && vp.height > 0) {
        recenterCameraOnActive(true);
        createCenteredDocRef.current = docId;
        return;
      }
      // Viewport still 0×0 (element not laid out yet) — retry, bounded.
      if (++ticks < 600) raf = requestAnimationFrame(attempt);
      else createCenteredDocRef.current = docId; // give up; don't spin forever
    };
    raf = requestAnimationFrame(attempt);
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
    };
  }, [enabled, docId, worldLayout, activeRect, getViewportSize, recenterCameraOnActive]);

  // Auto Re-center on Layout Switch: whenever the arrangement / center size /
  // direction changes, re-center on the active page and enforce the new
  // minZoom floor. Compared against the previous param values (StrictMode-
  // safe: an effect remount with unchanged params is a no-op).
  const recenterRef = useRef(recenterCameraOnActive);
  recenterRef.current = recenterCameraOnActive;
  const prevLayoutParamsRef = useRef({ layoutMode, centerSize, direction });
  useEffect(() => {
    const prev = prevLayoutParamsRef.current;
    prevLayoutParamsRef.current = { layoutMode, centerSize, direction };
    if (prev.layoutMode === layoutMode && prev.centerSize === centerSize && prev.direction === direction) {
      return;
    }
    recenterRef.current(false);
  }, [layoutMode, centerSize, direction]);

  // "Fit Current Page" (toolbar switcher): snap zoom/pan to the active page.
  const fitCurrentPage = useCallback(() => {
    recenterCameraOnActive(true);
  }, [recenterCameraOnActive]);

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
  // Phase 2B: ring-cache-driven ghost set — anchor-centric tier assignments
  // under the VRAM budget replace the Phase 1 visible-page scan. The live
  // document's primary rect is skipped (the engine renders the active page
  // there); cross-arm slots repeating the active pageId ARE ghosts (the
  // engine texture map dedups pixel data per page_id).
  const ringCacheRef = useRef<NotebookRingCache | null>(null);
  if (!ringCacheRef.current) ringCacheRef.current = new NotebookRingCache();
  const ghostQueueRef = useRef<GhostRenderQueue | null>(null);
  if (!ghostQueueRef.current) ghostQueueRef.current = new GhostRenderQueue();
  const ghostGenRef = useRef(0);
  const ghostInFlightRef = useRef<Set<string>>(new Set());
  const ghostDrainingRef = useRef(false);
  // Latest-value context for the queue drain (stable identity — the recursive
  // drain must never capture stale doc/notebook/quality data).
  const ghostRenderCtxRef = useRef<{
    docId: string | null;
    notebook: NotebookDocumentMeta | null;
    bestTier: Map<string, RingTier>;
  }>({ docId: null, notebook: null, bestTier: new Map() });

  const ringResult = useMemo(() => {
    if (!enabled || !worldLayout || worldLayout.slots.length === 0) return null;
    const anchorIdx = anchorPageIndex ?? notebook?.activePageIndex ?? 0;
    const cache = ringCacheRef.current;
    if (!cache) return null;
    // assignRings BEFORE applyBudget on the SAME instance (the budget resolves
    // slot rects from the last assignRings input).
    const assignments = cache.assignRings(worldLayout.slots, anchorIdx);
    const { accepted, evictedPageIds } = cache.applyBudget(assignments);
    // Texture quality per pageId = the highest tier any of its slots reached
    // (one GPU texture per pageId — the engine map dedups by page_id).
    const bestTier = new Map<string, RingTier>();
    for (const a of accepted) {
      const cur = bestTier.get(a.pageId);
      if (cur === undefined || a.tier > cur) bestTier.set(a.pageId, a.tier);
    }
    return { accepted, evictedPageIds, bestTier };
  }, [enabled, worldLayout, anchorPageIndex, notebook]);

  const neighborSlots = useMemo<EngineNeighborSlot[]>(() => {
    if (!enabled || !worldLayout || !activeRect || !ringResult) return [];
    const slotById = new Map(worldLayout.slots.map((s) => [s.slotId, s]));
    const slots: EngineNeighborSlot[] = [];
    for (const a of ringResult.accepted) {
      const slot = slotById.get(a.slotId);
      if (!slot) continue;
      // Skip the live document's primary rect — cross-arm duplicates of the
      // active pageId at OTHER rects stay as ghosts.
      if (
        slot.pageId === activeRect.pageId &&
        slot.rect.x === activeRect.x &&
        slot.rect.y === activeRect.y &&
        slot.rect.width === activeRect.width &&
        slot.rect.height === activeRect.height
      ) {
        continue;
      }
      slots.push({
        pageId: a.pageId,
        worldRect: toActiveRelativeTuple(
          {
            x: slot.rect.x,
            y: slot.rect.y,
            width: slot.rect.width,
            height: slot.rect.height,
            index: a.pageIndex,
            pageId: a.pageId,
          },
          activeRect
        ),
        backdrop: GHOST_BACKDROP,
        opacity: GHOST_OPACITY,
      });
    }
    return slots;
  }, [enabled, worldLayout, activeRect, ringResult]);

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

  useEffect(() => {
    const key = `${docId ?? ''}:${switchEpoch}`;
    if (cacheKeyRef.current !== key) {
      cacheKeyRef.current = key;
      textureCacheRef.current.clear();
    }
  }, [docId, switchEpoch]);

  /**
   * Phase 2B: priority-queue drain — pulls ghost-render requests (closest to
   * anchor first, max 2 concurrent via the queue) and uploads each texture.
   * The generation check drops uploads whose requests were superseded by a
   * faster scroll or an engine-side page switch. Recursive: every completion
   * pulls the next request.
   */
  const drainGhostQueue = useCallback(() => {
    if (ghostDrainingRef.current) return;
    ghostDrainingRef.current = true;
    try {
      const queue = ghostQueueRef.current;
      if (!queue) return;
      let req = queue.dequeue();
      while (req) {
        const { docId, notebook, bestTier } = ghostRenderCtxRef.current;
        const pageId = req.pageId;
        if (!docId || !notebook) {
          queue.fail(pageId);
          req = queue.dequeue();
          continue;
        }
        const gen = ghostGenRef.current;
        ghostInFlightRef.current.add(pageId);
        const pdfSource = notebook.sources?.find((s) => s.kind === 'pdf') ?? null;
        // Tier quality: core/active rings get the crisp tier; outer-ring arms
        // get the half-res fast preview (PDF pages; ink previews are fixed-res).
        const tier = bestTier.get(pageId) ?? RING_TIER_CORE;
        const zoomTier = tier >= RING_TIER_CORE ? GHOST_PDF_ZOOM_TIER : GHOST_PDF_ZOOM_TIER_OUTER;
        void (async () => {
          try {
            const tex = await loadGhostTexture(docId, pageId, notebook, pdfSource, zoomTier);
            if (gen === ghostGenRef.current && tex) {
              textureCacheRef.current.set(pageId, tex);
              await setNativeNeighborSlotTexture({
                docId,
                pageId,
                width: tex.width,
                height: tex.height,
                bytes: tex.rgba,
              });
            }
            queue.complete(pageId);
          } catch {
            queue.fail(pageId);
          } finally {
            ghostInFlightRef.current.delete(pageId);
            drainGhostQueue();
          }
        })();
        req = queue.dequeue();
      }
    } finally {
      ghostDrainingRef.current = false;
    }
  }, []);

  // Submit ghost-render requests for accepted (non-evicted) pageIds — one per
  // unique pageId (dedup), priority = distance from anchor, max 2 concurrent
  // via the queue. The generation bump cancels pending stale requests
  // (fast-scroll abort); in-flight uploads are dropped by the gen check.
  useEffect(() => {
    ghostRenderCtxRef.current = {
      docId,
      notebook,
      bestTier: ringResult?.bestTier ?? new Map(),
    };
    if (!enabled || !docId || !notebook || !ringResult) return;
    const queue = ghostQueueRef.current;
    if (!queue) return;
    ghostGenRef.current = queue.nextGeneration();
    const gen = ghostGenRef.current;
    const submitted = new Set<string>();
    for (const a of ringResult.accepted) {
      if (submitted.has(a.pageId)) continue;
      submitted.add(a.pageId);
      if (textureCacheRef.current.has(a.pageId)) continue;
      if (ghostInFlightRef.current.has(a.pageId)) continue;
      queue.submit({
        pageId: a.pageId,
        slotId: a.slotId,
        priority: a.distanceFromAnchor,
        generation: gen,
      });
    }
    drainGhostQueue();
  }, [enabled, docId, notebook, ringResult, switchEpoch, drainGhostQueue]);

  // Phase 2B: budget-evicted pageIds release their JS bitmap + engine GPU
  // texture (empty rgba removes it — doc.rs contract), keeping VRAM ≤ budget.
  useEffect(() => {
    if (!docId || !ringResult) return;
    for (const pageId of ringResult.evictedPageIds) {
      if (!textureCacheRef.current.has(pageId)) continue;
      textureCacheRef.current.delete(pageId);
      void setNativeNeighborSlotTexture({
        docId,
        pageId,
        width: 1,
        height: 1,
        bytes: new Uint8Array(0),
      }).catch(() => {});
    }
  }, [docId, ringResult]);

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

      // Focus Cross: the layout re-centers on the target after the switch
      // (the re-center effect places the camera on the new focus page); the
      // 0-px compensation + clamp pre-update assume STATIC geometry and
      // would fight the re-layout — skip both.
      if (layout.arrangement === 'cross') {
        onSelectPageRef.current?.(targetIndex);
        setActiveSlotOverride(null);
        return true;
      }

      const camera = navigation.getCameraState();
      // Update the clamp to the TARGET page's rect BEFORE applying the
      // compensated pan, so clampPan validates against the new origin.
      const anchorIdx = layout.rects.find((r) => r.pageId === anchorPageIdRef.current)?.index ?? null;
      worldClampRef.current = buildWorldClamp(layout, target, anchorIdx);
      // 0-px frozen viewport: pan += zoom·R·flip·(newCenter − oldCenter).
      applyPan(handoffPanCompensation(active, target, camera));
      onSelectPageRef.current?.(targetIndex);
      // Phase 3 — index-based handoff activates the PRIMARY rect; drop any
      // slot-anchored override.
      setActiveSlotOverride(null);
      return true;
    },
    [navigation, worldClampRef, applyPan, buildWorldClamp]
  );

  /**
   * Phase 3 — slot-anchored seamless handoff: activate the slot's page with
   * the 0-px frozen viewport compensated against the EXACT hit slot's rect
   * (never the page's primary rect — in `cross` layouts the same pageId
   * appears at multiple rects, and compensating against the wrong one makes
   * the viewport jump by the cell delta). Also arms the switch-completion
   * signal that the cross-page stroke replay waits on.
   */
  const beginHandoffToSlot = useCallback(
    (slot: LayoutSlot | null | undefined): boolean => {
      const layout = layoutRef.current;
      const active = activeRectRef.current;
      if (!enabledRef.current || !layout || !active) return false;
      if (!slot || !slot.rect) return false;
      if (slot.pageId === active.pageId) return false;
      const targetIndex = slot.pageIndex;
      if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= layout.rects.length) {
        return false;
      }
      // Focus Cross: same rationale as beginHandoffToPage — the re-center
      // effect places the camera on the new focus page; skip the 0-px
      // compensation, the immediate activeRectRef write, and the slot
      // override (the re-layout invalidates the stored slotId).
      if (layout.arrangement === 'cross') {
        armHandoffCompletion();
        onSelectPageRef.current?.(targetIndex);
        setActiveSlotOverride(null);
        return true;
      }
      const primary = layout.rects[targetIndex];
      // Compensate against the slot rect when it differs from the primary
      // rect (identical geometry → identical compensation; keep the primary
      // rect object for clamp/bounds consistency).
      const slotRect = slotRectToPageWorldRect(slot);
      const effective = isSameWorldRect(slot.rect, primary) ? primary : slotRect;
      const camera = navigation.getCameraState();
      // Update the clamp to the effective rect BEFORE applying the
      // compensated pan, so clampPan validates against the new origin.
      const anchorIdx = layout.rects.find((r) => r.pageId === anchorPageIdRef.current)?.index ?? null;
      worldClampRef.current = buildWorldClamp(layout, effective, anchorIdx);
      // 0-px frozen viewport: pan += zoom·R·flip·(newCenter − oldCenter).
      applyPan(handoffPanCompensation(active, effective, camera));
      // Keep camera subscribers consistent until the re-render lands.
      activeRectRef.current = effective;
      setActiveSlotOverride(
        effective === primary ? null : { pageIndex: targetIndex, slotId: slot.slotId }
      );
      // Arm the switch-completion signal (Phase 3 cross-page stroke replay
      // waits on it; harmless for plain pointerdown handoffs).
      armHandoffCompletion();
      onSelectPageRef.current?.(targetIndex);
      return true;
    },
    [navigation, worldClampRef, applyPan, buildWorldClamp, armHandoffCompletion]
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
      // Phase 3 — nav clicks activate the PRIMARY rect; drop any override.
      setActiveSlotOverride(null);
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
      // Phase 3 — SLOT-based hit-test (ALL slots, exact rect containment):
      // in `cross` layouts the same pageId appears in multiple slots at
      // different rects; the EXACT hit slot drives the handoff compensation
      // (the Phase 1 page-based hit-test could compensate against the wrong
      // rect → visible jump).
      const slot = hitTestSlotAtWorldPoint(world.x, world.y, layout.slots);
      if (!slot || slot.pageId === active.pageId) return false;
      return beginHandoffToSlot(slot);
    },
    [navigation, viewportRef, beginHandoffToSlot]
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

  // --------------------------------------------- Phase 3: pointer seam
  // Module-level seam consumed by useCanvasPointerHandlers (the pointer
  // handler cannot receive props through the unowned AppShell/CanvasArea
  // chain). Registered while Continuous Scroll is enabled; single-page mode
  // never registers → the pointer hot path short-circuits on a null check.
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  const beginHandoffToSlotRef = useRef(beginHandoffToSlot);
  beginHandoffToSlotRef.current = beginHandoffToSlot;
  const awaitHandoffCompletionRef = useRef(awaitHandoffCompletion);
  awaitHandoffCompletionRef.current = awaitHandoffCompletion;
  const strokeHandoffContextRef = useRef<NotebookStrokeHandoffContext | null>(null);
  if (!strokeHandoffContextRef.current) {
    strokeHandoffContextRef.current = {
      getLayout: () => layoutRef.current,
      getActiveRect: () => activeRectRef.current,
      getCamera: () => navigationRef.current.getCameraState(),
      beginHandoffToSlot: (slot) => beginHandoffToSlotRef.current(slot),
      awaitHandoffCompletion: () => awaitHandoffCompletionRef.current(),
    };
  }
  useEffect(() => {
    if (!enabled) return;
    const ctx = strokeHandoffContextRef.current;
    if (ctx) setNotebookStrokeHandoffContext(ctx);
    return () => {
      setNotebookStrokeHandoffContext(null);
    };
  }, [enabled]);

  // --------------------------------------------- focus overlay registration
  // Display-only seam for the canvas focus highlight (NotebookFocusOverlay):
  // registered while Continuous Scroll is enabled; single-page mode never
  // registers → the overlay stays hidden with zero overhead.
  const focusOverlayProviderRef = useRef<NotebookFocusOverlayProvider | null>(null);
  if (!focusOverlayProviderRef.current) {
    focusOverlayProviderRef.current = {
      getActiveRect: () => activeRectRef.current,
      getArrangement: () => layoutRef.current?.arrangement ?? null,
      getNavigation: () => navigationRef.current,
    };
  }
  useEffect(() => {
    if (!enabled) return;
    const provider = focusOverlayProviderRef.current;
    if (provider) setNotebookFocusOverlayProvider(provider);
    return () => {
      setNotebookFocusOverlayProvider(null);
    };
  }, [enabled]);
  // Notify overlay listeners when the active rect / arrangement changes
  // (the provider identity is stable; camera updates flow through
  // subscribeCamera inside the overlay component).
  useEffect(() => {
    notifyNotebookFocusOverlay();
  }, [activeRect, worldLayout]);

  return {
    enabled,
    worldLayout,
    activeRect,
    anchorPageId,
    anchorPageIndex,
    beginHandoffToPage,
    beginHandoffToSlot,
    jumpToPage,
    fitCurrentPage,
    handleNeighborPointerDown,
    loadPagePreview,
  };
}