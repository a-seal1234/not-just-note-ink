import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Copy,
  Download,
  Eye,
  EyeOff,
  Focus,
  FolderOpen,
  ImagePlus,
  Layers,
  Lightbulb,
  Link2,
  Lock,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Sun,
  Trash2,
  Unlink2,
  Unlock,
  Upload,
  X,
} from 'lucide-react';
import {
  ScrubSlider,
  SectionDisclosure,
  SegmentedControl,
  ToggleSwitch,
} from '../ui';
import {
  BUILTIN_STUDIO_3D_MODELS,
  fovToFocalLengthMm,
  STUDIO_3D_CAMERA_PRESETS,
  STUDIO_3D_KELVIN_PRESETS,
  STUDIO_3D_LIGHTING_PRESETS,
  STUDIO_3D_MATERIAL_PRESETS,
  Studio3DBackgroundMode,
  Studio3DLightType,
  Studio3DQuality,
} from '../../utils/studio3DTypes';
import { formatByteSize } from '../../utils/studio3DModelStorage';
import { hexToHsv, hsvToHex, isValidHex } from '../../utils/colorUtils';
import { studio3DStoreActions, useStudio3DStore } from '../../stores/useStudio3DStore';
import { Studio3DLightSpherePad } from './Studio3DLightSpherePad';
import { isImeComposing, useI18n } from '../../i18n';

export interface Studio3DInspectorTabsProps {
  hasOpenDocument?: boolean;
  onTriggerUploadModel: () => void;
  onFrameModel: (itemId?: string) => void;
  onSendToCanvasLayer: (transparentBg: boolean) => void;
  onSendToReferences: () => void;
  onDownloadPng: (transparentBg: boolean) => void;
  onExportSceneFile: () => void;
  onTriggerImportSceneFile: () => void;
  onNotify?: (msg: string) => void;
}

const ColorSwatchInput: React.FC<{
  value: string;
  label: string;
  onChange: (hex: string) => void;
  testId?: string;
  size?: 'sm' | 'md';
}> = ({ value, label, onChange, testId, size = 'md' }) => (
  <label
    title={`${label} (${value.toUpperCase()})`}
    className={`relative inline-flex items-center justify-center rounded-ui-xs border border-ui-default cursor-pointer overflow-hidden shrink-0 shadow-xs ${
      size === 'sm' ? 'w-5 h-5' : 'w-6 h-5'
    }`}
    style={{ backgroundColor: value }}
  >
    <input
      type="color"
      aria-label={label}
      data-testid={testId}
      value={isValidHex(value) ? value : '#ffffff'}
      onChange={(e) => {
        if (isValidHex(e.target.value)) {
          onChange(e.target.value);
        }
      }}
      className="absolute inset-0 opacity-0 w-full h-full cursor-pointer"
    />
  </label>
);

export const Studio3DInspectorTabs: React.FC<Studio3DInspectorTabsProps> = ({
  hasOpenDocument = false,
  onTriggerUploadModel,
  onFrameModel,
  onSendToCanvasLayer,
  onSendToReferences,
  onDownloadPng,
  onExportSceneFile,
  onTriggerImportSceneFile,
  onNotify,
}) => {
  const { t, tc, td } = useI18n();

  const activeTab = useStudio3DStore((s) => s.activeTab);
  const items = useStudio3DStore((s) => s.items);
  const selectedItemId = useStudio3DStore((s) => s.selectedItemId);
  const gizmoMode = useStudio3DStore((s) => s.gizmoMode);
  const lighting = useStudio3DStore((s) => s.lighting);
  const material = useStudio3DStore((s) => s.material);
  const camera = useStudio3DStore((s) => s.camera);
  const showGrid = useStudio3DStore((s) => s.showGrid);
  const quality = useStudio3DStore((s) => s.quality);
  const customModels = useStudio3DStore((s) => s.customModels);
  const savedScenes = useStudio3DStore((s) => s.savedScenes);
  const savedLightingPresets = useStudio3DStore((s) => s.savedLightingPresets);

  // Disclosure open states
  const [shadowOpen, setShadowOpen] = useState(false);
  const [skyOpen, setSkyOpen] = useState(true);
  const [bounceRimOpen, setBounceRimOpen] = useState(false);
  const [gradingOpen, setGradingOpen] = useState(true);
  const [celInkOpen, setCelInkOpen] = useState(true);
  const [savedScenesOpen, setSavedScenesOpen] = useState(false);
  const [addLightMenuOpen, setAddLightMenuOpen] = useState(false);
  const [saveLightPresetOpen, setSaveLightPresetOpen] = useState(false);
  const [newLightPresetName, setNewLightPresetName] = useState('');
  const [newSceneName, setNewSceneName] = useState('');
  const [materialScope, setMaterialScope] = useState<'global' | 'selected'>('global');
  const [exportTransparent, setExportTransparent] = useState(true);
  const [renamingItemId, setRenamingItemId] = useState<string | null>(null);
  const [renamingItemValue, setRenamingItemValue] = useState('');
  const [renamingLightId, setRenamingLightId] = useState<string | null>(null);
  const [renamingLightValue, setRenamingLightValue] = useState('');
  const itemRenameDoneRef = useRef(false);
  const lightRenameDoneRef = useRef(false);
  const addLightMenuRef = useRef<HTMLDivElement | null>(null);

  // Close "+ Add Light" popover cleanly on outside click or Escape
  useEffect(() => {
    if (!addLightMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (addLightMenuRef.current && !addLightMenuRef.current.contains(e.target as Node)) {
        setAddLightMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAddLightMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [addLightMenuOpen]);

  // Flush any in-progress slider drag history batch on unmount
  useEffect(() => () => studio3DStoreActions.endHistoryBatch(), []);

  // Transactional helpers for ScrubSlider: capture pre-drag state on first tick, commit on release
  const runBatched = (apply: () => void) => {
    studio3DStoreActions.beginHistoryBatch();
    apply();
  };
  const commitBatched = () => {
    studio3DStoreActions.endHistoryBatch();
  };

  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedItemId) ?? items[0] ?? null,
    [items, selectedItemId]
  );

  const selectedLight = useMemo(
    () =>
      lighting.lights.find((l) => l.id === lighting.selectedLightId) ?? lighting.lights[0] ?? null,
    [lighting.lights, lighting.selectedLightId]
  );

  const selectedLightHsv = useMemo(
    () => (selectedLight ? hexToHsv(selectedLight.color) : { h: 40, s: 0.1, v: 1 }),
    [selectedLight]
  );

  const activeSavedLightingPreset = useMemo(
    () => savedLightingPresets.find((p) => p.id === lighting.activePresetId) ?? null,
    [savedLightingPresets, lighting.activePresetId]
  );

  const isKnownLightingPreset =
    STUDIO_3D_LIGHTING_PRESETS.some((p) => p.id === lighting.activePresetId) ||
    activeSavedLightingPreset !== null;

  const startRenameItem = (itemId: string, currentName: string) => {
    itemRenameDoneRef.current = false;
    setRenamingItemId(itemId);
    setRenamingItemValue(currentName);
  };

  const cancelRenameItem = () => {
    itemRenameDoneRef.current = true;
    setRenamingItemId(null);
  };

  const commitRenameItem = () => {
    if (!renamingItemId || itemRenameDoneRef.current) return;
    itemRenameDoneRef.current = true;
    const trimmed = renamingItemValue.trim().slice(0, 48);
    if (trimmed) {
      studio3DStoreActions.renameItem(renamingItemId, trimmed);
    }
    setRenamingItemId(null);
  };

  const startRenameLight = (lightId: string, currentName: string) => {
    lightRenameDoneRef.current = false;
    setRenamingLightId(lightId);
    setRenamingLightValue(currentName);
  };

  const cancelRenameLight = () => {
    lightRenameDoneRef.current = true;
    setRenamingLightId(null);
  };

  const commitRenameLight = () => {
    if (!renamingLightId || lightRenameDoneRef.current) return;
    lightRenameDoneRef.current = true;
    const latestLights = useStudio3DStore.getState().lighting.lights;
    const target = latestLights.find((l) => l.id === renamingLightId);
    const trimmed = renamingLightValue.trim().slice(0, 28);
    if (target && trimmed && trimmed !== target.name) {
      studio3DStoreActions.updateLight(renamingLightId, { name: trimmed }, true);
    }
    setRenamingLightId(null);
  };

  // Exit stale inline rename if tab changes, target is removed, or light selection changes via pointer-preventing pad/viewport
  useEffect(() => {
    if (renamingItemId && (activeTab !== 'stage' || !items.some((i) => i.id === renamingItemId))) {
      itemRenameDoneRef.current = true;
      setRenamingItemId(null);
    }
  }, [activeTab, items, renamingItemId]);

  useEffect(() => {
    if (
      renamingLightId &&
      (activeTab !== 'lights' || selectedLight?.id !== renamingLightId)
    ) {
      lightRenameDoneRef.current = true;
      setRenamingLightId(null);
    }
  }, [activeTab, renamingLightId, selectedLight?.id]);

  // Never stay stuck in 'selected' scope when the scene shrinks back to a single model
  const effectiveMaterialScope: 'global' | 'selected' =
    items.length > 1 && selectedItem ? materialScope : 'global';

  const activeMaterialTarget =
    effectiveMaterialScope === 'selected' && selectedItem
      ? { ...material, ...(selectedItem.materialOverride ?? {}) }
      : material;

  const updateScopedMaterial = (patch: Partial<typeof material>, commit = false) => {
    if (effectiveMaterialScope === 'selected' && selectedItem) {
      studio3DStoreActions.updateItemMaterialOverride(selectedItem.id, patch, commit);
    } else {
      studio3DStoreActions.updateMaterial(patch, commit);
    }
  };

  // =========================================================================
  // TAB 1: STAGE (4 Built-in Models, Upload Custom 3D, Multi-Model Outliner & Transform)
  // =========================================================================
  if (activeTab === 'stage') {
    return (
      <div data-testid="studio3d-tab-stage" className="divide-y divide-ui-subtle text-[11px]">
        {/* Built-in Asaro head models catalog */}
        <div className="p-2 space-y-1.5">
          <div className="flex items-center justify-between gap-1">
            <span className="text-[10px] font-medium uppercase tracking-wider text-ui-muted">
              {t('Asaro Reference Models')}
            </span>
            <button
              type="button"
              data-testid="studio3d-upload-model-btn"
              onClick={onTriggerUploadModel}
              className="h-5 px-2 rounded-ui-xs bg-ui-accent-subtle hover:bg-ui-accent-hover border border-ui-accent-border text-[10px] font-medium text-ui-accent flex items-center gap-1 cursor-pointer transition-colors"
            >
              <Upload className="w-2.5 h-2.5" />
              <span>{t('Upload 3D')}</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            {BUILTIN_STUDIO_3D_MODELS.map((model) => {
              const isSelectedModel =
                selectedItem?.sourceType === 'builtin' && selectedItem.sourceId === model.id;
              return (
                <div
                  key={model.id}
                  data-testid={`studio3d-model-card-${model.id}`}
                  className={`group relative rounded-ui-sm border transition-colors overflow-hidden flex items-center ${
                    isSelectedModel
                      ? 'bg-ui-accent-subtle border-ui-accent-border'
                      : 'bg-ui-control hover:bg-ui-control-hover border-ui-subtle'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => studio3DStoreActions.switchActiveModel('builtin', model.id)}
                    title={t('Switch active model to {name}', { name: td(model.name) })}
                    className="flex-1 min-w-0 px-2 py-1.5 text-left flex items-center gap-1.5 cursor-pointer"
                  >
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0 ring-1 ring-ui-default"
                      style={{ backgroundColor: model.swatch }}
                    />
                    <div className="min-w-0">
                      <div
                        className={`text-[10.5px] font-medium leading-tight truncate ${
                          isSelectedModel ? 'text-ui-primary' : 'text-ui-secondary group-hover:text-ui-primary'
                        }`}
                      >
                        {td(model.name)}
                      </div>
                      <div className="text-[9px] text-ui-muted leading-tight truncate">
                        {model.category === 'head' ? t('Sculpted Head') : t('Full Body')}
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    data-testid={`studio3d-add-model-${model.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      studio3DStoreActions.addModelToScene('builtin', model.id);
                      onNotify?.(t('Added {name} to scene', { name: td(model.name) }));
                    }}
                    title={t('Add {name} as another model in scene', { name: td(model.name) })}
                    aria-label={t('Add {name} to scene', { name: td(model.name) })}
                    className="w-6 self-stretch flex items-center justify-center border-l border-ui-subtle text-ui-icon-muted hover:text-ui-accent hover:bg-ui-control-active cursor-pointer transition-colors shrink-0"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* User Uploaded 3D Models Library */}
        {customModels.length > 0 && (
          <div className="p-2 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-medium uppercase tracking-wider text-ui-muted">
                {t('My Uploaded Models')} ({customModels.length})
              </span>
            </div>
            <div className="space-y-1 max-h-[120px] overflow-y-auto">
              {customModels.map((cm) => (
                <div
                  key={cm.id}
                  data-testid={`studio3d-custom-model-${cm.id}`}
                  className="flex items-center justify-between gap-1 px-2 py-1 rounded-ui-xs bg-ui-input border border-ui-subtle"
                >
                  <button
                    type="button"
                    onClick={() => studio3DStoreActions.switchActiveModel('custom', cm.id, cm.name)}
                    className="flex-1 min-w-0 text-left flex items-center gap-1.5 cursor-pointer"
                    title={t('Load "{name}"', { name: cm.name })}
                  >
                    <span className="px-1 py-0.5 rounded-ui-xs bg-ui-control text-[8.5px] font-ui-mono uppercase text-ui-accent shrink-0">
                      {cm.format}
                    </span>
                    <span className="text-[10.5px] text-ui-primary truncate">{cm.name}</span>
                    <span className="text-[9px] font-ui-mono text-ui-muted shrink-0">
                      {formatByteSize(cm.sizeBytes)}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      studio3DStoreActions.addModelToScene('custom', cm.id, cm.name);
                      onNotify?.(t('Added "{name}" to scene', { name: cm.name }));
                    }}
                    title={t('Add to Scene')}
                    className="w-5 h-5 rounded-ui-xs flex items-center justify-center text-ui-icon-muted hover:text-ui-accent hover:bg-ui-control-hover cursor-pointer shrink-0"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void studio3DStoreActions.removeCustomModel(cm.id)}
                    title={t('Delete Uploaded Model')}
                    className="w-5 h-5 rounded-ui-xs flex items-center justify-center text-ui-icon-muted hover:text-ui-danger hover:bg-ui-control-hover cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Active Scene Outliner (Multi-Model List) */}
        <div className="p-2 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-medium uppercase tracking-wider text-ui-muted">
              {t('Scene Objects')} ({items.length})
            </span>
            {selectedItem && (
              <button
                type="button"
                onClick={() => onFrameModel(selectedItem.id)}
                title={t('Frame Selected Model')}
                className="px-1.5 py-0.5 rounded-ui-xs text-[9.5px] text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover flex items-center gap-1 cursor-pointer"
              >
                <Focus className="w-2.5 h-2.5" />
                <span>{tc('studio3d', 'Frame')}</span>
              </button>
            )}
          </div>

          <div className="space-y-1 max-h-[130px] overflow-y-auto">
            {items.map((item) => {
              const isSel = item.id === selectedItem?.id;
              const isRenaming = renamingItemId === item.id;
              return (
                <div
                  key={item.id}
                  data-testid={`studio3d-scene-item-${item.id}`}
                  onClick={() => studio3DStoreActions.selectItem(item.id)}
                  className={`flex items-center gap-0.5 px-1 py-1 rounded-ui-xs border cursor-pointer transition-colors ${
                    isSel
                      ? 'bg-ui-accent-subtle border-ui-accent-border text-ui-primary'
                      : 'bg-ui-input hover:bg-ui-control-hover border-ui-subtle text-ui-secondary'
                  }`}
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      studio3DStoreActions.toggleItemVisible(item.id);
                    }}
                    title={item.visible ? t('Hide Model') : t('Show Model')}
                    className="w-4.5 h-4.5 rounded-ui-xs flex items-center justify-center text-ui-icon-muted hover:text-ui-primary cursor-pointer shrink-0"
                  >
                    {item.visible ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3 opacity-45" />}
                  </button>

                  {isRenaming ? (
                    <input
                      type="text"
                      autoFocus
                      maxLength={48}
                      data-testid={`studio3d-rename-item-input-${item.id}`}
                      aria-label={t('Rename Model')}
                      value={renamingItemValue}
                      onFocus={(e) => e.currentTarget.select?.()}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenamingItemValue(e.target.value)}
                      onBlur={commitRenameItem}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitRenameItem();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          cancelRenameItem();
                        }
                      }}
                      className="flex-1 min-w-0 h-5 px-1.5 rounded-ui-xs bg-ui-panel border border-ui-accent text-[10.5px] text-ui-primary outline-none"
                    />
                  ) : (
                    <span
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        startRenameItem(item.id, item.name);
                      }}
                      title={t('Double-click to rename')}
                      className={`flex-1 min-w-0 px-0.5 text-[10.5px] truncate ${!item.visible ? 'opacity-45 line-through' : ''}`}
                    >
                      {td(item.name)}
                    </span>
                  )}

                  {!isRenaming && (
                    <button
                      type="button"
                      data-testid={`studio3d-rename-item-btn-${item.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        startRenameItem(item.id, item.name);
                      }}
                      title={t('Rename Model')}
                      aria-label={t('Rename Model')}
                      className="w-4.5 h-4.5 rounded-ui-xs flex items-center justify-center text-ui-icon-muted hover:text-ui-primary cursor-pointer shrink-0"
                    >
                      <Pencil className="w-2.5 h-2.5" />
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      studio3DStoreActions.toggleItemLocked(item.id);
                    }}
                    title={item.locked ? t('Unlock Transform') : t('Lock Transform')}
                    className={`w-4.5 h-4.5 rounded-ui-xs flex items-center justify-center cursor-pointer shrink-0 ${
                      item.locked ? 'text-ui-warning' : 'text-ui-icon-muted hover:text-ui-primary'
                    }`}
                  >
                    {item.locked ? <Lock className="w-2.5 h-2.5" /> : <Unlock className="w-2.5 h-2.5 opacity-60" />}
                  </button>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      studio3DStoreActions.duplicateItem(item.id);
                    }}
                    title={t('Duplicate Model')}
                    className="w-4.5 h-4.5 rounded-ui-xs flex items-center justify-center text-ui-icon-muted hover:text-ui-primary cursor-pointer shrink-0"
                  >
                    <Copy className="w-2.5 h-2.5" />
                  </button>

                  <button
                    type="button"
                    disabled={items.length <= 1}
                    onClick={(e) => {
                      e.stopPropagation();
                      studio3DStoreActions.removeItem(item.id);
                    }}
                    title={t('Remove Model from Scene')}
                    className="w-4.5 h-4.5 rounded-ui-xs flex items-center justify-center text-ui-icon-muted hover:text-ui-danger disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-2.5 h-2.5" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* Selected Model Transform Controls */}
        {selectedItem && (
          <div className="p-2 space-y-2">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[10px] font-medium uppercase tracking-wider text-ui-muted">
                {t('Transform')}
              </span>
              <div className="flex items-center gap-1">
                <SegmentedControl
                  size="xs"
                  value={gizmoMode}
                  onChange={(m) => studio3DStoreActions.setGizmoMode(m)}
                  options={[
                    { value: 'none', label: t('Off') },
                    { value: 'translate', label: t('Move') },
                    { value: 'rotate', label: t('Rot') },
                    { value: 'scale', label: t('Scale') },
                  ]}
                  aria-label={t('3D Gizmo Mode')}
                />
                <button
                  type="button"
                  onClick={() => studio3DStoreActions.resetItemTransform(selectedItem.id)}
                  title={t('Reset Model Transform')}
                  className="w-5 h-5 rounded-ui-xs flex items-center justify-center bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-icon-muted hover:text-ui-primary cursor-pointer"
                >
                  <RotateCcw className="w-2.5 h-2.5" />
                </button>
              </div>
            </div>

            {/* Position X/Y/Z */}
            <div className="space-y-1">
              <span className="text-[9.5px] text-ui-muted">{t('Position')}</span>
              <div className="grid grid-cols-3 gap-1">
                {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                  <ScrubSlider
                    key={`pos-${axis}`}
                    size="xs"
                    label={axis}
                    value={selectedItem.transform.position[idx]}
                    min={-6}
                    max={6}
                    step={0.05}
                    defaultValue={0}
                    disabled={selectedItem.locked}
                    onChange={(v) =>
                      runBatched(() => {
                        const next = [...selectedItem.transform.position] as [number, number, number];
                        next[idx] = Math.round(v * 100) / 100;
                        studio3DStoreActions.updateItemTransform(selectedItem.id, { position: next });
                      })
                    }
                    onCommit={commitBatched}
                  />
                ))}
              </div>
            </div>

            {/* Rotation X/Y/Z */}
            <div className="space-y-1">
              <span className="text-[9.5px] text-ui-muted">{t('Rotation')}</span>
              <div className="grid grid-cols-3 gap-1">
                {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                  <ScrubSlider
                    key={`rot-${axis}`}
                    size="xs"
                    label={axis}
                    unit="°"
                    value={selectedItem.transform.rotation[idx]}
                    min={-180}
                    max={180}
                    step={1}
                    defaultValue={0}
                    disabled={selectedItem.locked}
                    onChange={(v) =>
                      runBatched(() => {
                        const next = [...selectedItem.transform.rotation] as [number, number, number];
                        next[idx] = Math.round(v);
                        studio3DStoreActions.updateItemTransform(selectedItem.id, { rotation: next });
                      })
                    }
                    onCommit={commitBatched}
                  />
                ))}
              </div>
            </div>

            {/* Scale */}
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[9.5px] text-ui-muted">{t('Scale')}</span>
                <button
                  type="button"
                  onClick={() =>
                    studio3DStoreActions.updateItemTransform(selectedItem.id, {
                      uniformScale: !selectedItem.transform.uniformScale,
                    })
                  }
                  title={t('Toggle Uniform Scale Lock')}
                  className="flex items-center gap-1 text-[9.5px] text-ui-muted hover:text-ui-primary cursor-pointer"
                >
                  {selectedItem.transform.uniformScale ? (
                    <Link2 className="w-2.5 h-2.5 text-ui-accent" />
                  ) : (
                    <Unlink2 className="w-2.5 h-2.5" />
                  )}
                  <span>{selectedItem.transform.uniformScale ? t('Uniform') : t('Per Axis')}</span>
                </button>
              </div>

              {selectedItem.transform.uniformScale ? (
                <ScrubSlider
                  size="xs"
                  label={t('Size')}
                  unit="×"
                  value={selectedItem.transform.scale[0]}
                  min={0.15}
                  max={4}
                  step={0.05}
                  defaultValue={1}
                  disabled={selectedItem.locked}
                  onChange={(v) =>
                    runBatched(() => {
                      const s = Math.round(v * 100) / 100;
                      studio3DStoreActions.updateItemTransform(selectedItem.id, { scale: [s, s, s] });
                    })
                  }
                  onCommit={commitBatched}
                />
              ) : (
                <div className="grid grid-cols-3 gap-1">
                  {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                    <ScrubSlider
                      key={`scl-${axis}`}
                      size="xs"
                      label={axis}
                      value={selectedItem.transform.scale[idx]}
                      min={0.15}
                      max={4}
                      step={0.05}
                      defaultValue={1}
                      disabled={selectedItem.locked}
                      onChange={(v) =>
                        runBatched(() => {
                          const next = [...selectedItem.transform.scale] as [number, number, number];
                          next[idx] = Math.round(v * 100) / 100;
                          studio3DStoreActions.updateItemTransform(selectedItem.id, { scale: next });
                        })
                      }
                      onCommit={commitBatched}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Saved Scenes Section */}
        <SectionDisclosure
          title={t('Saved Scenes')}
          summary={savedScenes.length > 0 ? String(savedScenes.length) : undefined}
          summaryTone="muted"
          open={savedScenesOpen}
          onToggle={() => setSavedScenesOpen((v) => !v)}
          dense
        >
          <div className="flex items-center gap-1">
            <input
              type="text"
              value={newSceneName}
              onChange={(e) => setNewSceneName(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  const saved = studio3DStoreActions.saveScene(newSceneName);
                  setNewSceneName('');
                  onNotify?.(t('Saved 3D scene "{name}"', { name: saved.name }));
                }
              }}
              placeholder={t('Scene name...')}
              className="flex-1 min-w-0 h-6 px-2 rounded-ui-xs bg-ui-input border border-ui-default text-[10.5px] text-ui-primary placeholder:text-ui-muted outline-none focus:border-ui-accent"
            />
            <button
              type="button"
              data-testid="studio3d-save-scene-btn"
              onClick={() => {
                const saved = studio3DStoreActions.saveScene(newSceneName);
                setNewSceneName('');
                onNotify?.(t('Saved 3D scene "{name}"', { name: saved.name }));
              }}
              className="h-6 px-2 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[10px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
            >
              <Save className="w-3 h-3" />
              <span>{t('Save')}</span>
            </button>
          </div>

          {savedScenes.length > 0 && (
            <div className="space-y-1 max-h-[110px] overflow-y-auto">
              {savedScenes.map((sc) => (
                <div
                  key={sc.id}
                  className="flex items-center justify-between gap-1 px-2 py-1 rounded-ui-xs bg-ui-input border border-ui-subtle"
                >
                  <button
                    type="button"
                    onClick={() => {
                      studio3DStoreActions.loadSavedScene(sc.id);
                      onNotify?.(t('Loaded scene "{name}"', { name: sc.name }));
                    }}
                    className="flex-1 min-w-0 text-left text-[10.5px] text-ui-primary hover:text-ui-accent truncate cursor-pointer"
                  >
                    {sc.name}
                  </button>
                  <span className="text-[9px] font-ui-mono text-ui-muted shrink-0">
                    {sc.items.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => studio3DStoreActions.deleteSavedScene(sc.id)}
                    title={t('Delete Saved Scene')}
                    className="w-5 h-5 rounded-ui-xs flex items-center justify-center text-ui-icon-muted hover:text-ui-danger cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-2.5 h-2.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="grid grid-cols-2 gap-1 pt-0.5">
            <button
              type="button"
              onClick={onExportSceneFile}
              className="h-6 px-2 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-secondary hover:text-ui-primary flex items-center justify-center gap-1 cursor-pointer"
            >
              <Download className="w-3 h-3" />
              <span>{t('Export JSON')}</span>
            </button>
            <button
              type="button"
              onClick={onTriggerImportSceneFile}
              className="h-6 px-2 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-secondary hover:text-ui-primary flex items-center justify-center gap-1 cursor-pointer"
            >
              <FolderOpen className="w-3 h-3" />
              <span>{t('Import JSON')}</span>
            </button>
          </div>
        </SectionDisclosure>
      </div>
    );
  }

  // =========================================================================
  // TAB 2: LIGHTS (Interactive Light Sphere + Multi-Light Rig + Sky/Shadow/Bounce/Grading)
  // =========================================================================
  if (activeTab === 'lights') {
    return (
      <div data-testid="studio3d-tab-lights" className="divide-y divide-ui-subtle text-[11px]">
        {/* Top Interactive Lights Switch + Setup Preset + Add Light + Save */}
        <div className="p-2 space-y-2">
          <div className="flex items-center justify-between gap-2 px-2 py-1 rounded-ui-sm bg-ui-input border border-ui-subtle">
            <span className="text-[10.5px] font-medium text-ui-primary flex items-center gap-1.5">
              <Sun className="w-3 h-3 text-ui-accent" />
              <span>{t('Interactive Lights')}</span>
            </span>
            <ToggleSwitch
              size="xs"
              data-testid="studio3d-interactive-lights-toggle"
              checked={lighting.interactiveLights}
              onChange={(checked) => studio3DStoreActions.setInteractiveLights(checked)}
              aria-label={t('Interactive Lights')}
            />
          </div>

          {/* Preset Selector + Add Light + Save Preset + Reset */}
          <div className="flex items-center gap-1">
            <select
              aria-label={t('Lighting Setup Preset')}
              data-testid="studio3d-lighting-preset-select"
              value={isKnownLightingPreset ? lighting.activePresetId : 'custom'}
              onChange={(e) => {
                if (e.target.value && e.target.value !== 'custom') {
                  studio3DStoreActions.applyLightingPreset(e.target.value);
                }
              }}
              className="flex-1 min-w-0 h-6 px-1.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-default text-[10.5px] text-ui-primary outline-none cursor-pointer"
            >
              {!isKnownLightingPreset && (
                <option value="custom" className="bg-ui-elevated text-ui-primary">
                  {t('Custom Setup')}
                </option>
              )}
              <optgroup label={t('Studio Presets')}>
                {STUDIO_3D_LIGHTING_PRESETS.map((preset) => (
                  <option
                    key={preset.id}
                    value={preset.id}
                    className="bg-ui-elevated text-ui-primary"
                  >
                    {td(preset.label)}
                  </option>
                ))}
              </optgroup>
              {savedLightingPresets.length > 0 && (
                <optgroup label={t('Saved Setups')}>
                  {savedLightingPresets.map((sp) => (
                    <option key={sp.id} value={sp.id} className="bg-ui-elevated text-ui-primary">
                      {sp.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>

            <div ref={addLightMenuRef} className="relative shrink-0">
              <button
                type="button"
                data-testid="studio3d-add-light-btn"
                disabled={lighting.lights.length >= 8}
                onClick={() => setAddLightMenuOpen((v) => !v)}
                title={t('Add Light Source (up to 8)')}
                aria-label={t('Add Light Source')}
                className="w-6 h-6 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-icon-muted hover:text-ui-accent disabled:opacity-35 flex items-center justify-center cursor-pointer transition-colors"
              >
                <Lightbulb className="w-3 h-3" />
              </button>

              {addLightMenuOpen && (
                <div className="absolute right-0 top-7 z-30 w-32 p-1 rounded-ui-sm bg-ui-elevated border border-ui-default shadow-ui-popover space-y-0.5">
                  {(
                    [
                      { type: 'directional', label: t('+ Directional') },
                      { type: 'spot', label: t('+ Spot Light') },
                      { type: 'point', label: t('+ Point Lamp') },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.type}
                      type="button"
                      data-testid={`studio3d-add-light-${opt.type}`}
                      onClick={() => {
                        studio3DStoreActions.addLight(opt.type);
                        setAddLightMenuOpen(false);
                      }}
                      className="w-full px-2 py-1 rounded-ui-xs text-left text-[10.5px] text-ui-primary hover:bg-ui-control-hover cursor-pointer"
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => setSaveLightPresetOpen((v) => !v)}
              title={t('Save Lighting Setup Preset')}
              aria-label={t('Save Lighting Setup Preset')}
              className={`w-6 h-6 rounded-ui-xs border flex items-center justify-center cursor-pointer transition-colors shrink-0 ${
                saveLightPresetOpen
                  ? 'bg-ui-accent-subtle border-ui-accent-border text-ui-accent'
                  : 'bg-ui-control hover:bg-ui-control-hover border-ui-subtle text-ui-icon-muted hover:text-ui-primary'
              }`}
            >
              <Save className="w-3 h-3" />
            </button>

            {activeSavedLightingPreset && (
              <button
                type="button"
                data-testid="studio3d-delete-lighting-preset-btn"
                onClick={() => {
                  const deletedName = activeSavedLightingPreset.name;
                  studio3DStoreActions.deleteSavedLightingPreset(activeSavedLightingPreset.id);
                  onNotify?.(t('Deleted lighting setup "{name}"', { name: deletedName }));
                }}
                title={t('Delete Saved Setup')}
                aria-label={t('Delete Saved Setup')}
                className="w-6 h-6 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-icon-muted hover:text-ui-danger flex items-center justify-center cursor-pointer transition-colors shrink-0"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            )}

            <button
              type="button"
              onClick={() => studio3DStoreActions.resetLighting()}
              title={t('Reset Lighting')}
              aria-label={t('Reset Lighting')}
              className="w-6 h-6 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-icon-muted hover:text-ui-primary flex items-center justify-center cursor-pointer shrink-0"
            >
              <RotateCcw className="w-3 h-3" />
            </button>
          </div>

          {saveLightPresetOpen && (
            <div className="flex items-center gap-1">
              <input
                type="text"
                autoFocus
                value={newLightPresetName}
                onChange={(e) => setNewLightPresetName(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    const saved = studio3DStoreActions.saveLightingPreset(newLightPresetName);
                    setNewLightPresetName('');
                    setSaveLightPresetOpen(false);
                    onNotify?.(t('Saved lighting setup "{name}"', { name: saved.name }));
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setSaveLightPresetOpen(false);
                  }
                }}
                placeholder={t('Lighting preset name...')}
                className="flex-1 min-w-0 h-6 px-2 rounded-ui-xs bg-ui-input border border-ui-default text-[10px] text-ui-primary outline-none focus:border-ui-accent"
              />
              <button
                type="button"
                onClick={() => {
                  const saved = studio3DStoreActions.saveLightingPreset(newLightPresetName);
                  setNewLightPresetName('');
                  setSaveLightPresetOpen(false);
                  onNotify?.(t('Saved lighting setup "{name}"', { name: saved.name }));
                }}
                className="h-6 px-2 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[10px] font-medium cursor-pointer"
              >
                {t('Save')}
              </button>
            </div>
          )}

          {/* Interactive Light Sphere Pad (multi-light live shaded preview + drag-to-aim) */}
          <Studio3DLightSpherePad
            lighting={lighting}
            material={material}
            size={92}
            onSelectLight={(id) => studio3DStoreActions.selectLight(id)}
            onBeginDrag={() => studio3DStoreActions.beginHistoryBatch()}
            onEndDrag={() => studio3DStoreActions.endHistoryBatch()}
            onMoveLight={(id, azimuth, elevation, commit) =>
              studio3DStoreActions.updateLight(id, { azimuth, elevation }, commit)
            }
            onFlipHemisphere={(id) => {
              const target = lighting.lights.find((l) => l.id === id);
              if (!target) return;
              const flippedAz =
                target.azimuth >= 0 ? target.azimuth - 180 : target.azimuth + 180;
              studio3DStoreActions.updateLight(id, { azimuth: Math.round(flippedAz) }, true);
            }}
          />

          {/* Multi-Light Chips Bar */}
          <div className="flex flex-wrap items-center gap-1">
            {lighting.lights.map((light) => {
              const isSelected = light.id === selectedLight?.id;
              return (
                <div
                  key={light.id}
                  data-testid={`studio3d-light-chip-${light.id}`}
                  className={`inline-flex items-center gap-1 pl-1.5 pr-1 h-6 rounded-full border text-[10px] transition-colors ${
                    isSelected
                      ? 'bg-ui-control-active border-ui-accent-border text-ui-primary font-medium'
                      : 'bg-ui-control hover:bg-ui-control-hover border-ui-subtle text-ui-secondary'
                  } ${!light.enabled ? 'opacity-45' : ''}`}
                >
                  <button
                    type="button"
                    onClick={() => studio3DStoreActions.selectLight(light.id)}
                    onDoubleClick={() => {
                      studio3DStoreActions.selectLight(light.id);
                      startRenameLight(light.id, light.name);
                    }}
                    title={t('Click to select · Double-click to rename')}
                    className="inline-flex items-center gap-1 cursor-pointer"
                  >
                    <span
                      className="w-2.5 h-2.5 rounded-full ring-1 ring-black/40 shrink-0"
                      style={{ backgroundColor: light.color }}
                    />
                    <span className="max-w-[72px] truncate">{td(light.name, 'studio3dLight')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => studio3DStoreActions.toggleLightEnabled(light.id)}
                    title={light.enabled ? t('Mute Light') : t('Enable Light')}
                    className="w-3.5 h-3.5 rounded-full flex items-center justify-center text-ui-icon-muted hover:text-ui-primary cursor-pointer"
                  >
                    {light.enabled ? <Eye className="w-2.5 h-2.5" /> : <EyeOff className="w-2.5 h-2.5" />}
                  </button>

                  <button
                    type="button"
                    onClick={() => studio3DStoreActions.removeLight(light.id)}
                    title={t('Remove Light')}
                    aria-label={t('Remove {name}', { name: td(light.name, 'studio3dLight') })}
                    className="w-3.5 h-3.5 rounded-full flex items-center justify-center text-ui-icon-muted hover:text-ui-danger cursor-pointer"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              );
            })}

            {lighting.lights.length < 8 && (
              <button
                type="button"
                onClick={() => studio3DStoreActions.addLight('directional')}
                title={t('Quick Add Light')}
                className="w-6 h-6 rounded-full border border-dashed border-ui-default hover:border-ui-accent text-ui-icon-muted hover:text-ui-accent flex items-center justify-center cursor-pointer transition-colors"
              >
                <Plus className="w-3 h-3" />
              </button>
            )}
          </div>

          {/* Active Light Controls */}
          {selectedLight && (
            <div className="p-2 rounded-ui-sm bg-ui-input border border-ui-subtle space-y-2">
              {/* Selected Light Inline Name + Solo / Duplicate */}
              <div className="flex items-center gap-1.5">
                <span
                  className="w-2.5 h-2.5 rounded-full ring-1 ring-black/40 shrink-0"
                  style={{ backgroundColor: selectedLight.color }}
                />
                {renamingLightId === selectedLight.id ? (
                  <input
                    type="text"
                    autoFocus
                    maxLength={28}
                    data-testid="studio3d-rename-light-input"
                    aria-label={t('Rename Light')}
                    value={renamingLightValue}
                    onFocus={(e) => e.currentTarget.select?.()}
                    onChange={(e) => setRenamingLightValue(e.target.value)}
                    onBlur={commitRenameLight}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitRenameLight();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        cancelRenameLight();
                      }
                    }}
                    className="flex-1 min-w-0 h-5 px-1.5 rounded-ui-xs bg-ui-panel border border-ui-accent text-[10.5px] font-medium text-ui-primary outline-none"
                  />
                ) : (
                  <button
                    type="button"
                    data-testid="studio3d-rename-light-btn"
                    onClick={() => startRenameLight(selectedLight.id, selectedLight.name)}
                    title={t('Click to rename light')}
                    aria-label={t('Rename Light')}
                    className="flex-1 min-w-0 h-5 px-1 -mx-1 rounded-ui-xs hover:bg-ui-control-hover flex items-center gap-1 text-left cursor-text group"
                  >
                    <span className="text-[10.5px] font-medium text-ui-primary truncate">
                      {td(selectedLight.name, 'studio3dLight')}
                    </span>
                    <Pencil className="w-2.5 h-2.5 text-ui-icon-muted opacity-60 group-hover:opacity-100 shrink-0" />
                  </button>
                )}

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => studio3DStoreActions.soloLight(selectedLight.id)}
                    title={t('Solo / Unsolo Light')}
                    className="px-1.5 h-5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[9.5px] text-ui-secondary hover:text-ui-primary cursor-pointer"
                  >
                    {t('Solo')}
                  </button>
                  <button
                    type="button"
                    disabled={lighting.lights.length >= 8}
                    onClick={() => studio3DStoreActions.duplicateLight(selectedLight.id)}
                    title={t('Duplicate Light')}
                    className="w-5 h-5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-icon-muted hover:text-ui-primary disabled:opacity-35 flex items-center justify-center cursor-pointer"
                  >
                    <Copy className="w-2.5 h-2.5" />
                  </button>
                </div>
              </div>

              <SegmentedControl
                size="xs"
                fullWidth
                value={selectedLight.type}
                onChange={(type) =>
                  studio3DStoreActions.updateLight(
                    selectedLight.id,
                    {
                      type: type as Studio3DLightType,
                      intensity:
                        type === 'directional'
                          ? Math.min(5, selectedLight.intensity)
                          : Math.max(selectedLight.intensity, 6),
                    },
                    true
                  )
                }
                options={[
                  { value: 'directional', label: t('Dir') },
                  { value: 'spot', label: t('Spot') },
                  { value: 'point', label: t('Point') },
                ]}
                aria-label={t('Light Type')}
              />

              {/* Light Colour + Kelvin Temperature Presets */}
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-[10px] text-ui-muted shrink-0">{t('Light Colour')}</span>
                <div className="flex items-center gap-1">
                  {STUDIO_3D_KELVIN_PRESETS.map((kp) => (
                    <button
                      key={kp.kelvin}
                      type="button"
                      onClick={() =>
                        studio3DStoreActions.updateLight(selectedLight.id, { color: kp.hex }, true)
                      }
                      title={`${kp.label} (${kp.hex})`}
                      className="w-3.5 h-3.5 rounded-full border border-ui-default hover:scale-110 transition-transform cursor-pointer"
                      style={{ backgroundColor: kp.hex }}
                    />
                  ))}
                  <ColorSwatchInput
                    value={selectedLight.color}
                    label={t('Light Colour')}
                    testId="studio3d-light-color-input"
                    onChange={(hex) =>
                      studio3DStoreActions.updateLight(selectedLight.id, { color: hex }, true)
                    }
                  />
                </div>
              </div>

              {/* Light Sphere Style Hue + Chroma micro sliders for active light */}
              <ScrubSlider
                size="xs"
                variant="hue"
                label={t('Hue')}
                unit="°"
                value={Math.round(selectedLightHsv.h)}
                min={0}
                max={359}
                step={1}
                onChange={(h) =>
                  runBatched(() => {
                    const nextHex = hsvToHex(
                      h,
                      Math.max(0.18, selectedLightHsv.s),
                      Math.max(0.75, selectedLightHsv.v)
                    );
                    studio3DStoreActions.updateLight(selectedLight.id, { color: nextHex });
                  })
                }
                onCommit={commitBatched}
              />

              <ScrubSlider
                size="xs"
                label={t('Chroma')}
                unit="%"
                value={Math.round(selectedLightHsv.s * 100)}
                min={0}
                max={100}
                step={1}
                defaultValue={15}
                onChange={(satPct) =>
                  runBatched(() => {
                    const nextHex = hsvToHex(
                      selectedLightHsv.h,
                      satPct / 100,
                      Math.max(0.65, selectedLightHsv.v)
                    );
                    studio3DStoreActions.updateLight(selectedLight.id, { color: nextHex });
                  })
                }
                onCommit={commitBatched}
              />

              <ScrubSlider
                size="xs"
                label={t('Intensity')}
                value={selectedLight.intensity}
                min={0}
                max={selectedLight.type === 'directional' ? 8 : 22}
                step={0.05}
                defaultValue={selectedLight.type === 'directional' ? 2.6 : 12}
                onChange={(v) =>
                  runBatched(() =>
                    studio3DStoreActions.updateLight(selectedLight.id, { intensity: v })
                  )
                }
                onCommit={commitBatched}
              />

              <ScrubSlider
                size="xs"
                label={t('Rotate')}
                unit="°"
                value={selectedLight.azimuth}
                min={-180}
                max={180}
                step={1}
                defaultValue={-38}
                onChange={(v) =>
                  runBatched(() =>
                    studio3DStoreActions.updateLight(selectedLight.id, { azimuth: v })
                  )
                }
                onCommit={commitBatched}
              />

              <ScrubSlider
                size="xs"
                label={t('Height')}
                unit="°"
                value={selectedLight.elevation}
                min={-85}
                max={85}
                step={1}
                defaultValue={40}
                onChange={(v) =>
                  runBatched(() =>
                    studio3DStoreActions.updateLight(selectedLight.id, { elevation: v })
                  )
                }
                onCommit={commitBatched}
              />

              {selectedLight.type !== 'directional' && (
                <>
                  <ScrubSlider
                    size="xs"
                    label={t('Distance')}
                    value={selectedLight.distance}
                    min={1.0}
                    max={12.0}
                    step={0.1}
                    defaultValue={3.6}
                    onChange={(v) =>
                      runBatched(() =>
                        studio3DStoreActions.updateLight(selectedLight.id, { distance: v })
                      )
                    }
                    onCommit={commitBatched}
                  />
                  <ScrubSlider
                    size="xs"
                    data-testid="studio3d-light-decay-slider"
                    label={t('Falloff')}
                    value={selectedLight.decay}
                    min={0}
                    max={2.5}
                    step={0.05}
                    defaultValue={1.35}
                    onChange={(v) =>
                      runBatched(() =>
                        studio3DStoreActions.updateLight(selectedLight.id, { decay: v })
                      )
                    }
                    onCommit={commitBatched}
                  />
                </>
              )}

              {selectedLight.type === 'spot' && (
                <>
                  <ScrubSlider
                    size="xs"
                    label={t('Cone Angle')}
                    unit="°"
                    value={selectedLight.coneAngle}
                    min={10}
                    max={80}
                    step={1}
                    defaultValue={44}
                    onChange={(v) =>
                      runBatched(() =>
                        studio3DStoreActions.updateLight(selectedLight.id, { coneAngle: v })
                      )
                    }
                    onCommit={commitBatched}
                  />
                  <ScrubSlider
                    size="xs"
                    label={t('Cone Edge')}
                    value={selectedLight.coneEdge}
                    min={0}
                    max={1}
                    step={0.02}
                    defaultValue={0.55}
                    onChange={(v) =>
                      runBatched(() =>
                        studio3DStoreActions.updateLight(selectedLight.id, { coneEdge: v })
                      )
                    }
                    onCommit={commitBatched}
                  />
                </>
              )}

              <div className="flex items-center justify-between pt-0.5">
                <span className="text-[10px] text-ui-muted">{t('Cast Shadow')}</span>
                <ToggleSwitch
                  size="xs"
                  checked={selectedLight.castShadow}
                  onChange={(checked) =>
                    studio3DStoreActions.updateLight(
                      selectedLight.id,
                      { castShadow: checked },
                      true
                    )
                  }
                  aria-label={t('Cast Shadow')}
                />
              </div>
            </div>
          )}
        </div>

        {/* Shadow Section (matching Reference Image 2 + Light Sphere Shadow Tint) */}
        <SectionDisclosure
          title={t('Shadow')}
          summary={lighting.shadow.enabled ? `${Math.round(lighting.shadow.depth * 100)}%` : t('Off')}
          summaryTone={lighting.shadow.enabled ? 'accent' : 'muted'}
          open={shadowOpen}
          onToggle={() => setShadowOpen((v) => !v)}
          dense
        >
          <div className="flex items-center justify-between">
            <span className="text-[10px] text-ui-muted">{t('Enable Shadows')}</span>
            <ToggleSwitch
              size="xs"
              checked={lighting.shadow.enabled}
              onChange={(checked) => studio3DStoreActions.updateShadow({ enabled: checked }, true)}
              aria-label={t('Enable Shadows')}
            />
          </div>
          <div className="flex items-center justify-between">
            <span className="text-[10px] text-ui-muted">{t('Shadow Tint')}</span>
            <ColorSwatchInput
              value={lighting.shadow.color}
              label={t('Shadow Tint')}
              onChange={(hex) => studio3DStoreActions.updateShadow({ color: hex }, true)}
            />
          </div>
          <ScrubSlider
            size="xs"
            label={t('Tint Depth')}
            value={lighting.shadow.depth}
            min={0}
            max={1}
            step={0.02}
            defaultValue={0.24}
            onChange={(v) => runBatched(() => studio3DStoreActions.updateShadow({ depth: v }))}
            onCommit={commitBatched}
          />
          <ScrubSlider
            size="xs"
            label={t('Softness')}
            value={lighting.shadow.softness}
            min={0}
            max={6}
            step={0.1}
            defaultValue={2.4}
            onChange={(v) => runBatched(() => studio3DStoreActions.updateShadow({ softness: v }))}
            onCommit={commitBatched}
          />
          <div className="flex items-center justify-between">
            <span className="text-[10px] text-ui-muted">{t('Floor Shadow')}</span>
            <ToggleSwitch
              size="xs"
              checked={lighting.shadow.groundShadow}
              onChange={(checked) =>
                studio3DStoreActions.updateShadow({ groundShadow: checked }, true)
              }
              aria-label={t('Floor Shadow')}
            />
          </div>
          {lighting.shadow.groundShadow && (
            <ScrubSlider
              size="xs"
              data-testid="studio3d-floor-shadow-opacity-slider"
              label={t('Floor Opacity')}
              value={lighting.shadow.groundShadowOpacity}
              min={0}
              max={0.85}
              step={0.02}
              defaultValue={0.34}
              onChange={(v) =>
                runBatched(() => studio3DStoreActions.updateShadow({ groundShadowOpacity: v }))
              }
              onCommit={commitBatched}
            />
          )}
        </SectionDisclosure>

        {/* Sky & Environment Hemisphere Section (Reference Image 2) */}
        <SectionDisclosure
          title={tc('studio3d', 'Sky')}
          summary={lighting.sky.enabled ? `${Math.round(lighting.sky.intensity * 100)}%` : t('Off')}
          summaryTone={lighting.sky.enabled ? 'default' : 'muted'}
          open={skyOpen}
          onToggle={() => setSkyOpen((v) => !v)}
          dense
        >
          <div className="flex items-center justify-between">
            <span className="text-[10px] text-ui-muted">{t('Colours')}</span>
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1">
                <ColorSwatchInput
                  size="sm"
                  value={lighting.sky.skyColor}
                  label={t('Sky Colour')}
                  onChange={(hex) => studio3DStoreActions.updateSky({ skyColor: hex }, true)}
                />
                <span className="text-[9.5px] text-ui-muted">{tc('studio3d', 'Sky')}</span>
              </div>
              <div className="flex items-center gap-1">
                <ColorSwatchInput
                  size="sm"
                  value={lighting.sky.groundColor}
                  label={t('Ground Colour')}
                  onChange={(hex) => studio3DStoreActions.updateSky({ groundColor: hex }, true)}
                />
                <span className="text-[9.5px] text-ui-muted">{t('Ground')}</span>
              </div>
            </div>
          </div>

          <ScrubSlider
            size="xs"
            label={t('Intensity')}
            value={lighting.sky.intensity}
            min={0}
            max={2.5}
            step={0.05}
            defaultValue={0.55}
            onChange={(v) =>
              runBatched(() => studio3DStoreActions.updateSky({ enabled: v > 0.001, intensity: v }))
            }
            onCommit={commitBatched}
          />

          <div className="flex items-center justify-between">
            <span className="text-[10px] text-ui-muted">{t('Show sky behind model')}</span>
            <ToggleSwitch
              size="xs"
              data-testid="studio3d-show-sky-toggle"
              checked={lighting.sky.showSkyBehindModel}
              onChange={(checked) =>
                studio3DStoreActions.updateSky({ showSkyBehindModel: checked }, true)
              }
              aria-label={t('Show sky behind model')}
            />
          </div>
        </SectionDisclosure>

        {/* Bounce & Fresnel Rim Accent (Light Sphere + Reference Image 2) */}
        <SectionDisclosure
          title={t('Bounce & Rim')}
          summary={`${Math.round(lighting.bounce.intensity * 100)}%`}
          summaryTone="muted"
          open={bounceRimOpen}
          onToggle={() => setBounceRimOpen((v) => !v)}
          dense
        >
          <div className="flex items-center gap-1.5">
            <div className="flex-1 min-w-0">
              <ScrubSlider
                size="xs"
                label={t('Bounce')}
                value={lighting.bounce.intensity}
                min={0}
                max={1.8}
                step={0.02}
                defaultValue={0.32}
                onChange={(v) =>
                  runBatched(() => studio3DStoreActions.updateBounce({ intensity: v }))
                }
                onCommit={commitBatched}
              />
            </div>
            <ColorSwatchInput
              size="sm"
              value={lighting.bounce.color}
              label={t('Bounce Colour')}
              onChange={(hex) => studio3DStoreActions.updateBounce({ color: hex }, true)}
            />
          </div>

          <div className="flex items-center gap-1.5">
            <div className="flex-1 min-w-0">
              <ScrubSlider
                size="xs"
                label={t('Rim Glow')}
                value={lighting.rim.intensity}
                min={0}
                max={1.5}
                step={0.02}
                defaultValue={0.16}
                onChange={(v) => runBatched(() => studio3DStoreActions.updateRim({ intensity: v }))}
                onCommit={commitBatched}
              />
            </div>
            <ColorSwatchInput
              size="sm"
              value={lighting.rim.color}
              label={t('Rim Colour')}
              onChange={(hex) => studio3DStoreActions.updateRim({ color: hex }, true)}
            />
          </div>

          <ScrubSlider
            size="xs"
            label={t('Rim Sharpness')}
            value={lighting.rim.power}
            min={1.2}
            max={6.0}
            step={0.1}
            defaultValue={3.0}
            onChange={(v) => runBatched(() => studio3DStoreActions.updateRim({ power: v }))}
            onCommit={commitBatched}
          />
        </SectionDisclosure>

        {/* Light Sphere Tone & Value Grading */}
        <SectionDisclosure
          title={t('Exposure & Tone')}
          summary={lighting.grading.bwMode ? t('B&W') : `${lighting.grading.exposure.toFixed(2)}`}
          summaryTone={lighting.grading.bwMode ? 'accent' : 'default'}
          open={gradingOpen}
          onToggle={() => setGradingOpen((v) => !v)}
          dense
        >
          <ScrubSlider
            size="xs"
            label={t('Exposure')}
            value={lighting.grading.exposure}
            min={0.2}
            max={2.4}
            step={0.02}
            defaultValue={1.0}
            onChange={(v) => runBatched(() => studio3DStoreActions.updateGrading({ exposure: v }))}
            onCommit={commitBatched}
          />
          <ScrubSlider
            size="xs"
            label={t('Ambient')}
            value={lighting.grading.ambientIntensity}
            min={0}
            max={1.2}
            step={0.02}
            defaultValue={0.16}
            onChange={(v) =>
              runBatched(() => studio3DStoreActions.updateGrading({ ambientIntensity: v }))
            }
            onCommit={commitBatched}
          />
          <ScrubSlider
            size="xs"
            label={t('Contrast')}
            value={lighting.grading.contrast}
            min={0.5}
            max={1.9}
            step={0.02}
            defaultValue={1.08}
            onChange={(v) => runBatched(() => studio3DStoreActions.updateGrading({ contrast: v }))}
            onCommit={commitBatched}
          />
          <div className="flex items-center gap-1.5">
            <div className="flex-1 min-w-0">
              <ScrubSlider
                size="xs"
                label={t('Saturation')}
                value={lighting.grading.saturation}
                min={0}
                max={1.8}
                step={0.02}
                defaultValue={1.0}
                disabled={lighting.grading.bwMode}
                onChange={(v) =>
                  runBatched(() => studio3DStoreActions.updateGrading({ saturation: v }))
                }
                onCommit={commitBatched}
              />
            </div>
            <button
              type="button"
              data-testid="studio3d-bw-toggle"
              onClick={() => studio3DStoreActions.toggleBwMode()}
              title={t('Toggle Black & White Value Study')}
              className={`h-5 px-2 rounded-ui-xs text-[9.5px] font-ui-mono font-semibold cursor-pointer transition-colors shrink-0 ${
                lighting.grading.bwMode
                  ? 'bg-ui-accent text-ui-accent-contrast'
                  : 'bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-muted hover:text-ui-primary'
              }`}
            >
              {t('B&W')}
            </button>
          </div>
        </SectionDisclosure>
      </div>
    );
  }

  // =========================================================================
  // TAB 3: MATERIAL (Surface Presets, Skin Subsurface Scatter, Cel + Ink Lineart)
  // =========================================================================
  if (activeTab === 'material') {
    return (
      <div data-testid="studio3d-tab-material" className="divide-y divide-ui-subtle text-[11px]">
        <div className="p-2 space-y-2">
          {/* Surface Preset Pills */}
          <div className="flex items-center justify-between gap-1">
            <span className="text-[10px] font-medium uppercase tracking-wider text-ui-muted">
              {t('Surface')}
            </span>
            <button
              type="button"
              onClick={() => {
                if (effectiveMaterialScope === 'selected' && selectedItem) {
                  studio3DStoreActions.updateItemMaterialOverride(selectedItem.id, null, true);
                } else {
                  studio3DStoreActions.resetMaterial();
                }
              }}
              className="text-[9.5px] text-ui-muted hover:text-ui-primary flex items-center gap-1 cursor-pointer"
            >
              <RotateCcw className="w-2.5 h-2.5" />
              <span>{t('Reset Surface')}</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-1">
            {STUDIO_3D_MATERIAL_PRESETS.map((p) => {
              const active = material.preset === p.id && effectiveMaterialScope === 'global';
              return (
                <button
                  key={p.id}
                  type="button"
                  data-testid={`studio3d-surface-preset-${p.id}`}
                  onClick={() => {
                    setMaterialScope('global');
                    studio3DStoreActions.applyMaterialPreset(p.id);
                  }}
                  className={`flex items-center gap-1.5 px-2 py-1 rounded-ui-xs border text-left text-[10px] cursor-pointer transition-colors ${
                    active
                      ? 'bg-ui-accent-subtle border-ui-accent-border text-ui-primary font-medium'
                      : 'bg-ui-control hover:bg-ui-control-hover border-ui-subtle text-ui-secondary hover:text-ui-primary'
                  }`}
                >
                  <span
                    className="w-2.5 h-2.5 rounded-full ring-1 ring-black/35 shrink-0"
                    style={{ backgroundColor: p.swatch }}
                  />
                  <span className="truncate">{td(p.label)}</span>
                </button>
              );
            })}
          </div>

          {items.length > 1 && selectedItem && (
            <SegmentedControl
              size="xs"
              fullWidth
              value={effectiveMaterialScope}
              onChange={(v) => setMaterialScope(v as 'global' | 'selected')}
              options={[
                { value: 'global', label: t('All Models') },
                { value: 'selected', label: t('Selected Only') },
              ]}
              aria-label={t('Material Scope')}
            />
          )}

          {/* Core PBR + Skin Scatter Sliders (Reference Image 4) */}
          <div className="p-2 rounded-ui-sm bg-ui-input border border-ui-subtle space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[10px] text-ui-muted">{t('Colour')}</span>
              <ColorSwatchInput
                value={activeMaterialTarget.color}
                label={t('Surface Colour')}
                testId="studio3d-surface-color-input"
                onChange={(hex) => updateScopedMaterial({ color: hex }, true)}
              />
            </div>

            <ScrubSlider
              size="xs"
              label={t('Roughness')}
              value={activeMaterialTarget.roughness}
              min={0.04}
              max={1.0}
              step={0.01}
              defaultValue={0.5}
              onChange={(v) => runBatched(() => updateScopedMaterial({ roughness: v }))}
              onCommit={commitBatched}
            />

            <ScrubSlider
              size="xs"
              label={t('Metalness')}
              value={activeMaterialTarget.metalness}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0}
              onChange={(v) => runBatched(() => updateScopedMaterial({ metalness: v }))}
              onCommit={commitBatched}
            />

            <ScrubSlider
              size="xs"
              label={t('Specular')}
              value={activeMaterialTarget.specular}
              min={0}
              max={1.5}
              step={0.02}
              defaultValue={0.4}
              onChange={(v) => runBatched(() => updateScopedMaterial({ specular: v }))}
              onCommit={commitBatched}
            />

            <ScrubSlider
              size="xs"
              label={t('Reflection')}
              value={activeMaterialTarget.reflection}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.15}
              onChange={(v) => runBatched(() => updateScopedMaterial({ reflection: v }))}
              onCommit={commitBatched}
            />

            <div className="flex items-center gap-1.5 pt-0.5">
              <div className="flex-1 min-w-0">
                <ScrubSlider
                  size="xs"
                  label={t('Subsurface')}
                  value={activeMaterialTarget.subsurface}
                  min={0}
                  max={1}
                  step={0.02}
                  defaultValue={0.1}
                  onChange={(v) => runBatched(() => updateScopedMaterial({ subsurface: v }))}
                  onCommit={commitBatched}
                />
              </div>
              <ColorSwatchInput
                size="sm"
                value={activeMaterialTarget.scatterColor}
                label={t('Scatter Colour')}
                onChange={(hex) => updateScopedMaterial({ scatterColor: hex }, true)}
              />
            </div>

            <div className="flex items-center justify-between pt-1 border-t border-ui-subtle">
              <span className="text-[10px] text-ui-muted">{t('Keep Uploaded Textures')}</span>
              <ToggleSwitch
                size="xs"
                data-testid="studio3d-keep-textures-toggle"
                checked={material.useOriginalTextures}
                onChange={(checked) =>
                  studio3DStoreActions.updateMaterial({ useOriginalTextures: checked }, true)
                }
                aria-label={t('Keep Uploaded Textures')}
              />
            </div>
          </div>
        </div>

        {/* Cel Shading & Crisp GPU Ink Outlines (Reference Image 3) */}
        <SectionDisclosure
          title={t('Cel Shading & Ink Outline')}
          summary={
            material.celEnabled || material.outlineEnabled ? (
              <Sparkles className="w-3 h-3 text-ui-accent inline" />
            ) : (
              t('Off')
            )
          }
          summaryTone={material.celEnabled || material.outlineEnabled ? 'accent' : 'muted'}
          open={celInkOpen}
          onToggle={() => setCelInkOpen((v) => !v)}
          dense
        >
          <div className="flex items-center justify-between">
            <span className="text-[10px] text-ui-muted">{t('Cel / Toon Shading')}</span>
            <ToggleSwitch
              size="xs"
              data-testid="studio3d-cel-toggle"
              checked={material.celEnabled}
              onChange={(checked) => studio3DStoreActions.updateMaterial({ celEnabled: checked }, true)}
              aria-label={t('Cel Shading')}
            />
          </div>

          {material.celEnabled && (
            <div className="space-y-1.5 pl-1 border-l-2 border-ui-accent-border">
              <div className="flex items-center justify-between">
                <span className="text-[10px] text-ui-muted">{t('Shadow Plane Colour')}</span>
                <ColorSwatchInput
                  size="sm"
                  value={material.celShadowColor}
                  label={t('Cel Shadow Colour')}
                  onChange={(hex) => studio3DStoreActions.updateMaterial({ celShadowColor: hex }, true)}
                />
              </div>
              <ScrubSlider
                size="xs"
                label={t('Tone Bands')}
                value={material.celSteps}
                min={2}
                max={5}
                step={1}
                defaultValue={2}
                onChange={(v) =>
                  runBatched(() => studio3DStoreActions.updateMaterial({ celSteps: Math.round(v) }))
                }
                onCommit={commitBatched}
              />
              <ScrubSlider
                size="xs"
                label={t('Band Softness')}
                value={material.celSoftness}
                min={0.01}
                max={0.3}
                step={0.01}
                defaultValue={0.03}
                onChange={(v) =>
                  runBatched(() => studio3DStoreActions.updateMaterial({ celSoftness: v }))
                }
                onCommit={commitBatched}
              />
            </div>
          )}

          <div className="flex items-center justify-between pt-1">
            <span className="text-[10px] text-ui-muted">{t('Ink Lineart Outline')}</span>
            <ToggleSwitch
              size="xs"
              data-testid="studio3d-outline-toggle"
              checked={material.outlineEnabled}
              onChange={(checked) =>
                studio3DStoreActions.updateMaterial({ outlineEnabled: checked }, true)
              }
              aria-label={t('Ink Lineart Outline')}
            />
          </div>

          {material.outlineEnabled && (
            <div className="space-y-1.5 pl-1 border-l-2 border-ui-accent-border">
              <div className="flex items-center justify-between">
                <span className="text-[10px] text-ui-muted">{t('Ink Colour')}</span>
                <ColorSwatchInput
                  size="sm"
                  value={material.outlineColor}
                  label={t('Ink Colour')}
                  onChange={(hex) => studio3DStoreActions.updateMaterial({ outlineColor: hex }, true)}
                />
              </div>
              <ScrubSlider
                size="xs"
                label={t('Line Width')}
                unit="px"
                value={material.outlineWidth}
                min={0.5}
                max={3.5}
                step={0.05}
                defaultValue={1.45}
                onChange={(v) =>
                  runBatched(() => studio3DStoreActions.updateMaterial({ outlineWidth: v }))
                }
                onCommit={commitBatched}
              />
              <ScrubSlider
                size="xs"
                label={t('Crease Detail')}
                value={material.outlineSensitivity}
                min={0.1}
                max={1.5}
                step={0.05}
                defaultValue={0.72}
                onChange={(v) =>
                  runBatched(() => studio3DStoreActions.updateMaterial({ outlineSensitivity: v }))
                }
                onCommit={commitBatched}
              />
            </div>
          )}
        </SectionDisclosure>
      </div>
    );
  }

  // =========================================================================
  // TAB 4: CAMERA, BACKDROP, QUALITY & STUDIO EXPORT
  // =========================================================================
  return (
    <div data-testid="studio3d-tab-camera" className="divide-y divide-ui-subtle text-[11px]">
      <div className="p-2 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] font-medium uppercase tracking-wider text-ui-muted">
            {t('Lens & Camera')}
          </span>
          <SegmentedControl
            size="xs"
            value={camera.projection}
            onChange={(p) => studio3DStoreActions.setProjection(p)}
            options={[
              { value: 'perspective', label: t('Persp') },
              { value: 'orthographic', label: t('Ortho') },
            ]}
            aria-label={t('Camera Projection')}
          />
        </div>

        {camera.projection === 'perspective' ? (
          <ScrubSlider
            size="xs"
            data-testid="studio3d-camera-fov-slider"
            label={t('Lens ({mm}mm)', { mm: fovToFocalLengthMm(camera.fov) })}
            unit="°"
            value={camera.fov}
            min={18}
            max={90}
            step={1}
            defaultValue={38}
            onChange={(v) => runBatched(() => studio3DStoreActions.setCamera({ fov: v }))}
            onCommit={commitBatched}
          />
        ) : (
          <ScrubSlider
            size="xs"
            data-testid="studio3d-camera-ortho-zoom-slider"
            label={t('Ortho Zoom')}
            unit="×"
            value={camera.orthoZoom}
            min={0.35}
            max={4.5}
            step={0.05}
            defaultValue={1.0}
            onChange={(v) => runBatched(() => studio3DStoreActions.setCamera({ orthoZoom: v }))}
            onCommit={commitBatched}
          />
        )}

        {/* Quick Camera Angles Grid */}
        <div className="space-y-1">
          <span className="text-[9.5px] text-ui-muted">{t('Camera Angles')}</span>
          <div className="grid grid-cols-4 gap-1">
            {STUDIO_3D_CAMERA_PRESETS.map((cp) => (
              <button
                key={cp.id}
                type="button"
                data-testid={`studio3d-cam-preset-${cp.id}`}
                onClick={() => studio3DStoreActions.applyCameraPreset(cp.id)}
                className="h-6 px-1 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[9.5px] text-ui-secondary hover:text-ui-primary cursor-pointer transition-colors truncate"
              >
                {td(cp.label, '3dCam')}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-1">
          <button
            type="button"
            onClick={() => onFrameModel(selectedItem?.id)}
            className="h-6 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-secondary hover:text-ui-primary flex items-center justify-center gap-1 cursor-pointer"
          >
            <Focus className="w-3 h-3" />
            <span>{t('Frame Subject')}</span>
          </button>
          <button
            type="button"
            onClick={() => studio3DStoreActions.resetCamera()}
            className="h-6 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-secondary hover:text-ui-primary flex items-center justify-center gap-1 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            <span>{t('Reset Camera')}</span>
          </button>
        </div>
      </div>

      {/* Stage Backdrop & Quality */}
      <div className="p-2 space-y-2">
        <span className="text-[10px] font-medium uppercase tracking-wider text-ui-muted block">
          {t('Backdrop & Performance')}
        </span>

        <div className="flex items-center gap-1.5">
          <div className="flex-1 min-w-0">
            <SegmentedControl
              size="xs"
              fullWidth
              value={lighting.grading.backgroundMode}
              onChange={(mode) =>
                studio3DStoreActions.updateGrading(
                  { backgroundMode: mode as Studio3DBackgroundMode },
                  true
                )
              }
              options={[
                { value: 'vignette', label: t('Studio') },
                { value: 'solid', label: t('Flat') },
                { value: 'sky', label: tc('studio3d', 'Sky') },
                { value: 'transparent', label: t('Alpha') },
              ]}
              aria-label={t('Backdrop Style')}
            />
          </div>
          <ColorSwatchInput
            size="sm"
            value={lighting.grading.backgroundColor}
            label={t('Backdrop Colour')}
            onChange={(hex) => studio3DStoreActions.updateGrading({ backgroundColor: hex }, true)}
          />
        </div>

        <div className="flex items-center justify-between">
          <span className="text-[10px] text-ui-muted">{t('Show Floor Grid')}</span>
          <ToggleSwitch
            size="xs"
            checked={showGrid}
            onChange={(checked) => studio3DStoreActions.setShowGrid(checked)}
            aria-label={t('Show Floor Grid')}
          />
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] text-ui-muted">{t('Render Quality')}</span>
          <SegmentedControl
            size="xs"
            value={quality}
            onChange={(q) => studio3DStoreActions.setQuality(q as Studio3DQuality)}
            options={[
              { value: 'low', label: t('Low') },
              { value: 'medium', label: t('Med') },
              { value: 'high', label: t('High') },
            ]}
            aria-label={t('Render Quality')}
          />
        </div>
      </div>

      {/* Studio Integration & Export */}
      <div className="p-2 space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-medium uppercase tracking-wider text-ui-muted">
            {t('Capture & Send')}
          </span>
          <label className="flex items-center gap-1 text-[9.5px] text-ui-muted cursor-pointer">
            <input
              type="checkbox"
              checked={exportTransparent}
              onChange={(e) => setExportTransparent(e.target.checked)}
              className="accent-[var(--ui-accent)]"
            />
            <span>{t('Transparent BG')}</span>
          </label>
        </div>

        <button
          type="button"
          data-testid="studio3d-send-canvas-btn"
          disabled={!hasOpenDocument}
          onClick={() => onSendToCanvasLayer(exportTransparent)}
          className="w-full h-7 px-2 rounded-ui-sm bg-ui-accent hover:bg-ui-accent-hover disabled:opacity-40 disabled:cursor-not-allowed text-ui-accent-contrast text-[10.5px] font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
        >
          <Layers className="w-3.5 h-3.5" />
          <span>{t('Insert onto New Canvas Layer')}</span>
        </button>

        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            data-testid="studio3d-send-refs-btn"
            onClick={onSendToReferences}
            className="h-6 px-2 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-primary flex items-center justify-center gap-1 cursor-pointer transition-colors"
          >
            <ImagePlus className="w-3 h-3 text-ui-accent" />
            <span>{t('To References')}</span>
          </button>

          <button
            type="button"
            data-testid="studio3d-download-png-btn"
            onClick={() => onDownloadPng(exportTransparent)}
            className="h-6 px-2 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-primary flex items-center justify-center gap-1 cursor-pointer transition-colors"
          >
            <Camera className="w-3 h-3 text-ui-accent" />
            <span>{t('Save PNG')}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
