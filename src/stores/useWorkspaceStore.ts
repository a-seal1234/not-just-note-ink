import { BrushPresetId } from '../types/editor';
import { AppearanceConfig } from '../types/appearance';
import {
  BOTTOM_DOCK_COL_ID,
  BuiltInWorkspacePresetId,
  CommandActionId,
  HeaderButtonId,
  DEFAULT_STATUS_BAR_MODULES,
  DEFAULT_WORKSPACE_LOCKS,
  DockPanelId,
  FocusHudConfig,
  FocusHudPoint,
  FocusHudWidgetId,
  LayerActionBarPosition,
  NavigatorPreviewMode,
  PersistedWorkspaceState,
  QuickAccessItem,
  QuickAccessViewMode,
  QuickBrushPanelOrientation,
  QuickBrushPanelState,
  SavedWorkspaceProfile,
  StatusBarModuleId,
  StatusBarModulesConfig,
  WORKSPACE_PRESET_LABELS,
  WorkspaceLayout,
  WorkspaceLockKey,
  WorkspaceLocks,
  WorkspacePresetId,
} from '../types/workspace';
import {
  clampNavigatorSplitRatio,
  DEFAULT_NAVIGATOR_SPLIT_RATIO,
  nextNavigatorPreviewMode,
} from '../utils/valueCheck';
import {
  DEFAULT_COMMAND_BAR_IDS,
  DEFAULT_HEADER_BUTTON_IDS,
  DEFAULT_FOCUS_QUICK_ACTION_IDS,
  DEFAULT_QUICK_ACCESS_ITEMS,
  DEFAULT_QUICK_BRUSH_IDS,
  DetachPanelOptions,
  MovePanelTarget,
  bringFloatingPanelToFrontInLayout,
  cloneLayout,
  closeFloatingPanelInLayout,
  createDefaultFocusHudConfig,
  createDefaultQuickBrushPanelState,
  createFocusHudPresetPatch,
  detachPanelToFloatingInLayout,
  dockFloatingPanelInLayout,
  findFloatingPanelLocation,
  findPanelLocation,
  getPresetDefaultToolOptionsBar,
  getPresetLayout,
  loadWorkspaceState,
  mergePanelIntoFloatingInLayout,
  mirrorWorkspaceLayout,
  moveFloatingPanelInLayout,
  movePanelInLayout,
  parseWorkspaceBundle,
  resizeBottomDockInLayout,
  resizeCellSplitInLayout,
  resizeColumnInLayout,
  resizeFloatingPanelInLayout,
  resizeGroupSplitInLayout,
  sanitizeStatusBarModules,
  sanitizeWorkspaceLocks,
  saveWorkspaceState,
  serializeWorkspaceBundle,
  setFloatingActivePanelInLayout,
  setGroupActivePanelInLayout,
  toggleBottomDockCollapsedInLayout,
  toggleColumnCollapsedInLayout,
  toggleFloatingCollapsedInLayout,
  setFloatingShowInFocusModeInLayout,
  toggleGroupCollapsedInLayout,
  togglePanelInLayout,
} from '../utils/workspacePresets';
import { migrateLegacyPresetId } from '../utils/brushPresetManager';
import {
  DockPanelSlot,
  captureDockPanelSlot,
  isDockPanelOnScreen,
  resolveDockedRestoreTarget,
} from '../utils/dockPanelToggle';
import { createStore } from './createStore';
import { t } from '../i18n';
import { uiStoreActions, useUiStore } from './useUiStore';

export interface WorkspaceStoreState {
  activePreset: WorkspacePresetId;
  activeSavedWorkspaceId: string | null;
  layout: WorkspaceLayout;
  savedCustomLayout: WorkspaceLayout | null;
  savedWorkspaces: SavedWorkspaceProfile[];
  leftHandedMode: boolean;
  palettesHidden: boolean;
  openPopover: { colId: string; panelId: DockPanelId } | null;
  quickAccessItems: QuickAccessItem[];
  quickAccessViewMode: QuickAccessViewMode;
  quickBrushPanel: QuickBrushPanelState;
  focusHud: FocusHudConfig;
  commandBarIds: CommandActionId[];
  headerButtonIds: HeaderButtonId[];
  showStatusBar: boolean;
  showDocumentTabs: boolean;
  showCommandBar: boolean;
  showToolOptionsBar: boolean;
  statusBarModules: StatusBarModulesConfig;
  workspaceLocks: WorkspaceLocks;
  navigatorPreviewMode: NavigatorPreviewMode;
  navigatorSplitRatio: number;
  layerActionBarPosition: LayerActionBarPosition;
  migratedPanels?: DockPanelId[];
  migratedQuickBrushDefaults?: boolean;
  migratedCommandBarSaveIncremental?: boolean;
  migratedCommandBarFrequentDefaults?: boolean;
}

const createInitialWorkspaceState = (): WorkspaceStoreState => {
  const loaded = loadWorkspaceState();
  return {
    activePreset: loaded.activePreset,
    activeSavedWorkspaceId: loaded.activeSavedWorkspaceId ?? null,
    layout: loaded.layout,
    savedCustomLayout: loaded.savedCustomLayout,
    savedWorkspaces: loaded.savedWorkspaces ?? [],
    leftHandedMode: Boolean(loaded.leftHandedMode),
    palettesHidden: false,
    openPopover: null,
    quickAccessItems: loaded.quickAccessItems,
    quickAccessViewMode: loaded.quickAccessViewMode,
    quickBrushPanel: loaded.quickBrushPanel ?? createDefaultQuickBrushPanelState(),
    focusHud: loaded.focusHud ?? createDefaultFocusHudConfig(),
    commandBarIds: loaded.commandBarIds,
    headerButtonIds: loaded.headerButtonIds ?? [...DEFAULT_HEADER_BUTTON_IDS],
    showStatusBar: loaded.showStatusBar,
    showDocumentTabs: loaded.showDocumentTabs,
    showCommandBar: loaded.showCommandBar,
    showToolOptionsBar: Boolean(loaded.showToolOptionsBar),
    statusBarModules: sanitizeStatusBarModules(loaded.statusBarModules),
    workspaceLocks: sanitizeWorkspaceLocks(loaded.workspaceLocks),
    navigatorPreviewMode: loaded.navigatorPreviewMode ?? 'color',
    navigatorSplitRatio: loaded.navigatorSplitRatio ?? DEFAULT_NAVIGATOR_SPLIT_RATIO,
    layerActionBarPosition: loaded.layerActionBarPosition === 'top' ? 'top' : 'bottom',
    migratedPanels: loaded.migratedPanels,
    migratedQuickBrushDefaults: loaded.migratedQuickBrushDefaults ?? true,
    migratedCommandBarSaveIncremental: loaded.migratedCommandBarSaveIncremental ?? true,
    migratedCommandBarFrequentDefaults: true,
  };
};

export const useWorkspaceStore = createStore<WorkspaceStoreState>(createInitialWorkspaceState);

function persistCurrentWorkspace(): void {
  const s = useWorkspaceStore.getState();
  const payload: PersistedWorkspaceState = {
    version: 1,
    activePreset: s.activePreset,
    activeSavedWorkspaceId: s.activeSavedWorkspaceId,
    layout: s.layout,
    savedCustomLayout: s.savedCustomLayout,
    savedWorkspaces: s.savedWorkspaces,
    leftHandedMode: s.leftHandedMode,
    quickAccessItems: s.quickAccessItems,
    quickAccessViewMode: s.quickAccessViewMode,
    quickBrushPanel: s.quickBrushPanel,
    focusHud: s.focusHud,
    commandBarIds: s.commandBarIds,
    headerButtonIds: s.headerButtonIds,
    showStatusBar: s.showStatusBar,
    showDocumentTabs: s.showDocumentTabs,
    showCommandBar: s.showCommandBar,
    showToolOptionsBar: s.showToolOptionsBar,
    statusBarModules: s.statusBarModules,
    workspaceLocks: s.workspaceLocks,
    navigatorPreviewMode: s.navigatorPreviewMode,
    navigatorSplitRatio: s.navigatorSplitRatio,
    layerActionBarPosition: s.layerActionBarPosition,
    migratedPanels: s.migratedPanels,
    migratedQuickBrushDefaults: s.migratedQuickBrushDefaults ?? true,
    migratedCommandBarSaveIncremental: s.migratedCommandBarSaveIncremental ?? true,
  };
  saveWorkspaceState(payload);
}

let savedWorkspaceSeq = 1;
function makeSavedWorkspaceId(): string {
  savedWorkspaceSeq += 1;
  return `ws-${Date.now().toString(36)}-${savedWorkspaceSeq}`;
}

/** In-memory spots of panels hidden via their Show/Hide shortcut (restored on the next press). */
const hiddenDockPanelSlots = new Map<DockPanelId, DockPanelSlot>();

export const workspaceStoreActions = {
  applyPreset(preset: WorkspacePresetId): void {
    const prev = useWorkspaceStore.getState();
    const rawLayout =
      preset === 'custom'
        ? cloneLayout(prev.savedCustomLayout ?? prev.layout)
        : getPresetLayout(preset);
    const nextLayout =
      preset !== 'custom' && prev.leftHandedMode ? mirrorWorkspaceLayout(rawLayout) : rawLayout;
    const nextShowToolOptionsBar =
      preset === 'custom' ? prev.showToolOptionsBar : getPresetDefaultToolOptionsBar(preset);

    useWorkspaceStore.setState({
      activePreset: preset,
      activeSavedWorkspaceId: null,
      layout: nextLayout,
      showToolOptionsBar: nextShowToolOptionsBar,
      openPopover: null,
      palettesHidden: false,
    });
    useUiStore.setState({ isLeftPanelHidden: false, isRightSidebarHidden: false });
    persistCurrentWorkspace();
  },

  resetWorkspace(): void {
    const prev = useWorkspaceStore.getState();
    const basePreset: BuiltInWorkspacePresetId =
      prev.activePreset === 'custom' ? 'default-illustration' : prev.activePreset;
    const nextLayout = getPresetLayout(basePreset);
    useWorkspaceStore.setState({
      activePreset: basePreset,
      activeSavedWorkspaceId: null,
      layout: nextLayout,
      leftHandedMode: false,
      openPopover: null,
      palettesHidden: false,
      showStatusBar: true,
      showDocumentTabs: true,
      showCommandBar: true,
      showToolOptionsBar: getPresetDefaultToolOptionsBar(basePreset),
      statusBarModules: { ...DEFAULT_STATUS_BAR_MODULES },
      workspaceLocks: { ...DEFAULT_WORKSPACE_LOCKS },
    });
    useUiStore.setState({ isLeftPanelHidden: false, isRightSidebarHidden: false });
    persistCurrentWorkspace();
  },

  saveAsCustomPreset(): void {
    const prev = useWorkspaceStore.getState();
    useWorkspaceStore.setState({
      activePreset: 'custom',
      savedCustomLayout: cloneLayout(prev.layout),
    });
    persistCurrentWorkspace();
  },

  setLeftHandedMode(enabled: boolean): boolean {
    const prev = useWorkspaceStore.getState();
    if (prev.leftHandedMode === enabled) return prev.leftHandedMode;
    const mirroredLayout = mirrorWorkspaceLayout(prev.layout);
    useWorkspaceStore.setState({
      leftHandedMode: enabled,
      layout: mirroredLayout,
      savedCustomLayout:
        prev.activePreset === 'custom' ? cloneLayout(mirroredLayout) : prev.savedCustomLayout,
      openPopover: null,
    });
    persistCurrentWorkspace();
    return enabled;
  },

  toggleLeftHandedMode(): boolean {
    const next = !useWorkspaceStore.getState().leftHandedMode;
    return workspaceStoreActions.setLeftHandedMode(next);
  },

  saveCustomWorkspace(
    rawName: string,
    options?: { includeAppearance?: boolean; appearance?: AppearanceConfig }
  ): SavedWorkspaceProfile {
    const prev = useWorkspaceStore.getState();
    const trimmedName = rawName.trim().slice(0, 48) || t('Workspace {n}', { n: prev.savedWorkspaces.length + 1 });
    const nowIso = new Date().toISOString();
    const bundledAppearance = options?.includeAppearance
      ? options.appearance ?? useUiStore.getState().appSettings.appearance
      : undefined;

    const existingIdx = prev.savedWorkspaces.findIndex(
      (ws) => ws.name.trim().toLowerCase() === trimmedName.toLowerCase()
    );

    const profile: SavedWorkspaceProfile = {
      id: existingIdx >= 0 ? prev.savedWorkspaces[existingIdx].id : makeSavedWorkspaceId(),
      name: trimmedName,
      createdAt: existingIdx >= 0 ? prev.savedWorkspaces[existingIdx].createdAt : nowIso,
      updatedAt: nowIso,
      layout: cloneLayout(prev.layout),
      leftHandedMode: prev.leftHandedMode,
      showToolOptionsBar: prev.showToolOptionsBar,
      showStatusBar: prev.showStatusBar,
      showDocumentTabs: prev.showDocumentTabs,
      showCommandBar: prev.showCommandBar,
      statusBarModules: { ...prev.statusBarModules },
      workspaceLocks: { ...prev.workspaceLocks },
      ...(bundledAppearance ? { appearance: { ...bundledAppearance } } : {}),
    };

    const nextList =
      existingIdx >= 0
        ? prev.savedWorkspaces.map((ws, i) => (i === existingIdx ? profile : ws))
        : [...prev.savedWorkspaces, profile];

    useWorkspaceStore.setState({
      activePreset: 'custom',
      activeSavedWorkspaceId: profile.id,
      savedCustomLayout: cloneLayout(prev.layout),
      savedWorkspaces: nextList,
    });
    persistCurrentWorkspace();
    return profile;
  },

  loadCustomWorkspace(
    id: string,
    options?: { applyAppearance?: boolean }
  ): SavedWorkspaceProfile | null {
    const prev = useWorkspaceStore.getState();
    const profile = prev.savedWorkspaces.find((ws) => ws.id === id);
    if (!profile) return null;

    const nextLayout = cloneLayout(profile.layout);
    useWorkspaceStore.setState({
      activePreset: 'custom',
      activeSavedWorkspaceId: profile.id,
      layout: nextLayout,
      savedCustomLayout: cloneLayout(nextLayout),
      leftHandedMode: profile.leftHandedMode,
      showToolOptionsBar: profile.showToolOptionsBar,
      showStatusBar: profile.showStatusBar,
      showDocumentTabs: profile.showDocumentTabs,
      showCommandBar: profile.showCommandBar,
      statusBarModules: profile.statusBarModules
        ? sanitizeStatusBarModules(profile.statusBarModules)
        : prev.statusBarModules,
      workspaceLocks: profile.workspaceLocks
        ? sanitizeWorkspaceLocks(profile.workspaceLocks)
        : { ...DEFAULT_WORKSPACE_LOCKS },
      openPopover: null,
      palettesHidden: false,
    });
    useUiStore.setState({ isLeftPanelHidden: false, isRightSidebarHidden: false });

    if (profile.appearance && options?.applyAppearance !== false) {
      uiStoreActions.replaceAppearance(profile.appearance, { persist: true });
    }

    persistCurrentWorkspace();
    return profile;
  },

  renameCustomWorkspace(id: string, nextName: string): boolean {
    const trimmed = nextName.trim().slice(0, 48);
    if (!trimmed) return false;
    const prev = useWorkspaceStore.getState();
    if (!prev.savedWorkspaces.some((ws) => ws.id === id)) return false;
    const nowIso = new Date().toISOString();
    useWorkspaceStore.setState({
      savedWorkspaces: prev.savedWorkspaces.map((ws) =>
        ws.id === id ? { ...ws, name: trimmed, updatedAt: nowIso } : ws
      ),
    });
    persistCurrentWorkspace();
    return true;
  },

  deleteCustomWorkspace(id: string): boolean {
    const prev = useWorkspaceStore.getState();
    if (!prev.savedWorkspaces.some((ws) => ws.id === id)) return false;
    useWorkspaceStore.setState({
      savedWorkspaces: prev.savedWorkspaces.filter((ws) => ws.id !== id),
      activeSavedWorkspaceId:
        prev.activeSavedWorkspaceId === id ? null : prev.activeSavedWorkspaceId,
    });
    persistCurrentWorkspace();
    return true;
  },

  exportWorkspaceBundleJson(options?: {
    profileId?: string;
    name?: string;
    includeAppearance?: boolean;
    author?: string;
  }): string {
    const s = useWorkspaceStore.getState();
    const targetProfile = options?.profileId
      ? s.savedWorkspaces.find((ws) => ws.id === options.profileId)
      : undefined;

    if (targetProfile) {
      const appearance =
        options?.includeAppearance === false
          ? undefined
          : targetProfile.appearance ??
            (options?.includeAppearance ? useUiStore.getState().appSettings.appearance : undefined);
      return serializeWorkspaceBundle({
        name: options?.name?.trim() || targetProfile.name,
        author: options?.author,
        createdAt: targetProfile.createdAt,
        layout: targetProfile.layout,
        leftHandedMode: targetProfile.leftHandedMode,
        showToolOptionsBar: targetProfile.showToolOptionsBar,
        showStatusBar: targetProfile.showStatusBar,
        showDocumentTabs: targetProfile.showDocumentTabs,
        showCommandBar: targetProfile.showCommandBar,
        statusBarModules: targetProfile.statusBarModules,
        workspaceLocks: targetProfile.workspaceLocks,
        appearance,
      });
    }

    const activeSaved = s.activeSavedWorkspaceId
      ? s.savedWorkspaces.find((ws) => ws.id === s.activeSavedWorkspaceId)
      : undefined;
    const defaultName =
      options?.name?.trim() ||
      activeSaved?.name ||
      WORKSPACE_PRESET_LABELS[s.activePreset] ||
      'Custom Workspace';

    return serializeWorkspaceBundle({
      name: defaultName,
      author: options?.author,
      layout: s.layout,
      leftHandedMode: s.leftHandedMode,
      showToolOptionsBar: s.showToolOptionsBar,
      showStatusBar: s.showStatusBar,
      showDocumentTabs: s.showDocumentTabs,
      showCommandBar: s.showCommandBar,
      statusBarModules: s.statusBarModules,
      workspaceLocks: s.workspaceLocks,
      appearance: options?.includeAppearance
        ? useUiStore.getState().appSettings.appearance
        : undefined,
    });
  },

  importWorkspaceBundleJson(
    rawJson: string,
    options?: { applyNow?: boolean; applyAppearance?: boolean }
  ):
    | { ok: true; profile: SavedWorkspaceProfile; warnings: string[] }
    | { ok: false; error: string } {
    const parsed = parseWorkspaceBundle(rawJson);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const { bundle, warnings } = parsed;
    const prev = useWorkspaceStore.getState();
    const nowIso = new Date().toISOString();

    // Ensure unique friendly name if a saved profile with the same name already exists
    let uniqueName = bundle.name.slice(0, 48);
    const existingNames = new Set(prev.savedWorkspaces.map((ws) => ws.name.trim().toLowerCase()));
    if (existingNames.has(uniqueName.toLowerCase())) {
      let suffix = 2;
      while (existingNames.has(`${uniqueName} (${suffix})`.toLowerCase()) && suffix < 100) {
        suffix += 1;
      }
      uniqueName = `${uniqueName.slice(0, 42)} (${suffix})`;
    }

    const profile: SavedWorkspaceProfile = {
      id: makeSavedWorkspaceId(),
      name: uniqueName,
      createdAt: bundle.createdAt ?? nowIso,
      updatedAt: nowIso,
      layout: cloneLayout(bundle.layout),
      leftHandedMode: bundle.leftHandedMode,
      showToolOptionsBar: bundle.showToolOptionsBar,
      showStatusBar: bundle.showStatusBar,
      showDocumentTabs: bundle.showDocumentTabs,
      showCommandBar: bundle.showCommandBar,
      ...(bundle.statusBarModules
        ? { statusBarModules: sanitizeStatusBarModules(bundle.statusBarModules) }
        : {}),
      ...(bundle.workspaceLocks
        ? { workspaceLocks: sanitizeWorkspaceLocks(bundle.workspaceLocks) }
        : {}),
      ...(bundle.appearance ? { appearance: { ...bundle.appearance } } : {}),
    };

    useWorkspaceStore.setState({
      savedWorkspaces: [...prev.savedWorkspaces, profile],
    });

    if (options?.applyNow !== false) {
      workspaceStoreActions.loadCustomWorkspace(profile.id, {
        applyAppearance: options?.applyAppearance,
      });
    } else {
      persistCurrentWorkspace();
    }

    return { ok: true, profile, warnings };
  },

  movePanel(panelId: DockPanelId, target: MovePanelTarget): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = movePanelInLayout(prev.layout, panelId, target);
      return {
        layout: nextLayout,
        activePreset: 'custom',
        savedCustomLayout: cloneLayout(nextLayout),
        openPopover: null,
      };
    });
    persistCurrentWorkspace();
  },

  setGroupActivePanel(
    colId: string,
    groupId: string,
    panelId: DockPanelId,
    cellId?: string
  ): void {
    useWorkspaceStore.setState((prev) => ({
      layout: setGroupActivePanelInLayout(prev.layout, colId, groupId, panelId, cellId),
    }));
    persistCurrentWorkspace();
  },

  toggleGroupCollapsed(colId: string, groupId: string, forceValue?: boolean): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = toggleGroupCollapsedInLayout(prev.layout, colId, groupId, forceValue);
      return {
        layout: nextLayout,
        activePreset: 'custom',
        savedCustomLayout: cloneLayout(nextLayout),
      };
    });
    persistCurrentWorkspace();
  },

  detachPanel(panelId: DockPanelId, options?: DetachPanelOptions): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = detachPanelToFloatingInLayout(prev.layout, panelId, options);
      return {
        layout: nextLayout,
        activePreset: 'custom',
        savedCustomLayout: cloneLayout(nextLayout),
        openPopover: prev.openPopover?.panelId === panelId ? null : prev.openPopover,
      };
    });
    persistCurrentWorkspace();
  },

  dockFloatingPanel(floatingId: string, target?: MovePanelTarget): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = dockFloatingPanelInLayout(prev.layout, floatingId, target);
      if (nextLayout === prev.layout) return prev;
      return {
        layout: nextLayout,
        activePreset: 'custom',
        savedCustomLayout: cloneLayout(nextLayout),
        openPopover: null,
      };
    });
    persistCurrentWorkspace();
  },

  mergePanelIntoFloating(panelId: DockPanelId, targetFloatingId: string): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = mergePanelIntoFloatingInLayout(prev.layout, panelId, targetFloatingId);
      if (nextLayout === prev.layout) return prev;
      return {
        layout: nextLayout,
        activePreset: 'custom',
        savedCustomLayout: cloneLayout(nextLayout),
        openPopover: prev.openPopover?.panelId === panelId ? null : prev.openPopover,
      };
    });
    persistCurrentWorkspace();
  },

  moveFloatingPanel(floatingId: string, x: number, y: number, persist = true): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = moveFloatingPanelInLayout(prev.layout, floatingId, x, y);
      if (nextLayout === prev.layout) return prev;
      return {
        layout: nextLayout,
        savedCustomLayout:
          prev.activePreset === 'custom' ? cloneLayout(nextLayout) : prev.savedCustomLayout,
      };
    });
    if (persist) persistCurrentWorkspace();
  },

  resizeFloatingPanel(
    floatingId: string,
    rect: { x?: number; y?: number; width: number; height: number },
    persist = true
  ): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = resizeFloatingPanelInLayout(prev.layout, floatingId, rect);
      if (nextLayout === prev.layout) return prev;
      return {
        layout: nextLayout,
        savedCustomLayout:
          prev.activePreset === 'custom' ? cloneLayout(nextLayout) : prev.savedCustomLayout,
      };
    });
    if (persist) persistCurrentWorkspace();
  },

  toggleFloatingCollapsed(floatingId: string, forceValue?: boolean): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = toggleFloatingCollapsedInLayout(prev.layout, floatingId, forceValue);
      if (nextLayout === prev.layout) return prev;
      return {
        layout: nextLayout,
        savedCustomLayout:
          prev.activePreset === 'custom' ? cloneLayout(nextLayout) : prev.savedCustomLayout,
      };
    });
    persistCurrentWorkspace();
  },

  /** Keeps a floating window visible (or not) while Focus Mode hides the palettes. */
  setFloatingShowInFocusMode(floatingId: string, forceValue?: boolean): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = setFloatingShowInFocusModeInLayout(prev.layout, floatingId, forceValue);
      if (nextLayout === prev.layout) return prev;
      return {
        layout: nextLayout,
        savedCustomLayout:
          prev.activePreset === 'custom' ? cloneLayout(nextLayout) : prev.savedCustomLayout,
      };
    });
    persistCurrentWorkspace();
  },

  setFloatingActivePanel(floatingId: string, panelId: DockPanelId): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = setFloatingActivePanelInLayout(prev.layout, floatingId, panelId);
      if (nextLayout === prev.layout) return prev;
      return {
        layout: nextLayout,
        savedCustomLayout:
          prev.activePreset === 'custom' ? cloneLayout(nextLayout) : prev.savedCustomLayout,
      };
    });
    persistCurrentWorkspace();
  },

  bringFloatingPanelToFront(floatingId: string): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = bringFloatingPanelToFrontInLayout(prev.layout, floatingId);
      if (nextLayout === prev.layout) return prev;
      return { layout: nextLayout };
    });
  },

  closeFloatingPanel(floatingId: string): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = closeFloatingPanelInLayout(prev.layout, floatingId);
      if (nextLayout === prev.layout) return prev;
      return {
        layout: nextLayout,
        activePreset: 'custom',
        savedCustomLayout: cloneLayout(nextLayout),
      };
    });
    persistCurrentWorkspace();
  },

  toggleColumnCollapsed(colId: string, forceValue?: boolean): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = toggleColumnCollapsedInLayout(prev.layout, colId, forceValue);
      return {
        layout: nextLayout,
        activePreset: 'custom',
        savedCustomLayout: cloneLayout(nextLayout),
        openPopover: prev.openPopover?.colId === colId ? null : prev.openPopover,
      };
    });
    persistCurrentWorkspace();
  },

  resizeColumn(colId: string, width: number): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = resizeColumnInLayout(prev.layout, colId, width);
      if (nextLayout === prev.layout) return prev;
      return {
        layout: nextLayout,
        savedCustomLayout:
          prev.activePreset === 'custom' ? cloneLayout(nextLayout) : prev.savedCustomLayout,
      };
    });
    persistCurrentWorkspace();
  },

  resizeGroupSplit(
    colId: string,
    topGroupId: string,
    bottomGroupId: string,
    topRatio: number,
    bottomRatio: number
  ): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = resizeGroupSplitInLayout(
        prev.layout,
        colId,
        topGroupId,
        bottomGroupId,
        topRatio,
        bottomRatio
      );
      return {
        layout: nextLayout,
        savedCustomLayout:
          prev.activePreset === 'custom' ? cloneLayout(nextLayout) : prev.savedCustomLayout,
      };
    });
    persistCurrentWorkspace();
  },

  resizeCellSplit(
    colId: string,
    rowId: string,
    leftCellId: string,
    rightCellId: string,
    leftRatio: number,
    rightRatio: number,
    persist = true
  ): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = resizeCellSplitInLayout(
        prev.layout,
        colId,
        rowId,
        leftCellId,
        rightCellId,
        leftRatio,
        rightRatio
      );
      return {
        layout: nextLayout,
        savedCustomLayout:
          prev.activePreset === 'custom' ? cloneLayout(nextLayout) : prev.savedCustomLayout,
      };
    });
    if (persist) persistCurrentWorkspace();
  },

  resizeBottomDock(height: number, persist = true): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = resizeBottomDockInLayout(prev.layout, height);
      if (nextLayout === prev.layout) return prev;
      return {
        layout: nextLayout,
        savedCustomLayout:
          prev.activePreset === 'custom' ? cloneLayout(nextLayout) : prev.savedCustomLayout,
      };
    });
    if (persist) persistCurrentWorkspace();
  },

  toggleBottomDockCollapsed(forceValue?: boolean): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = toggleBottomDockCollapsedInLayout(prev.layout, forceValue);
      if (nextLayout === prev.layout) return prev;
      return {
        layout: nextLayout,
        savedCustomLayout:
          prev.activePreset === 'custom' ? cloneLayout(nextLayout) : prev.savedCustomLayout,
      };
    });
    persistCurrentWorkspace();
  },

  // Granular Workspace Locks (Width / Height / Move)
  setWorkspaceLock(key: WorkspaceLockKey, locked: boolean): void {
    useWorkspaceStore.setState((prev) => {
      if (prev.workspaceLocks[key] === locked) return prev;
      return {
        workspaceLocks: {
          ...prev.workspaceLocks,
          [key]: locked,
        },
      };
    });
    persistCurrentWorkspace();
  },

  setWorkspaceLocks(patch: Partial<WorkspaceLocks>): void {
    useWorkspaceStore.setState((prev) => ({
      workspaceLocks: {
        ...prev.workspaceLocks,
        ...patch,
      },
    }));
    persistCurrentWorkspace();
  },

  toggleWorkspaceLock(key: WorkspaceLockKey): boolean {
    const next = !useWorkspaceStore.getState().workspaceLocks[key];
    workspaceStoreActions.setWorkspaceLock(key, next);
    return next;
  },

  toggleLockAllWorkspace(): boolean {
    const cur = useWorkspaceStore.getState().workspaceLocks;
    const allLocked = cur.lockWidth && cur.lockHeight && cur.lockMove;
    const next = !allLocked;
    workspaceStoreActions.setWorkspaceLocks({
      lockWidth: next,
      lockHeight: next,
      lockMove: next,
    });
    return next;
  },

  togglePanelVisibility(panelId: DockPanelId): void {
    useWorkspaceStore.setState((prev) => {
      const nextLayout = togglePanelInLayout(prev.layout, panelId, prev.leftHandedMode);
      return {
        layout: nextLayout,
        activePreset: 'custom',
        savedCustomLayout: cloneLayout(nextLayout),
        openPopover: prev.openPopover?.panelId === panelId ? null : prev.openPopover,
      };
    });
    persistCurrentWorkspace();
  },

  /**
   * Opens a panel if hidden, reveals palettes if Focus Mode is active, uncollapses
   * its dock/group/floating container if collapsed, activates its tab, and brings
   * floating windows to the front — matching Photoshop's Search Commands panel navigation.
   */
  focusOrOpenPanel(panelId: DockPanelId): void {
    const state = useWorkspaceStore.getState();
    if (state.palettesHidden) {
      workspaceStoreActions.setPalettesHidden(false);
    }

    const latest = useWorkspaceStore.getState();
    const floatingLoc = findFloatingPanelLocation(latest.layout, panelId);
    if (floatingLoc) {
      const fp = latest.layout.floatingPanels?.find((f) => f.id === floatingLoc.floatingId);
      if (fp?.collapsed) {
        workspaceStoreActions.toggleFloatingCollapsed(floatingLoc.floatingId, false);
      }
      if (fp?.activePanelId !== panelId) {
        workspaceStoreActions.setFloatingActivePanel(floatingLoc.floatingId, panelId);
      }
      workspaceStoreActions.bringFloatingPanelToFront(floatingLoc.floatingId);
      return;
    }

    const dockedLoc = findPanelLocation(latest.layout, panelId);
    if (dockedLoc) {
      if (dockedLoc.side === 'bottom') {
        if (latest.layout.bottomDock?.collapsed) {
          workspaceStoreActions.toggleBottomDockCollapsed(false);
        }
        workspaceStoreActions.setGroupActivePanel(
          BOTTOM_DOCK_COL_ID,
          dockedLoc.groupId,
          panelId,
          dockedLoc.cellId
        );
      } else {
        const cols = dockedLoc.side === 'left' ? latest.layout.leftDocks : latest.layout.rightDocks;
        const col = cols.find((c) => c.id === dockedLoc.colId);
        const grp = col?.groups.find((g) => g.id === dockedLoc.groupId);
        if (col?.collapsed) {
          workspaceStoreActions.toggleColumnCollapsed(dockedLoc.colId, false);
        }
        if (grp?.collapsed) {
          workspaceStoreActions.toggleGroupCollapsed(dockedLoc.colId, dockedLoc.groupId, false);
        }
        workspaceStoreActions.setGroupActivePanel(
          dockedLoc.colId,
          dockedLoc.groupId,
          panelId,
          dockedLoc.cellId
        );
      }
      return;
    }

    // Panel is currently absent from layout -> add/dock it in its default slot
    workspaceStoreActions.togglePanelVisibility(panelId);
  },

  /**
   * Show/Hide shortcut for one dock panel. Hides the panel when it is on screen (remembering
   * where it was); otherwise brings it back to that same spot (floating window, dock group or
   * default slot) and makes it the active, expanded tab.
   */
  toggleDockPanelFromShortcut(panelId: DockPanelId): 'hidden' | 'shown' {
    const state = useWorkspaceStore.getState();
    if (isDockPanelOnScreen(state.layout, panelId, state.palettesHidden)) {
      const slot = captureDockPanelSlot(state.layout, panelId);
      if (slot) hiddenDockPanelSlots.set(panelId, slot);
      workspaceStoreActions.togglePanelVisibility(panelId);
      return 'hidden';
    }

    const floatingLoc = findFloatingPanelLocation(state.layout, panelId);
    if (floatingLoc) {
      const fp = state.layout.floatingPanels?.find((f) => f.id === floatingLoc.floatingId);
      // Preserve Focus Mode when revealing a collapsed or inactive tab inside a Focus-Mode floating window
      if (state.palettesHidden && fp?.showInFocusMode) {
        if (fp.collapsed) {
          workspaceStoreActions.toggleFloatingCollapsed(floatingLoc.floatingId, false);
        }
        if (fp.activePanelId !== panelId) {
          workspaceStoreActions.setFloatingActivePanel(floatingLoc.floatingId, panelId);
        }
        workspaceStoreActions.bringFloatingPanelToFront(floatingLoc.floatingId);
        return 'shown';
      }
      workspaceStoreActions.focusOrOpenPanel(panelId);
      return 'shown';
    }

    const dockedLoc = findPanelLocation(state.layout, panelId);
    if (dockedLoc) {
      workspaceStoreActions.focusOrOpenPanel(panelId);
      return 'shown';
    }

    const slot = hiddenDockPanelSlots.get(panelId);
    hiddenDockPanelSlots.delete(panelId);
    if (slot?.kind === 'floating') {
      const floatingStillThere = (state.layout.floatingPanels ?? []).some(
        (fp) => fp.id === slot.floatingId
      );
      if (floatingStillThere) {
        workspaceStoreActions.mergePanelIntoFloating(panelId, slot.floatingId);
      } else {
        workspaceStoreActions.detachPanel(panelId, {
          x: slot.x,
          y: slot.y,
          width: slot.width,
          height: slot.height,
        });
        const loc = findFloatingPanelLocation(useWorkspaceStore.getState().layout, panelId);
        if (loc && slot.showInFocusMode) {
          workspaceStoreActions.setFloatingShowInFocusMode(loc.floatingId, true);
        }
      }
      const latest = useWorkspaceStore.getState();
      const loc = findFloatingPanelLocation(latest.layout, panelId);
      const fp = loc ? latest.layout.floatingPanels?.find((f) => f.id === loc.floatingId) : null;
      if (latest.palettesHidden && fp && !fp.showInFocusMode) {
        workspaceStoreActions.setPalettesHidden(false);
      }
      if (loc) workspaceStoreActions.bringFloatingPanelToFront(loc.floatingId);
      return 'shown';
    }

    const target = slot?.kind === 'docked' ? resolveDockedRestoreTarget(state.layout, slot) : null;
    if (target) {
      workspaceStoreActions.movePanel(panelId, target);
    }
    // Reveals palettes, expands containers and activates the tab (or adds it to its default slot).
    workspaceStoreActions.focusOrOpenPanel(panelId);
    return 'shown';
  },

  setPalettesHidden(hidden: boolean): void {
    useWorkspaceStore.setState({ palettesHidden: hidden, openPopover: null });
    useUiStore.setState({ isLeftPanelHidden: hidden, isRightSidebarHidden: hidden });
  },

  togglePalettesHidden(): boolean {
    const next = !useWorkspaceStore.getState().palettesHidden;
    workspaceStoreActions.setPalettesHidden(next);
    return next;
  },

  togglePopover(colId: string, panelId: DockPanelId): void {
    useWorkspaceStore.setState((prev) => {
      if (prev.openPopover && prev.openPopover.colId === colId && prev.openPopover.panelId === panelId) {
        return { openPopover: null };
      }
      return { openPopover: { colId, panelId } };
    });
  },

  closePopover(): void {
    if (useWorkspaceStore.getState().openPopover !== null) {
      useWorkspaceStore.setState({ openPopover: null });
    }
  },

  // Quick Access customization
  addQuickAccessItem(item: QuickAccessItem): void {
    useWorkspaceStore.setState((prev) => ({
      quickAccessItems: [...prev.quickAccessItems, item],
    }));
    persistCurrentWorkspace();
  },

  removeQuickAccessItem(id: string): void {
    useWorkspaceStore.setState((prev) => ({
      quickAccessItems: prev.quickAccessItems.filter((item) => item.id !== id),
    }));
    persistCurrentWorkspace();
  },

  moveQuickAccessItem(id: string, direction: -1 | 1): void {
    useWorkspaceStore.setState((prev) => {
      const idx = prev.quickAccessItems.findIndex((item) => item.id === id);
      const nextIdx = idx + direction;
      if (idx < 0 || nextIdx < 0 || nextIdx >= prev.quickAccessItems.length) return prev;
      const copy = [...prev.quickAccessItems];
      const [moved] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, moved);
      return { quickAccessItems: copy };
    });
    persistCurrentWorkspace();
  },

  setQuickAccessViewMode(mode: QuickAccessViewMode): void {
    useWorkspaceStore.setState({ quickAccessViewMode: mode });
    persistCurrentWorkspace();
  },

  resetQuickAccessItems(): void {
    useWorkspaceStore.setState({
      quickAccessItems: DEFAULT_QUICK_ACCESS_ITEMS.map((x) => ({ ...x })),
    });
    persistCurrentWorkspace();
  },

  setLayerActionBarPosition(position: LayerActionBarPosition): void {
    const next: LayerActionBarPosition = position === 'top' ? 'top' : 'bottom';
    useWorkspaceStore.setState({ layerActionBarPosition: next });
    persistCurrentWorkspace();
  },

  toggleLayerActionBarPosition(): LayerActionBarPosition {
    const current = useWorkspaceStore.getState().layerActionBarPosition;
    const next: LayerActionBarPosition = current === 'top' ? 'bottom' : 'top';
    useWorkspaceStore.setState({ layerActionBarPosition: next });
    persistCurrentWorkspace();
    return next;
  },

  // Command Bar customization
  toggleCommandBarItem(commandId: CommandActionId): void {
    useWorkspaceStore.setState((prev) => {
      const exists = prev.commandBarIds.includes(commandId);
      const next = exists
        ? prev.commandBarIds.filter((id) => id !== commandId)
        : [...prev.commandBarIds, commandId];
      return { commandBarIds: next };
    });
    persistCurrentWorkspace();
  },

  moveCommandBarItem(commandId: CommandActionId, direction: -1 | 1): void {
    useWorkspaceStore.setState((prev) => {
      const idx = prev.commandBarIds.indexOf(commandId);
      const nextIdx = idx + direction;
      if (idx < 0 || nextIdx < 0 || nextIdx >= prev.commandBarIds.length) return prev;
      const copy = [...prev.commandBarIds];
      const [moved] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, moved);
      return { commandBarIds: copy };
    });
    persistCurrentWorkspace();
  },

  resetCommandBar(): void {
    useWorkspaceStore.setState({
      commandBarIds: [...DEFAULT_COMMAND_BAR_IDS],
      headerButtonIds: [...DEFAULT_HEADER_BUTTON_IDS],
    });
    persistCurrentWorkspace();
  },

  toggleHeaderButton(buttonId: HeaderButtonId): void {
    useWorkspaceStore.setState((prev) => ({
      headerButtonIds: prev.headerButtonIds.includes(buttonId)
        ? prev.headerButtonIds.filter((id) => id !== buttonId)
        : [...prev.headerButtonIds, buttonId],
    }));
    persistCurrentWorkspace();
  },

  setShowStatusBar(show: boolean): void {
    useWorkspaceStore.setState({ showStatusBar: show });
    persistCurrentWorkspace();
  },

  setShowDocumentTabs(show: boolean): void {
    useWorkspaceStore.setState({ showDocumentTabs: show });
    persistCurrentWorkspace();
  },

  setShowCommandBar(show: boolean): void {
    useWorkspaceStore.setState({ showCommandBar: show });
    persistCurrentWorkspace();
  },

  setShowToolOptionsBar(show: boolean): void {
    useWorkspaceStore.setState({ showToolOptionsBar: show });
    persistCurrentWorkspace();
  },

  toggleToolOptionsBar(): boolean {
    const next = !useWorkspaceStore.getState().showToolOptionsBar;
    workspaceStoreActions.setShowToolOptionsBar(next);
    return next;
  },

  setStatusBarModule(moduleId: StatusBarModuleId, visible: boolean): void {
    useWorkspaceStore.setState((prev) => ({
      statusBarModules: {
        ...prev.statusBarModules,
        [moduleId]: visible,
      },
    }));
    // Keep legacy AppSettings flags in sync for cursorCoords & pressureMeter
    if (moduleId === 'cursorCoords' || moduleId === 'pressureMeter') {
      const appSettings = useUiStore.getState().appSettings;
      const legacyKey =
        moduleId === 'cursorCoords' ? 'showCursorCoordinates' : 'showPressureInStatusBar';
      if (appSettings[legacyKey] !== visible) {
        uiStoreActions.updateAppSettings({
          ...appSettings,
          [legacyKey]: visible,
        });
      }
    }
    persistCurrentWorkspace();
  },

  toggleStatusBarModule(moduleId: StatusBarModuleId): boolean {
    const next = !useWorkspaceStore.getState().statusBarModules[moduleId];
    workspaceStoreActions.setStatusBarModule(moduleId, next);
    return next;
  },

  resetStatusBarModules(): void {
    useWorkspaceStore.setState({
      statusBarModules: { ...DEFAULT_STATUS_BAR_MODULES },
    });
    const appSettings = useUiStore.getState().appSettings;
    if (!appSettings.showCursorCoordinates || !appSettings.showPressureInStatusBar) {
      uiStoreActions.updateAppSettings({
        ...appSettings,
        showCursorCoordinates: true,
        showPressureInStatusBar: true,
      });
    }
    persistCurrentWorkspace();
  },

  setNavigatorPreviewMode(mode: NavigatorPreviewMode): void {
    useWorkspaceStore.setState({ navigatorPreviewMode: mode });
    persistCurrentWorkspace();
  },

  cycleNavigatorPreviewMode(): NavigatorPreviewMode {
    const next = nextNavigatorPreviewMode(useWorkspaceStore.getState().navigatorPreviewMode);
    useWorkspaceStore.setState({ navigatorPreviewMode: next });
    persistCurrentWorkspace();
    return next;
  },

  setNavigatorSplitRatio(ratio: number, persist = true): void {
    const clamped = clampNavigatorSplitRatio(ratio);
    useWorkspaceStore.setState({ navigatorSplitRatio: clamped });
    if (persist) persistCurrentWorkspace();
  },

  // Quick-Access Brush Panel customization & persistence
  setQuickBrushPanelVisible(visible: boolean): void {
    useWorkspaceStore.setState((prev) => ({
      quickBrushPanel: { ...prev.quickBrushPanel, visible },
    }));
    persistCurrentWorkspace();
  },

  toggleQuickBrushPanelVisible(): boolean {
    const next = !useWorkspaceStore.getState().quickBrushPanel.visible;
    workspaceStoreActions.setQuickBrushPanelVisible(next);
    return next;
  },

  updateQuickBrushPanelSettings(
    patch: Partial<Omit<QuickBrushPanelState, 'brushIds'>>
  ): void {
    useWorkspaceStore.setState((prev) => {
      const merged: QuickBrushPanelState = {
        ...prev.quickBrushPanel,
        ...patch,
      };
      if (patch.opacity !== undefined) {
        merged.opacity = Math.max(0.4, Math.min(1, Math.round(patch.opacity * 100) / 100));
      }
      if (patch.title !== undefined) {
        merged.title = patch.title.slice(0, 28);
      }
      // Keep focusHud.keepQuickBrushPanel synchronized cleanly
      const nextFocusHud =
        patch.keepVisibleWhenPalettesHidden !== undefined &&
        prev.focusHud.keepQuickBrushPanel !== patch.keepVisibleWhenPalettesHidden
          ? {
              ...prev.focusHud,
              preset: 'custom' as const,
              keepQuickBrushPanel: patch.keepVisibleWhenPalettesHidden,
            }
          : prev.focusHud;
      return { quickBrushPanel: merged, focusHud: nextFocusHud };
    });
    persistCurrentWorkspace();
  },

  setQuickBrushPanelPosition(
    position: { x: number; y: number } | null,
    persist = true
  ): void {
    useWorkspaceStore.setState((prev) => ({
      quickBrushPanel: {
        ...prev.quickBrushPanel,
        position: position ? { x: Math.round(position.x), y: Math.round(position.y) } : null,
      },
    }));
    if (persist) persistCurrentWorkspace();
  },

  toggleQuickBrushPanelLocked(): boolean {
    const next = !useWorkspaceStore.getState().quickBrushPanel.locked;
    workspaceStoreActions.updateQuickBrushPanelSettings({ locked: next });
    return next;
  },

  toggleQuickBrushPanelOrientation(): QuickBrushPanelOrientation {
    const current = useWorkspaceStore.getState().quickBrushPanel.orientation;
    const next: QuickBrushPanelOrientation = current === 'vertical' ? 'horizontal' : 'vertical';
    workspaceStoreActions.updateQuickBrushPanelSettings({ orientation: next });
    return next;
  },

  addQuickBrush(presetId: BrushPresetId): boolean {
    const resolved = migrateLegacyPresetId(presetId);
    if (!resolved) return false;
    const existing = useWorkspaceStore.getState().quickBrushPanel.brushIds;
    if (existing.includes(resolved)) return false;
    useWorkspaceStore.setState((prev) => ({
      quickBrushPanel: {
        ...prev.quickBrushPanel,
        brushIds: [...prev.quickBrushPanel.brushIds, resolved],
      },
    }));
    persistCurrentWorkspace();
    return true;
  },

  removeQuickBrush(presetId: BrushPresetId): void {
    const resolved = migrateLegacyPresetId(presetId);
    useWorkspaceStore.setState((prev) => ({
      quickBrushPanel: {
        ...prev.quickBrushPanel,
        brushIds: prev.quickBrushPanel.brushIds.filter(
          (id) => id !== presetId && id !== resolved
        ),
      },
    }));
    persistCurrentWorkspace();
  },

  toggleQuickBrush(presetId: BrushPresetId): boolean {
    const resolved = migrateLegacyPresetId(presetId);
    const existing = useWorkspaceStore.getState().quickBrushPanel.brushIds;
    if (existing.includes(resolved) || existing.includes(presetId)) {
      workspaceStoreActions.removeQuickBrush(resolved);
      return false;
    }
    workspaceStoreActions.addQuickBrush(resolved);
    return true;
  },

  moveQuickBrush(presetId: BrushPresetId, direction: -1 | 1): void {
    const resolved = migrateLegacyPresetId(presetId);
    useWorkspaceStore.setState((prev) => {
      const list = prev.quickBrushPanel.brushIds;
      const idx = list.indexOf(resolved);
      const nextIdx = idx + direction;
      if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return prev;
      const copy = [...list];
      const [moved] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, moved);
      return {
        quickBrushPanel: { ...prev.quickBrushPanel, brushIds: copy },
      };
    });
    persistCurrentWorkspace();
  },

  reorderQuickBrush(draggedId: BrushPresetId, targetId: BrushPresetId): void {
    const fromId = migrateLegacyPresetId(draggedId);
    const toId = migrateLegacyPresetId(targetId);
    if (!fromId || !toId || fromId === toId) return;
    useWorkspaceStore.setState((prev) => {
      const list = prev.quickBrushPanel.brushIds;
      const fromIdx = list.indexOf(fromId);
      const toIdx = list.indexOf(toId);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const copy = [...list];
      const [moved] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, moved);
      return {
        quickBrushPanel: { ...prev.quickBrushPanel, brushIds: copy },
      };
    });
    persistCurrentWorkspace();
  },

  clearQuickBrushes(): void {
    useWorkspaceStore.setState((prev) => ({
      quickBrushPanel: { ...prev.quickBrushPanel, brushIds: [] },
    }));
    persistCurrentWorkspace();
  },

  resetQuickBrushPanelItems(): void {
    useWorkspaceStore.setState((prev) => ({
      quickBrushPanel: {
        ...prev.quickBrushPanel,
        brushIds: [...DEFAULT_QUICK_BRUSH_IDS],
      },
    }));
    persistCurrentWorkspace();
  },

  resetQuickBrushPanel(): void {
    const defaults = createDefaultQuickBrushPanelState();
    useWorkspaceStore.setState((prev) => ({
      quickBrushPanel: defaults,
      focusHud: {
        ...prev.focusHud,
        keepQuickBrushPanel: defaults.keepVisibleWhenPalettesHidden,
      },
    }));
    persistCurrentWorkspace();
  },

  // Focus Mode & Floating Micro-HUD customization
  applyFocusHudPreset(preset: 'atelier-hud' | 'pure-canvas'): void {
    const patch = createFocusHudPresetPatch(preset);
    useWorkspaceStore.setState((prev) => ({
      focusHud: {
        ...prev.focusHud,
        ...patch,
      },
      quickBrushPanel: {
        ...prev.quickBrushPanel,
        keepVisibleWhenPalettesHidden: patch.keepQuickBrushPanel,
      },
    }));
    persistCurrentWorkspace();
  },

  updateFocusHud(
    patch: Partial<Omit<FocusHudConfig, 'hudPositions' | 'quickActionIds'>>
  ): void {
    useWorkspaceStore.setState((prev) => {
      const affectsPresetWidgets =
        patch.showToolRail !== undefined ||
        patch.showBrushSlidersHud !== undefined ||
        patch.showQuickActionDock !== undefined ||
        patch.showFloatingColorWheel !== undefined ||
        patch.keepQuickBrushPanel !== undefined ||
        patch.hideHeaderInFocus !== undefined;
      const nextPreset =
        patch.preset !== undefined
          ? patch.preset
          : affectsPresetWidgets
            ? ('custom' as const)
            : prev.focusHud.preset;
      const nextFocusHud: FocusHudConfig = {
        ...prev.focusHud,
        ...patch,
        preset: nextPreset,
      };
      const nextQuickBrushPanel =
        patch.keepQuickBrushPanel !== undefined &&
        prev.quickBrushPanel.keepVisibleWhenPalettesHidden !== patch.keepQuickBrushPanel
          ? {
              ...prev.quickBrushPanel,
              keepVisibleWhenPalettesHidden: patch.keepQuickBrushPanel,
            }
          : prev.quickBrushPanel;
      return {
        focusHud: nextFocusHud,
        quickBrushPanel: nextQuickBrushPanel,
      };
    });
    persistCurrentWorkspace();
  },

  setFocusHudPosition(
    widgetId: FocusHudWidgetId,
    position: FocusHudPoint | null,
    persist = true
  ): void {
    useWorkspaceStore.setState((prev) => {
      const nextPositions = { ...prev.focusHud.hudPositions };
      if (position) {
        nextPositions[widgetId] = { x: Math.round(position.x), y: Math.round(position.y) };
      } else {
        delete nextPositions[widgetId];
      }
      return {
        focusHud: {
          ...prev.focusHud,
          hudPositions: nextPositions,
        },
      };
    });
    if (persist) persistCurrentWorkspace();
  },

  resetFocusHudPositions(): void {
    useWorkspaceStore.setState((prev) => ({
      focusHud: {
        ...prev.focusHud,
        hudPositions: {},
      },
    }));
    persistCurrentWorkspace();
  },

  toggleFocusQuickAction(commandId: CommandActionId): void {
    useWorkspaceStore.setState((prev) => {
      const list = prev.focusHud.quickActionIds;
      const exists = list.includes(commandId);
      const next = exists ? list.filter((id) => id !== commandId) : [...list, commandId];
      return {
        focusHud: {
          ...prev.focusHud,
          quickActionIds: next,
        },
      };
    });
    persistCurrentWorkspace();
  },

  moveFocusQuickAction(commandId: CommandActionId, direction: -1 | 1): void {
    useWorkspaceStore.setState((prev) => {
      const list = prev.focusHud.quickActionIds;
      const idx = list.indexOf(commandId);
      const nextIdx = idx + direction;
      if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return prev;
      const copy = [...list];
      const [moved] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, moved);
      return {
        focusHud: {
          ...prev.focusHud,
          quickActionIds: copy,
        },
      };
    });
    persistCurrentWorkspace();
  },

  resetFocusQuickActions(): void {
    useWorkspaceStore.setState((prev) => ({
      focusHud: {
        ...prev.focusHud,
        quickActionIds: [...DEFAULT_FOCUS_QUICK_ACTION_IDS],
      },
    }));
    persistCurrentWorkspace();
  },

  resetFocusHud(): void {
    const defaults = createDefaultFocusHudConfig();
    useWorkspaceStore.setState((prev) => ({
      focusHud: defaults,
      quickBrushPanel: {
        ...prev.quickBrushPanel,
        keepVisibleWhenPalettesHidden: defaults.keepQuickBrushPanel,
      },
    }));
    persistCurrentWorkspace();
  },
};
