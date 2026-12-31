import { useCallback, useRef } from 'react';
import {
  AdjustmentType,
  AdjustmentLayerData,
  BlendMode,
  LayerColorLabel,
  LayerItem,
  LayerStyles,
  isFolderLikeLayer,
} from '../../types/editor';
import { ADJUSTMENT_LABELS, sliderAdjustment } from '../../utils/adjustmentTypes';

export interface SetBlendModeOptions {
  /** When true, updates the live compositor preview without recording an Undo history entry. */
  preview?: boolean;
}
import { computeBatchColorLabel } from '../../utils/layerOrganization';
import {
  addNativeLayer,
  addNativeLayerMask,
  removeNativeLayerMask,
  requestNativeThumbnails,
  syncNativeLayers,
  updateNativeLayer,
} from '../../utils/nativeEngineBridge';
import {
  computeBatchLock,
  computeBatchVisibility,
  isBackgroundLayerId,
  isLayerEffectivelyLocked,
} from './layerTreeOps';
import { LayerCanvasRegistryApi, LayerManagerContext } from './types';
import { documentStoreActions } from '../../stores';
import { t, tc } from '../../i18n';

export function useLayerPropertiesAndMasks(
  ctx: LayerManagerContext,
  _canvasRegistry: Pick<LayerCanvasRegistryApi, 'updateLayerThumbnail'>
) {
  const {
    activeSessionIdRef,
    setLayers,
    layersRef,
    activeLayerIdRef,
    setActiveLayerId,
    selectedLayerIdsRef,
  } = ctx;

  const toggleVisibility = useCallback(
    (id: string) => {
      const prev = layersRef.current;
      const next = computeBatchVisibility(prev, selectedLayerIdsRef.current, id);
      if (next === prev) return;
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (!docId) return;
      const changed = next.filter((l, i) => prev[i]?.visible !== l.visible);
      if (changed.length === 1) {
        void updateNativeLayer(docId, changed[0].id, {
          visible: changed[0].visible,
          recordHistory: true,
          historyLabel: t('Toggle Visibility'),
        });
      } else {
        void syncNativeLayers(docId, next, activeLayerIdRef.current);
      }
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef, selectedLayerIdsRef, setLayers]
  );

  const setOpacity = useCallback(
    (id: string, opacity: number) => {
      const clamped = Math.max(0, Math.min(1, opacity));
      const prev = layersRef.current;
      const target = prev.find((l) => l.id === id);
      if (!target || Math.abs(target.opacity - clamped) < 0.0001) return;
      const next = prev.map((l) => (l.id === id ? { ...l, opacity: clamped } : l));
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void updateNativeLayer(docId, id, {
          opacity: clamped,
          recordHistory: true,
          historyLabel: t('Layer Opacity'),
          coalesceKey: `opacity:${id}`,
        });
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  // Track pre-preview blend mode per layer so hover/arrow preview updates the compositor
  // with `recordHistory: false` and committing records ONE accurate Undo entry (original -> final).
  const blendPreviewOriginRef = useRef<Map<string, { docId: string; originalMode: BlendMode }>>(
    new Map()
  );
  // FIFO async chain so rapid preview -> preview -> commit IPCs never reorder in Rust.
  const previewSyncChainRef = useRef<Promise<unknown> | null>(null);

  const enqueuePreviewSync = useCallback((task: () => Promise<unknown> | void) => {
    const prev = previewSyncChainRef.current;
    if (!prev) {
      let result: Promise<unknown> | void;
      try {
        result = task();
      } catch {
        return;
      }
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        const tracked = (result as Promise<unknown>)
          .catch(() => {})
          .finally(() => {
            if (previewSyncChainRef.current === tracked) {
              previewSyncChainRef.current = null;
            }
          });
        previewSyncChainRef.current = tracked;
      }
      return;
    }
    const next = prev
      .then(() => task())
      .catch(() => {})
      .finally(() => {
        if (previewSyncChainRef.current === next) {
          previewSyncChainRef.current = null;
        }
      });
    previewSyncChainRef.current = next;
  }, []);

  const setBlendMode = useCallback(
    (id: string, blendMode: BlendMode, options?: SetBlendModeOptions) => {
      const prev = layersRef.current;
      const target = prev.find((l) => l.id === id);
      if (!target) return;

      const docId = activeSessionIdRef.current;
      const isPreview = Boolean(options?.preview);
      const existingOrigin = blendPreviewOriginRef.current.get(id);
      const validOrigin =
        existingOrigin && (!docId || existingOrigin.docId === docId) ? existingOrigin : undefined;

      if (isPreview) {
        if (!validOrigin && target.blendMode === blendMode) return;
        const originMode = validOrigin ? validOrigin.originalMode : target.blendMode;
        if (blendMode === originMode) {
          blendPreviewOriginRef.current.delete(id);
        } else if (!validOrigin) {
          blendPreviewOriginRef.current.set(id, {
            docId: docId ?? '',
            originalMode: originMode,
          });
        }

        if (target.blendMode !== blendMode) {
          const next = prev.map((l) => (l.id === id ? { ...l, blendMode } : l));
          layersRef.current = next;
          setLayers(next);
          if (docId) {
            enqueuePreviewSync(() =>
              updateNativeLayer(docId, id, {
                blendMode,
                recordHistory: false,
              })
            );
          }
        }
        return;
      }

      // Commit path (click / Enter / wheel / direct call)
      blendPreviewOriginRef.current.delete(id);

      if (validOrigin) {
        const originalMode = validOrigin.originalMode;
        if (blendMode === originalMode) {
          // User previewed other modes and committed back to the original mode: restore without Undo entry.
          if (target.blendMode !== blendMode) {
            const next = prev.map((l) => (l.id === id ? { ...l, blendMode } : l));
            layersRef.current = next;
            setLayers(next);
            if (docId) {
              enqueuePreviewSync(() =>
                updateNativeLayer(docId, id, {
                  blendMode,
                  recordHistory: false,
                })
              );
            }
          }
          return;
        }

        if (target.blendMode !== blendMode) {
          const next = prev.map((l) => (l.id === id ? { ...l, blendMode } : l));
          layersRef.current = next;
          setLayers(next);
        }
        if (docId) {
          // Restore Rust baseline to pre-preview mode without history, then apply final mode
          // with `recordHistory: true` so Undo restores `originalMode` cleanly in one step.
          enqueuePreviewSync(async () => {
            await updateNativeLayer(docId, id, {
              blendMode: originalMode,
              recordHistory: false,
            });
            await updateNativeLayer(docId, id, {
              blendMode,
              recordHistory: true,
              historyLabel: t('Blend Mode ({mode})', { mode: tc('blendModeId', blendMode) }),
              coalesceKey: `blendMode:${id}`,
            });
          });
        }
        return;
      }

      if (target.blendMode === blendMode) return;
      const next = prev.map((l) => (l.id === id ? { ...l, blendMode } : l));
      layersRef.current = next;
      setLayers(next);
      if (docId) {
        enqueuePreviewSync(() =>
          updateNativeLayer(docId, id, {
            blendMode,
            recordHistory: true,
            historyLabel: t('Blend Mode ({mode})', { mode: tc('blendModeId', blendMode) }),
            coalesceKey: `blendMode:${id}`,
          })
        );
      }
    },
    [activeSessionIdRef, enqueuePreviewSync, layersRef, setLayers]
  );

  const toggleLock = useCallback(
    (id: string) => {
      const prev = layersRef.current;
      const next = computeBatchLock(prev, selectedLayerIdsRef.current, id);
      if (next === prev) return;
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (!docId) return;
      const changed = next.filter((l, i) => prev[i]?.locked !== l.locked);
      if (changed.length === 1) {
        void updateNativeLayer(docId, changed[0].id, {
          locked: changed[0].locked,
          recordHistory: true,
          historyLabel: t('Toggle Layer Lock'),
        });
      } else {
        void syncNativeLayers(docId, next, activeLayerIdRef.current);
      }
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef, selectedLayerIdsRef, setLayers]
  );

  const toggleCollapse = useCallback(
    (id: string) => {
      const prev = layersRef.current;
      const target = prev.find((l) => l.id === id);
      if (!target) return;
      const nextCollapsed = !target.collapsed;
      const next = prev.map((l) => (l.id === id ? { ...l, collapsed: nextCollapsed } : l));
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void updateNativeLayer(docId, id, {
          collapsed: nextCollapsed,
          recordHistory: false,
        });
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  const toggleClipping = useCallback(
    (id: string) => {
      const prev = layersRef.current;
      const idx = prev.findIndex((l) => l.id === id);
      if (idx === -1 || idx === prev.length - 1 || isBackgroundLayerId(id)) {
        return;
      }
      const next = prev.map((l) => (l.id === id ? { ...l, clipped: !l.clipped } : l));
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void updateNativeLayer(docId, id, {
          clipped: !prev[idx].clipped,
          recordHistory: true,
          historyLabel: t('Toggle Clipping Mask'),
        });
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  const toggleAlphaLock = useCallback(
    (id: string) => {
      const prev = layersRef.current;
      const target = prev.find((l) => l.id === id);
      if (!target) return;
      const next = prev.map((l) => (l.id === id ? { ...l, alphaLocked: !l.alphaLocked } : l));
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void updateNativeLayer(docId, id, {
          alphaLocked: !target.alphaLocked,
          recordHistory: true,
          historyLabel: t('Toggle Alpha Lock'),
        });
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  const setLayerColorLabel = useCallback(
    (id: string, colorLabel: LayerColorLabel) => {
      const prev = layersRef.current;
      const next = computeBatchColorLabel(prev, selectedLayerIdsRef.current, id, colorLabel);
      if (next === prev) return;
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void syncNativeLayers(docId, next, activeLayerIdRef.current);
      }
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef, selectedLayerIdsRef, setLayers]
  );

  // Add a non-destructive 8-bit Layer Mask directly in Rust (0 full-doc DOM canvas allocated).
  // An active selection becomes the visible area; `invert` swaps visible and hidden.
  const addLayerMask = useCallback(
    (layerId: string, options?: { invert?: boolean }) => {
      const prev = layersRef.current;
      const target = prev.find((l) => l.id === layerId);
      if (!target || target.hasMask || target.maskCanvas) return;

      const next = prev.map((l) =>
        l.id === layerId
          ? {
              ...l,
              hasMask: true,
              maskEnabled: true,
              maskLinked: true,
              maskVersion: 1,
            }
          : l
      );
      layersRef.current = next;
      setLayers(next);
      documentStoreActions.setActiveEditTarget('mask');
      const docId = activeSessionIdRef.current;
      if (docId) {
        const invert = options?.invert ?? false;
        void addNativeLayerMask(docId, layerId, invert ? 0 : 255, true, {
          fromSelection: true,
          invert,
        }).then(() => {
          void requestNativeThumbnails(docId, [layerId]);
        });
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  // Remove or apply layer mask directly in Rust
  const removeLayerMask = useCallback(
    (layerId: string, apply: boolean = false) => {
      const prev = layersRef.current;
      const target = prev.find((l) => l.id === layerId);
      if (!target || (!target.hasMask && !target.maskCanvas)) return;
      if (isLayerEffectivelyLocked(prev, layerId)) return;

      const next = prev.map((l) =>
        l.id === layerId
          ? {
              ...l,
              hasMask: undefined,
              maskCanvas: undefined,
              maskEnabled: undefined,
              maskLinked: undefined,
              maskThumbnailUrl: undefined,
              maskVersion: undefined,
            }
          : l
      );
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void removeNativeLayerMask(docId, layerId, apply, true).then(() => {
          void requestNativeThumbnails(docId, [layerId]);
        });
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  const toggleLayerMask = useCallback(
    (layerId: string) => {
      const prev = layersRef.current;
      const target = prev.find((l) => l.id === layerId);
      if (!target || (!target.hasMask && !target.maskCanvas)) return;
      const nextEnabled = target.maskEnabled === false;
      const next = prev.map((l) => (l.id === layerId ? { ...l, maskEnabled: nextEnabled } : l));
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void updateNativeLayer(docId, layerId, {
          maskEnabled: nextEnabled,
          recordHistory: true,
          historyLabel: t('Toggle Layer Mask'),
        });
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  const toggleMaskLinked = useCallback(
    (layerId: string) => {
      const prev = layersRef.current;
      const target = prev.find((l) => l.id === layerId);
      if (!target || (!target.hasMask && !target.maskCanvas)) return;
      const nextLinked = target.maskLinked === false;
      const next = prev.map((l) => (l.id === layerId ? { ...l, maskLinked: nextLinked } : l));
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void updateNativeLayer(docId, layerId, {
          maskLinked: nextLinked,
          recordHistory: true,
          historyLabel: t('Toggle Mask Link'),
        });
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  const updateMaskThumbnail = useCallback(
    (layerId: string, immediate: boolean = false, _skipVersionBump: boolean = false) => {
      const docId = activeSessionIdRef.current;
      if (!docId || !layerId) return;
      if (immediate) {
        void requestNativeThumbnails(docId, [layerId]);
      } else {
        setTimeout(() => {
          if (activeSessionIdRef.current === docId) {
            void requestNativeThumbnails(docId, [layerId]);
          }
        }, 150);
      }
    },
    [activeSessionIdRef]
  );

  const addAdjustmentLayer = useCallback(
    (
      type: AdjustmentType,
      customData?: AdjustmentLayerData
    ): LayerItem => {
      const prev = layersRef.current;
      const beforeActiveLayerId = activeLayerIdRef.current;
      const id = `adjustment-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

      let defaultData: AdjustmentLayerData;
      let nameTemplate: string;

      switch (type) {
        case 'curves':
          nameTemplate = 'Curves {n}';
          defaultData = customData || {
            type: 'curves',
            curves: {
              rgb: [[0, 0], [255, 255]],
              r: [[0, 0], [255, 255]],
              g: [[0, 0], [255, 255]],
              b: [[0, 0], [255, 255]],
            },
          };
          break;
        case 'gradient-map':
          nameTemplate = 'Gradient Map {n}';
          defaultData = customData || {
            type: 'gradient-map',
            stops: [
              { position: 0, color: '#000000' },
              { position: 1, color: '#ffffff' },
            ],
            interpolation: 'smooth',
          };
          break;
        case 'levels':
          nameTemplate = 'Levels {n}';
          defaultData = customData || {
            type: 'levels',
            blackPoint: 0,
            gamma: 1.0,
            whitePoint: 255,
            outputMin: 0,
            outputMax: 255,
            channel: 'rgb',
          };
          break;
        case 'color-balance':
          nameTemplate = 'Color Balance {n}';
          defaultData = customData || {
            type: 'color-balance',
            shadows: [0, 0, 0],
            midtones: [0, 0, 0],
            highlights: [0, 0, 0],
            preserveLuminosity: true,
          };
          break;
        default:
          nameTemplate = `${ADJUSTMENT_LABELS[type]} {n}`;
          defaultData = customData || sliderAdjustment(type);
      }

      const activeIdx = prev.findIndex((l) => l.id === beforeActiveLayerId);
      const activeLayer = prev[activeIdx];
      const parentId = activeLayer
        ? isFolderLikeLayer(activeLayer)
          ? activeLayer.id
          : activeLayer.parentId
        : null;

      let count = 1;
      const enPrefix = nameTemplate.replace('{n}', '');
      const locPrefix = t(nameTemplate, { n: '' });
      const prefixes = enPrefix === locPrefix ? [enPrefix] : [locPrefix, enPrefix];
      prev.forEach((l) => {
        const matched = prefixes.find((p) => l.name.startsWith(p));
        if (matched) {
          const num = parseInt(l.name.slice(matched.length), 10);
          if (!isNaN(num) && num >= count) count = num + 1;
        }
      });
      const name = t(nameTemplate, { n: count });

      const newLayer: LayerItem = {
        id,
        name,
        type: 'adjustment',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        collapsed: false,
        parentId,
        adjustmentData: defaultData,
      };

      const insertIndex =
        activeIdx >= 0
          ? activeLayer && isFolderLikeLayer(activeLayer)
            ? activeIdx + 1
            : activeIdx
          : 0;
      const next = [...prev];
      next.splice(insertIndex, 0, newLayer);
      layersRef.current = next;
      setLayers(next);
      setActiveLayerId(id);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void addNativeLayer(docId, newLayer, insertIndex, true);
      }
      return newLayer;
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef, setActiveLayerId, setLayers]
  );

  const updateAdjustmentData = useCallback(
    (layerId: string, data: AdjustmentLayerData) => {
      const prev = layersRef.current;
      if (!prev.some((l) => l.id === layerId)) return;
      const next = prev.map((l) => (l.id === layerId ? { ...l, adjustmentData: data } : l));
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void updateNativeLayer(docId, layerId, {
          adjustmentData: data,
          recordHistory: true,
          historyLabel: t('Update Adjustment'),
          coalesceKey: `adjustment:${layerId}`,
        });
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  // Styles the layer had before the Layer Style dialog started to preview others
  const stylesPreviewRef = useRef<{
    docId: string | null;
    layerId: string;
    original: LayerStyles | undefined;
    latest: LayerStyles | undefined;
  } | null>(null);

  const setStylesInState = useCallback(
    (id: string, styles: LayerStyles | undefined) => {
      const next = layersRef.current.map((l) => (l.id === id ? { ...l, styles } : l));
      layersRef.current = next;
      setLayers(next);
    },
    [layersRef, setLayers]
  );

  /** Shows `styles` on the canvas without an Undo entry; `null` brings back the ones from before. */
  const previewLayerStyles = useCallback(
    (id: string | undefined, styles: LayerStyles | null) => {
      const docId = activeSessionIdRef.current;
      let preview = stylesPreviewRef.current;
      if (preview && (preview.docId !== docId || (id && preview.layerId !== id))) preview = null;
      if (!preview) {
        const target = layersRef.current.find((l) => l.id === id);
        if (!styles || !target || isFolderLikeLayer(target)) return;
        preview = { docId, layerId: target.id, original: target.styles, latest: undefined };
      }
      stylesPreviewRef.current = styles ? preview : null;
      const shown = styles ?? preview.original;
      preview.latest = shown;
      const { layerId } = preview;
      setStylesInState(layerId, shown);
      if (!docId) return;
      const current = preview;
      enqueuePreviewSync(() => {
        // A newer change is already waiting
        if (current.latest !== shown) return;
        return updateNativeLayer(docId, layerId, { styles: shown ?? {}, recordHistory: false });
      });
    },
    [activeSessionIdRef, enqueuePreviewSync, layersRef, setStylesInState]
  );

  const updateLayerStyles = useCallback(
    (id: string, styles: LayerStyles) => {
      const target = layersRef.current.find((l) => l.id === id);
      if (!target || isFolderLikeLayer(target)) return;
      const docId = activeSessionIdRef.current;
      const preview = stylesPreviewRef.current;
      stylesPreviewRef.current = null;
      setStylesInState(id, styles);
      if (!docId) return;
      enqueuePreviewSync(async () => {
        // Undo has to bring back the styles from before the preview
        if (preview && preview.docId === docId && preview.layerId === id) {
          await updateNativeLayer(docId, id, {
            styles: preview.original ?? {},
            recordHistory: false,
          });
        }
        await updateNativeLayer(docId, id, {
          styles,
          recordHistory: true,
          historyLabel: t('Layer Styles'),
          coalesceKey: `styles:${id}`,
        });
      });
    },
    [activeSessionIdRef, enqueuePreviewSync, layersRef, setStylesInState]
  );

  return {
    toggleVisibility,
    setOpacity,
    setBlendMode,
    toggleLock,
    toggleCollapse,
    toggleClipping,
    toggleAlphaLock,
    setLayerColorLabel,
    addLayerMask,
    removeLayerMask,
    toggleLayerMask,
    toggleMaskLinked,
    updateMaskThumbnail,
    addAdjustmentLayer,
    updateAdjustmentData,
    updateLayerStyles,
    previewLayerStyles,
  };
}
