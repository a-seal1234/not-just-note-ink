import React, { useCallback, useRef, useState } from 'react';
import {
  BookmarkPlus,
  Check,
  Download,
  Eye,
  EyeOff,
  FlipHorizontal,
  Lock,
  Palette,
  Pencil,
  RotateCcw,
  Trash2,
  Unlock,
  Upload,
} from 'lucide-react';
import {
  BUILT_IN_WORKSPACE_PRESET_IDS,
  BuiltInWorkspacePresetId,
  StatusBarModuleId,
  WORKSPACE_PRESET_DESCRIPTIONS,
  WORKSPACE_PRESET_LABELS,
} from '../types/workspace';
import {
  useUiStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../stores';
import { IconButton, ToggleSwitch } from './ui';
import { saveFileWithDialog } from '../utils/fileSaveDialog';
import { isImeComposing, t as translateStatic, useI18n } from '../i18n';

export interface WorkspaceAndBarsTabProps {
  onNotify: (message: string) => void;
}

const ARCHETYPE_SHORT_LABELS: Record<BuiltInWorkspacePresetId, string> = {
  'default-illustration': 'Atelier Default',
  'photoshop-studio': 'Photoshop Studio',
  'clip-studio': 'Clip Studio',
  'animate-studio': 'Animate Studio',
  'toonz-studio': 'Toonz Studio',
  'manga-studio': 'Manga Studio',
  'minimalist-tablet': 'Minimalist Tablet',
};

const STATUS_BAR_MODULE_ITEMS: ReadonlyArray<{
  id: StatusBarModuleId;
  label: string;
}> = [
  { id: 'toolInfo', label: 'Tool & Stabilization' },
  { id: 'canvasInfo', label: 'Canvas Size & Color Mode' },
  { id: 'valueCheck', label: 'Value Check (B/W) Toggle' },
  { id: 'cursorCoords', label: 'Cursor Coordinates' },
  { id: 'pressureMeter', label: 'Stylus Pressure Meter' },
  { id: 'rotationZoom', label: 'Rotation & Zoom Readout' },
];

function slugifyWorkspaceName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'ink-studio-workspace';
}

async function saveWorkspaceBundleFile(fileName: string, json: string) {
  return saveFileWithDialog({
    data: json,
    suggestedName: fileName,
    mimeType: 'application/json',
    description: translateStatic('Ink Studio Workspace'),
    extensions: ['.inkworkspace', '.json'],
    category: 'workspace',
    title: translateStatic('Save Workspace As'),
  });
}

export const WorkspaceAndBarsTab: React.FC<WorkspaceAndBarsTabProps> = React.memo(
  ({ onNotify }) => {
    const { t, td } = useI18n();
    const activePreset = useWorkspaceStore((s) => s.activePreset);
    const activeSavedWorkspaceId = useWorkspaceStore((s) => s.activeSavedWorkspaceId);
    const savedWorkspaces = useWorkspaceStore((s) => s.savedWorkspaces);
    const leftHandedMode = useWorkspaceStore((s) => s.leftHandedMode);
    const workspaceLocks = useWorkspaceStore((s) => s.workspaceLocks);
    const palettesHidden = useWorkspaceStore((s) => s.palettesHidden);
    const focusHud = useWorkspaceStore((s) => s.focusHud);
    const showToolOptionsBar = useWorkspaceStore((s) => s.showToolOptionsBar);
    const showCommandBar = useWorkspaceStore((s) => s.showCommandBar);
    const showDocumentTabs = useWorkspaceStore((s) => s.showDocumentTabs);
    const showStatusBar = useWorkspaceStore((s) => s.showStatusBar);
    const quickBrushVisible = useWorkspaceStore((s) => s.quickBrushPanel.visible);
    const statusBarModules = useWorkspaceStore((s) => s.statusBarModules);
    const userName = useUiStore((s) => s.appSettings.userName);

    const [newNameDraft, setNewNameDraft] = useState('');
    const [bundleAppearance, setBundleAppearance] = useState(true);
    const [renamingId, setRenamingId] = useState<string | null>(null);
    const [renameDraft, setRenameDraft] = useState('');
    const importInputRef = useRef<HTMLInputElement>(null);

    const handleSaveNewProfile = useCallback(() => {
      const trimmed = newNameDraft.trim();
      if (!trimmed) return;
      const saved = workspaceStoreActions.saveCustomWorkspace(trimmed, {
        includeAppearance: bundleAppearance,
      });
      setNewNameDraft('');
      onNotify(
        bundleAppearance
          ? t('Saved workspace "{name}" (+ Appearance)', { name: saved.name })
          : t('Saved workspace "{name}"', { name: saved.name })
      );
    }, [bundleAppearance, newNameDraft, onNotify, t]);

    const handleCommitRename = useCallback(
      (id: string) => {
        const trimmed = renameDraft.trim();
        if (trimmed) {
          workspaceStoreActions.renameCustomWorkspace(id, trimmed);
          onNotify(t('Renamed workspace to "{name}"', { name: trimmed }));
        }
        setRenamingId(null);
        setRenameDraft('');
      },
      [onNotify, renameDraft, t]
    );

    const handleExportCurrentBundle = useCallback(
      async (profileId?: string, profileName?: string) => {
        const activeSaved = activeSavedWorkspaceId
          ? savedWorkspaces.find((ws) => ws.id === activeSavedWorkspaceId)
          : undefined;
        const resolvedName =
          profileName ||
          activeSaved?.name ||
          WORKSPACE_PRESET_LABELS[activePreset] ||
          'Custom Workspace';

        const json = workspaceStoreActions.exportWorkspaceBundleJson({
          profileId,
          name: resolvedName,
          includeAppearance: bundleAppearance,
          author: userName?.trim() || undefined,
        });
        const fileName = `${slugifyWorkspaceName(resolvedName)}.inkworkspace`;
        try {
          const res = await saveWorkspaceBundleFile(fileName, json);
          if (res.canceled) return;
          if (res.saved) {
            onNotify(t('Exported {fileName}', { fileName: res.fileName }));
          } else {
            onNotify(t('Unable to export .inkworkspace file'));
          }
        } catch {
          onNotify(t('Unable to export .inkworkspace file'));
        }
      },
      [activePreset, activeSavedWorkspaceId, bundleAppearance, onNotify, savedWorkspaces, t, userName]
    );

    const handleImportBundleFile = useCallback(
      async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        try {
          const text = await file.text();
          const result = workspaceStoreActions.importWorkspaceBundleJson(text, {
            applyNow: true,
            applyAppearance: true,
          });
          if (!result.ok) {
            onNotify(t('Import failed: {error}', { error: result.error }));
            return;
          }
          onNotify(
            result.profile.appearance
              ? t('Imported workspace "{name}" (+ Appearance)', { name: result.profile.name })
              : t('Imported workspace "{name}"', { name: result.profile.name })
          );
        } catch {
          onNotify(t('Failed to read .inkworkspace file'));
        }
      },
      [onNotify, t]
    );

    return (
      <div data-testid="appearance-workspace-tab" className="space-y-3">
        <input
          ref={importInputRef}
          type="file"
          data-testid="workspace-tab-import-input"
          accept=".inkworkspace,.json,application/json"
          onChange={handleImportBundleFile}
          className="hidden"
        />

        {/* 1. Built-In Workspace Archetypes */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10.5px] font-medium text-ui-secondary">
              {t('Workspace Archetypes')}
            </span>
            <button
              type="button"
              data-testid="workspace-tab-reset-btn"
              onClick={() => {
                workspaceStoreActions.resetWorkspace();
                onNotify(t('Workspace reset to preset defaults'));
              }}
              className="text-[9.5px] text-ui-muted hover:text-ui-primary flex items-center gap-0.5 cursor-pointer"
              title={t('Reset current workspace to factory preset defaults')}
            >
              <RotateCcw className="w-2.5 h-2.5" />
              <span>{t('Reset')}</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-1">
            {BUILT_IN_WORKSPACE_PRESET_IDS.map((presetId) => {
              const isSelected = activePreset === presetId && !activeSavedWorkspaceId;
              return (
                <button
                  key={presetId}
                  type="button"
                  data-testid={`workspace-tab-preset-${presetId}`}
                  aria-pressed={isSelected}
                  title={td(WORKSPACE_PRESET_DESCRIPTIONS[presetId])}
                  onClick={() => {
                    workspaceStoreActions.applyPreset(presetId);
                    onNotify(
                      t('Workspace: {name}', { name: td(WORKSPACE_PRESET_LABELS[presetId]) })
                    );
                  }}
                  className={`px-2 py-1.5 rounded-ui-sm border text-left transition-colors cursor-pointer flex items-center justify-between gap-1 ${
                    isSelected
                      ? 'bg-ui-control-active border-ui-accent text-ui-primary font-medium'
                      : 'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:border-ui-default hover:bg-ui-control-hover'
                  }`}
                >
                  <span className="text-[10.5px] truncate">
                    {td(ARCHETYPE_SHORT_LABELS[presetId])}
                  </span>
                  {isSelected && <Check className="w-3 h-3 text-ui-accent shrink-0" />}
                </button>
              );
            })}
          </div>
        </div>

        {/* 2. Left-Handed Workspace Mirror */}
        <div className="p-2 rounded-ui-sm bg-ui-header border border-ui-subtle">
          <div className="flex items-center gap-1.5">
            <FlipHorizontal className="w-3.5 h-3.5 text-ui-accent shrink-0" />
            <ToggleSwitch
              data-testid="workspace-tab-left-handed-toggle"
              size="xs"
              label={t('Left-Handed Mirror')}
              description={t('Swaps left & right docks + floating brush HUD edge')}
              checked={leftHandedMode}
              onChange={(checked) => {
                workspaceStoreActions.setLeftHandedMode(checked);
                onNotify(
                  checked
                    ? t('Left-Handed Workspace Mirror: ON')
                    : t('Left-Handed Workspace Mirror: OFF')
                );
              }}
            />
          </div>
        </div>

        {/* 2b. Granular Palette Locks */}
        <div data-testid="workspace-tab-locks-section" className="space-y-1.5">
          <div className="flex items-center justify-between gap-1">
            <span className="text-[10.5px] font-medium text-ui-secondary">
              {t('Palette Locks')}
            </span>
            <button
              type="button"
              data-testid="workspace-tab-lock-all-btn"
              aria-pressed={
                workspaceLocks.lockWidth && workspaceLocks.lockHeight && workspaceLocks.lockMove
              }
              onClick={() => {
                const locked = workspaceStoreActions.toggleLockAllWorkspace();
                onNotify(
                  locked ? t('All palette locks enabled') : t('All palette locks disabled')
                );
              }}
              className={`h-5 px-1.5 rounded-ui-xs border text-[9.5px] font-medium flex items-center gap-1 transition-colors cursor-pointer ${
                workspaceLocks.lockWidth && workspaceLocks.lockHeight && workspaceLocks.lockMove
                  ? 'bg-ui-control-active border-ui-accent-border text-ui-accent'
                  : 'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
            >
              {workspaceLocks.lockWidth && workspaceLocks.lockHeight && workspaceLocks.lockMove ? (
                <>
                  <Lock className="w-2.5 h-2.5" />
                  <span>{t('Unlock All')}</span>
                </>
              ) : (
                <>
                  <Unlock className="w-2.5 h-2.5" />
                  <span>{t('Lock All')}</span>
                </>
              )}
            </button>
          </div>
          <div className="p-2 rounded-ui-sm bg-ui-header border border-ui-subtle space-y-1">
            <ToggleSwitch
              data-testid="workspace-tab-lock-width"
              size="xs"
              label={t('Lock Width')}
              description={t('Freeze dock column & side-by-side split widths')}
              checked={workspaceLocks.lockWidth}
              onChange={(v) => workspaceStoreActions.setWorkspaceLock('lockWidth', v)}
            />
            <ToggleSwitch
              data-testid="workspace-tab-lock-height"
              size="xs"
              label={t('Lock Height')}
              description={t('Freeze stacked row & bottom dock heights')}
              checked={workspaceLocks.lockHeight}
              onChange={(v) => workspaceStoreActions.setWorkspaceLock('lockHeight', v)}
            />
            <ToggleSwitch
              data-testid="workspace-tab-lock-move"
              size="xs"
              label={t('Lock Position / Move')}
              description={t('Prevent accidental tab dragging or panel undocking')}
              checked={workspaceLocks.lockMove}
              onChange={(v) => workspaceStoreActions.setWorkspaceLock('lockMove', v)}
            />
          </div>
        </div>

        {/* 3. Named Custom Workspaces & .inkworkspace Bundles */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10.5px] font-medium text-ui-secondary">
              {t('Saved Workspaces')}
            </span>
            <span className="text-[9.5px] font-ui-mono tabular-nums text-ui-muted">
              {t('{count} saved', { count: savedWorkspaces.length })}
            </span>
          </div>

          {/* Save Current Form */}
          <div className="p-1.5 rounded-ui-sm bg-ui-header border border-ui-subtle space-y-1.5">
            <div className="flex items-center gap-1">
              <input
                type="text"
                data-testid="workspace-tab-save-name-input"
                aria-label={t('New Workspace Name')}
                placeholder={t('e.g. Lineart, Coloring, 3D...')}
                maxLength={48}
                value={newNameDraft}
                onChange={(e) => setNewNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleSaveNewProfile();
                  }
                }}
                className="flex-1 min-w-0 h-6 px-2 rounded-ui-xs bg-ui-input border border-ui-default text-[10.5px] text-ui-primary"
              />
              <button
                type="button"
                data-testid="workspace-tab-save-btn"
                disabled={!newNameDraft.trim()}
                onClick={handleSaveNewProfile}
                className="h-6 px-2 rounded-ui-xs bg-ui-control-active hover:bg-ui-control-hover border border-ui-accent-border text-[10px] font-medium text-ui-primary disabled:opacity-40 flex items-center gap-1 cursor-pointer shrink-0"
              >
                <BookmarkPlus className="w-3 h-3 text-ui-accent" />
                <span>{t('Save')}</span>
              </button>
            </div>
            <ToggleSwitch
              data-testid="workspace-tab-include-appearance"
              size="xs"
              label={t('Include active Appearance preset')}
              checked={bundleAppearance}
              onChange={setBundleAppearance}
            />
          </div>

          {/* Saved Profiles List */}
          {savedWorkspaces.length > 0 && (
            <div
              data-testid="workspace-saved-list"
              className="rounded-ui-sm border border-ui-subtle bg-ui-header divide-y divide-ui-subtle max-h-36 overflow-y-auto"
            >
              {savedWorkspaces.map((ws) => {
                const isActive = activeSavedWorkspaceId === ws.id;
                const isRenaming = renamingId === ws.id;
                return (
                  <div
                    key={ws.id}
                    data-testid={`workspace-saved-row-${ws.id}`}
                    className={`flex items-center gap-1 px-2 py-1 text-[10.5px] ${
                      isActive ? 'bg-ui-control-active text-ui-primary' : 'text-ui-secondary'
                    }`}
                  >
                    {isRenaming ? (
                      <input
                        type="text"
                        autoFocus
                        data-testid={`workspace-rename-input-${ws.id}`}
                        maxLength={48}
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => handleCommitRename(ws.id)}
                        onKeyDown={(e) => {
                          if (isImeComposing(e)) return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleCommitRename(ws.id);
                          } else if (e.key === 'Escape') {
                            e.stopPropagation();
                            setRenamingId(null);
                          }
                        }}
                        className="flex-1 min-w-0 h-5 px-1.5 rounded-ui-xs bg-ui-input border border-ui-focus text-[10.5px] text-ui-primary"
                      />
                    ) : (
                      <button
                        type="button"
                        data-testid={`workspace-load-btn-${ws.id}`}
                        onClick={() => {
                          workspaceStoreActions.loadCustomWorkspace(ws.id);
                          onNotify(t('Loaded workspace "{name}"', { name: ws.name }));
                        }}
                        className="flex-1 min-w-0 flex items-center gap-1.5 text-left cursor-pointer"
                      >
                        <span className={`truncate ${isActive ? 'font-medium' : ''}`}>
                          {ws.name}
                        </span>
                        {ws.appearance && (
                          <span
                            title={t('Includes bundled Appearance theme')}
                            className="text-ui-muted flex items-center shrink-0"
                          >
                            <Palette className="w-2.5 h-2.5" />
                          </span>
                        )}
                        {ws.leftHandedMode && (
                          <span className="text-[9px] font-ui-mono text-ui-accent shrink-0">
                            {t('LH')}
                          </span>
                        )}
                        {isActive && <Check className="w-3 h-3 text-ui-accent shrink-0 ml-auto" />}
                      </button>
                    )}

                    {!isRenaming && (
                      <div className="flex items-center gap-0.5 shrink-0">
                        <IconButton
                          size="xs"
                          icon={<Pencil className="w-2.5 h-2.5" />}
                          title={t('Rename "{name}"', { name: ws.name })}
                          onClick={() => {
                            setRenamingId(ws.id);
                            setRenameDraft(ws.name);
                          }}
                        />
                        <IconButton
                          size="xs"
                          icon={<Download className="w-2.5 h-2.5" />}
                          title={t('Export "{name}" as .inkworkspace', { name: ws.name })}
                          onClick={() => handleExportCurrentBundle(ws.id, ws.name)}
                        />
                        <IconButton
                          size="xs"
                          data-testid={`workspace-delete-btn-${ws.id}`}
                          icon={<Trash2 className="w-2.5 h-2.5 text-ui-danger" />}
                          title={t('Delete "{name}"', { name: ws.name })}
                          onClick={() => {
                            workspaceStoreActions.deleteCustomWorkspace(ws.id);
                            onNotify(t('Deleted workspace "{name}"', { name: ws.name }));
                          }}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Export / Import .inkworkspace Buttons */}
          <div className="grid grid-cols-2 gap-1">
            <IconButton
              data-testid="workspace-tab-export-btn"
              size="xs"
              variant="subtle"
              icon={<Download className="w-3 h-3" />}
              label={t('Export .inkworkspace')}
              onClick={() => handleExportCurrentBundle()}
              className="w-full"
            />
            <IconButton
              data-testid="workspace-tab-import-btn"
              size="xs"
              variant="subtle"
              icon={<Upload className="w-3 h-3" />}
              label={t('Import .inkworkspace')}
              onClick={() => importInputRef.current?.click()}
              className="w-full"
            />
          </div>
        </div>

        {/* 4. Focus Mode (Tab) HUD Builder */}
        <div data-testid="focus-mode-builder-section" className="space-y-1.5">
          <div className="flex items-center justify-between gap-1">
            <span className="text-[10.5px] font-medium text-ui-secondary flex items-center gap-1.5">
              <span>{t('Focus Mode (Tab)')}</span>
              {focusHud.preset === 'custom' && (
                <span className="px-1 py-[0.5px] rounded-ui-xs bg-ui-input border border-ui-subtle text-[9px] font-ui-mono text-ui-muted">
                  {t('Custom')}
                </span>
              )}
            </span>

            <button
              type="button"
              data-testid="focus-builder-preview-btn"
              aria-pressed={palettesHidden}
              onClick={() => {
                const next = workspaceStoreActions.togglePalettesHidden();
                onNotify(
                  next
                    ? t('Focus Mode Preview: ON (Tab to exit)')
                    : t('Focus Mode Preview: OFF')
                );
              }}
              className={`h-5 px-1.5 rounded-ui-xs border text-[9.5px] font-medium flex items-center gap-1 transition-colors cursor-pointer ${
                palettesHidden
                  ? 'bg-ui-control-active border-ui-accent-border text-ui-accent'
                  : 'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
              title={t('Toggle live Focus Mode preview')}
            >
              {palettesHidden ? (
                <>
                  <Eye className="w-2.5 h-2.5" />
                  <span>{t('Exit Focus')}</span>
                </>
              ) : (
                <>
                  <EyeOff className="w-2.5 h-2.5" />
                  <span>{t('Preview Focus')}</span>
                </>
              )}
            </button>
          </div>

          {/* Focus Presets: Atelier HUD vs Pure Canvas */}
          <div className="grid grid-cols-2 gap-1">
            <button
              type="button"
              data-testid="focus-builder-preset-atelier-hud"
              aria-pressed={focusHud.preset === 'atelier-hud'}
              onClick={() => {
                workspaceStoreActions.applyFocusHudPreset('atelier-hud');
                onNotify(t('Focus Mode Preset: Atelier HUD'));
              }}
              className={`px-2 py-1 rounded-ui-sm border text-left transition-colors cursor-pointer flex items-center justify-between gap-1 ${
                focusHud.preset === 'atelier-hud'
                  ? 'bg-ui-control-active border-ui-accent text-ui-primary font-medium'
                  : 'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:border-ui-default hover:bg-ui-control-hover'
              }`}
            >
              <span className="text-[10.5px] truncate">{t('Atelier HUD')}</span>
              {focusHud.preset === 'atelier-hud' && (
                <Check className="w-3 h-3 text-ui-accent shrink-0" />
              )}
            </button>
            <button
              type="button"
              data-testid="focus-builder-preset-pure-canvas"
              aria-pressed={focusHud.preset === 'pure-canvas'}
              onClick={() => {
                workspaceStoreActions.applyFocusHudPreset('pure-canvas');
                onNotify(t('Focus Mode Preset: Pure Canvas'));
              }}
              className={`px-2 py-1 rounded-ui-sm border text-left transition-colors cursor-pointer flex items-center justify-between gap-1 ${
                focusHud.preset === 'pure-canvas'
                  ? 'bg-ui-control-active border-ui-accent text-ui-primary font-medium'
                  : 'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:border-ui-default hover:bg-ui-control-hover'
              }`}
            >
              <span className="text-[10.5px] truncate">{t('Pure Canvas')}</span>
              {focusHud.preset === 'pure-canvas' && (
                <Check className="w-3 h-3 text-ui-accent shrink-0" />
              )}
            </button>
          </div>

          {/* Individual Focus Micro-HUD Toggles */}
          <div className="p-2 rounded-ui-sm bg-ui-header border border-ui-subtle space-y-1">
            <ToggleSwitch
              data-testid="focus-builder-toggle-tool-rail"
              size="xs"
              label={t('Floating Tool Rail')}
              checked={focusHud.showToolRail}
              onChange={(v) => workspaceStoreActions.updateFocusHud({ showToolRail: v })}
            />
            <ToggleSwitch
              data-testid="focus-builder-toggle-brush-sliders"
              size="xs"
              label={t('Brush Sliders HUD')}
              checked={focusHud.showBrushSlidersHud}
              onChange={(v) => workspaceStoreActions.updateFocusHud({ showBrushSlidersHud: v })}
            />
            <ToggleSwitch
              data-testid="focus-builder-toggle-quick-dock"
              size="xs"
              label={t('Quick Action Dock')}
              checked={focusHud.showQuickActionDock}
              onChange={(v) => workspaceStoreActions.updateFocusHud({ showQuickActionDock: v })}
            />
            <ToggleSwitch
              data-testid="focus-builder-toggle-color-wheel"
              size="xs"
              label={t('Floating Color Wheel')}
              checked={focusHud.showFloatingColorWheel}
              onChange={(v) => workspaceStoreActions.updateFocusHud({ showFloatingColorWheel: v })}
            />
            <ToggleSwitch
              data-testid="focus-builder-toggle-quick-brushes"
              size="xs"
              label={t('Keep Quick Brush Panel')}
              checked={focusHud.keepQuickBrushPanel}
              onChange={(v) => workspaceStoreActions.updateFocusHud({ keepQuickBrushPanel: v })}
            />
            <div className="my-1 border-t border-ui-subtle" />
            <ToggleSwitch
              data-testid="focus-builder-toggle-hide-header"
              size="xs"
              label={t('Hide Top Header Bar')}
              checked={focusHud.hideHeaderInFocus}
              onChange={(v) => workspaceStoreActions.updateFocusHud({ hideHeaderInFocus: v })}
            />
            <ToggleSwitch
              data-testid="focus-builder-toggle-auto-fade"
              size="xs"
              label={t('Auto-Fade While Drawing')}
              description={t('Dims floating HUDs during active strokes')}
              checked={focusHud.autoFadeWhileDrawing}
              onChange={(v) => workspaceStoreActions.updateFocusHud({ autoFadeWhileDrawing: v })}
            />
            <div className="pt-1">
              <button
                type="button"
                data-testid="focus-builder-reset-positions-btn"
                onClick={() => {
                  workspaceStoreActions.resetFocusHudPositions();
                  onNotify(t('Focus HUD positions reset'));
                }}
                className="w-full h-6 px-2 rounded-ui-xs bg-ui-input hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-secondary hover:text-ui-primary flex items-center justify-center gap-1 transition-colors cursor-pointer"
              >
                <RotateCcw className="w-2.5 h-2.5" />
                <span>{t('Reset HUD Positions')}</span>
              </button>
            </div>
          </div>
        </div>

        {/* 5. Workspace Bars Visibility */}
        <div className="space-y-1">
          <span className="text-[10.5px] font-medium text-ui-secondary block">
            {t('Bars & Chrome')}
          </span>
          <div className="p-2 rounded-ui-sm bg-ui-header border border-ui-subtle space-y-1">
            <ToggleSwitch
              data-testid="workspace-bar-tool-options"
              size="xs"
              label={t('Contextual Tool Options Bar')}
              checked={showToolOptionsBar}
              onChange={(v) => workspaceStoreActions.setShowToolOptionsBar(v)}
            />
            <ToggleSwitch
              data-testid="workspace-bar-command"
              size="xs"
              label={t('Command Bar')}
              checked={showCommandBar}
              onChange={(v) => workspaceStoreActions.setShowCommandBar(v)}
            />
            <ToggleSwitch
              data-testid="workspace-bar-doc-tabs"
              size="xs"
              label={t('Document Tab Bar')}
              checked={showDocumentTabs}
              onChange={(v) => workspaceStoreActions.setShowDocumentTabs(v)}
            />
            <ToggleSwitch
              data-testid="workspace-bar-status"
              size="xs"
              label={t('Status Bar')}
              checked={showStatusBar}
              onChange={(v) => workspaceStoreActions.setShowStatusBar(v)}
            />
            <ToggleSwitch
              data-testid="workspace-bar-quick-brushes"
              size="xs"
              label={t('Quick-Access Brush Panel')}
              checked={quickBrushVisible}
              onChange={(v) => workspaceStoreActions.setQuickBrushPanelVisible(v)}
            />
          </div>
        </div>

        {/* 5. Status Bar Modules */}
        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[10.5px] font-medium text-ui-secondary">
              {t('Status Bar Modules')}
            </span>
            <button
              type="button"
              data-testid="statusbar-modules-reset-btn"
              onClick={() => workspaceStoreActions.resetStatusBarModules()}
              className="text-[9.5px] text-ui-muted hover:text-ui-primary cursor-pointer"
            >
              {t('Show all')}
            </button>
          </div>
          <div
            className={`p-2 rounded-ui-sm bg-ui-header border border-ui-subtle space-y-1 transition-opacity ${
              showStatusBar ? 'opacity-100' : 'opacity-45'
            }`}
          >
            {STATUS_BAR_MODULE_ITEMS.map((item) => (
              <ToggleSwitch
                key={item.id}
                data-testid={`statusbar-mod-${item.id}`}
                size="xs"
                label={t(item.label)}
                disabled={!showStatusBar}
                checked={statusBarModules[item.id]}
                onChange={(checked) => workspaceStoreActions.setStatusBarModule(item.id, checked)}
              />
            ))}
          </div>
        </div>
      </div>
    );
  }
);
WorkspaceAndBarsTab.displayName = 'WorkspaceAndBarsTab';
