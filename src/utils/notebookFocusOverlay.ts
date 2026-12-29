/**
 * Continuous Scroll — Focus Cross focus-highlight seam (display-only).
 *
 * The canvas focus overlay (NotebookFocusOverlay) is rendered inside
 * CanvasArea's viewport container but needs live access to the continuous
 * scroll hook's state (active rect, arrangement) and the camera handle.
 * Prop-drilling that state through the unowned AppShell/CanvasArea chain is
 * avoided with this module-level seam — the same pattern Phase 3 uses for
 * the stroke-handoff context (utils/notebookHandoff).
 *
 * The hook registers the provider while Continuous Scroll is enabled and
 * unregisters on teardown; single-page mode never registers, so the overlay
 * stays hidden with zero overhead. Listeners are notified on registration
 * changes and whenever the hook's active rect / arrangement changes.
 */
import type { PageWorldRect } from './notebookLayout';
import type { NotebookLayoutMode } from './notebookContracts';
import type { CanvasNavigationHandle } from '../hooks/useCanvasNavigation';

export interface NotebookFocusOverlayProvider {
  /** Current active page's World rect (null → nothing to highlight). */
  getActiveRect: () => PageWorldRect | null;
  /** Current arrangement strategy (null → single-page / inactive). */
  getArrangement: () => NotebookLayoutMode | null;
  /** Camera handle for subscribeCamera (null → no camera yet). */
  getNavigation: () => CanvasNavigationHandle | null;
}

let provider: NotebookFocusOverlayProvider | null = null;
const listeners = new Set<() => void>();

/** Register (or clear) the provider; notifies all listeners. */
export function setNotebookFocusOverlayProvider(next: NotebookFocusOverlayProvider | null): void {
  provider = next;
  notifyNotebookFocusOverlay();
}

export function getNotebookFocusOverlayProvider(): NotebookFocusOverlayProvider | null {
  return provider;
}

/** Notify listeners that provider state changed (active rect / arrangement). */
export function notifyNotebookFocusOverlay(): void {
  for (const listener of listeners) listener();
}

/** Subscribe to provider changes; returns the unsubscribe function. */
export function subscribeNotebookFocusOverlay(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}