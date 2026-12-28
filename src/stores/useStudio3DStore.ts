import { createStore } from './createStore';
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from '../utils/safeStorage';
import {
  BUILTIN_STUDIO_3D_MODELS,
  BuiltinStudio3DModelId,
  clampFinite,
  cloneLightingState,
  cloneSceneItem,
  createDefaultCamera,
  createDefaultLighting,
  createDefaultMaterial,
  createDefaultSceneItem,
  createDefaultTransform,
  createNewStudio3DLight,
  getBuiltinStudio3DModel,
  parseStudio3DSceneBundle,
  sanitizeCameraState,
  sanitizeLightingState,
  sanitizeMaterialState,
  sanitizeSceneItem,
  serializeStudio3DSceneBundle,
  STUDIO_3D_CAMERA_PRESETS,
  STUDIO_3D_LIGHTING_PRESETS,
  STUDIO_3D_MATERIAL_PRESETS,
  Studio3DBounceConfig,
  Studio3DCameraState,
  Studio3DCustomModelMeta,
  Studio3DGizmoMode,
  Studio3DGizmoSpace,
  Studio3DGradingConfig,
  Studio3DInspectorTab,
  Studio3DLight,
  Studio3DLightingState,
  Studio3DLightType,
  Studio3DMaterialPresetId,
  Studio3DMaterialState,
  Studio3DModelTransform,
  Studio3DProjection,
  Studio3DQuality,
  Studio3DRimConfig,
  Studio3DSavedLightingPreset,
  Studio3DSavedScene,
  Studio3DSceneItem,
  Studio3DShadowConfig,
  Studio3DSkyConfig,
  studioLightSphericalToCartesian,
} from '../utils/studio3DTypes';
import { t, td } from '../i18n';

export const STUDIO_3D_STORAGE_KEY = 'ink_studio_3d_studio_v1';
const MAX_HISTORY_STEPS = 50;
const MAX_LIGHTS = 8;

interface Studio3DHistorySnapshot {
  items: Studio3DSceneItem[];
  selectedItemId: string | null;
  lighting: Studio3DLightingState;
  material: Studio3DMaterialState;
  camera: Studio3DCameraState;
  showGrid: boolean;
}

export interface Studio3DStoreState {
  items: Studio3DSceneItem[];
  selectedItemId: string | null;
  gizmoMode: Studio3DGizmoMode;
  gizmoSpace: Studio3DGizmoSpace;
  snapEnabled: boolean;
  lighting: Studio3DLightingState;
  material: Studio3DMaterialState;
  camera: Studio3DCameraState;
  cameraVersion: number;
  showGrid: boolean;
  quality: Studio3DQuality;
  activeTab: Studio3DInspectorTab;
  viewportRatio: number;
  inspectorCollapsed: boolean;
  isTheaterOpen: boolean;
  eyedropperActive: boolean;
  customModels: Studio3DCustomModelMeta[];
  savedScenes: Studio3DSavedScene[];
  savedLightingPresets: Studio3DSavedLightingPreset[];
  canUndo: boolean;
  canRedo: boolean;
}

interface PersistedStudio3DPayload {
  version: 1;
  items: Studio3DSceneItem[];
  selectedItemId: string | null;
  lighting: Studio3DLightingState;
  material: Studio3DMaterialState;
  camera: Studio3DCameraState;
  showGrid: boolean;
  quality: Studio3DQuality;
  viewportRatio: number;
  customModels: Studio3DCustomModelMeta[];
  savedScenes: Studio3DSavedScene[];
  savedLightingPresets: Studio3DSavedLightingPreset[];
}

// Module-level undo/redo stacks (kept outside reactive store state for zero redundant clones)
let historyPast: Studio3DHistorySnapshot[] = [];
let historyFuture: Studio3DHistorySnapshot[] = [];
let pendingBatchSnapshot: Studio3DHistorySnapshot | null = null;
let itemSeq = 1;
let savedSceneSeq = 1;
let savedLightSeq = 1;

function makeItemId(): string {
  itemSeq += 1;
  return `item-${Date.now().toString(36)}-${itemSeq}`;
}

function captureSnapshot(state: Studio3DStoreState): Studio3DHistorySnapshot {
  return {
    items: state.items.map(cloneSceneItem),
    selectedItemId: state.selectedItemId,
    lighting: cloneLightingState(state.lighting),
    material: { ...state.material },
    camera: {
      ...state.camera,
      position: [...state.camera.position] as [number, number, number],
      target: [...state.camera.target] as [number, number, number],
    },
    showGrid: state.showGrid,
  };
}

function pushHistoryFrom(state: Studio3DStoreState): void {
  pendingBatchSnapshot = null;
  historyPast.push(captureSnapshot(state));
  if (historyPast.length > MAX_HISTORY_STEPS) {
    historyPast = historyPast.slice(historyPast.length - MAX_HISTORY_STEPS);
  }
  historyFuture = [];
}

function sanitizeCustomModelMeta(raw: unknown): Studio3DCustomModelMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<Studio3DCustomModelMeta>;
  if (typeof r.id !== 'string' || !r.id.trim()) return null;
  const fmt = r.format === 'glb' || r.format === 'gltf' || r.format === 'obj' ? r.format : null;
  if (!fmt) return null;
  return {
    id: r.id.trim(),
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 48) : 'Custom Model',
    format: fmt,
    sizeBytes: clampFinite(r.sizeBytes, 0, 500 * 1024 * 1024, 0),
    addedAt: typeof r.addedAt === 'string' ? r.addedAt : new Date().toISOString(),
  };
}

function sanitizeSavedScene(raw: unknown, idx: number): Studio3DSavedScene | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<Studio3DSavedScene>;
  const items = Array.isArray(r.items)
    ? r.items
        .map((it, i) => sanitizeSceneItem(it, i))
        .filter((it): it is Studio3DSceneItem => it !== null)
    : [];
  return {
    id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `scene-${idx + 1}`,
    name:
      typeof r.name === 'string' && r.name.trim()
        ? r.name.trim().slice(0, 48)
        : `Scene ${idx + 1}`,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString(),
    items: items.length > 0 ? items : [createDefaultSceneItem()],
    lighting: sanitizeLightingState(r.lighting),
    material: sanitizeMaterialState(r.material),
    camera: sanitizeCameraState(r.camera),
    showGrid: Boolean(r.showGrid),
  };
}

function sanitizeSavedLightingPreset(raw: unknown, idx: number): Studio3DSavedLightingPreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<Studio3DSavedLightingPreset>;
  return {
    id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `lp-${idx + 1}`,
    name:
      typeof r.name === 'string' && r.name.trim()
        ? r.name.trim().slice(0, 40)
        : `Lighting ${idx + 1}`,
    lighting: sanitizeLightingState(r.lighting),
  };
}

function loadInitialStudio3DState(): Studio3DStoreState {
  const defaultItem = createDefaultSceneItem('asaro-male', 'item-initial');
  const fallback: Studio3DStoreState = {
    items: [defaultItem],
    selectedItemId: defaultItem.id,
    gizmoMode: 'none',
    gizmoSpace: 'world',
    snapEnabled: false,
    lighting: createDefaultLighting('studio-three-point'),
    material: createDefaultMaterial('plaster'),
    camera: createDefaultCamera('asaro-male'),
    cameraVersion: 1,
    showGrid: false,
    quality: 'high',
    activeTab: 'lights',
    viewportRatio: 0.5,
    inspectorCollapsed: false,
    isTheaterOpen: false,
    eyedropperActive: false,
    customModels: [],
    savedScenes: [],
    savedLightingPresets: [],
    canUndo: false,
    canRedo: false,
  };

  try {
    const raw = safeLocalStorageGetItem(STUDIO_3D_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedStudio3DPayload>;
    if (!parsed || typeof parsed !== 'object') return fallback;

    const customModels = Array.isArray(parsed.customModels)
      ? parsed.customModels
          .map(sanitizeCustomModelMeta)
          .filter((m): m is Studio3DCustomModelMeta => m !== null)
      : [];
    const customModelIds = new Set(customModels.map((m) => m.id));

    const items = Array.isArray(parsed.items)
      ? parsed.items
          .map((it, i) => sanitizeSceneItem(it, i))
          .filter(
            (it): it is Studio3DSceneItem =>
              it !== null && (it.sourceType === 'builtin' || customModelIds.has(it.sourceId))
          )
      : [];

    const safeItems = items.length > 0 ? items : [defaultItem];
    const selectedItemId =
      typeof parsed.selectedItemId === 'string' && safeItems.some((i) => i.id === parsed.selectedItemId)
        ? parsed.selectedItemId
        : safeItems[0]?.id ?? null;

    const quality: Studio3DQuality =
      parsed.quality === 'low' || parsed.quality === 'medium' || parsed.quality === 'high'
        ? parsed.quality
        : 'high';

    const savedScenes = Array.isArray(parsed.savedScenes)
      ? parsed.savedScenes
          .map((s, i) => sanitizeSavedScene(s, i))
          .filter((s): s is Studio3DSavedScene => s !== null)
      : [];

    const savedLightingPresets = Array.isArray(parsed.savedLightingPresets)
      ? parsed.savedLightingPresets
          .map((lp, i) => sanitizeSavedLightingPreset(lp, i))
          .filter((lp): lp is Studio3DSavedLightingPreset => lp !== null)
      : [];

    return {
      ...fallback,
      items: safeItems,
      selectedItemId,
      lighting: sanitizeLightingState(parsed.lighting),
      material: sanitizeMaterialState(parsed.material),
      camera: sanitizeCameraState(parsed.camera),
      showGrid: Boolean(parsed.showGrid),
      quality,
      viewportRatio: clampFinite(parsed.viewportRatio, 0.28, 0.78, 0.5),
      customModels,
      savedScenes,
      savedLightingPresets,
    };
  } catch {
    return fallback;
  }
}

export const useStudio3DStore = createStore<Studio3DStoreState>(() => {
  historyPast = [];
  historyFuture = [];
  pendingBatchSnapshot = null;
  return loadInitialStudio3DState();
});

let persistTimer: ReturnType<typeof setTimeout> | null = null;

function persistStudio3DState(immediate = false): void {
  const write = () => {
    persistTimer = null;
    const s = useStudio3DStore.getState();
    const payload: PersistedStudio3DPayload = {
      version: 1,
      items: s.items,
      selectedItemId: s.selectedItemId,
      lighting: s.lighting,
      material: s.material,
      camera: s.camera,
      showGrid: s.showGrid,
      quality: s.quality,
      viewportRatio: s.viewportRatio,
      customModels: s.customModels,
      savedScenes: s.savedScenes,
      savedLightingPresets: s.savedLightingPresets,
    };
    try {
      safeLocalStorageSetItem(STUDIO_3D_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore serialization failures
    }
  };

  if (immediate) {
    if (persistTimer) clearTimeout(persistTimer);
    write();
    return;
  }

  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(write, 180);
}

function computeNextSpawnX(items: Studio3DSceneItem[]): number {
  if (items.length === 0) return 0;
  // Alternate right / left offsets so added models appear nicely beside existing models
  const step = 1.15;
  const idx = items.length;
  const ring = Math.ceil(idx / 2);
  const sign = idx % 2 === 1 ? 1 : -1;
  return Math.round(ring * step * sign * 100) / 100;
}

export const studio3DStoreActions = {
  commitHistorySnapshot(): void {
    const prev = useStudio3DStore.getState();
    pushHistoryFrom(prev);
    useStudio3DStore.setState({
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
  },

  /**
   * Captures a pre-interaction snapshot at the start of a continuous slider/orb/gizmo drag.
   * Subsequent calls before `endHistoryBatch()` are no-ops so the original pre-drag state is preserved.
   */
  beginHistoryBatch(): void {
    if (pendingBatchSnapshot !== null) return;
    pendingBatchSnapshot = captureSnapshot(useStudio3DStore.getState());
  },

  /**
   * Commits the captured pre-interaction snapshot onto the undo stack and persists immediately.
   */
  endHistoryBatch(): void {
    if (pendingBatchSnapshot === null) {
      persistStudio3DState(true);
      return;
    }
    const snap = pendingBatchSnapshot;
    pendingBatchSnapshot = null;
    const currentSnap = captureSnapshot(useStudio3DStore.getState());
    if (JSON.stringify(snap) === JSON.stringify(currentSnap)) {
      persistStudio3DState(true);
      return;
    }
    historyPast.push(snap);
    if (historyPast.length > MAX_HISTORY_STEPS) {
      historyPast = historyPast.slice(historyPast.length - MAX_HISTORY_STEPS);
    }
    historyFuture = [];
    useStudio3DStore.setState({
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
  },

  cancelHistoryBatch(): void {
    pendingBatchSnapshot = null;
  },

  undo(): boolean {
    if (pendingBatchSnapshot !== null) {
      studio3DStoreActions.endHistoryBatch();
    }
    if (historyPast.length === 0) return false;
    const current = useStudio3DStore.getState();
    const target = historyPast.pop()!;
    historyFuture.push(captureSnapshot(current));
    useStudio3DStore.setState({
      items: target.items.map(cloneSceneItem),
      selectedItemId: target.selectedItemId,
      lighting: cloneLightingState(target.lighting),
      material: { ...target.material },
      camera: {
        ...target.camera,
        position: [...target.camera.position] as [number, number, number],
        target: [...target.camera.target] as [number, number, number],
      },
      cameraVersion: current.cameraVersion + 1,
      showGrid: target.showGrid,
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
    return true;
  },

  redo(): boolean {
    pendingBatchSnapshot = null;
    if (historyFuture.length === 0) return false;
    const current = useStudio3DStore.getState();
    const target = historyFuture.pop()!;
    historyPast.push(captureSnapshot(current));
    useStudio3DStore.setState({
      items: target.items.map(cloneSceneItem),
      selectedItemId: target.selectedItemId,
      lighting: cloneLightingState(target.lighting),
      material: { ...target.material },
      camera: {
        ...target.camera,
        position: [...target.camera.position] as [number, number, number],
        target: [...target.camera.target] as [number, number, number],
      },
      cameraVersion: current.cameraVersion + 1,
      showGrid: target.showGrid,
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
    return true;
  },

  /**
   * Quick model switcher (top dropdown): replaces the currently selected model (or single stage model)
   * with the chosen model while keeping lighting/material intact.
   */
  switchActiveModel(
    sourceType: 'builtin' | 'custom',
    sourceId: string,
    explicitName?: string
  ): Studio3DSceneItem {
    const prev = useStudio3DStore.getState();
    pushHistoryFrom(prev);

    const builtin = sourceType === 'builtin' ? getBuiltinStudio3DModel(sourceId) : undefined;
    const custom =
      sourceType === 'custom' ? prev.customModels.find((m) => m.id === sourceId) : undefined;
    const displayName = explicitName ?? builtin?.name ?? custom?.name ?? '3D Model';

    const selected = prev.items.find((i) => i.id === prev.selectedItemId);

    let nextItems: Studio3DSceneItem[];
    let activeItem: Studio3DSceneItem;

    if (prev.items.length <= 1 || !selected) {
      activeItem = {
        id: selected?.id ?? makeItemId(),
        name: displayName,
        sourceType,
        sourceId,
        visible: true,
        locked: false,
        transform: createDefaultTransform(0, 0, 0),
        materialOverride: null,
      };
      nextItems = [activeItem];
    } else {
      activeItem = {
        ...cloneSceneItem(selected),
        name: displayName,
        sourceType,
        sourceId,
      };
      nextItems = prev.items.map((it) => (it.id === selected.id ? activeItem : it));
    }

    const nextCam =
      prev.items.length <= 1 && builtin
        ? createDefaultCamera(builtin.id)
        : prev.camera;

    useStudio3DStore.setState({
      items: nextItems,
      selectedItemId: activeItem.id,
      camera: nextCam,
      cameraVersion: prev.items.length <= 1 && builtin ? prev.cameraVersion + 1 : prev.cameraVersion,
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
    return activeItem;
  },

  /**
   * Adds a built-in or uploaded 3D model into the scene alongside existing models so users
   * can compose multi-model scenes and move each model independently.
   */
  addModelToScene(
    sourceType: 'builtin' | 'custom',
    sourceId: string,
    explicitName?: string
  ): Studio3DSceneItem {
    const prev = useStudio3DStore.getState();
    pushHistoryFrom(prev);

    const builtin = sourceType === 'builtin' ? getBuiltinStudio3DModel(sourceId) : undefined;
    const custom =
      sourceType === 'custom' ? prev.customModels.find((m) => m.id === sourceId) : undefined;
    const baseName = explicitName ?? builtin?.name ?? custom?.name ?? '3D Model';
    const existingSame = prev.items.filter((i) => i.sourceId === sourceId).length;
    const name = existingSame > 0 ? `${baseName} ${existingSame + 1}` : baseName;

    const offsetX = computeNextSpawnX(prev.items);
    const newItem: Studio3DSceneItem = {
      id: makeItemId(),
      name,
      sourceType,
      sourceId,
      visible: true,
      locked: false,
      transform: createDefaultTransform(offsetX, 0, 0),
      materialOverride: null,
    };

    const nextItems = [...prev.items, newItem];
    // Automatically enable Translate gizmo when composing multi-model scenes so moving is 1-click immediate
    const nextGizmo: Studio3DGizmoMode =
      nextItems.length > 1 && prev.gizmoMode === 'none' ? 'translate' : prev.gizmoMode;

    // Pull camera back gently when expanding into a multi-model scene so added models aren't cropped off-screen
    let nextCam = prev.camera;
    let nextCamVersion = prev.cameraVersion;
    if (nextItems.length > 1) {
      const xs = nextItems.map((it) => it.transform.position[0]);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const midX = Math.round(((minX + maxX) * 0.5) * 100) / 100;
      const span = maxX - minX;
      const desiredDist = Math.max(4.1, 3.15 + span * 0.85);
      const dx = prev.camera.position[0] - prev.camera.target[0];
      const dy = prev.camera.position[1] - prev.camera.target[1];
      const dz = prev.camera.position[2] - prev.camera.target[2];
      const curDist = Math.hypot(dx, dy, dz) || 3.15;
      if (curDist < desiredDist - 0.15 || Math.abs(prev.camera.target[0] - midX) > 0.25) {
        const scale = Math.max(curDist, desiredDist) / curDist;
        nextCam = {
          ...prev.camera,
          target: [midX, prev.camera.target[1], prev.camera.target[2]],
          position: [
            Math.round((midX + dx * scale) * 100) / 100,
            Math.round((prev.camera.target[1] + dy * scale) * 100) / 100,
            Math.round((prev.camera.target[2] + dz * scale) * 100) / 100,
          ],
        };
        nextCamVersion = prev.cameraVersion + 1;
      }
    }

    useStudio3DStore.setState({
      items: nextItems,
      selectedItemId: newItem.id,
      gizmoMode: nextGizmo,
      camera: nextCam,
      cameraVersion: nextCamVersion,
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
    return newItem;
  },

  selectItem(itemId: string | null): void {
    useStudio3DStore.setState({ selectedItemId: itemId });
  },

  updateItemTransform(
    itemId: string,
    patch: Partial<Studio3DModelTransform>,
    commitHistory = false
  ): void {
    const prev = useStudio3DStore.getState();
    const target = prev.items.find((i) => i.id === itemId);
    if (!target || target.locked) return;
    if (commitHistory) pushHistoryFrom(prev);

    const merged: Studio3DModelTransform = {
      position: patch.position
        ? [
            clampFinite(patch.position[0], -20, 20, target.transform.position[0]),
            clampFinite(patch.position[1], -20, 20, target.transform.position[1]),
            clampFinite(patch.position[2], -20, 20, target.transform.position[2]),
          ]
        : target.transform.position,
      rotation: patch.rotation
        ? [
            clampFinite(patch.rotation[0], -360, 360, target.transform.rotation[0]),
            clampFinite(patch.rotation[1], -360, 360, target.transform.rotation[1]),
            clampFinite(patch.rotation[2], -360, 360, target.transform.rotation[2]),
          ]
        : target.transform.rotation,
      scale: patch.scale
        ? [
            clampFinite(patch.scale[0], 0.05, 10, target.transform.scale[0]),
            clampFinite(patch.scale[1], 0.05, 10, target.transform.scale[1]),
            clampFinite(patch.scale[2], 0.05, 10, target.transform.scale[2]),
          ]
        : target.transform.scale,
      uniformScale: patch.uniformScale ?? target.transform.uniformScale,
    };

    useStudio3DStore.setState({
      items: prev.items.map((it) => (it.id === itemId ? { ...it, transform: merged } : it)),
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(commitHistory);
  },

  resetItemTransform(itemId: string): void {
    studio3DStoreActions.updateItemTransform(itemId, createDefaultTransform(0, 0, 0), true);
  },

  duplicateItem(itemId: string): Studio3DSceneItem | null {
    const prev = useStudio3DStore.getState();
    const src = prev.items.find((i) => i.id === itemId);
    if (!src) return null;
    pushHistoryFrom(prev);

    const copy = cloneSceneItem(src);
    copy.id = makeItemId();
    copy.name = `${src.name} Copy`.slice(0, 48);
    copy.locked = false;
    copy.transform.position = [
      Math.round((src.transform.position[0] + 0.9) * 100) / 100,
      src.transform.position[1],
      src.transform.position[2],
    ];

    useStudio3DStore.setState({
      items: [...prev.items, copy],
      selectedItemId: copy.id,
      gizmoMode: prev.gizmoMode === 'none' ? 'translate' : prev.gizmoMode,
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
    return copy;
  },

  removeItem(itemId: string): void {
    const prev = useStudio3DStore.getState();
    if (!prev.items.some((i) => i.id === itemId)) return;
    pushHistoryFrom(prev);

    const nextItems = prev.items.filter((i) => i.id !== itemId);
    const nextSelected =
      prev.selectedItemId === itemId ? nextItems[0]?.id ?? null : prev.selectedItemId;

    useStudio3DStore.setState({
      items: nextItems,
      selectedItemId: nextSelected,
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
  },

  toggleItemVisible(itemId: string): void {
    const prev = useStudio3DStore.getState();
    pushHistoryFrom(prev);
    useStudio3DStore.setState({
      items: prev.items.map((it) => (it.id === itemId ? { ...it, visible: !it.visible } : it)),
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
  },

  toggleItemLocked(itemId: string): void {
    const prev = useStudio3DStore.getState();
    useStudio3DStore.setState({
      items: prev.items.map((it) => (it.id === itemId ? { ...it, locked: !it.locked } : it)),
    });
    persistStudio3DState(true);
  },

  renameItem(itemId: string, rawName: string): void {
    const trimmed = rawName.trim().slice(0, 48);
    if (!trimmed) return;
    const prev = useStudio3DStore.getState();
    const target = prev.items.find((it) => it.id === itemId);
    if (!target || target.name === trimmed) return;
    pushHistoryFrom(prev);
    useStudio3DStore.setState({
      items: prev.items.map((it) => (it.id === itemId ? { ...it, name: trimmed } : it)),
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
  },

  updateItemMaterialOverride(
    itemId: string,
    override: Partial<Studio3DMaterialState> | null,
    commitHistory = false
  ): void {
    const prev = useStudio3DStore.getState();
    if (commitHistory) pushHistoryFrom(prev);
    useStudio3DStore.setState({
      items: prev.items.map((it) =>
        it.id === itemId
          ? {
              ...it,
              materialOverride:
                override === null ? null : { ...(it.materialOverride ?? {}), ...override },
            }
          : it
      ),
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(commitHistory);
  },

  // =========================================================================
  // Custom Uploaded Models Library
  // =========================================================================
  registerCustomModel(meta: Studio3DCustomModelMeta, addToStage = true): Studio3DSceneItem | null {
    const prev = useStudio3DStore.getState();
    useStudio3DStore.setState({
      customModels: [meta, ...prev.customModels.filter((m) => m.id !== meta.id)],
    });
    persistStudio3DState(true);
    if (addToStage) {
      return studio3DStoreActions.addModelToScene('custom', meta.id, meta.name);
    }
    return null;
  },

  async removeCustomModel(id: string): Promise<void> {
    const prev = useStudio3DStore.getState();
    const nextModels = prev.customModels.filter((m) => m.id !== id);
    const nextItems = prev.items.filter((it) => !(it.sourceType === 'custom' && it.sourceId === id));
    const safeItems = nextItems.length > 0 ? nextItems : [createDefaultSceneItem('asaro-male', makeItemId())];
    const nextSelected =
      prev.selectedItemId && safeItems.some((i) => i.id === prev.selectedItemId)
        ? prev.selectedItemId
        : safeItems[0]?.id ?? null;

    useStudio3DStore.setState({
      customModels: nextModels,
      items: safeItems,
      selectedItemId: nextSelected,
    });
    persistStudio3DState(true);
    const { deleteCustom3DModelBlob } = await import('../utils/studio3DModelStorage');
    await deleteCustom3DModelBlob(id);
  },

  // =========================================================================
  // Lighting System (Multi-Light Rig + Light Sphere Environment & Grading)
  // =========================================================================
  applyLightingPreset(presetId: string): void {
    const prev = useStudio3DStore.getState();
    const builtin = STUDIO_3D_LIGHTING_PRESETS.find((p) => p.id === presetId);
    const saved = prev.savedLightingPresets.find((p) => p.id === presetId);
    if (!builtin && !saved) return;

    pushHistoryFrom(prev);

    if (builtin) {
      const nextLighting = cloneLightingState({
        activePresetId: builtin.id,
        selectedLightId: builtin.lighting.lights[0]?.id ?? null,
        interactiveLights: prev.lighting.interactiveLights,
        ...builtin.lighting,
      });
      const nextMaterial = builtin.materialPatch
        ? { ...prev.material, ...builtin.materialPatch }
        : {
            ...prev.material,
            // Turn off Cel/Ink if switching away from Cel Ink preset to a standard studio preset
            ...(prev.material.preset === 'cel-ink' && builtin.id !== 'cel-ink-study'
              ? { celEnabled: false, outlineEnabled: false, preset: 'plaster' as const }
              : {}),
          };
      useStudio3DStore.setState({
        lighting: nextLighting,
        material: nextMaterial,
        canUndo: historyPast.length > 0,
        canRedo: historyFuture.length > 0,
      });
    } else if (saved) {
      const cloned = cloneLightingState(saved.lighting);
      cloned.activePresetId = saved.id;
      cloned.interactiveLights = prev.lighting.interactiveLights;
      useStudio3DStore.setState({
        lighting: cloned,
        canUndo: historyPast.length > 0,
        canRedo: historyFuture.length > 0,
      });
    }

    persistStudio3DState(true);
  },

  addLight(type: Studio3DLightType = 'directional'): Studio3DLight | null {
    const prev = useStudio3DStore.getState();
    if (prev.lighting.lights.length >= MAX_LIGHTS) return null;
    pushHistoryFrom(prev);

    const light = createNewStudio3DLight(type, prev.lighting.lights.length);
    useStudio3DStore.setState({
      lighting: {
        ...prev.lighting,
        activePresetId: 'custom',
        selectedLightId: light.id,
        lights: [...prev.lighting.lights, light],
      },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
    return light;
  },

  removeLight(lightId: string): void {
    const prev = useStudio3DStore.getState();
    if (!prev.lighting.lights.some((l) => l.id === lightId)) return;
    pushHistoryFrom(prev);

    const remaining = prev.lighting.lights.filter((l) => l.id !== lightId);
    const nextSelected =
      prev.lighting.selectedLightId === lightId
        ? remaining[0]?.id ?? null
        : prev.lighting.selectedLightId;

    useStudio3DStore.setState({
      lighting: {
        ...prev.lighting,
        activePresetId: 'custom',
        selectedLightId: nextSelected,
        lights: remaining,
      },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
  },

  duplicateLight(lightId: string): Studio3DLight | null {
    const prev = useStudio3DStore.getState();
    if (prev.lighting.lights.length >= MAX_LIGHTS) return null;
    const src = prev.lighting.lights.find((l) => l.id === lightId);
    if (!src) return null;
    pushHistoryFrom(prev);

    const copy: Studio3DLight = {
      ...src,
      id: `light-${Date.now().toString(36)}-${prev.lighting.lights.length + 1}`,
      name: t('{name} Copy', { name: td(src.name, 'studio3dLight') }).slice(0, 28),
      azimuth: ((src.azimuth + 45 + 180) % 360) - 180,
      castShadow: false,
    };

    useStudio3DStore.setState({
      lighting: {
        ...prev.lighting,
        activePresetId: 'custom',
        selectedLightId: copy.id,
        lights: [...prev.lighting.lights, copy],
      },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
    return copy;
  },

  selectLight(lightId: string | null): void {
    useStudio3DStore.setState((prev) => ({
      lighting: { ...prev.lighting, selectedLightId: lightId },
    }));
  },

  updateLight(
    lightId: string,
    patch: Partial<Studio3DLight>,
    commitHistory = false
  ): void {
    const prev = useStudio3DStore.getState();
    const target = prev.lighting.lights.find((l) => l.id === lightId);
    if (!target) return;

    const patchKeys = Object.keys(patch);
    if (patchKeys.length === 1 && patchKeys[0] === 'name') {
      const nextName =
        typeof patch.name === 'string' ? patch.name.trim().slice(0, 28) || target.name : target.name;
      if (nextName === target.name) return;
    }

    if (commitHistory) pushHistoryFrom(prev);

    const lights = prev.lighting.lights.map((l) => {
      if (l.id !== lightId) return l;
      const sanitizedName =
        typeof patch.name === 'string' ? patch.name.trim().slice(0, 28) || l.name : l.name;
      return {
        ...l,
        ...patch,
        name: sanitizedName,
        intensity: clampFinite(patch.intensity ?? l.intensity, 0, 25, l.intensity),
        azimuth: clampFinite(patch.azimuth ?? l.azimuth, -180, 180, l.azimuth),
        elevation: clampFinite(patch.elevation ?? l.elevation, -85, 85, l.elevation),
        distance: clampFinite(patch.distance ?? l.distance, 0.8, 15, l.distance),
        coneAngle: clampFinite(patch.coneAngle ?? l.coneAngle, 8, 82, l.coneAngle),
        coneEdge: clampFinite(patch.coneEdge ?? l.coneEdge, 0, 1, l.coneEdge),
        decay: clampFinite(patch.decay ?? l.decay, 0, 2.5, l.decay),
      };
    });

    useStudio3DStore.setState({
      lighting: {
        ...prev.lighting,
        activePresetId: 'custom',
        lights,
      },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(commitHistory);
  },

  toggleLightEnabled(lightId: string): void {
    const prev = useStudio3DStore.getState();
    const target = prev.lighting.lights.find((l) => l.id === lightId);
    if (!target) return;
    studio3DStoreActions.updateLight(lightId, { enabled: !target.enabled }, true);
  },

  soloLight(lightId: string): void {
    const prev = useStudio3DStore.getState();
    const othersActive = prev.lighting.lights.some((l) => l.id !== lightId && l.enabled);
    pushHistoryFrom(prev);
    const lights = prev.lighting.lights.map((l) => ({
      ...l,
      enabled: othersActive ? l.id === lightId : true,
    }));
    useStudio3DStore.setState({
      lighting: {
        ...prev.lighting,
        activePresetId: 'custom',
        selectedLightId: lightId,
        lights,
      },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
  },

  setInteractiveLights(interactiveLights: boolean): void {
    useStudio3DStore.setState((prev) => ({
      lighting: { ...prev.lighting, interactiveLights },
    }));
    persistStudio3DState(false);
  },

  updateSky(patch: Partial<Studio3DSkyConfig>, commitHistory = false): void {
    const prev = useStudio3DStore.getState();
    if (commitHistory) pushHistoryFrom(prev);
    const nextSky = { ...prev.lighting.sky, ...patch };
    const nextBgMode =
      patch.showSkyBehindModel === true
        ? 'sky'
        : patch.showSkyBehindModel === false && prev.lighting.grading.backgroundMode === 'sky'
          ? 'vignette'
          : prev.lighting.grading.backgroundMode;
    useStudio3DStore.setState({
      lighting: {
        ...prev.lighting,
        activePresetId: 'custom',
        sky: nextSky,
        grading: {
          ...prev.lighting.grading,
          backgroundMode: nextBgMode,
        },
      },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(commitHistory);
  },

  updateShadow(patch: Partial<Studio3DShadowConfig>, commitHistory = false): void {
    const prev = useStudio3DStore.getState();
    if (commitHistory) pushHistoryFrom(prev);
    const cur = prev.lighting.shadow;
    const nextShadow: Studio3DShadowConfig = {
      ...cur,
      ...patch,
      softness: clampFinite(patch.softness ?? cur.softness, 0, 6, cur.softness),
      depth: clampFinite(patch.depth ?? cur.depth, 0, 1, cur.depth),
      groundShadowOpacity: clampFinite(
        patch.groundShadowOpacity ?? cur.groundShadowOpacity,
        0,
        0.85,
        cur.groundShadowOpacity
      ),
    };
    useStudio3DStore.setState({
      lighting: {
        ...prev.lighting,
        activePresetId: 'custom',
        shadow: nextShadow,
      },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(commitHistory);
  },

  updateBounce(patch: Partial<Studio3DBounceConfig>, commitHistory = false): void {
    const prev = useStudio3DStore.getState();
    if (commitHistory) pushHistoryFrom(prev);
    useStudio3DStore.setState({
      lighting: {
        ...prev.lighting,
        activePresetId: 'custom',
        bounce: { ...prev.lighting.bounce, ...patch },
      },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(commitHistory);
  },

  updateRim(patch: Partial<Studio3DRimConfig>, commitHistory = false): void {
    const prev = useStudio3DStore.getState();
    if (commitHistory) pushHistoryFrom(prev);
    useStudio3DStore.setState({
      lighting: {
        ...prev.lighting,
        activePresetId: 'custom',
        rim: { ...prev.lighting.rim, ...patch },
      },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(commitHistory);
  },

  updateGrading(patch: Partial<Studio3DGradingConfig>, commitHistory = false): void {
    const prev = useStudio3DStore.getState();
    if (commitHistory) pushHistoryFrom(prev);
    const nextGrading = { ...prev.lighting.grading, ...patch };
    const nextShowSky =
      patch.backgroundMode === 'sky'
        ? true
        : patch.backgroundMode !== undefined
          ? false
          : prev.lighting.sky.showSkyBehindModel;
    useStudio3DStore.setState({
      lighting: {
        ...prev.lighting,
        activePresetId: 'custom',
        sky: { ...prev.lighting.sky, showSkyBehindModel: nextShowSky },
        grading: nextGrading,
      },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(commitHistory);
  },

  toggleBwMode(): boolean {
    const prev = useStudio3DStore.getState();
    const nextBw = !prev.lighting.grading.bwMode;
    studio3DStoreActions.updateGrading({ bwMode: nextBw }, true);
    return nextBw;
  },

  resetLighting(): void {
    const prev = useStudio3DStore.getState();
    pushHistoryFrom(prev);
    useStudio3DStore.setState({
      lighting: createDefaultLighting('studio-three-point'),
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
  },

  saveLightingPreset(rawName: string): Studio3DSavedLightingPreset {
    const prev = useStudio3DStore.getState();
    savedLightSeq += 1;
    const name =
      rawName.trim().slice(0, 40) || t('Lighting Setup {n}', { n: prev.savedLightingPresets.length + 1 });
    const preset: Studio3DSavedLightingPreset = {
      id: `saved-light-${Date.now().toString(36)}-${savedLightSeq}`,
      name,
      lighting: cloneLightingState(prev.lighting),
    };
    useStudio3DStore.setState({
      savedLightingPresets: [preset, ...prev.savedLightingPresets],
      lighting: { ...prev.lighting, activePresetId: preset.id },
    });
    persistStudio3DState(true);
    return preset;
  },

  deleteSavedLightingPreset(id: string): void {
    const prev = useStudio3DStore.getState();
    const nextSaved = prev.savedLightingPresets.filter((p) => p.id !== id);
    const nextLighting =
      prev.lighting.activePresetId === id
        ? { ...prev.lighting, activePresetId: 'custom' }
        : prev.lighting;
    useStudio3DStore.setState({
      savedLightingPresets: nextSaved,
      lighting: nextLighting,
    });
    persistStudio3DState(true);
  },

  // =========================================================================
  // Surface & Material System
  // =========================================================================
  applyMaterialPreset(presetId: Studio3DMaterialPresetId): void {
    const found = STUDIO_3D_MATERIAL_PRESETS.find((p) => p.id === presetId);
    if (!found) return;
    const prev = useStudio3DStore.getState();
    pushHistoryFrom(prev);
    useStudio3DStore.setState({
      material: {
        preset: found.id,
        ...found.material,
        useOriginalTextures: prev.material.useOriginalTextures,
      },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
  },

  updateMaterial(patch: Partial<Studio3DMaterialState>, commitHistory = false): void {
    const prev = useStudio3DStore.getState();
    if (commitHistory) pushHistoryFrom(prev);
    useStudio3DStore.setState({
      material: { ...prev.material, ...patch },
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(commitHistory);
  },

  resetMaterial(): void {
    const prev = useStudio3DStore.getState();
    studio3DStoreActions.applyMaterialPreset(prev.material.preset);
  },

  // =========================================================================
  // Camera, Viewport & UI Controls
  // =========================================================================
  setCamera(patch: Partial<Studio3DCameraState>, bumpVersion = false): void {
    const prev = useStudio3DStore.getState();
    const nextCamera: Studio3DCameraState = {
      ...prev.camera,
      ...patch,
      fov: patch.fov !== undefined ? clampFinite(patch.fov, 15, 95, prev.camera.fov) : prev.camera.fov,
      orthoZoom:
        patch.orthoZoom !== undefined
          ? clampFinite(patch.orthoZoom, 0.25, 6, prev.camera.orthoZoom)
          : prev.camera.orthoZoom,
    };
    useStudio3DStore.setState({
      camera: nextCamera,
      cameraVersion: bumpVersion ? prev.cameraVersion + 1 : prev.cameraVersion,
    });
    persistStudio3DState(false);
  },

  setProjection(projection: Studio3DProjection): void {
    studio3DStoreActions.setCamera({ projection }, true);
  },

  applyCameraPreset(presetId: string): void {
    const preset = STUDIO_3D_CAMERA_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    const prev = useStudio3DStore.getState();
    const target = prev.camera.target;
    const firstBuiltin =
      prev.items[0]?.sourceType === 'builtin'
        ? getBuiltinStudio3DModel(prev.items[0].sourceId)
        : BUILTIN_STUDIO_3D_MODELS[0];
    const baseDist = (firstBuiltin?.defaultDistance ?? 3.2) * (prev.items.length > 1 ? 1.25 : 1.0);
    const dist = baseDist * preset.distanceMultiplier;
    const [dx, dy, dz] = studioLightSphericalToCartesian(
      preset.azimuthDeg,
      preset.elevationDeg,
      dist
    );
    studio3DStoreActions.setCamera(
      {
        position: [target[0] + dx, target[1] + dy, target[2] + dz],
      },
      true
    );
  },

  resetCamera(): void {
    const prev = useStudio3DStore.getState();
    const first = prev.items[0];
    const builtinId: BuiltinStudio3DModelId =
      first?.sourceType === 'builtin'
        ? (first.sourceId as BuiltinStudio3DModelId)
        : 'asaro-male';
    const nextCam = createDefaultCamera(builtinId);
    if (prev.items.length > 1) {
      nextCam.position = [-0.9, 0.35, 4.2];
    }
    nextCam.projection = prev.camera.projection;
    useStudio3DStore.setState({
      camera: nextCam,
      cameraVersion: prev.cameraVersion + 1,
    });
    persistStudio3DState(true);
  },

  setGizmoMode(gizmoMode: Studio3DGizmoMode): void {
    useStudio3DStore.setState({ gizmoMode });
  },

  setGizmoSpace(gizmoSpace: Studio3DGizmoSpace): void {
    useStudio3DStore.setState({ gizmoSpace });
  },

  setSnapEnabled(snapEnabled: boolean): void {
    useStudio3DStore.setState({ snapEnabled });
  },

  setShowGrid(showGrid: boolean): void {
    useStudio3DStore.setState({ showGrid });
    persistStudio3DState(false);
  },

  setQuality(quality: Studio3DQuality): void {
    useStudio3DStore.setState({ quality });
    persistStudio3DState(true);
  },

  setActiveTab(activeTab: Studio3DInspectorTab): void {
    useStudio3DStore.setState({ activeTab, inspectorCollapsed: false });
  },

  setViewportRatio(ratio: number): void {
    useStudio3DStore.setState({ viewportRatio: clampFinite(ratio, 0.28, 0.78, 0.5) });
    persistStudio3DState(false);
  },

  setInspectorCollapsed(inspectorCollapsed: boolean): void {
    useStudio3DStore.setState({ inspectorCollapsed });
  },

  setTheaterOpen(isTheaterOpen: boolean): void {
    useStudio3DStore.setState({ isTheaterOpen });
  },

  setEyedropperActive(eyedropperActive: boolean): void {
    useStudio3DStore.setState({ eyedropperActive });
  },

  // =========================================================================
  // Saved Scenes & Scene JSON Bundle Export/Import
  // =========================================================================
  saveScene(rawName: string): Studio3DSavedScene {
    const prev = useStudio3DStore.getState();
    savedSceneSeq += 1;
    const name = rawName.trim().slice(0, 48) || t('Scene {n}', { n: prev.savedScenes.length + 1 });
    const existing = prev.savedScenes.find(
      (s) => s.name.toLowerCase() === name.toLowerCase()
    );
    const saved: Studio3DSavedScene = {
      id: existing?.id ?? `scene-${Date.now().toString(36)}-${savedSceneSeq}`,
      name,
      updatedAt: new Date().toISOString(),
      items: prev.items.map(cloneSceneItem),
      lighting: cloneLightingState(prev.lighting),
      material: { ...prev.material },
      camera: {
        ...prev.camera,
        position: [...prev.camera.position] as [number, number, number],
        target: [...prev.camera.target] as [number, number, number],
      },
      showGrid: prev.showGrid,
    };

    const nextList = existing
      ? prev.savedScenes.map((s) => (s.id === existing.id ? saved : s))
      : [saved, ...prev.savedScenes];

    useStudio3DStore.setState({ savedScenes: nextList });
    persistStudio3DState(true);
    return saved;
  },

  loadSavedScene(sceneId: string): Studio3DSavedScene | null {
    const prev = useStudio3DStore.getState();
    const target = prev.savedScenes.find((s) => s.id === sceneId);
    if (!target) return null;
    pushHistoryFrom(prev);

    const items = target.items.map(cloneSceneItem);
    useStudio3DStore.setState({
      items,
      selectedItemId: items[0]?.id ?? null,
      lighting: cloneLightingState(target.lighting),
      material: { ...target.material },
      camera: {
        ...target.camera,
        position: [...target.camera.position] as [number, number, number],
        target: [...target.camera.target] as [number, number, number],
      },
      cameraVersion: prev.cameraVersion + 1,
      showGrid: target.showGrid,
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
    return target;
  },

  deleteSavedScene(sceneId: string): void {
    const prev = useStudio3DStore.getState();
    useStudio3DStore.setState({
      savedScenes: prev.savedScenes.filter((s) => s.id !== sceneId),
    });
    persistStudio3DState(true);
  },

  exportCurrentSceneJson(name = 'Atelier 3D Scene'): string {
    const s = useStudio3DStore.getState();
    return serializeStudio3DSceneBundle({
      name: name.trim() || 'Atelier 3D Scene',
      updatedAt: new Date().toISOString(),
      items: s.items.map(cloneSceneItem),
      lighting: cloneLightingState(s.lighting),
      material: { ...s.material },
      camera: {
        ...s.camera,
        position: [...s.camera.position] as [number, number, number],
        target: [...s.camera.target] as [number, number, number],
      },
      showGrid: s.showGrid,
    });
  },

  importSceneJson(
    rawJson: string
  ): { ok: true; scene: Studio3DSavedScene } | { ok: false; error: string } {
    const parsed = parseStudio3DSceneBundle(rawJson);
    if (!parsed.ok) return parsed;

    const prev = useStudio3DStore.getState();
    pushHistoryFrom(prev);

    const customIds = new Set(prev.customModels.map((m) => m.id));
    const filteredItems = parsed.scene.items.filter(
      (it) => it.sourceType === 'builtin' || customIds.has(it.sourceId)
    );
    const items = filteredItems.length > 0 ? filteredItems : [createDefaultSceneItem()];

    const saved: Studio3DSavedScene = {
      id: `scene-imp-${Date.now().toString(36)}`,
      name: parsed.scene.name,
      updatedAt: parsed.scene.updatedAt,
      items,
      lighting: parsed.scene.lighting,
      material: parsed.scene.material,
      camera: parsed.scene.camera,
      showGrid: parsed.scene.showGrid,
    };

    useStudio3DStore.setState({
      items: items.map(cloneSceneItem),
      selectedItemId: items[0]?.id ?? null,
      lighting: cloneLightingState(saved.lighting),
      material: { ...saved.material },
      camera: {
        ...saved.camera,
        position: [...saved.camera.position] as [number, number, number],
        target: [...saved.camera.target] as [number, number, number],
      },
      cameraVersion: prev.cameraVersion + 1,
      showGrid: saved.showGrid,
      savedScenes: [saved, ...prev.savedScenes],
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
    });
    persistStudio3DState(true);
    return { ok: true, scene: saved };
  },
};
