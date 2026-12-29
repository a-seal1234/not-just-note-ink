/**
 * TASK-214 (task 3) — notebook page switching sync for the layer tree.
 *
 * The notebook meta (`DocumentTab.notebook.activePageIndex`) is the source
 * of truth for which page the UI shows; AppShell's page nav updates it.
 * This hook watches it and drives the engine-side switch via
 * utils/notebookPageSwitch: persist the outgoing page's ink, restore the
 * incoming page (stored snapshot or fresh blank at the page's own
 * dimensions), then apply the resulting layers/dimensions to the layer
 * tree + document store.
 *
 * Guards:
 *   - first sight of a document initializes without switching;
 *   - one switch in flight at a time; rapid clicks queue last-write-wins;
 *   - a failed switch reverts the meta so UI and engine never diverge.
 */
import { useCallback, useEffect, useRef } from 'react';
import { documentStoreActions, useDocumentStore } from '../../stores';
import { selectNotebookPage } from '../../utils/notebookModel';
import { switchNotebookPage } from '../../utils/notebookPageSwitch';
import type { LayerManagerContext } from './types';

export function useNotebookPageSwitch(ctx: LayerManagerContext): void {
  const {
    dimensionsRef,
    activeSessionIdRef,
    layersRef,
    setLayers,
    setActiveLayerId,
    activeLayerIdRef,
    defaultToneFrequencyRef,
  } = ctx;

  const documents = useDocumentStore((s) => s.documents);
  const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
  const activeDocument = documents.find((d) => d.id === activeDocumentId) ?? null;
  const notebook = activeDocument?.notebook ?? null;

  // Latest inputs for the async runner (avoids stale closures between the
  // meta change and the awaited engine/storage work).
  const stateRef = useRef({ activeDocument, notebook });
  stateRef.current = { activeDocument, notebook };

  const lastProcessedRef = useRef<{ docId: string; index: number } | null>(null);
  const inFlightRef = useRef(false);
  const pendingRef = useRef<number | null>(null);

  const runSwitch = useCallback(
    async (target: number) => {
      inFlightRef.current = true;
      // Bug #18: hoisted so the `finally` drain guard can compare sessions.
      let docId: string | null = null;
      try {
        const { activeDocument: doc, notebook: nb } = stateRef.current;
        docId = activeSessionIdRef.current;
        if (!doc || !nb || !docId) return;

        const pdfSource = nb.sources.find((s) => s.kind === 'pdf');
        // Paper color for blank-page recreation: the live Background layer.
        const bgLayer = layersRef.current.find((l) => l.id === `layer-bg-${docId}`);

        const result = await switchNotebookPage({
          docId,
          notebook: nb,
          targetIndex: target,
          // The meta update IS the trigger: by the time we run, the meta
          // already points at the target. Compare against the last
          // engine-side index instead (see switchNotebookPage.currentIndex).
          currentIndex: lastProcessedRef.current?.index,
          pdfPageCount: pdfSource?.pageCount ?? null,
          pdfSourceId: pdfSource?.id ?? null,
          documentName: doc.name,
          colorMode: doc.colorMode,
          backgroundHex: bgLayer?.backgroundColor ?? '#ffffff',
          canvasTexture: doc.canvasTexture ?? null,
          defaultToneFrequency: doc.defaultFrequency ?? defaultToneFrequencyRef.current,
        });

        if (!result.switched) {
          if (result.error) {
            console.error('[notebookPageSwitch] switch aborted:', result.error);
          }
          // Revert the meta so the UI matches the engine state.
          const revertTo = lastProcessedRef.current?.index ?? nb.activePageIndex;
          documentStoreActions.setDocuments((prev) =>
            prev.map((d) =>
              d.id === docId && d.notebook
                ? { ...d, notebook: selectNotebookPage(d.notebook, revertTo) }
                : d
            )
          );
          return;
        }

        // Bug #18: the document may have been switched/closed while we were
        // awaiting the engine — never apply stale results to the NEW active
        // tab (or drain the pending queue for a dead session).
        if (activeSessionIdRef.current !== docId) return;

        lastProcessedRef.current = { docId, index: target };
        // Continuous Scroll — the engine Document was just REPLACED (display-only
        // neighbor ghost slots/textures wiped); signal re-push consumers.
        documentStoreActions.bumpNotebookSwitchEpoch();
        // Apply to layer-tree + store state.
        if (result.layers.length > 0) {
          layersRef.current = result.layers;
          setLayers(result.layers);
        }
        dimensionsRef.current = result.dimensions;
        documentStoreActions.setDimensions(result.dimensions, docId);
        if (result.activeLayerId) {
          activeLayerIdRef.current = result.activeLayerId;
          setActiveLayerId(result.activeLayerId);
        }
      } finally {
        inFlightRef.current = false;
        const pending = pendingRef.current;
        pendingRef.current = null;
        // Bug #18: never drain the pending queue when the active session
        // changed mid-flight — the queued index belongs to the old document.
        if (activeSessionIdRef.current === docId) {
          const lastIndex = lastProcessedRef.current?.index ?? -1;
          if (pending !== null && pending !== lastIndex && stateRef.current.notebook) {
            void runSwitch(pending);
          }
        }
      }
    },
    [
      activeLayerIdRef,
      activeSessionIdRef,
      defaultToneFrequencyRef,
      dimensionsRef,
      layersRef,
      setActiveLayerId,
      setLayers,
    ]
  );

  useEffect(() => {
    if (!notebook || !activeDocumentId) {
      lastProcessedRef.current = null;
      return;
    }
    const target = notebook.activePageIndex;
    const last = lastProcessedRef.current;
    if (!last || last.docId !== activeDocumentId) {
      // First sight of this document (or the active document changed) —
      // initialize without switching.
      lastProcessedRef.current = { docId: activeDocumentId, index: target };
      return;
    }
    if (target === last.index) return;
    if (inFlightRef.current) {
      pendingRef.current = target; // last-write-wins queue
      return;
    }
    void runSwitch(target);
  }, [notebook, activeDocumentId, runSwitch]);
}