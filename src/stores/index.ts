export { createStore, shallowEqual } from './createStore';
export type { StoreApi, UseBoundStore, StoreListener, StateUpdater, EqualityFn } from './createStore';

export {
  useToolStore,
  selectActiveSubToolPresetId,
  toolStoreActions,
  hydrateMissingBrushImages,
  hydrateStartupActiveBrush,
  interactiveToolBridge,
  COLOR_HISTORY_STORAGE_KEY,
  MAX_COLOR_HISTORY,
} from './useToolStore';
export type {
  ToolStoreState,
  QuickModifiersState,
  InteractiveToolActionsBridge,
} from './useToolStore';

export {
  countDocumentEdit,
  getDocumentEditCount,
  useDocumentStore,
  documentStoreActions,
  INITIAL_CANVAS_DIMENSIONS,
  selectHasOpenDocument,
} from './useDocumentStore';
export type { DocumentStoreState } from './useDocumentStore';

export {
  useUiStore,
  uiStoreActions,
  selectIsAnyModalOpen,
  INITIAL_APP_CLOSE_PROMPT_STATE,
  INITIAL_APP_DIALOG_STATE,
  INITIAL_FILTER_MODAL_STATE,
} from './useUiStore';
export type {
  UiStoreState,
  TonalModalState,
  FilterModalState,
  AdjustmentModalState,
  LayerStylesModalState,
  AppClosePromptMode,
  AppClosePromptStep,
  AppClosePromptState,
  AppDialogVariant,
  AppDialogPreview,
  AppDialogOptions,
  AppDialogState,
} from './useUiStore';

export { useWorkspaceStore, workspaceStoreActions } from './useWorkspaceStore';
export type { WorkspaceStoreState } from './useWorkspaceStore';

export { useAnimationCameraStore } from './useAnimationCameraStore';
export { selectLayerMotion, useLayerMotionStore } from './useLayerMotionStore';

export { useSubToolGroupStore, subToolGroupStoreActions } from './useSubToolGroupStore';
export type { SubToolGroupStoreState } from './useSubToolGroupStore';

export { useSubViewStore, subViewStoreActions } from './useSubViewStore';
export type { SubViewStoreState, SubViewImageItem, SubViewTransform } from './useSubViewStore';

export { useAutoActionStore, autoActionStoreActions } from './useAutoActionStore';
export type { AutoActionStoreState } from './useAutoActionStore';

export { useUpdaterStore, updaterStoreActions } from './useUpdaterStore';
export type { UpdaterStoreState, UpdaterStatus } from './useUpdaterStore';

export {
  useNativeDiagnostics,
  getNativeDiagnosticsSnapshot,
  resetNativeDiagnosticsStore,
} from './nativeDiagnosticsStore';

export {
  useColorSetsStore,
  colorSetsStoreActions,
  SWATCH_COLUMN_OPTIONS,
  COLOR_SETS_STORAGE_KEY,
  COLOR_SET_EXPORT_FORMAT,
  COLOR_SET_EXPORT_VERSION,
  normalizeSwatchHex,
  clampSwatchColumns,
  createDefaultColorSets,
  serializeColorSetJson,
  parseColorSetJson,
  parseColorSetBytes,
} from './useColorSetsStore';
export type {
  ColorSwatch,
  ColorSet,
  ColorSetsStoreState,
  SwatchColumnCount,
  ExportedColorSetFile,
  ImportColorSetResult,
} from './useColorSetsStore';

export {
  use3DStore,
  store3DActions,
  scene3DBridge,
  INITIAL_MODEL_3D_TRANSFORM,
} from './use3DStore';
export type {
  Scene3DStoreState,
  Load3DModelOptions,
  Model3DTransformState,
  Scene3DCommandBridge,
} from './use3DStore';

export {
  useStudio3DStore,
  studio3DStoreActions,
  STUDIO_3D_STORAGE_KEY,
} from './useStudio3DStore';
export type { Studio3DStoreState } from './useStudio3DStore';
