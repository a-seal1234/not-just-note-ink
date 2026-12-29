import {
  AppLanguage,
  AppSettings,
  ModernAccentColor,
  QuickPaletteConfig,
  TouchGestureSettings,
  loadAppSettings,
  reconcileAppearanceSettings,
  sanitizeQuickPaletteConfig,
  sanitizeStartupMode,
  sanitizeTouchGestureSettings,
  saveAppSettings,
} from '../types/settings';
import {
  sanitizeAppLanguage,
  setLanguagePreference,
  t,
} from '../i18n';
import {
  AccentPigmentId,
  AppearanceConfig,
  sanitizeAppearanceConfig,
} from '../types/appearance';
import { AdjustmentType, CanvasDimensions, FilterType } from '../types/editor';
import { CrashedSessionInfo } from '../services/recoveryService';
import { TonalCorrectionType, ProcessingBounds, TileHistogramMap } from '../utils/toolConfigs';
import type { TileSnapshotEntry } from '../utils/tauriEnv';
import type { ToneAreaDisplay } from '../utils/nativeEngineBridge';
import { performanceManager } from '../utils/performanceManager';
import { applyInterfaceScale, clampInterfaceScale } from '../utils/interfaceScale';
import { applyAppearanceToDocument } from '../utils/themeEngine';
import { safeLocalStorageSetItem, setStorageQuotaNotifier } from '../utils/safeStorage';
import {
  CanvasResizeDraft,
  createInitialCanvasResizeDraft,
} from '../utils/canvasResizeCrop';
import { createStore } from './createStore';
import { useDocumentStore } from './useDocumentStore';
import { useUpdaterStore } from './useUpdaterStore';

const PIGMENT_TO_LEGACY_ACCENT: Record<AccentPigmentId, ModernAccentColor> = {
  neutral: 'neutral',
  jade: 'green',
  vermilion: 'burgundy',
  prussian: 'blue',
  matcha: 'green',
  ochre: 'orange',
  plum: 'purple',
  custom: 'custom',
};

export type AppDialogVariant = 'confirm' | 'danger' | 'alert';

export interface AppDialogPreview {
  imageUrl?: string | null;
  title: string;
  subtitle?: string;
}

export interface AppDialogNumberInput {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
}

/** How long a confirmation stays off after "don't ask again". */
export type AppDialogSkipChoice = 'session' | 'always';

export interface AppDialogOptions {
  variant?: AppDialogVariant;
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  preview?: AppDialogPreview | null;
  /** Optional numeric field shown under the message (see `promptNumber`). */
  numberInput?: AppDialogNumberInput | null;
  /** Offers not to ask again, until restart or for good. */
  offerSkip?: boolean;
}

export interface AppDialogState {
  isOpen: boolean;
  variant: AppDialogVariant;
  title: string;
  message: string;
  detail?: string;
  confirmLabel: string;
  cancelLabel: string;
  preview?: AppDialogPreview | null;
  numberInput?: AppDialogNumberInput | null;
  offerSkip?: boolean;
  skipChoice?: AppDialogSkipChoice | null;
}

export const INITIAL_APP_DIALOG_STATE: AppDialogState = {
  isOpen: false,
  variant: 'confirm',
  title: 'Ink Studio',
  message: '',
  detail: undefined,
  confirmLabel: 'OK',
  cancelLabel: 'Cancel',
  preview: null,
  numberInput: null,
  offerSkip: false,
  skipChoice: null,
};

export interface FilterModalState {
  isOpen: boolean;
  type: FilterType;
}

export const INITIAL_FILTER_MODAL_STATE: FilterModalState = {
  isOpen: false,
  type: 'gaussian-blur',
};

export interface TonalModalState {
  isOpen: boolean;
  type: TonalCorrectionType;
  targetLayerId: string;
  beforeTileSnapshot: Map<string, TileSnapshotEntry> | null;
  histograms: TileHistogramMap | null;
  selectionMask: Uint8Array | null;
  bounds: ProcessingBounds;
}

export interface AdjustmentModalState {
  isOpen: boolean;
  layerId?: string;
  initialType?: AdjustmentType;
}

export interface LayerStylesModalState {
  isOpen: boolean;
  layerId?: string;
}

export type AppClosePromptStep = 'confirm-quit' | 'summary' | 'per-canvas';
export type AppClosePromptMode = 'app' | 'document';

export interface AppClosePromptState {
  isOpen: boolean;
  mode?: AppClosePromptMode;
  step: AppClosePromptStep;
  pendingDocIds: string[];
  currentIndex: number;
  isBusy: boolean;
}

export const INITIAL_APP_CLOSE_PROMPT_STATE: AppClosePromptState = {
  isOpen: false,
  step: 'confirm-quit',
  pendingDocIds: [],
  currentIndex: 0,
  isBusy: false,
};

export interface UiStoreState {
  appView: 'home' | 'workspace';
  leftPanelWidth: number;
  isLeftPanelHidden: boolean;
  rightSidebarWidth: number;
  isRightSidebarHidden: boolean;
  is3DLayerOpen: boolean;
  initial3DFile: File | null;
  appSettings: AppSettings;

  // Modals & Live Drawers
  isNewCanvasModalOpen: boolean;
  isNewProjectModalOpen: boolean;
  isExportPagesModalOpen: boolean;
  isPageNumbersModalOpen: boolean;
  isProjectSettingsModalOpen: boolean;
  isCanvasTextureModalOpen: boolean;
  isClipStudioImportOpen: boolean;
  isResizeCanvasModalOpen: boolean;
  canvasResizeDraft: CanvasResizeDraft | null;
  isResizeInspectorCollapsed: boolean;
  isSettingsModalOpen: boolean;
  settingsModalInitialTab: string | null;
  settingsModalInitialSearch: string | null;
  isSearchCommandsOpen: boolean;
  isAppearanceStudioOpen: boolean;
  isAboutModalOpen: boolean;
  isFontsModalOpen: boolean;
  isToneModalOpen: boolean;
  /** View > Show Tone Area */
  toneArea: ToneAreaDisplay;
  isTimelapseExportModalOpen: boolean;
  isBrushStudioModalOpen: boolean;
  brushStudioInitialTab: string | null;
  isRecoveryModalOpen: boolean;
  crashedSessions: CrashedSessionInfo[];
  tonalModalState: TonalModalState;
  filterModalState: FilterModalState;
  adjustmentModalState: AdjustmentModalState;
  layerStylesModalState: LayerStylesModalState;
  appClosePrompt: AppClosePromptState;
  appDialog: AppDialogState;

  // Transient feedback
  isDrawing: boolean;
  isLoadingFile: boolean;
  loadingStatus: string;
  toastMessage: string | null;
}

const DEFAULT_TONAL_MODAL_STATE: TonalModalState = {
  isOpen: false,
  type: 'brightness-contrast',
  targetLayerId: '',
  beforeTileSnapshot: null,
  histograms: null,
  selectionMask: null,
  bounds: { x0: 0, y0: 0, x1: 0, y1: 0 },
};

function readStoredNumber(key: string, fallback: number): number {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(key);
      if (raw !== null) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  } catch {
    // Ignore storage errors
  }
  return fallback;
}

const createInitialUiState = (): UiStoreState => {
  const initialSettings = loadAppSettings();
  setLanguagePreference(initialSettings.language);
  performanceManager.applySettings(initialSettings);
  void applyInterfaceScale(initialSettings.interfaceScale);
  applyAppearanceToDocument(initialSettings.appearance, {
    themePreset: initialSettings.themePreset,
    legacyAccent: initialSettings.modernAccent,
  });
  return {
    appView: initialSettings.startupMode === 'home' ? 'home' : 'workspace',
    leftPanelWidth: readStoredNumber('ink_left_panel_width_v3', 118),
    isLeftPanelHidden: false,
    rightSidebarWidth: readStoredNumber('ink_right_sidebar_width_v3', 162),
    isRightSidebarHidden: false,
    is3DLayerOpen: false,
    initial3DFile: null,
    appSettings: initialSettings,

    isNewCanvasModalOpen: false,
    isNewProjectModalOpen: false,
    isExportPagesModalOpen: false,
    isPageNumbersModalOpen: false,
    isProjectSettingsModalOpen: false,
    isCanvasTextureModalOpen: false,
    isClipStudioImportOpen: false,
    isResizeCanvasModalOpen: false,
    canvasResizeDraft: null,
    isResizeInspectorCollapsed: false,
    isSettingsModalOpen: false,
    settingsModalInitialTab: null,
    settingsModalInitialSearch: null,
    isSearchCommandsOpen: false,
    isAppearanceStudioOpen: false,
    isAboutModalOpen: false,
    isFontsModalOpen: false,
    isToneModalOpen: false,
    toneArea: 'off',
    isTimelapseExportModalOpen: false,
    isBrushStudioModalOpen: false,
    brushStudioInitialTab: null,
    isRecoveryModalOpen: false,
    crashedSessions: [],
    tonalModalState: { ...DEFAULT_TONAL_MODAL_STATE },
    filterModalState: { ...INITIAL_FILTER_MODAL_STATE },
    adjustmentModalState: { isOpen: false },
    layerStylesModalState: { isOpen: false },
    appClosePrompt: { ...INITIAL_APP_CLOSE_PROMPT_STATE },
    appDialog: { ...INITIAL_APP_DIALOG_STATE },

    isDrawing: false,
    isLoadingFile: false,
    loadingStatus: '',
    toastMessage: null,
  };
};

export const useUiStore = createStore<UiStoreState>(createInitialUiState);

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let lastResolvedDialogNumber: number | null = null;
let lastResolvedSkipChoice: AppDialogSkipChoice | null = null;
let skipsBrushDeletionConfirm = false;
let pendingDialogResolve: ((confirmed: boolean) => void) | null = null;

export const uiStoreActions = {
  setAppView(appView: 'home' | 'workspace'): void {
    useUiStore.setState({ appView });
  },

  setLeftPanelWidth(w: number): void {
    useUiStore.setState({ leftPanelWidth: w });
    safeLocalStorageSetItem('ink_left_panel_width_v3', String(w), 'panel width');
  },

  setRightSidebarWidth(w: number): void {
    useUiStore.setState({ rightSidebarWidth: w });
    safeLocalStorageSetItem('ink_right_sidebar_width_v3', String(w), 'sidebar width');
  },

  setLeftPanelHidden(hidden: boolean): void {
    useUiStore.setState({ isLeftPanelHidden: hidden });
  },

  toggleLeftPanelHidden(): void {
    useUiStore.setState((prev) => ({ isLeftPanelHidden: !prev.isLeftPanelHidden }));
  },

  setRightSidebarHidden(hidden: boolean): void {
    useUiStore.setState({ isRightSidebarHidden: hidden });
  },

  toggleRightSidebarHidden(): void {
    useUiStore.setState((prev) => ({ isRightSidebarHidden: !prev.isRightSidebarHidden }));
  },

  toggleAllPanels(): void {
    useUiStore.setState((prev) => {
      const nextHidden = !(prev.isLeftPanelHidden && prev.isRightSidebarHidden);
      return {
        isLeftPanelHidden: nextHidden,
        isRightSidebarHidden: nextHidden,
      };
    });
  },

  set3DLayerOpen(open: boolean, initialFile: File | null = null): void {
    useUiStore.setState((prev) => ({
      is3DLayerOpen: open,
      initial3DFile: open
        ? (initialFile ?? (prev.is3DLayerOpen ? prev.initial3DFile : null))
        : null,
    }));
  },

  updateAppSettings(newSettings: AppSettings): void {
    const prevSettings = useUiStore.getState().appSettings;
    const reconciled = reconcileAppearanceSettings(prevSettings, newSettings);
    const validLanguage = sanitizeAppLanguage(reconciled.language);
    const validTouch = sanitizeTouchGestureSettings(reconciled.touchGestures);
    const validStartupMode = sanitizeStartupMode(reconciled.startupMode);
    const validQuickPalette = sanitizeQuickPaletteConfig(reconciled.quickPalette);
    const nextSettings: AppSettings = {
      ...reconciled,
      language: validLanguage,
      startupMode: validStartupMode,
      touchGestures: validTouch,
      quickPalette: validQuickPalette,
    };
    setLanguagePreference(validLanguage);
    performanceManager.applySettings(nextSettings);
    void applyInterfaceScale(nextSettings.interfaceScale);
    applyAppearanceToDocument(nextSettings.appearance, {
      themePreset: nextSettings.themePreset,
      legacyAccent: nextSettings.modernAccent,
    });
    useUiStore.setState({ appSettings: nextSettings });
    saveAppSettings(nextSettings);
  },

  updateTouchGestures(
    patch: Partial<TouchGestureSettings>,
    options: { persist?: boolean } = {}
  ): TouchGestureSettings {
    const prevSettings = useUiStore.getState().appSettings;
    const mergedRaw = {
      ...prevSettings.touchGestures,
      ...patch,
    };
    // If disabling `disablePaletteOperationWithFingerOrMouse` explicitly without setting finger-only,
    // allow clearing it cleanly; if explicitly setting `disablePaletteOperationWithFinger: false`,
    // also clear `disablePaletteOperationWithFingerOrMouse` so the parent toggle isn't silently kept on.
    if (
      patch.disablePaletteOperationWithFinger === false &&
      patch.disablePaletteOperationWithFingerOrMouse === undefined
    ) {
      mergedRaw.disablePaletteOperationWithFingerOrMouse = false;
    }
    const nextTouch = sanitizeTouchGestureSettings(mergedRaw);
    const nextSettings: AppSettings = {
      ...prevSettings,
      touchGestures: nextTouch,
    };
    useUiStore.setState({ appSettings: nextSettings });
    if (options.persist !== false) {
      saveAppSettings(nextSettings);
    }
    return nextTouch;
  },

  toggleUseToolsWithFinger(options: { persist?: boolean } = {}): boolean {
    const cur = useUiStore.getState().appSettings.touchGestures;
    const next = uiStoreActions.updateTouchGestures(
      { useToolsWithFinger: !cur.useToolsWithFinger },
      options
    );
    return next.useToolsWithFinger;
  },

  updateQuickPalette(
    patch: Partial<QuickPaletteConfig>,
    options: { persist?: boolean } = {}
  ): QuickPaletteConfig {
    const prevSettings = useUiStore.getState().appSettings;
    const nextQuickPalette = sanitizeQuickPaletteConfig({
      ...prevSettings.quickPalette,
      ...patch,
    });
    const nextSettings: AppSettings = {
      ...prevSettings,
      quickPalette: nextQuickPalette,
    };
    useUiStore.setState({ appSettings: nextSettings });
    if (options.persist !== false) {
      saveAppSettings(nextSettings);
    }
    return nextQuickPalette;
  },

  resetQuickPalette(options: { persist?: boolean } = {}): QuickPaletteConfig {
    const prevSettings = useUiStore.getState().appSettings;
    const nextQuickPalette = sanitizeQuickPaletteConfig(undefined);
    const nextSettings: AppSettings = {
      ...prevSettings,
      quickPalette: nextQuickPalette,
    };
    useUiStore.setState({ appSettings: nextSettings });
    if (options.persist !== false) {
      saveAppSettings(nextSettings);
    }
    return nextQuickPalette;
  },

  setLanguage(language: AppLanguage, options: { persist?: boolean } = {}): void {
    const prevSettings = useUiStore.getState().appSettings;
    const validLanguage = sanitizeAppLanguage(language);
    setLanguagePreference(validLanguage);
    const nextSettings: AppSettings = {
      ...prevSettings,
      language: validLanguage,
    };
    useUiStore.setState({ appSettings: nextSettings });
    if (options.persist !== false) {
      saveAppSettings(nextSettings);
    }
  },

  setConfirmBeforeCloseApp(confirm: boolean, options: { persist?: boolean } = {}): void {
    const prevSettings = useUiStore.getState().appSettings;
    const nextSettings: AppSettings = {
      ...prevSettings,
      confirmBeforeCloseApp: Boolean(confirm),
    };
    useUiStore.setState({ appSettings: nextSettings });
    if (options.persist !== false) {
      saveAppSettings(nextSettings);
    }
  },

  updateAppearance(
    patch: Partial<AppearanceConfig>,
    options: { persist?: boolean } = {}
  ): void {
    const prevSettings = useUiStore.getState().appSettings;
    const nextAppearance = sanitizeAppearanceConfig({
      ...prevSettings.appearance,
      ...patch,
    });
    const nextModernAccent = PIGMENT_TO_LEGACY_ACCENT[nextAppearance.accent] ?? 'neutral';
    const nextSettings: AppSettings = {
      ...prevSettings,
      appearance: nextAppearance,
      modernAccent: nextModernAccent,
      modernCustomColor:
        nextAppearance.accent === 'custom'
          ? nextAppearance.customAccentHex
          : prevSettings.modernCustomColor,
    };
    applyAppearanceToDocument(nextAppearance, {
      themePreset: nextSettings.themePreset,
      legacyAccent: nextModernAccent,
    });
    useUiStore.setState({ appSettings: nextSettings });
    if (options.persist !== false) {
      saveAppSettings(nextSettings);
    }
  },

  replaceAppearance(
    nextConfig: AppearanceConfig,
    options: { persist?: boolean } = {}
  ): void {
    const prevSettings = useUiStore.getState().appSettings;
    const nextAppearance = sanitizeAppearanceConfig(nextConfig);
    const nextModernAccent = PIGMENT_TO_LEGACY_ACCENT[nextAppearance.accent] ?? 'neutral';
    const nextSettings: AppSettings = {
      ...prevSettings,
      appearance: nextAppearance,
      modernAccent: nextModernAccent,
      modernCustomColor:
        nextAppearance.accent === 'custom'
          ? nextAppearance.customAccentHex
          : prevSettings.modernCustomColor,
    };
    applyAppearanceToDocument(nextAppearance, {
      themePreset: nextSettings.themePreset,
      legacyAccent: nextModernAccent,
    });
    useUiStore.setState({ appSettings: nextSettings });
    if (options.persist !== false) {
      saveAppSettings(nextSettings);
    }
  },

  updateInterfaceScale(scale: number, options: { persist?: boolean } = {}): void {
    const prevSettings = useUiStore.getState().appSettings;
    const clamped = clampInterfaceScale(scale);
    const nextSettings: AppSettings = {
      ...prevSettings,
      interfaceScale: clamped,
    };
    void applyInterfaceScale(clamped);
    useUiStore.setState({ appSettings: nextSettings });
    if (options.persist !== false) {
      saveAppSettings(nextSettings);
    }
  },

  setNewProjectModalOpen(open: boolean): void {
    useUiStore.setState({ isNewProjectModalOpen: open });
  },

  setExportPagesModalOpen(open: boolean): void {
    useUiStore.setState({ isExportPagesModalOpen: open });
  },

  setPageNumbersModalOpen(open: boolean): void {
    useUiStore.setState({ isPageNumbersModalOpen: open });
  },

  setProjectSettingsModalOpen(open: boolean): void {
    useUiStore.setState({ isProjectSettingsModalOpen: open });
  },

  setNewCanvasModalOpen(open: boolean): void {
    useUiStore.setState({ isNewCanvasModalOpen: open });
  },

  setCanvasTextureModalOpen(open: boolean): void {
    useUiStore.setState({ isCanvasTextureModalOpen: open });
  },

  setClipStudioImportOpen(open: boolean): void {
    useUiStore.setState({ isClipStudioImportOpen: open });
  },

  setResizeCanvasModalOpen(open: boolean, initialDimensions?: CanvasDimensions): void {
    if (open) {
      const dims = initialDimensions ?? useDocumentStore.getState().dimensions;
      useUiStore.setState({
        isResizeCanvasModalOpen: true,
        canvasResizeDraft: createInitialCanvasResizeDraft(dims),
        isResizeInspectorCollapsed: false,
      });
    } else {
      useUiStore.setState({
        isResizeCanvasModalOpen: false,
        canvasResizeDraft: null,
        isResizeInspectorCollapsed: false,
      });
    }
  },

  updateCanvasResizeDraft(
    updater: CanvasResizeDraft | ((prev: CanvasResizeDraft) => CanvasResizeDraft)
  ): void {
    useUiStore.setState((prev) => {
      if (typeof updater === 'function') {
        if (!prev.canvasResizeDraft) return prev;
        return { canvasResizeDraft: updater(prev.canvasResizeDraft) };
      }
      return { canvasResizeDraft: updater };
    });
  },

  setResizeInspectorCollapsed(collapsed: boolean): void {
    useUiStore.setState({ isResizeInspectorCollapsed: collapsed });
  },

  setSettingsModalOpen(
    open: boolean,
    initialTab?: string | null,
    initialSearch?: string | null
  ): void {
    useUiStore.setState({
      isSettingsModalOpen: open,
      settingsModalInitialTab: open ? (initialTab ?? null) : null,
      settingsModalInitialSearch: open ? (initialSearch ?? null) : null,
    });
  },

  setSearchCommandsOpen(open: boolean): void {
    useUiStore.setState({ isSearchCommandsOpen: open });
  },

  toggleSearchCommands(): void {
    useUiStore.setState((prev) => ({ isSearchCommandsOpen: !prev.isSearchCommandsOpen }));
  },

  setAppearanceStudioOpen(open: boolean): void {
    useUiStore.setState((prev) => ({
      isAppearanceStudioOpen: open,
      isSettingsModalOpen: open ? false : prev.isSettingsModalOpen,
    }));
  },

  toggleAppearanceStudio(): void {
    useUiStore.setState((prev) => {
      const nextOpen = !prev.isAppearanceStudioOpen;
      return {
        isAppearanceStudioOpen: nextOpen,
        isSettingsModalOpen: nextOpen ? false : prev.isSettingsModalOpen,
      };
    });
  },

  setAboutModalOpen(open: boolean): void {
    useUiStore.setState({ isAboutModalOpen: open });
  },

  setFontsModalOpen(open: boolean): void {
    useUiStore.setState({ isFontsModalOpen: open });
  },

  setToneArea(toneArea: ToneAreaDisplay): void {
    useUiStore.setState({ toneArea });
  },

  setToneModalOpen(open: boolean): void {
    useUiStore.setState({ isToneModalOpen: open });
  },

  setTimelapseExportModalOpen(open: boolean): void {
    useUiStore.setState({ isTimelapseExportModalOpen: open });
  },

  setBrushStudioModalOpen(open: boolean, initialTab?: string | null): void {
    useUiStore.setState({
      isBrushStudioModalOpen: open,
      brushStudioInitialTab: open ? (initialTab ?? null) : null,
    });
  },

  setRecoveryModal(open: boolean, sessions?: CrashedSessionInfo[]): void {
    useUiStore.setState((prev) => ({
      isRecoveryModalOpen: open,
      crashedSessions: sessions ?? prev.crashedSessions,
    }));
  },

  setCrashedSessions(
    updater: CrashedSessionInfo[] | ((prev: CrashedSessionInfo[]) => CrashedSessionInfo[])
  ): void {
    useUiStore.setState((prev) => ({
      crashedSessions: typeof updater === 'function' ? updater(prev.crashedSessions) : updater,
    }));
  },

  setTonalModalState(
    updater: TonalModalState | ((prev: TonalModalState) => TonalModalState)
  ): void {
    useUiStore.setState((prev) => ({
      tonalModalState: typeof updater === 'function' ? updater(prev.tonalModalState) : updater,
    }));
  },

  setAdjustmentModalState(adjustmentModalState: AdjustmentModalState): void {
    useUiStore.setState({ adjustmentModalState });
  },

  setLayerStylesModalState(layerStylesModalState: LayerStylesModalState): void {
    useUiStore.setState({ layerStylesModalState });
  },

  setAppClosePrompt(
    updater: AppClosePromptState | ((prev: AppClosePromptState) => AppClosePromptState)
  ): void {
    useUiStore.setState((prev) => ({
      appClosePrompt: typeof updater === 'function' ? updater(prev.appClosePrompt) : updater,
    }));
  },

  resetAppClosePrompt(): void {
    useUiStore.setState({ appClosePrompt: { ...INITIAL_APP_CLOSE_PROMPT_STATE } });
  },

  openFilterModal(type: FilterType): void {
    useUiStore.setState({ filterModalState: { isOpen: true, type } });
  },

  closeFilterModal(): void {
    useUiStore.setState((prev) => ({
      filterModalState: { ...prev.filterModalState, isOpen: false },
    }));
  },

  confirmDialog(options: AppDialogOptions): Promise<boolean> {
    if (pendingDialogResolve) {
      const prevResolve = pendingDialogResolve;
      pendingDialogResolve = null;
      prevResolve(false);
    }
    const variant: AppDialogVariant = options.variant ?? 'confirm';
    return new Promise<boolean>((resolve) => {
      pendingDialogResolve = resolve;
      useUiStore.setState({
        appDialog: {
          isOpen: true,
          variant,
          title: options.title,
          message: options.message,
          detail: options.detail,
          confirmLabel: options.confirmLabel ?? (variant === 'danger' ? t('Delete') : t('OK')),
          cancelLabel: options.cancelLabel ?? t('Cancel'),
          preview: options.preview ?? null,
          numberInput: options.numberInput ?? null,
          offerSkip: options.offerSkip ?? false,
          skipChoice: null,
        },
      });
    });
  },

  /** Asks before brushes are deleted, unless the user has turned the question off. */
  async confirmBrushDeletion(
    options: Omit<AppDialogOptions, 'variant' | 'offerSkip'>
  ): Promise<boolean> {
    if (skipsBrushDeletionConfirm || !useUiStore.getState().appSettings.confirmBrushDeletion) {
      return true;
    }
    lastResolvedSkipChoice = null;
    const confirmed = await uiStoreActions.confirmDialog({
      ...options,
      variant: 'danger',
      offerSkip: true,
    });
    const choice = lastResolvedSkipChoice;
    lastResolvedSkipChoice = null;
    if (!confirmed) return false;
    if (choice === 'session') skipsBrushDeletionConfirm = true;
    if (choice === 'always') {
      const nextSettings: AppSettings = {
        ...useUiStore.getState().appSettings,
        confirmBrushDeletion: false,
      };
      useUiStore.setState({ appSettings: nextSettings });
      saveAppSettings(nextSettings);
    }
    return true;
  },

  /**
   * Opens the shared app dialog with a numeric field and resolves with the entered value
   * (clamped to `min..max`), or `null` when the user cancels.
   */
  promptNumber(
    options: Omit<AppDialogOptions, 'variant' | 'numberInput'> & {
      numberInput: AppDialogNumberInput;
    }
  ): Promise<number | null> {
    const input = options.numberInput;
    return uiStoreActions
      .confirmDialog({ ...options, variant: 'confirm', numberInput: input })
      .then((confirmed) => {
        const entered = lastResolvedDialogNumber;
        lastResolvedDialogNumber = null;
        if (!confirmed) return null;
        const raw = typeof entered === 'number' && Number.isFinite(entered) ? entered : input.value;
        return Math.min(input.max, Math.max(input.min, raw));
      });
  },

  setAppDialogSkipChoice(skipChoice: AppDialogSkipChoice | null): void {
    useUiStore.setState((prev) => ({ appDialog: { ...prev.appDialog, skipChoice } }));
  },

  setAppDialogNumberValue(value: number): void {
    useUiStore.setState((prev) =>
      prev.appDialog.numberInput
        ? { appDialog: { ...prev.appDialog, numberInput: { ...prev.appDialog.numberInput, value } } }
        : prev
    );
  },

  alertDialog(options: Omit<AppDialogOptions, 'variant' | 'cancelLabel'>): Promise<void> {
    return uiStoreActions
      .confirmDialog({
        ...options,
        variant: 'alert',
        confirmLabel: options.confirmLabel ?? t('OK'),
      })
      .then(() => undefined);
  },

  /** Like `alertDialog`, but waits for an open dialog to close instead of replacing it. */
  async alertDialogInTurn(
    options: Omit<AppDialogOptions, 'variant' | 'cancelLabel'>
  ): Promise<void> {
    while (useUiStore.getState().appDialog.isOpen) {
      await new Promise<void>((resolve) => {
        const unsubscribe = useUiStore.subscribe(() => {
          if (useUiStore.getState().appDialog.isOpen) return;
          unsubscribe();
          // The closed dialog may be followed by another one of the same action
          setTimeout(resolve);
        });
      });
    }
    return uiStoreActions.alertDialog(options);
  },

  resolveAppDialog(confirmed: boolean): void {
    const resolver = pendingDialogResolve;
    pendingDialogResolve = null;
    lastResolvedDialogNumber = useUiStore.getState().appDialog.numberInput?.value ?? null;
    lastResolvedSkipChoice = useUiStore.getState().appDialog.skipChoice ?? null;
    useUiStore.setState({ appDialog: { ...INITIAL_APP_DIALOG_STATE } });
    resolver?.(confirmed);
  },

  setIsDrawing(active: boolean): void {
    if (useUiStore.getState().isDrawing === active) return;
    useUiStore.setState({ isDrawing: active });
  },

  setLoading(isLoadingFile: boolean, loadingStatus = ''): void {
    useUiStore.setState({ isLoadingFile, loadingStatus });
  },

  showToast(msg: string): void {
    if (toastTimer) clearTimeout(toastTimer);
    useUiStore.setState({ toastMessage: msg });
    toastTimer = setTimeout(() => {
      toastTimer = null;
      useUiStore.setState({ toastMessage: null });
    }, 3200);
  },

  clearToast(): void {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    useUiStore.setState({ toastMessage: null });
  },
};

setStorageQuotaNotifier((msg) => uiStoreActions.showToast(msg));

export function selectIsAnyModalOpen(
  state: UiStoreState,
  isHostModalOpen = false,
  isUpdateModalOpen = useUpdaterStore.getState().isModalOpen
): boolean {
  return (
    state.isNewCanvasModalOpen ||
    state.isNewProjectModalOpen ||
    state.isExportPagesModalOpen ||
    state.isPageNumbersModalOpen ||
    state.isProjectSettingsModalOpen ||
    state.isCanvasTextureModalOpen ||
    state.isClipStudioImportOpen ||
    state.isResizeCanvasModalOpen ||
    state.isSettingsModalOpen ||
    state.isSearchCommandsOpen ||
    state.isAboutModalOpen ||
    state.isFontsModalOpen ||
    state.isToneModalOpen ||
    state.isTimelapseExportModalOpen ||
    state.isRecoveryModalOpen ||
    state.tonalModalState.isOpen ||
    state.filterModalState.isOpen ||
    state.adjustmentModalState.isOpen ||
    state.layerStylesModalState.isOpen ||
    state.appClosePrompt.isOpen ||
    state.appDialog.isOpen ||
    isHostModalOpen ||
    isUpdateModalOpen
  );
}
