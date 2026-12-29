import React, { useCallback } from 'react';
import {
  AdjustmentType,
  AdjustmentLayerData,
  CanvasColorMode,
  CanvasDimensions,
  CanvasSelection,
  ExpressionColor,
  FilterType,
  LayerItem,
  LayerStyles,
  LayerTreeDelta,
  TileDelta,
} from '../types/editor';
import { documentStore } from '../utils/documentStore';
import { isAdjustmentType } from '../utils/adjustmentTypes';
import { guardCollabEdit } from '../utils/collabEditGuard';
import {
  FilmGrainParams,
  GaussianBlurParams,
  MotionBlurParams,
  UnsharpMaskParams,
  TonalCorrectionType,
  BrightnessContrastParams,
  BinarizationParams,
  HueSaturationParams,
  PosterizationParams,
  LevelCorrectionParams,
  toNativeImageOp,
  toNativeTonalSpec,
} from '../utils/toolConfigs';
import { FILTER_LABELS, type FilterParams } from '../utils/filterDefinitions';
import {
  applyImageOp,
  clearImageOpPreview,
  requestImageOpPreview,
} from '../utils/imageOpPreview';
import { nativeLayerHistogram, nativeSelectionFillColor } from '../utils/nativeEngineBridge';
import { findSameToneLayer } from '../utils/toneCatalog';
import { HalftoneDotShape } from '../utils/screentoneEngine';
import type { ToneLayerSettings } from '../types/editor';
import { SimpleToneSettings } from '../components/SimpleToneModal';
import { documentStoreActions, useUiStore, uiStoreActions } from '../stores';
import { t, tc, td } from '../i18n';
import { PushHistoryStepFn } from './drawing';

export type AnyFilterParams =
  | GaussianBlurParams
  | MotionBlurParams
  | UnsharpMaskParams
  | FilmGrainParams
  | AdjustmentLayerData
  | FilterParams;

export type AnyTonalParams =
  | BrightnessContrastParams
  | BinarizationParams
  | HueSaturationParams
  | PosterizationParams
  | LevelCorrectionParams
  | Record<string, never>;

export interface UseTonalAndFilterActionsParams {
  hasOpenDocument: boolean;
  dimensions: CanvasDimensions;
  colorMode: CanvasColorMode;
  layers: LayerItem[];
  activeLayer: LayerItem | undefined;
  activeLayerId: string;
  selection: CanvasSelection | null;
  setActiveLayerId: (id: string) => void;
  updateLayerThumbnail: (layerId: string, immediate?: boolean) => void;
  handleCommitFloatingSelection: () => void;
  pushHistoryStepRef: React.MutableRefObject<PushHistoryStepFn | null>;
  addLayer: (
    type?: 'raster' | 'folder' | 'vector',
    parentId?: string | null,
    customName?: string,
    customId?: string
  ) => LayerItem;
  pasteLayerFromCanvas: (
    canvas: HTMLCanvasElement,
    name?: string,
    blendMode?: LayerItem['blendMode'],
    opacity?: number,
    customId?: string,
    extraProps?: Partial<LayerItem>
  ) => void;
  addAdjustmentLayer: (
    type: AdjustmentType,
    data: AdjustmentLayerData
  ) => void;
  updateAdjustmentData: (layerId: string, data: AdjustmentLayerData) => void;
  updateLayerStyles: (layerId: string, styles: LayerStyles) => void;
  previewLayerStyles: (layerId: string | undefined, styles: LayerStyles | null) => void;
  fillScreentoneSelection: (
    selection: CanvasSelection | null,
    density: number,
    frequency: number,
    angle: number,
    dotShape: HalftoneDotShape,
    densityType: 'specified' | 'image',
    extras?: ToneLayerSettings
  ) => { id: string; tileDeltas: TileDelta[]; layerTreeDelta?: LayerTreeDelta };
  applyExpressionColorOfPreview: (
    layerId: string
  ) => { tileDeltas: TileDelta[] } | null | undefined;
  applyLayerColorPermanently: (
    layerId: string
  ) => { tileDeltas: TileDelta[]; layerTreeDelta?: LayerTreeDelta } | null | undefined;
  convertLayer: (
    layerId: string,
    targetMode: ExpressionColor,
    options?: { threshold?: number; expressBlack?: boolean; expressWhite?: boolean }
  ) => { tileDeltas: TileDelta[]; layerTreeDelta?: LayerTreeDelta } | null | undefined;
  showToast: (msg: string) => void;
}

export function useTonalAndFilterActions({
  hasOpenDocument,
  dimensions,
  layers,
  activeLayer,
  activeLayerId,
  selection,
  setActiveLayerId,
  updateLayerThumbnail,
  handleCommitFloatingSelection,
  pushHistoryStepRef,
  addLayer,
  pasteLayerFromCanvas,
  addAdjustmentLayer,
  updateAdjustmentData,
  updateLayerStyles,
  previewLayerStyles,
  fillScreentoneSelection,
  applyExpressionColorOfPreview,
  applyLayerColorPermanently,
  convertLayer,
  showToast,
}: UseTonalAndFilterActionsParams) {
  const handleOpenAdjustmentModal = useCallback(
    (
      layerId?: string,
      initialType: AdjustmentType = 'curves'
    ) => {
      // A layer of a newer app version can have a kind without a dialog
      if (!isAdjustmentType(initialType)) return;
      uiStoreActions.setAdjustmentModalState({
        isOpen: true,
        layerId: layerId || undefined,
        initialType,
      });
    },
    []
  );

  const handleApplyAdjustment = useCallback(
    (type: AdjustmentType, data: AdjustmentLayerData) => {
      const targetId = useUiStore.getState().adjustmentModalState.layerId;
      if (!guardCollabEdit(targetId ? [targetId] : [])) return;
      const adjTypeLabel = tc('adjustmentType', data.type);
      if (targetId) {
        updateAdjustmentData(targetId, data);
        showToast(t('Updated {type} adjustment layer', { type: adjTypeLabel }));
      } else {
        addAdjustmentLayer(type, data);
        showToast(t('Created new {type} adjustment layer', { type: adjTypeLabel }));
      }
      uiStoreActions.setAdjustmentModalState({ isOpen: false });
    },
    [updateAdjustmentData, addAdjustmentLayer, showToast]
  );

  const handleOpenLayerStylesModal = useCallback(
    (layerId?: string) => {
      const targetId = layerId || activeLayerId;
      if (targetId && guardCollabEdit(targetId)) {
        uiStoreActions.setLayerStylesModalState({
          isOpen: true,
          layerId: targetId,
        });
      }
    },
    [activeLayerId]
  );

  const handleApplyLayerStyles = useCallback(
    (styles: LayerStyles) => {
      const targetId = useUiStore.getState().layerStylesModalState.layerId;
      if (targetId && !guardCollabEdit(targetId)) return;
      if (targetId) {
        updateLayerStyles(targetId, styles);
        showToast(t('Updated Layer Styles'));
      }
      uiStoreActions.setLayerStylesModalState({ isOpen: false });
    },
    [updateLayerStyles, showToast]
  );

  const handlePreviewLayerStyles = useCallback(
    (styles: LayerStyles | null) => {
      previewLayerStyles(useUiStore.getState().layerStylesModalState.layerId, styles);
    },
    [previewLayerStyles]
  );

  /** Tells the user what is wrong and returns false when `type` can't run on the active layer. */
  const canFilterActiveLayer = useCallback(
    (type: FilterType): boolean => {
      if (
        !hasOpenDocument ||
        !activeLayer ||
        activeLayer.type !== 'raster' ||
        activeLayer.locked
      ) {
        showToast(t('Select an unlocked raster layer to apply filter'));
        return false;
      }
      if (type === 'color-to-alpha' && activeLayer.alphaLocked) {
        showToast(t('Unlock transparent pixels to use Color to Alpha'));
        return false;
      }
      return guardCollabEdit(activeLayerId);
    },
    [hasOpenDocument, activeLayer, activeLayerId, showToast]
  );

  const handleOpenFilter = useCallback(
    (type: FilterType) => {
      if (!canFilterActiveLayer(type)) return;
      if (selection?.floating) {
        handleCommitFloatingSelection();
      }
      uiStoreActions.openFilterModal(type);
    },
    [canFilterActiveLayer, selection, handleCommitFloatingSelection]
  );

  const handleFilterPreviewChange = useCallback(
    (type: FilterType, params: AnyFilterParams, enabled: boolean) => {
      if (!enabled) {
        clearImageOpPreview();
        return;
      }
      requestImageOpPreview(
        toNativeImageOp(type, params as Record<string, unknown>),
        activeLayerId,
        documentStore.getActiveDocumentId()
      );
    },
    [activeLayerId]
  );

  const handleFilterClose = useCallback(() => {
    clearImageOpPreview();
    uiStoreActions.closeFilterModal();
  }, []);

  const handleApplyFilter = useCallback(
    (type: FilterType, params?: AnyFilterParams) => {
      if (dimensions.width <= 0 || dimensions.height <= 0) return;
      if (!canFilterActiveLayer(type)) return;

      const targetLayerId = activeLayerId;
      const docId = documentStore.getActiveDocumentId();
      const op = toNativeImageOp(type, (params ?? {}) as Record<string, unknown>);
      const filterName = td(FILTER_LABELS[type] ?? type);

      void applyImageOp(op, targetLayerId, docId)
        .then((res) => {
          if (res?.modified) {
            updateLayerThumbnail(targetLayerId, true);
          }
          showToast(t('Filter applied: {name}', { name: filterName }));
        })
        .catch((err) => {
          console.error('[NativeFilter] apply failed:', err);
          showToast(t('Failed to apply filter'));
        });
    },
    [canFilterActiveLayer, activeLayerId, dimensions, updateLayerThumbnail, showToast]
  );

  const getTonalLabel = useCallback((type: TonalCorrectionType) => {
    switch (type) {
      case 'brightness-contrast':
        return t('Brightness/Contrast');
      case 'binarization':
        return t('Binarization');
      case 'hue-saturation':
        return t('Hue/Saturation/Luminosity');
      case 'posterization':
        return t('Posterization');
      case 'level-correction':
        return t('Level Correction');
      case 'reverse-gradient':
        return t('Reverse Gradient');
      default:
        return t('Tonal Correction');
    }
  }, []);

  const handleOpenTonalModal = useCallback(
    (type: TonalCorrectionType) => {
      if (
        !hasOpenDocument ||
        !activeLayer ||
        activeLayer.locked ||
        activeLayer.type !== 'raster'
      ) {
        return;
      }
      if (!guardCollabEdit(activeLayerId)) return;
      if (selection?.floating) {
        handleCommitFloatingSelection();
      }

      const targetLayerId = activeLayerId;
      const docId = documentStore.getActiveDocumentId();
      const bounds = selection
        ? {
            x0: Math.max(0, Math.floor(selection.bounds.x)),
            y0: Math.max(0, Math.floor(selection.bounds.y)),
            x1: Math.min(dimensions.width, Math.ceil(selection.bounds.x + selection.bounds.width)),
            y1: Math.min(dimensions.height, Math.ceil(selection.bounds.y + selection.bounds.height)),
          }
        : { x0: 0, y0: 0, x1: dimensions.width, y1: dimensions.height };

      uiStoreActions.setTonalModalState({
        isOpen: true,
        type,
        targetLayerId,
        beforeTileSnapshot: null,
        histograms: null,
        selectionMask: null,
        bounds,
      });

      if (type === 'level-correction') {
        void nativeLayerHistogram(targetLayerId, docId)
          .then((h) => {
            if (!h) return;
            const current = useUiStore.getState().tonalModalState;
            if (!current.isOpen || current.targetLayerId !== targetLayerId) return;
            uiStoreActions.setTonalModalState({
              ...current,
              histograms: {
                rgb: new Uint32Array(h.rgb ?? h.luminance),
                r: new Uint32Array(h.r),
                g: new Uint32Array(h.g),
                b: new Uint32Array(h.b),
              },
            });
          })
          .catch(() => {});
      }
    },
    [
      hasOpenDocument,
      activeLayer,
      activeLayerId,
      dimensions,
      selection,
      handleCommitFloatingSelection,
    ]
  );

  const handleTonalPreviewChange = useCallback(
    (type: TonalCorrectionType, params: AnyTonalParams, enabled: boolean) => {
      const state = useUiStore.getState().tonalModalState;
      if (!state.isOpen || !state.targetLayerId) return;
      if (!enabled) {
        clearImageOpPreview();
        return;
      }
      const docId = documentStore.getActiveDocumentId();
      const tonal = toNativeTonalSpec(type, (params ?? {}) as Record<string, unknown>);
      requestImageOpPreview({ category: 'tonal', tonal }, state.targetLayerId, docId);
    },
    []
  );

  const handleTonalApply = useCallback(
    (type: TonalCorrectionType, params: AnyTonalParams) => {
      const state = useUiStore.getState().tonalModalState;
      if (!state.isOpen || !state.targetLayerId) return;
      const targetLayerId = state.targetLayerId;
      // The lock may have changed while the dialog was open.
      if (!guardCollabEdit(targetLayerId)) return;
      const docId = documentStore.getActiveDocumentId();
      const tonal = toNativeTonalSpec(type, (params ?? {}) as Record<string, unknown>);
      const label = getTonalLabel(type);

      uiStoreActions.setTonalModalState({
        isOpen: false,
        type,
        targetLayerId: '',
        beforeTileSnapshot: null,
        histograms: null,
        selectionMask: null,
        bounds: { x0: 0, y0: 0, x1: 0, y1: 0 },
      });

      void applyImageOp({ category: 'tonal', tonal }, targetLayerId, docId)
        .then((res) => {
          if (res?.modified) {
            updateLayerThumbnail(targetLayerId, true);
          }
          showToast(t('Applied {label}', { label }));
        })
        .catch((err) => {
          console.error('[NativeTonal] apply failed:', err);
        });
    },
    [updateLayerThumbnail, getTonalLabel, showToast]
  );

  const handleTonalCancel = useCallback(() => {
    const state = useUiStore.getState().tonalModalState;
    if (!state.isOpen) return;
    clearImageOpPreview();
    uiStoreActions.setTonalModalState({
      isOpen: false,
      type: state.type,
      targetLayerId: '',
      beforeTileSnapshot: null,
      histograms: null,
      selectionMask: null,
      bounds: { x0: 0, y0: 0, x1: 0, y1: 0 },
    });
  }, []);

  const handleApplyReverseGradient = useCallback(() => {
    if (
      !hasOpenDocument ||
      !activeLayer ||
      activeLayer.locked ||
      activeLayer.type !== 'raster'
    ) {
      return;
    }
    if (!guardCollabEdit(activeLayerId)) return;
    if (selection?.floating) {
      handleCommitFloatingSelection();
    }
    const targetLayerId = activeLayerId;
    const docId = documentStore.getActiveDocumentId();
    void applyImageOp(
      { category: 'tonal', tonal: { kind: 'reverse-gradient' } },
      targetLayerId,
      docId
    )
      .then((res) => {
        if (res?.modified) {
          updateLayerThumbnail(targetLayerId, true);
        }
        showToast(t('Inverted colors (Reverse Gradient)'));
      })
      .catch(() => {});
  }, [
    hasOpenDocument,
    activeLayer,
    activeLayerId,
    selection,
    handleCommitFloatingSelection,
    updateLayerThumbnail,
    showToast,
  ]);

  const handleInsert3DRasterLayer = useCallback(
    (layer: LayerItem, canvas: HTMLCanvasElement) => {
      if (layer.type === 'folder') {
        addLayer('folder', layer.parentId, layer.name, layer.id);
      } else {
        pasteLayerFromCanvas(canvas, layer.name, layer.blendMode, layer.opacity, layer.id, layer);
      }
      showToast(t('Added 3D layer "{name}".', { name: layer.name }));
    },
    [addLayer, pasteLayerFromCanvas, showToast]
  );

  const handleFillScreentone = useCallback(() => {
    uiStoreActions.setToneModalOpen(true);
  }, []);

  const handleConfirmTone = useCallback(
    (settings: SimpleToneSettings) => {
      uiStoreActions.setToneModalOpen(false);
      // Creates a new screentone layer: only the role matters.
      if (!guardCollabEdit([])) return;
      if (selection?.floating) {
        handleCommitFloatingSelection();
      }
      if (settings.combine && selection) {
        const same = findSameToneLayer(layers, {
          ...settings.extras,
          toneDotShape: settings.dotShape,
          toneFrequency: settings.frequency,
          toneAngle: settings.angle,
          toneDensity: settings.density,
        });
        if (same && guardCollabEdit(same.id)) {
          setActiveLayerId(same.id);
          const docId = documentStore.getActiveDocumentId();
          void nativeSelectionFillColor({ color: '#000000', layerId: same.id, docId })
            .then((res) => {
              if (!res?.modified) return;
              updateLayerThumbnail(same.id, true);
              if (docId) documentStoreActions.markDocumentDirty(docId, true);
            })
            .catch(() => {});
          showToast(t('Added to "{name}"', { name: same.name }));
          return;
        }
      }
      const { id, tileDeltas, layerTreeDelta } = fillScreentoneSelection(
        selection,
        settings.density,
        settings.frequency,
        settings.angle,
        settings.dotShape,
        settings.densityType,
        settings.extras
      );
      if (tileDeltas.length > 0 || layerTreeDelta) {
        pushHistoryStepRef.current?.(
          'screentone',
          t('Screentone ({density}%)', { density: settings.density }),
          null,
          null,
          id,
          selection?.bounds,
          tileDeltas,
          undefined,
          undefined,
          undefined,
          false,
          layerTreeDelta
        );
      }
      showToast(t('Created Screentone Layer ({density}%)', { density: settings.density }));
    },
    [
      layers,
      selection,
      setActiveLayerId,
      updateLayerThumbnail,
      handleCommitFloatingSelection,
      fillScreentoneSelection,
      pushHistoryStepRef,
      showToast,
    ]
  );

  const handleApplyExpressionColor = useCallback(
    (layerId: string) => {
      if (!guardCollabEdit(layerId)) return;
      const result = applyExpressionColorOfPreview(layerId);
      if (result) {
        if (result.tileDeltas.length > 0) {
          pushHistoryStepRef.current?.(
            'expression-color',
            t('Apply Expression Color'),
            null,
            null,
            layerId,
            undefined,
            result.tileDeltas
          );
        }
        showToast(t('Applied expression color to layer'));
      }
    },
    [applyExpressionColorOfPreview, pushHistoryStepRef, showToast]
  );

  const handleApplyLayerColor = useCallback(
    (layerId: string) => {
      if (!guardCollabEdit(layerId)) return;
      const result = applyLayerColorPermanently(layerId);
      if (result && (result.tileDeltas.length > 0 || result.layerTreeDelta)) {
        pushHistoryStepRef.current?.(
          'layer-color',
          t('Apply Layer Color Tint'),
          null,
          null,
          layerId,
          undefined,
          result.tileDeltas,
          undefined,
          undefined,
          undefined,
          false,
          result.layerTreeDelta
        );
        showToast(t('Applied tint to layer permanently'));
      }
    },
    [applyLayerColorPermanently, pushHistoryStepRef, showToast]
  );

  const handleConvertLayer = useCallback(
    (
      layerId: string,
      targetMode: ExpressionColor,
      options?: { threshold?: number; expressBlack?: boolean; expressWhite?: boolean }
    ) => {
      if (!guardCollabEdit(layerId)) return;
      const result = convertLayer(layerId, targetMode, options);
      if (result && (result.tileDeltas.length > 0 || result.layerTreeDelta)) {
        pushHistoryStepRef.current?.(
          'layer-convert',
          t('Convert to {mode}', { mode: tc('expressionColorUpper', targetMode.toUpperCase()) }),
          null,
          null,
          layerId,
          undefined,
          result.tileDeltas,
          undefined,
          undefined,
          undefined,
          false,
          result.layerTreeDelta
        );
        showToast(t('Converted layer to {mode}', { mode: tc('expressionColor', targetMode) }));
      }
    },
    [convertLayer, pushHistoryStepRef, showToast]
  );

  return {
    handleOpenAdjustmentModal,
    handleApplyAdjustment,
    handleOpenLayerStylesModal,
    handleApplyLayerStyles,
    handlePreviewLayerStyles,
    handleOpenFilter,
    handleFilterPreviewChange,
    handleFilterClose,
    handleApplyFilter,
    handleOpenTonalModal,
    handleTonalPreviewChange,
    handleTonalApply,
    handleTonalCancel,
    handleApplyReverseGradient,
    handleInsert3DRasterLayer,
    handleFillScreentone,
    handleConfirmTone,
    handleApplyExpressionColor,
    handleApplyLayerColor,
    handleConvertLayer,
  };
}
