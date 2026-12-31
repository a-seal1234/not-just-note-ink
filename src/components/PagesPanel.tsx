import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Combine,
  Copy,
  Download,
  FileWarning,
  FolderOpen,
  Hash,
  Plus,
  Ruler,
  Settings2,
  SquareSplitHorizontal,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { projectManager } from '../services/projectManager';
import { shallowEqual, uiStoreActions, useDocumentStore } from '../stores';
import {
  findPageIndexOfDocument,
  projectStoreActions,
  useProjectStore,
} from '../stores/useProjectStore';
import type { ProjectLayout } from '../types/project';
import { isTauriDesktop } from '../utils/osFileOpen';
import { arrangePages, findFacingPair, movePages, pageNumber, PageSlot } from '../utils/projectLayout';

export interface PagesPanelProps {
  onOpenFile: () => void;
}

const DRAG_THRESHOLD_PX = 5;
/** Width of a spread or single page as a share of the panel. Smaller ones sit side by side. */
const THUMB_SCALES = [1 / 8, 1 / 6, 1 / 4, 1 / 3, 1 / 2, 1, 1.5, 2, 3];
const DEFAULT_THUMB_ZOOM = THUMB_SCALES.indexOf(1);
/** Width limit of a single page at scale 1. */
const SINGLE_PAGE_MAX_PX = 180;
const THUMB_ZOOM_STORAGE_KEY = 'ink_studio_page_thumb_zoom';
/** Touchpads send many small wheel steps: this many pixels make one zoom step. */
const WHEEL_STEP_PX = 30;

function readThumbZoom(): number {
  try {
    const zoom = Number(localStorage.getItem(THUMB_ZOOM_STORAGE_KEY) ?? DEFAULT_THUMB_ZOOM);
    return zoom in THUMB_SCALES ? zoom : DEFAULT_THUMB_ZOOM;
  } catch {
    return DEFAULT_THUMB_ZOOM;
  }
}

const ICON_BUTTON =
  'p-1.5 rounded-ui-xs text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:pointer-events-none cursor-pointer transition-colors';
const SELECT =
  'min-w-0 px-1 py-0.5 text-[10px] bg-ui-input border border-ui-subtle rounded-ui-xs text-ui-primary cursor-pointer';

export const PagesPanel: React.FC<PagesPanelProps> = React.memo(({ onOpenFile }) => {
  const { t } = useI18n();
  const project = useProjectStore((s) => s.project);
  const previews = useProjectStore((s) => s.previews);
  const selectedPageIds = useProjectStore((s) => s.selectedPageIds);
  const isBusy = useProjectStore((s) => s.isBusy);
  const showPrintGuides = useProjectStore((s) => s.showPrintGuides);

  const activeIndex = useDocumentStore((s) =>
    findPageIndexOfDocument(project, s.documents.find((d) => d.id === s.activeDocumentId))
  );
  const dirtyIndexes = useDocumentStore(
    (s) => s.documents.filter((d) => d.isDirty).map((d) => findPageIndexOfDocument(project, d)),
    shallowEqual
  );

  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [draggedIds, setDraggedIds] = useState<ReadonlySet<string>>(new Set());
  const anchorRef = useRef(0);
  const suppressClickRef = useRef(false);
  const stopDragRef = useRef<(() => void) | null>(null);
  const activeCellRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [thumbZoom, setThumbZoom] = useState(readThumbZoom);
  const hasProject = project !== null;

  const rows = useMemo(() => (project ? arrangePages(project.pages, project.layout) : []), [project]);
  const activePageId = project?.pages[activeIndex]?.id;

  useEffect(() => {
    activeCellRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activePageId]);
  useEffect(() => () => stopDragRef.current?.(), []);

  /** Row that keeps its place while zooming: the one under the pointer, else the top one. */
  const zoomAnchorRef = useRef<{ row: Element; x: number; y: number; atX: number; atY: number } | null>(null);
  const changeThumbZoom = (step: number, pointer?: { clientX: number; clientY: number }) => {
    const list = listRef.current;
    if (list) {
      const box = list.getBoundingClientRect();
      const x = pointer?.clientX ?? box.left + box.width / 2;
      const y = pointer?.clientY ?? box.top;
      const below = Array.from(list.children)
        .map((row) => ({ row, rect: row.getBoundingClientRect() }))
        .filter(({ rect }) => rect.bottom > y);
      const found = below.find(({ rect }) => rect.top <= y && rect.left <= x && rect.right > x) ?? below[0];
      zoomAnchorRef.current = found
        ? {
            row: found.row,
            x,
            y,
            atX: (x - found.rect.left) / (found.rect.width || 1),
            atY: (y - found.rect.top) / (found.rect.height || 1),
          }
        : null;
    }
    setThumbZoom((zoom) => Math.min(THUMB_SCALES.length - 1, Math.max(0, zoom + step)));
  };
  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current;
    const list = listRef.current;
    zoomAnchorRef.current = null;
    if (!anchor || !list) return;
    const rect = anchor.row.getBoundingClientRect();
    list.scrollTop += rect.top + anchor.atY * rect.height - anchor.y;
    list.scrollLeft += rect.left + anchor.atX * rect.width - anchor.x;
  }, [thumbZoom]);
  useEffect(() => {
    try {
      localStorage.setItem(THUMB_ZOOM_STORAGE_KEY, String(thumbZoom));
    } catch {
      // Without storage the zoom lasts until the app closes
    }
  }, [thumbZoom]);

  // React listens to the wheel passively, which cannot stop the webview from zooming the app.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    let distance = 0;
    const handleWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      distance += e.deltaMode === 0 ? e.deltaY : Math.sign(e.deltaY) * WHEEL_STEP_PX;
      if (Math.abs(distance) < WHEEL_STEP_PX) return;
      changeThumbZoom(distance < 0 ? 1 : -1, e);
      distance = 0;
    };
    list.addEventListener('wheel', handleWheel, { passive: false });
    return () => list.removeEventListener('wheel', handleWheel);
  }, [hasProject]);

  if (!project) {
    const supported = isTauriDesktop();
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2 p-4 text-center bg-ui-panel text-ui-primary">
        <BookOpen className="w-5 h-5 text-ui-icon-muted" />
        <p className="text-[11px] text-ui-muted">
          {supported
            ? t('A comic project keeps the pages of a book together.')
            : t('Comic projects need the desktop app.')}
        </p>
        {supported && (
          <>
            <button
              type="button"
              onClick={() => uiStoreActions.setNewProjectModalOpen(true)}
              className="w-full py-1.5 px-2 rounded-ui-sm text-[11px] font-medium bg-ui-accent text-ui-accent-contrast hover:opacity-90 cursor-pointer"
            >
              {t('New Comic Project...')}
            </button>
            <button
              type="button"
              onClick={onOpenFile}
              className="w-full py-1.5 px-2 rounded-ui-sm text-[11px] font-medium bg-ui-control hover:bg-ui-control-hover border border-ui-subtle cursor-pointer flex items-center justify-center gap-1.5"
            >
              <FolderOpen className="w-3 h-3" />
              {t('Open...')}
            </button>
          </>
        )}
      </div>
    );
  }

  const { pages, layout } = project;
  const pageIds = pages.map((p) => p.id);
  const selected = new Set(selectedPageIds);
  const dirty = new Set(dirtyIndexes);
  // Actions apply to the selection, else to the page being edited.
  const targetIds = selectedPageIds.length > 0 ? selectedPageIds : activePageId ? [activePageId] : [];
  const lastTarget = Math.max(-1, ...targetIds.map((id) => pageIds.indexOf(id)));
  const facingPair = findFacingPair(pages, layout, targetIds);
  const targetSpread =
    targetIds.length === 1 ? pages.find((p) => p.id === targetIds[0] && p.spread && !p.missing) : undefined;
  const readsRightToLeft = layout.facing && layout.binding === 'right';
  const thumbScale = THUMB_SCALES[thumbZoom];
  const isSideBySide = layout.facing || thumbScale < 1;

  const changeLayout = (patch: Partial<ProjectLayout>) =>
    void projectManager.setLayout({ ...layout, ...patch });

  const handleSelect = (e: React.MouseEvent, { page, index }: PageSlot) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (e.shiftKey) {
      const [from, to] = [anchorRef.current, index].sort((a, b) => a - b);
      projectStoreActions.setSelectedPageIds(pageIds.slice(from, to + 1));
      return;
    }
    anchorRef.current = index;
    if (e.ctrlKey || e.metaKey) {
      projectStoreActions.setSelectedPageIds(
        pageIds.filter((id) => (id === page.id ? !selected.has(id) : selected.has(id)))
      );
    } else {
      projectStoreActions.setSelectedPageIds([page.id]);
    }
  };

  // Pointer events instead of HTML drag and drop: the desktop shell takes over native drags.
  const handlePointerDown = (e: React.PointerEvent, { page }: PageSlot) => {
    if (e.button !== 0 || isBusy) return;
    suppressClickRef.current = false;
    const start = { x: e.clientX, y: e.clientY };
    const moving = new Set(selected.has(page.id) ? selectedPageIds : [page.id]);
    let target: number | null = null;
    let isDragging = false;

    const handleMove = (ev: PointerEvent) => {
      if (!isDragging) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < DRAG_THRESHOLD_PX) return;
        isDragging = true;
        setDraggedIds(moving);
      }
      const cell = document
        .elementFromPoint(ev.clientX, ev.clientY)
        ?.closest<HTMLElement>('[data-page-index]');
      if (!cell) return;
      const box = cell.getBoundingClientRect();
      const isPastMiddle = isSideBySide
        ? ev.clientX > box.left + box.width / 2 !== readsRightToLeft
        : ev.clientY > box.top + box.height / 2;
      target = Number(cell.dataset.pageIndex) + (isPastMiddle ? 1 : 0);
      setDropIndex(target);
    };
    const stop = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', stop);
      stopDragRef.current = null;
      setDropIndex(null);
      setDraggedIds(new Set());
    };
    const handleUp = () => {
      stop();
      if (!isDragging) return;
      suppressClickRef.current = true;
      if (target === null) return;
      const next = movePages(pageIds, moving, target);
      if (next.some((id, i) => id !== pageIds[i])) void projectManager.reorderPages(next);
    };
    stopDragRef.current?.();
    stopDragRef.current = stop;
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', stop);
  };

  const renderPage = (slot: PageSlot | null, key: string) => {
    if (!slot) return <div key={key} className="flex-1 min-w-0 p-1" />;
    const { page, index } = slot;
    const isActive = index === activeIndex;
    const isDropBefore = dropIndex === index;
    const isDropAfter = dropIndex === index + 1 && index === pages.length - 1;
    const dropEdge = !isSideBySide
      ? isDropBefore
        ? 'top-0 inset-x-0 h-0.5'
        : 'bottom-0 inset-x-0 h-0.5'
      : isDropBefore !== readsRightToLeft
        ? 'left-0 inset-y-0 w-0.5'
        : 'right-0 inset-y-0 w-0.5';
    return (
      <div
        key={key}
        ref={isActive ? activeCellRef : undefined}
        role="option"
        aria-selected={selected.has(page.id)}
        aria-label={t('Page {n}', { n: pageNumber(pages, index) })}
        tabIndex={0}
        data-page-index={index}
        title={page.missing ? t('The file of this page is missing.') : page.path}
        onClick={(e) => handleSelect(e, slot)}
        onDoubleClick={() => void projectManager.openPage(page.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.stopPropagation();
            void projectManager.openPage(page.id);
          } else if (
            (e.key === 'Delete' || e.key === 'Backspace') &&
            !(e.altKey || e.ctrlKey || e.metaKey || e.shiftKey)
          ) {
            // Would clear the active layer. Pages are removed with the button only.
            e.stopPropagation();
          }
        }}
        onPointerDown={(e) => handlePointerDown(e, slot)}
        className={`relative flex-1 min-w-0 p-1 rounded-ui-xs cursor-pointer touch-none ${
          selected.has(page.id) ? 'bg-ui-control-active' : 'hover:bg-ui-control-hover'
        } ${draggedIds.has(page.id) ? 'opacity-40' : ''}`}
      >
        <div
          className={`w-full flex items-center justify-center overflow-hidden bg-white border ${
            isActive ? 'border-ui-accent ring-1 ring-ui-accent' : 'border-ui-default'
          }`}
          style={{ aspectRatio: `${project.page.width * (page.spread ? 2 : 1)} / ${project.page.height}` }}
        >
          {page.missing ? (
            <FileWarning className="w-4 h-4 text-ui-danger" />
          ) : (
            previews[page.id] && (
              <img
                src={previews[page.id]}
                alt=""
                draggable={false}
                className="w-full h-full object-contain"
              />
            )
          )}
        </div>
        <div className="mt-0.5 text-center text-[10px] font-ui-mono tabular-nums text-ui-muted">
          {pageNumber(pages, index)}
          {dirty.has(index) && (
            <span className="text-ui-accent" title={t('Unsaved changes')}>
              {' *'}
            </span>
          )}
        </div>
        {(isDropBefore || isDropAfter) && (
          <div className={`absolute bg-ui-accent pointer-events-none ${dropEdge}`} />
        )}
      </div>
    );
  };

  return (
    <div data-testid="pages-panel" className="flex flex-col h-full min-h-0 bg-ui-panel text-ui-primary select-none">
      <div className="px-2 py-1.5 space-y-1 border-b border-ui-subtle bg-ui-header shrink-0">
        <div className="flex items-center gap-1">
          <span className="flex-1 truncate text-[11px] font-medium" title={project.path}>
            {project.title}
          </span>
          <span className="text-[10px] font-ui-mono tabular-nums text-ui-muted">{pages.length}</span>
          {project.page.guides && (
            <button
              type="button"
              aria-pressed={showPrintGuides}
              onClick={() => projectStoreActions.togglePrintGuides()}
              title={t('Show Print Guides')}
              className={`${ICON_BUTTON} ${showPrintGuides ? 'text-ui-accent' : ''}`}
            >
              <Ruler className="w-3 h-3" />
            </button>
          )}
          <button
            type="button"
            disabled={isBusy}
            onClick={() => uiStoreActions.setPageNumbersModalOpen(true)}
            title={t('Page Numbers...')}
            className={`${ICON_BUTTON} ${project.pageNumbers?.enabled ? 'text-ui-accent' : ''}`}
          >
            <Hash className="w-3 h-3" />
          </button>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => uiStoreActions.setExportPagesModalOpen(true)}
            title={t('Export Pages...')}
            className={ICON_BUTTON}
          >
            <Download className="w-3 h-3" />
          </button>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => uiStoreActions.setProjectSettingsModalOpen(true)}
            title={t('Project Settings...')}
            className={ICON_BUTTON}
          >
            <Settings2 className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => projectManager.close()}
            title={t('Close Project')}
            className={ICON_BUTTON}
          >
            <X className="w-3 h-3" />
          </button>
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(70px,1fr))] gap-1">
          <div className="col-span-full flex items-center gap-1">
            <select
              aria-label={t('Page View')}
              value={layout.facing ? 'facing' : 'single'}
              disabled={isBusy}
              onChange={(e) => changeLayout({ facing: e.target.value === 'facing' })}
              className={`${SELECT} flex-1`}
            >
              <option value="facing">{t('Facing Pages')}</option>
              <option value="single">{t('Single Pages')}</option>
            </select>
            <button
              type="button"
              disabled={thumbZoom === 0}
              onClick={() => changeThumbZoom(-1)}
              title={t('Smaller Thumbnails (Ctrl+Wheel)')}
              className={ICON_BUTTON}
            >
              <ZoomOut className="w-3 h-3" />
            </button>
            <button
              type="button"
              disabled={thumbZoom === THUMB_SCALES.length - 1}
              onClick={() => changeThumbZoom(1)}
              title={t('Larger Thumbnails (Ctrl+Wheel)')}
              className={ICON_BUTTON}
            >
              <ZoomIn className="w-3 h-3" />
            </button>
          </div>
          {layout.facing && (
            <>
              <select
                aria-label={t('Binding')}
                value={layout.binding}
                disabled={isBusy}
                onChange={(e) => changeLayout({ binding: e.target.value as ProjectLayout['binding'] })}
                className={SELECT}
              >
                <option value="left">{t('Left Binding')}</option>
                <option value="right">{t('Right Binding')}</option>
              </select>
              <select
                aria-label={t('First Page')}
                value={layout.startSide}
                disabled={isBusy}
                onChange={(e) => changeLayout({ startSide: e.target.value as ProjectLayout['startSide'] })}
                className={SELECT}
              >
                <option value="left">{t('Starts Left')}</option>
                <option value="right">{t('Starts Right')}</option>
              </select>
            </>
          )}
        </div>
      </div>

      <div
        ref={listRef}
        role="listbox"
        aria-multiselectable="true"
        aria-label={t('Pages')}
        className={`flex-1 min-h-0 overflow-auto p-1.5 flex gap-y-1 ${
          thumbScale >= 1
            ? 'flex-col'
            : `flex-wrap content-start ${readsRightToLeft ? 'flex-row-reverse' : ''}`
        }`}
      >
        {rows.map((row, i) => (
          <div
            key={i}
            className={`flex shrink-0 ${!layout.facing && thumbScale >= 1 ? 'mx-auto' : ''}`}
            style={{
              width: `${thumbScale * 100}%`,
              maxWidth: layout.facing ? undefined : SINGLE_PAGE_MAX_PX * thumbScale,
            }}
          >
            {renderPage(row.left, 'left')}
            {layout.facing && !row.left?.page.spread && renderPage(row.right, 'right')}
          </div>
        ))}
      </div>

      <div className="px-1.5 py-1 flex flex-wrap items-center justify-between border-t border-ui-subtle bg-ui-header shrink-0">
        <button type="button" disabled={activeIndex === 0} onClick={() => void projectManager.stepPage(-1)} title={t('Previous Page')} className={ICON_BUTTON}>
          <ChevronLeft className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void projectManager.addPages(1, lastTarget < 0 ? pages.length : lastTarget + 1)}
          title={t('Add Page')}
          className={ICON_BUTTON}
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          disabled={isBusy || targetIds.length === 0}
          onClick={() => void projectManager.duplicatePages(targetIds)}
          title={t('Duplicate Pages')}
          className={ICON_BUTTON}
        >
          <Copy className="w-3.5 h-3.5" />
        </button>
        {targetSpread ? (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void projectManager.splitSpread(targetSpread.id)}
            title={t('Split Spread')}
            className={ICON_BUTTON}
          >
            <SquareSplitHorizontal className="w-3.5 h-3.5" />
          </button>
        ) : (
          <button
            type="button"
            disabled={isBusy || !facingPair}
            onClick={() => facingPair && void projectManager.combinePages(facingPair)}
            title={t('Combine Facing Pages')}
            className={ICON_BUTTON}
          >
            <Combine className="w-3.5 h-3.5" />
          </button>
        )}
        <button
          type="button"
          disabled={isBusy || targetIds.length === 0}
          onClick={() => void projectManager.removePages(targetIds)}
          title={t('Remove Pages')}
          className={ICON_BUTTON}
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
        <button type="button" disabled={activeIndex === pages.length - 1} onClick={() => void projectManager.stepPage(1)} title={t('Next Page')} className={ICON_BUTTON}>
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
});

PagesPanel.displayName = 'PagesPanel';
