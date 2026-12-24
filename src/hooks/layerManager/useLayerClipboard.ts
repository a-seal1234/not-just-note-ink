import { useRef, useCallback } from 'react';
import {
  BlendMode,
  CanvasSelection,
  LayerItem,
  LayerTreeDelta,
  TileDelta,
  isFolderLikeLayer,
} from '../../types/editor';
import { LayerInsertTarget, sanitizeImportedLayerName } from '../../utils/fileDropImport';
import { HalftoneDotShape } from '../../utils/screentoneEngine';
import type { ToneLayerSettings } from '../../types/editor';
import { sanitizeTonePatch } from '../../utils/toneCatalog';
import { ensureToneTextureRegistered } from '../../services/toneTextureLibrary';
import {
  addNativeLayer,
  duplicateNativeLayer,
  fromNativeLayerNodeMeta,
  importNativeImageLayer,
  ingestNativeDirtyRect,
  isTauriDesktopRuntime,
  nativeRasterizeVectorLayer,
  nativeSelectionCopy,
  nativeSelectionFillColor,
  nativeSelectionPaste,
  requestNativeThumbnails,
} from '../../utils/nativeEngineBridge';
import { toNativeVectorStrokes } from '../drawing/useVectorDrawing';
import { syncImportedStrokesToGrid } from '../../utils/vectorLayerRenderer';
import { syncVectorMesh } from '../../utils/vectorMeshSync';
import { createLayerTreeSnapshotDelta } from './layerTreeOps';
import {
  isSvgFile,
  parseSvgToVectorStrokes,
  mapSvgStrokesToCanvas,
  mappedStrokeToVectorStroke,
} from '../../utils/svgVectorImport';
import { multiplayerService } from '../../services/multiplayerService';
import { LayerManagerContext } from './types';
import { t } from '../../i18n';

export function useLayerClipboard(ctx: LayerManagerContext) {
  const {
    activeSessionIdRef,
    defaultToneFrequencyRef,
    setLayers,
    layersRef,
    setActiveLayerId,
    activeLayerIdRef,
    dimensionsRef,
    recordLayerHistory,
  } = ctx;

  const layerClipboardRef = useRef<{
    sourceLayerId: string;
    name: string;
    type: LayerItem['type'];
    blendMode: BlendMode;
    opacity: number;
    isSelection: boolean;
    expressionColor?: LayerItem['expressionColor'];
  } | null>(null);

  const insertNewLayerItem = useCallback(
    (
      newId: string,
      layerName: string,
      blendMode: BlendMode,
      opacity: number,
      thumb: string,
      layerOverrides?: Partial<LayerItem>,
      insertTarget?: LayerInsertTarget
    ): { nextLayers: LayerItem[]; insertIdx: number; newLayer: LayerItem } => {
      const prev = layersRef.current;
      const getSubtreeEndIndex = (list: LayerItem[], folderIndex: number): number => {
        const folderId = list[folderIndex].id;
        const subtreeIds = new Set<string>([folderId]);
        let endIdx = folderIndex + 1;
        while (endIdx < list.length) {
          const item = list[endIdx];
          if (item.parentId && subtreeIds.has(item.parentId)) {
            subtreeIds.add(item.id);
            endIdx++;
          } else {
            break;
          }
        }
        return endIdx;
      };

      let insertIdx = 0;
      let resolvedParentId: string | null = null;
      let expandFolderId: string | null = null;

      const targetIdx = insertTarget?.targetLayerId
        ? prev.findIndex((l) => l.id === insertTarget.targetLayerId)
        : -1;

      if (targetIdx >= 0) {
        const targetItem = prev[targetIdx];
        const pos = insertTarget?.position || (isFolderLikeLayer(targetItem) ? 'inside' : 'above');
        if (pos === 'inside' && isFolderLikeLayer(targetItem)) {
          resolvedParentId = targetItem.id;
          insertIdx = targetIdx + 1;
          if (targetItem.collapsed) expandFolderId = targetItem.id;
        } else if (pos === 'below') {
          resolvedParentId = targetItem.parentId;
          insertIdx = isFolderLikeLayer(targetItem)
            ? getSubtreeEndIndex(prev, targetIdx)
            : targetIdx + 1;
        } else {
          resolvedParentId = targetItem.parentId;
          insertIdx = targetIdx;
        }
      } else {
        const activeIdx = prev.findIndex((l) => l.id === activeLayerIdRef.current);
        const activeItem = activeIdx >= 0 ? prev[activeIdx] : undefined;
        if (activeItem && isFolderLikeLayer(activeItem)) {
          resolvedParentId = activeItem.id;
          insertIdx = activeIdx + 1;
          if (activeItem.collapsed) expandFolderId = activeItem.id;
        } else {
          resolvedParentId = activeItem?.parentId || null;
          insertIdx = activeIdx >= 0 ? activeIdx : 0;
        }
      }

      const newLayer: LayerItem = {
        id: newId,
        name: layerName,
        type: layerOverrides?.type || 'raster',
        visible: true,
        opacity,
        blendMode,
        locked: false,
        collapsed: false,
        parentId:
          layerOverrides?.parentId !== undefined ? layerOverrides.parentId : resolvedParentId,
        thumbnailUrl: thumb,
        ...layerOverrides,
      };

      const nextLayers = expandFolderId
        ? prev.map((l) => (l.id === expandFolderId ? { ...l, collapsed: false } : l))
        : [...prev];
      nextLayers.splice(insertIdx, 0, newLayer);
      layersRef.current = nextLayers;
      setLayers(nextLayers);
      return { nextLayers, insertIdx, newLayer };
    },
    [activeLayerIdRef, layersRef, setLayers]
  );

  // Ingest a bounded scratch canvas (e.g. 3D bake or small UI stamp) directly into Rust tiles
  const pasteLayerFromCanvas = useCallback(
    (
      sourceCanvas: HTMLCanvasElement,
      layerName: string = t('Pasted Layer'),
      blendMode: BlendMode = 'normal',
      opacity: number = 1,
      customId?: string,
      layerOverrides?: Partial<LayerItem>,
      insertTarget?: LayerInsertTarget
    ) => {
      const newId =
        customId || `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const { insertIdx, newLayer } = insertNewLayerItem(
        newId,
        layerName,
        blendMode,
        opacity,
        '',
        layerOverrides,
        insertTarget
      );
      setActiveLayerId(newId);

      const docId = activeSessionIdRef.current;
      const ctx2d = sourceCanvas.getContext('2d', { willReadFrequently: true });
      const srcWidth = sourceCanvas.width;
      const srcHeight = sourceCanvas.height;
      if (docId && ctx2d && srcWidth > 0 && srcHeight > 0) {
        const imgData = ctx2d.getImageData(0, 0, srcWidth, srcHeight);
        const bytes = new Uint8Array(
          imgData.data.buffer,
          imgData.data.byteOffset,
          imgData.data.byteLength
        );
        // Strip large base64 thumbnails from the JSON IPC payload; Rust generates a compact 64px thumbnail after ingest.
        const ipcLayer: LayerItem = newLayer.thumbnailUrl
          ? { ...newLayer, thumbnailUrl: '' }
          : newLayer;
        void addNativeLayer(docId, ipcLayer, insertIdx, true)
          .then(() =>
            ingestNativeDirtyRect({
              docId,
              layerId: newId,
              x: 0,
              y: 0,
              width: srcWidth,
              height: srcHeight,
              bytes,
              // Record the pixel fill in engine history so Redo restores the
              // raster content, not just an empty layer (TASK-208 bake fix).
              recordHistory: true,
              actionType: 'layer',
              label: layerName,
            }).then(() => requestNativeThumbnails(docId, [newId]))
          )
          .catch((err) => {
            console.warn('[LayerClipboard] pasteLayerFromCanvas native ingest failed:', err);
          });
      }
      return newId;
    },
    [activeSessionIdRef, insertNewLayerItem, setActiveLayerId]
  );

  // Fill selection with non-destructive screentone layer directly in Rust ink-engine
  const fillScreentoneSelection = useCallback(
    (
      _selection: CanvasSelection | null,
      density: number = 40,
      frequency: number = defaultToneFrequencyRef.current ?? 60,
      angle: number = 45,
      dotShape: HalftoneDotShape = 'circle',
      densityType: 'specified' | 'image' = 'specified',
      extras?: ToneLayerSettings
    ): { id: string; tileDeltas: TileDelta[]; layerTreeDelta: LayerTreeDelta } => {
      const beforeLayers = layersRef.current;
      const beforeActiveLayerId = activeLayerIdRef.current;
      const resolvedFreq = frequency || defaultToneFrequencyRef.current || 60;
      const resolvedDensity = Math.max(
        1,
        Math.min(100, Math.round(density <= 1.0 && density > 0 ? density * 100 : density))
      );
      const newId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

      const grayVal =
        densityType === 'specified' ? 0 : Math.round(255 * (1 - resolvedDensity / 100));
      const hex = `#${grayVal.toString(16).padStart(2, '0').repeat(3)}`;

      const baseToneEn = 'Screen Tone';
      const baseToneLoc = t('Screen Tone');
      const tonePrefixes = baseToneEn === baseToneLoc ? [baseToneEn] : [baseToneLoc, baseToneEn];
      let count = 1;
      beforeLayers.forEach((l) => {
        const matched = tonePrefixes.find((p) => l.name.startsWith(p));
        if (matched) {
          const num = parseInt(l.name.slice(matched.length).trim(), 10);
          if (!isNaN(num) && num >= count) {
            count = num + 1;
          } else if (num === 1 || count === 1) {
            count = Math.max(count, 2);
          }
        }
      });
      const name = count > 1 ? t('Screen Tone {n}', { n: count }) : baseToneLoc;

      const { nextLayers, insertIdx, newLayer } = insertNewLayerItem(
        newId,
        name,
        'normal',
        1,
        '',
        {
          ...(extras ? sanitizeTonePatch(extras) : {}),
          isToneLayer: densityType === 'specified',
          toneEnabled: true,
          toneFrequency: resolvedFreq,
          toneAngle: angle,
          toneDotShape: dotShape,
          toneDensity: resolvedDensity,
          toneDensityType: densityType,
        }
      );
      setActiveLayerId(newId);

      const docId = activeSessionIdRef.current;
      if (docId) {
        void ensureToneTextureRegistered(newLayer.toneTextureId)
          .then(() => addNativeLayer(docId, newLayer, insertIdx, true))
          .then(() => nativeSelectionFillColor({ color: hex, layerId: newId, docId }))
          .then(() => requestNativeThumbnails(docId, [newId]))
          .catch((err) => {
            console.warn('[LayerClipboard] fillScreentoneSelection native sync failed:', err);
          });
      }

      const layerTreeDelta = createLayerTreeSnapshotDelta(
        beforeLayers,
        nextLayers,
        beforeActiveLayerId,
        newId
      );
      return { id: newId, tileDeltas: [], layerTreeDelta };
    },
    [
      activeLayerIdRef,
      activeSessionIdRef,
      defaultToneFrequencyRef,
      insertNewLayerItem,
      layersRef,
      setActiveLayerId,
    ]
  );

  // Record that Rust's native selection clipboard was populated by copy/cut selection
  const markSelectionCopied = useCallback(
    (targetId?: string) => {
      const id = targetId || activeLayerIdRef.current;
      const targetLayer = layersRef.current.find((l) => l.id === id);
      layerClipboardRef.current = {
        sourceLayerId: id,
        name: targetLayer?.name || t('Selection'),
        type: 'raster',
        blendMode: targetLayer?.blendMode || 'normal',
        opacity: targetLayer?.opacity ?? 1,
        isSelection: true,
        expressionColor: targetLayer?.expressionColor,
      };
    },
    [activeLayerIdRef, layersRef]
  );

  // Copy ONLY the selected pixels from a single layer inside Rust ink-engine
  const copySelectionToClipboard = useCallback(
    (
      _selection: CanvasSelection,
      targetId?: string
    ): { copied: boolean; empty?: boolean; layerName?: string } => {
      const id = targetId || activeLayerIdRef.current;
      const targetLayer = layersRef.current.find((l) => l.id === id);
      if (!targetLayer || targetLayer.type !== 'raster') {
        return { copied: false };
      }

      layerClipboardRef.current = {
        sourceLayerId: id,
        name: targetLayer.name,
        type: 'raster',
        blendMode: targetLayer.blendMode,
        opacity: targetLayer.opacity,
        isSelection: true,
        expressionColor: targetLayer.expressionColor,
      };
      void nativeSelectionCopy(id, activeSessionIdRef.current);
      return { copied: true, layerName: targetLayer.name };
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef]
  );

  // Copy full layer metadata + Rust clipboard buffer (zero JS pixel buffers)
  const copyLayer = useCallback(
    (targetId?: string): LayerItem | null => {
      const id = targetId || activeLayerIdRef.current;
      const targetLayer = layersRef.current.find((l) => l.id === id);
      if (!targetLayer) return null;

      layerClipboardRef.current = {
        sourceLayerId: id,
        name: targetLayer.name,
        type: targetLayer.type,
        blendMode: targetLayer.blendMode,
        opacity: targetLayer.opacity,
        isSelection: false,
        expressionColor: targetLayer.expressionColor,
      };
      void nativeSelectionCopy(id, activeSessionIdRef.current);
      return targetLayer;
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef]
  );

  // Import image bytes directly via Windows WIC -> Rust tiles (ZERO HTMLCanvasElement, ZERO Image())
  const importImageBytesAsLayer = useCallback(
    async (
      bytes: Uint8Array,
      rawName: string,
      insertTarget?: LayerInsertTarget
    ): Promise<{ id: string; name: string }> => {
      const layerName = sanitizeImportedLayerName(rawName);
      const newId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const docId = activeSessionIdRef.current;

      if (docId) {
        const snap = await importNativeImageLayer({
          docId,
          layerId: newId,
          name: layerName,
          bytes,
          recordHistory: true,
        });
        if (snap) {
          const hydrated = snap.layers.map(fromNativeLayerNodeMeta);
          layersRef.current = hydrated;
          setLayers(hydrated);
          setActiveLayerId(newId);
          void requestNativeThumbnails(docId, [newId]);
          return { id: newId, name: layerName };
        }
      }

      insertNewLayerItem(newId, layerName, 'normal', 1, '', undefined, insertTarget);
      setActiveLayerId(newId);
      return { id: newId, name: layerName };
    },
    [activeSessionIdRef, insertNewLayerItem, layersRef, setActiveLayerId, setLayers]
  );

  // Paste from native Rust selection clipboard, layer copy, or system image clipboard
  const pasteLayer = useCallback(async (): Promise<{
    success: boolean;
    layerId?: string;
    layerName?: string;
    isExternalImage?: boolean;
    tileDeltas?: TileDelta[];
    layerTreeDelta?: LayerTreeDelta;
  }> => {
    const docId = activeSessionIdRef.current;
    const clip = layerClipboardRef.current;

    const tryNativeSelectionPaste = async (fallbackName?: string) => {
      if (!docId) return null;
      const newId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const snap = await nativeSelectionPaste(newId, docId);
      if (!snap) return null;
      const hydrated = snap.layers.map(fromNativeLayerNodeMeta);
      layersRef.current = hydrated;
      setLayers(hydrated);
      const pastedId = snap.activeLayerId || newId;
      const pastedLayer = hydrated.find((l) => l.id === pastedId);
      setActiveLayerId(pastedId);
      void requestNativeThumbnails(docId, [pastedId]);
      return {
        success: true,
        layerId: pastedId,
        layerName:
          pastedLayer?.name ||
          (fallbackName ? t('{name} (Selection)', { name: fallbackName }) : t('Pasted Layer')),
      };
    };

    if (clip && docId) {
      if (clip.isSelection) {
        const pasted = await tryNativeSelectionPaste(clip.name);
        if (pasted) return pasted;
      } else {
        const sourceExistsInDoc = layersRef.current.some((l) => l.id === clip.sourceLayerId);
        if (sourceExistsInDoc) {
          const newId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          const newName = t('{name} Copy', { name: clip.name });
          insertNewLayerItem(newId, newName, clip.blendMode, clip.opacity, '');
          setActiveLayerId(newId);
          await duplicateNativeLayer(docId, clip.sourceLayerId, newId, true);
          void requestNativeThumbnails(docId, [newId]);
          return { success: true, layerId: newId, layerName: newName };
        }
        const pasted = await tryNativeSelectionPaste(clip.name);
        if (pasted) return pasted;
      }
    } else if (docId) {
      // Fall back to Rust's native selection clipboard even if JS metadata was not populated
      // (e.g. copy/cut performed across documents or outside copyLayer).
      const pasted = await tryNativeSelectionPaste();
      if (pasted) return pasted;
    }

    // Check system clipboard for an image blob -> pass raw bytes directly to Rust WIC decoder!
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageType = item.types.find((mt) => mt.startsWith('image/'));
          if (imageType) {
            const blob = await item.getType(imageType);
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const res = await importImageBytesAsLayer(bytes, t('Pasted Image'));
            return { success: true, layerId: res.id, layerName: res.name, isExternalImage: true };
          }
        }
      }
    } catch (err) {
      console.warn('System clipboard read failed:', err);
    }

    return { success: false };
  }, [activeSessionIdRef, importImageBytesAsLayer, insertNewLayerItem, layersRef, setActiveLayerId, setLayers]);

  const importImageFileAsLayer = useCallback(
    async (file: File, insertTarget?: LayerInsertTarget): Promise<{ id: string; name: string }> => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      return importImageBytesAsLayer(bytes, file.name, insertTarget);
    },
    [importImageBytesAsLayer]
  );

  // SVG import → Vector layer: parse the SVG geometry into vector strokes
  // (editable ink, vector eraser, hybrid-PDF vector outlines) instead of
  // rasterizing it like a bitmap image. Returns null when the file carries
  // no importable geometry (caller shows the toast).
  const importSvgFileAsVectorLayer = useCallback(
    async (
      file: File,
      insertTarget?: LayerInsertTarget
    ): Promise<{ id: string; name: string } | null> => {
      if (!isSvgFile(file)) return null;
      let text: string;
      try {
        text = await file.text();
      } catch {
        return null;
      }
      const parsed = parseSvgToVectorStrokes(text);
      if (parsed.strokes.length === 0) return null;
      const dims = dimensionsRef.current;
      const mapping = mapSvgStrokesToCanvas(parsed, { width: dims.width, height: dims.height });
      if (mapping.strokes.length === 0) return null;

      const baseName = file.name.replace(/\.svg$/i, '');
      const layerName = sanitizeImportedLayerName(baseName) || t('SVG Import');
      const newId = `vector-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const vectorStrokes = mapping.strokes.map((s, i) => mappedStrokeToVectorStroke(s, newId, i));
      const docId = activeSessionIdRef.current;

      // Native-first: register the vector layer (with its strokes) in the
      // engine so it renders like any other vector layer.
      if (docId) {
        const layerItem: LayerItem = {
          id: newId,
          name: layerName,
          type: 'vector',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          collapsed: false,
          parentId: null,
          thumbnailUrl: '',
          vectorStrokes,
        };
        const snap = await addNativeLayer(docId, layerItem, undefined, true).catch(() => null);
        if (snap) {
          const hydrated = snap.layers.map(fromNativeLayerNodeMeta);
          layersRef.current = hydrated;
          setLayers(hydrated);
          setActiveLayerId(newId);
          // Bake the imported strokes into layer pixels so the artwork is
          // visible: desktop re-rasterizes via the engine's vector rasterizer
          // (same path as collab vector layers); web has no wasm rasterizer
          // command, so bake through a bounded chunked canvas instead.
          if (isTauriDesktopRuntime()) {
            await nativeRasterizeVectorLayer(
              newId,
              toNativeVectorStrokes(vectorStrokes),
              false,
              docId
            ).catch(() => {});
          } else {
            await syncImportedStrokesToGrid(newId, vectorStrokes, dims, docId, false).catch(() => {});
          }
          void requestNativeThumbnails(docId, [newId]);
          // Phase 2: Sync GPU vector mesh for the imported SVG layer.
          void syncVectorMesh(docId, newId, vectorStrokes).catch(() => {});
          return { id: newId, name: layerName };
        }
      }

      // JS fallback (no active native document / engine not ready yet).
      const beforeLayers = layersRef.current;
      const beforeActiveLayerId = activeLayerIdRef.current;
      insertNewLayerItem(
        newId,
        layerName,
        'normal',
        1,
        '',
        { type: 'vector', vectorStrokes },
        insertTarget
      );
      setActiveLayerId(newId);
      const layerTreeDelta = createLayerTreeSnapshotDelta(
        beforeLayers,
        layersRef.current,
        beforeActiveLayerId,
        newId
      );
      recordLayerHistory(t('Import SVG'), newId, layerTreeDelta);
      if (multiplayerService.isConnected()) {
        multiplayerService.sendLayerUpdate(newId, { vectorStrokes });
      }
      return { id: newId, name: layerName };
    },
    [
      activeLayerIdRef,
      activeSessionIdRef,
      dimensionsRef,
      insertNewLayerItem,
      layersRef,
      recordLayerHistory,
      setActiveLayerId,
      setLayers,
      t,
    ]
  );

  const pasteLayerFromFile = useCallback(
    async (file: File, insertTarget?: LayerInsertTarget): Promise<string> => {
      const { name } = await importImageFileAsLayer(file, insertTarget);
      return name;
    },
    [importImageFileAsLayer]
  );

  return {
    pasteLayerFromCanvas,
    fillScreentoneSelection,
    copyLayer,
    copySelectionToClipboard,
    markSelectionCopied,
    pasteLayer,
    importImageFileAsLayer,
    importSvgFileAsVectorLayer,
    pasteLayerFromFile,
  };
}
