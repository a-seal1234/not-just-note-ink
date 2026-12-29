import { useDocumentStore } from '../stores';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ExternalDropZoneKind,
  ExternalFileDropPayloadKind,
  ExternalFileDropTarget,
  LayerInsertTarget,
  MAX_DROPPED_IMAGE_FILES,
  filterDropped3DModelFiles,
  filterDropped3DModelPaths,
  filterDroppedImageFiles,
  filterDroppedImagePaths,
  inferHtml5DragPayloadKind,
  isExternalFileDrag,
  isSameDropTarget,
  isSupported3DModelExtension,
  isSupportedImageExtension,
  readTauriDropped3DModelFile,
  readTauriDroppedImageFile,
  resolveDropZoneAtPoint,
  resolveDropZoneFromElement,
} from '../utils/fileDropImport';
import { isSvgFile } from '../utils/svgVectorImport';
import { getEffectivePhysicalDpr } from '../utils/interfaceScale';
import { t } from '../i18n';
import { guardCollabEdit } from '../utils/collabEditGuard';

function formatDroppedImportSummary(
  importedCount: number,
  skippedTotal: number,
  truncatedCount: number
): string {
  const notes: string[] = [];
  if (skippedTotal > 0) notes.push(t('{count} skipped', { count: skippedTotal }));
  if (truncatedCount > 0) {
    notes.push(t('max {max} per drop', { max: MAX_DROPPED_IMAGE_FILES }));
  }
  if (notes.length > 0) {
    const noteText = notes.join(t(', '));
    return importedCount === 1
      ? t('Imported {count} image as layer ({notes})', { count: importedCount, notes: noteText })
      : t('Imported {count} images as layers ({notes})', { count: importedCount, notes: noteText });
  }
  return importedCount === 1
    ? t('Imported {count} image as layer', { count: importedCount })
    : t('Imported {count} images as layers', { count: importedCount });
}

interface TauriWindow extends Window {
  __TAURI_INTERNALS__?: unknown;
}

export interface UseExternalFileDropOptions {
  enabled: boolean;
  is3DModeActive?: boolean;
  importImageFileAsLayer: (
    file: File,
    insertTarget?: LayerInsertTarget
  ) => Promise<{ id: string; name: string }>;
  /**
   * Optional SVG → Vector-layer import. When provided, dropped .svg files are
   * parsed into editable vector strokes instead of being rasterized. Returning
   * null (no importable geometry) counts as a failed import.
   */
  importSvgFileAsVectorLayer?: (
    file: File,
    insertTarget?: LayerInsertTarget
  ) => Promise<{ id: string; name: string } | null>;
  import3DModelFile?: (file: File) => void | Promise<void>;
  onImageImported?: (layerId: string) => void;
  onMarkDirty: () => void;
  showToast: (message: string) => void;
}

export interface UseExternalFileDropResult {
  activeDropTarget: ExternalFileDropTarget | null;
  importDroppedFiles: (
    files: Iterable<File>,
    target?: LayerInsertTarget,
    dropZone?: ExternalDropZoneKind
  ) => Promise<number>;
}

function applyPayloadKindToTarget(
  resolved: ExternalFileDropTarget | null,
  payloadKind: ExternalFileDropPayloadKind | null
): ExternalFileDropTarget | null {
  if (!resolved || !payloadKind) return null;
  if (payloadKind === '3d-model') {
    if (resolved.zone === 'layers') return null;
    return { ...resolved, payloadKind: '3d-model' };
  }
  if (payloadKind === 'image') {
    if (resolved.zone === '3d-stage') return null;
    return { ...resolved, payloadKind: 'image' };
  }
  if (resolved.zone === 'layers') {
    return { ...resolved, payloadKind: 'image' };
  }
  return { ...resolved, payloadKind: 'any-3d' };
}

export function useExternalFileDrop({
  enabled,
  is3DModeActive = false,
  importImageFileAsLayer,
  importSvgFileAsVectorLayer,
  import3DModelFile,
  onImageImported,
  onMarkDirty,
  showToast,
}: UseExternalFileDropOptions): UseExternalFileDropResult {
  const [activeDropTarget, setActiveDropTarget] = useState<ExternalFileDropTarget | null>(null);
  const activeDropTargetRef = useRef<ExternalFileDropTarget | null>(null);
  const tauriDragPayloadKindRef = useRef<ExternalFileDropPayloadKind | null>(null);
  const is3DModeActiveRef = useRef<boolean>(is3DModeActive);
  is3DModeActiveRef.current = is3DModeActive;

  const updateDropTarget = useCallback((next: ExternalFileDropTarget | null) => {
    if (isSameDropTarget(activeDropTargetRef.current, next)) return;
    activeDropTargetRef.current = next;
    setActiveDropTarget(next);
  }, []);

  const importDroppedFiles = useCallback(
    async (
      rawFiles: Iterable<File>,
      target?: LayerInsertTarget,
      dropZone?: ExternalDropZoneKind
    ): Promise<number> => {
      const fileList = Array.from(rawFiles);

      if (import3DModelFile && dropZone !== 'layers') {
        const model3D = filterDropped3DModelFiles(fileList);
        if (model3D.accepted.length > 0) {
          try {
            for (const file of model3D.accepted) await import3DModelFile(file);
            return model3D.accepted.length;
          } catch (err) {
            console.warn('Dropped 3D model import failed:', err);
            showToast(t('Failed to import dropped 3D model.'));
            return 0;
          }
        }
        if (model3D.oversizedCount > 0) {
          showToast(t('3D model exceeds 250 MB limit.'));
          return 0;
        }
      }

      if (dropZone === '3d-stage') {
        if (fileList.length > 0) {
          showToast(t('Unsupported file type. Drop a .glb, .gltf, or .obj 3D model.'));
        }
        return 0;
      }

      const { accepted, rejectedCount, oversizedCount, truncatedCount } =
        filterDroppedImageFiles(fileList);

      if (accepted.length === 0) {
        if (oversizedCount > 0) {
          showToast(t('Image exceeds 100 MB limit.'));
        } else if (rejectedCount > 0) {
          showToast(
            is3DModeActiveRef.current
              ? t(
                  'Unsupported file type. Drop .glb, .gltf, .obj 3D models or PNG, JPG, WebP, GIF, BMP, SVG images.'
                )
              : t('Unsupported file type. Drop PNG, JPG, WebP, GIF, BMP, or SVG images.')
          );
        }
        return 0;
      }

      // Collab: viewers cannot add layers; refuse before any native import runs.
      if (!guardCollabEdit([])) return 0;
      const importedNames: string[] = [];
      const docId = useDocumentStore.getState().activeDocumentId;
      let failedCount = 0;

      // Import in reverse order so the first dropped file lands at the top and stays active.
      let currentTarget: LayerInsertTarget | undefined = target;
      let topCreatedId: string | null = null;
      for (let i = accepted.length - 1; i >= 0; i--) {
        const file = accepted[i];
        try {
          // SVG files go through the vector importer (editable strokes on a
          // Vector layer) when wired; everything else keeps the raster path.
          const created =
            importSvgFileAsVectorLayer && isSvgFile(file)
              ? await importSvgFileAsVectorLayer(file, currentTarget)
              : await importImageFileAsLayer(file, currentTarget);
          if (!created) {
            failedCount++;
            console.warn('Dropped SVG import produced no vector strokes:', file.name);
            continue;
          }
          importedNames.unshift(created.name);
          topCreatedId = created.id;
          currentTarget = { targetLayerId: created.id, position: 'above' };
        } catch (err) {
          failedCount++;
          console.warn('Dropped image import failed:', err);
        }
      }

      if (importedNames.length > 0 && useDocumentStore.getState().activeDocumentId === docId) {
        onMarkDirty();
        if (topCreatedId) {
          onImageImported?.(topCreatedId);
        }
      }

      const skippedTotal = rejectedCount + oversizedCount + failedCount;
      if (importedNames.length === 1 && skippedTotal === 0 && truncatedCount === 0) {
        showToast(t('Imported "{name}" as layer', { name: importedNames[0] }));
      } else if (importedNames.length > 0) {
        showToast(formatDroppedImportSummary(importedNames.length, skippedTotal, truncatedCount));
      } else {
        showToast(t('Failed to import dropped image.'));
      }

      return importedNames.length;
    },
    [
      import3DModelFile,
      importImageFileAsLayer,
      importSvgFileAsVectorLayer,
      onImageImported,
      onMarkDirty,
      showToast,
    ]
  );

  const importDroppedPaths = useCallback(
    async (
      paths: readonly string[],
      target?: LayerInsertTarget,
      dropZone?: ExternalDropZoneKind
    ): Promise<number> => {
      if (import3DModelFile && dropZone !== 'layers') {
        const model3DPaths = filterDropped3DModelPaths(paths);
        if (model3DPaths.accepted.length > 0) {
          try {
            for (const path of model3DPaths.accepted) {
              await import3DModelFile(await readTauriDropped3DModelFile(path));
            }
            return model3DPaths.accepted.length;
          } catch (err) {
            console.warn('Failed to read or load dropped 3D model file:', err);
            showToast(t('Failed to read dropped 3D model file.'));
            return 0;
          }
        }
      }

      if (dropZone === '3d-stage') {
        if (paths.length > 0) {
          showToast(t('Unsupported file type. Drop a .glb, .gltf, or .obj 3D model.'));
        }
        return 0;
      }

      const { accepted, rejectedCount, truncatedCount } = filterDroppedImagePaths(paths);
      if (accepted.length === 0) {
        if (rejectedCount > 0) {
          showToast(
            is3DModeActiveRef.current
              ? t(
                  'Unsupported file type. Drop .glb, .gltf, .obj 3D models or PNG, JPG, WebP, GIF, BMP, SVG images.'
                )
              : t('Unsupported file type. Drop PNG, JPG, WebP, GIF, BMP, or SVG images.')
          );
        }
        return 0;
      }

      const settled = await Promise.allSettled(
        accepted.map((p) => readTauriDroppedImageFile(p))
      );

      const files: File[] = [];
      let readFailedCount = 0;
      for (const result of settled) {
        if (result.status === 'fulfilled') {
          files.push(result.value);
        } else {
          readFailedCount++;
          console.warn('Failed to read dropped file from disk:', result.reason);
        }
      }

      if (files.length === 0) {
        showToast(t('Failed to read dropped image file.'));
        return 0;
      }

      if (!guardCollabEdit([])) return 0;
      const importedNames: string[] = [];
      const docId = useDocumentStore.getState().activeDocumentId;
      let decodeFailedCount = 0;
      let currentTarget: LayerInsertTarget | undefined = target;
      let topCreatedId: string | null = null;
      for (let i = files.length - 1; i >= 0; i--) {
        try {
          // Same SVG → vector-layer routing as the HTML5 drop path.
          const created =
            importSvgFileAsVectorLayer && isSvgFile(files[i])
              ? await importSvgFileAsVectorLayer(files[i], currentTarget)
              : await importImageFileAsLayer(files[i], currentTarget);
          if (!created) {
            decodeFailedCount++;
            console.warn('Dropped SVG import produced no vector strokes:', files[i].name);
            continue;
          }
          importedNames.unshift(created.name);
          topCreatedId = created.id;
          currentTarget = { targetLayerId: created.id, position: 'above' };
        } catch (err) {
          decodeFailedCount++;
          console.warn('Failed to decode dropped image:', err);
        }
      }

      if (importedNames.length > 0 && useDocumentStore.getState().activeDocumentId === docId) {
        onMarkDirty();
        if (topCreatedId) {
          onImageImported?.(topCreatedId);
        }
      }

      const skippedTotal = rejectedCount + readFailedCount + decodeFailedCount;
      if (importedNames.length === 1 && skippedTotal === 0 && truncatedCount === 0) {
        showToast(t('Imported "{name}" as layer', { name: importedNames[0] }));
      } else if (importedNames.length > 0) {
        showToast(formatDroppedImportSummary(importedNames.length, skippedTotal, truncatedCount));
      } else {
        showToast(t('Failed to import dropped image.'));
      }

      return importedNames.length;
    },
    [import3DModelFile, importImageFileAsLayer, importSvgFileAsVectorLayer, onImageImported, onMarkDirty, showToast]
  );

  // Clear highlight whenever feature disables (e.g., switching to Home view or closing doc)
  useEffect(() => {
    if (!enabled) {
      updateDropTarget(null);
    }
  }, [enabled, updateDropTarget]);

  // 1. HTML5 Drag-and-Drop listener (Browser / Web / Dev / Tests)
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;

    const resolveFromDragEvent = (e: DragEvent): ExternalFileDropTarget | null => {
      const targetEl = e.target instanceof Element ? e.target : null;
      return (
        resolveDropZoneAtPoint(e.clientX, e.clientY) ??
        resolveDropZoneFromElement(targetEl, e.clientY)
      );
    };

    const handleDragOver = (e: DragEvent) => {
      if (!isExternalFileDrag(e.dataTransfer)) return;
      const targetEl = e.target instanceof Element ? e.target : null;
      if (
        targetEl?.closest('[data-testid="sub-view-panel"]') ||
        targetEl?.closest('[data-testid="color-sets-panel"]')
      ) {
        updateDropTarget(null);
        return;
      }

      e.preventDefault();
      const rawResolved = resolveFromDragEvent(e);
      const payloadKind = inferHtml5DragPayloadKind(e.dataTransfer, is3DModeActiveRef.current);
      const resolved = applyPayloadKindToTarget(rawResolved, payloadKind);
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = resolved ? 'copy' : 'none';
      }
      updateDropTarget(resolved);
    };

    const handleDragLeave = (e: DragEvent) => {
      if (!activeDropTargetRef.current) return;
      if (
        e.relatedTarget === null ||
        e.clientX <= 0 ||
        e.clientY <= 0 ||
        e.clientX >= window.innerWidth ||
        e.clientY >= window.innerHeight
      ) {
        updateDropTarget(null);
      }
    };

    const handleDrop = (e: DragEvent) => {
      if (!isExternalFileDrag(e.dataTransfer)) return;
      const targetEl = e.target instanceof Element ? e.target : null;
      if (
        targetEl?.closest('[data-testid="sub-view-panel"]') ||
        targetEl?.closest('[data-testid="color-sets-panel"]')
      ) {
        updateDropTarget(null);
        return;
      }

      e.preventDefault();
      const resolved = resolveFromDragEvent(e) ?? activeDropTargetRef.current;
      updateDropTarget(null);

      if (!resolved) return;
      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;

      void importDroppedFiles(
        Array.from(files),
        {
          targetLayerId: resolved.targetLayerId,
          position: resolved.position,
        },
        resolved.zone
      );
    };

    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('dragleave', handleDragLeave);
    window.addEventListener('drop', handleDrop);
    return () => {
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('dragleave', handleDragLeave);
      window.removeEventListener('drop', handleDrop);
    };
  }, [enabled, importDroppedFiles, updateDropTarget]);

  // 2. Native Tauri v2 OS Drag-and-Drop listener (Desktop WebView2 / WKWebView / WebKitGTK)
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    if (!(window as TauriWindow).__TAURI_INTERNALS__) return;

    let cancelled = false;
    let unlisten: (() => void) | null = null;

    const toLogicalPoint = (pos: { x: number; y: number }) => {
      const dpr = getEffectivePhysicalDpr();
      return { x: pos.x / dpr, y: pos.y / dpr };
    };

    void (async () => {
      try {
        const { getCurrentWebview } = await import('@tauri-apps/api/webview');
        if (cancelled) return;
        const stop = await getCurrentWebview().onDragDropEvent((event) => {
          if (cancelled) return;
          const payload = event.payload;
          if (payload.type === 'enter') {
            if (payload.paths.length === 0) {
              tauriDragPayloadKindRef.current = is3DModeActiveRef.current ? 'any-3d' : 'image';
            } else if (import3DModelFile && payload.paths.some(isSupported3DModelExtension)) {
              tauriDragPayloadKindRef.current = '3d-model';
            } else if (payload.paths.some(isSupportedImageExtension)) {
              tauriDragPayloadKindRef.current = 'image';
            } else {
              tauriDragPayloadKindRef.current = null;
            }

            if (!tauriDragPayloadKindRef.current) {
              updateDropTarget(null);
              return;
            }
            const pt = toLogicalPoint(payload.position);
            updateDropTarget(
              applyPayloadKindToTarget(
                resolveDropZoneAtPoint(pt.x, pt.y),
                tauriDragPayloadKindRef.current
              )
            );
          } else if (payload.type === 'over') {
            if (!tauriDragPayloadKindRef.current) {
              updateDropTarget(null);
              return;
            }
            const pt = toLogicalPoint(payload.position);
            updateDropTarget(
              applyPayloadKindToTarget(
                resolveDropZoneAtPoint(pt.x, pt.y),
                tauriDragPayloadKindRef.current
              )
            );
          } else if (payload.type === 'leave') {
            tauriDragPayloadKindRef.current = null;
            updateDropTarget(null);
          } else if (payload.type === 'drop') {
            tauriDragPayloadKindRef.current = null;
            const pt = toLogicalPoint(payload.position);
            const resolved =
              resolveDropZoneAtPoint(pt.x, pt.y) ?? activeDropTargetRef.current;
            updateDropTarget(null);
            if (!resolved || payload.paths.length === 0) return;
            void importDroppedPaths(
              payload.paths,
              {
                targetLayerId: resolved.targetLayerId,
                position: resolved.position,
              },
              resolved.zone
            );
          }
        });
        if (cancelled) {
          stop();
        } else {
          unlisten = stop;
        }
      } catch (err) {
        console.warn('Failed to attach Tauri drag-drop listener:', err);
      }
    })();

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [enabled, import3DModelFile, importDroppedPaths, updateDropTarget]);

  return {
    activeDropTarget,
    importDroppedFiles,
  };
}
