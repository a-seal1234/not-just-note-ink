import React, { useState, useRef, useEffect, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  Save,
  Undo2,
  Redo2,
  FlipHorizontal,
  FlipVertical,
  Eraser,
  Layers,
  Plus,
  Copy,
  Scaling,
  X,
  Maximize2,
  RotateCcw,
  ArrowLeftRight,
  EyeOff,
  Eye,
  SlidersHorizontal,
  LayoutGrid,
  ChevronDown,
  ChevronUp,
  Check,
  Sparkles,
  Star,
  Contrast,
  BookmarkPlus,
  Trash2,
  PanelTop,
  Pipette,
  Lasso,
  Expand,
  Lock,
  Unlock,
  Hand,
} from 'lucide-react';
import {
  BUILT_IN_WORKSPACE_PRESET_IDS,
  COMMAND_CATALOG,
  CommandActionId,
  WORKSPACE_PRESET_LABELS,
} from '../types/workspace';
import { HEADER_BUTTONS, getPresetDefaultToolOptionsBar } from '../utils/workspacePresets';
import { ToolType } from '../types/editor';
import { ThemePreset } from '../types/settings';
import { isTauriEnvironment } from '../hooks/useMultiplayer';
import {
  toolStoreActions,
  uiStoreActions,
  useToolStore,
  useUiStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../stores';
import {
  readSymmetryRulerState,
  updateSymmetryRulerState,
  useSymmetryRulerState,
} from '../utils/symmetryRuler';
import { isImeComposing, t as translate, useI18n } from '../i18n';

export const SymmetryIcon: React.FC<{ className?: string }> = ({
  className = 'w-3.5 h-3.5 shrink-0',
}) => (
  <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
    <path
      d="M8 2v2M8 6.5v3M8 12v2"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
    <path
      d="M5.5 4.25L2.25 8l3.25 3.75V4.25z"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinejoin="round"
    />
    <path
      d="M10.5 4.25L13.75 8l-3.25 3.75V4.25z"
      fill="currentColor"
      fillOpacity="0.3"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinejoin="round"
    />
  </svg>
);

export async function toggleAppFullscreen(): Promise<void> {
  try {
    if (isTauriEnvironment()) {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const appWindow = getCurrentWindow();
      const current = await appWindow.isFullscreen();
      await appWindow.setFullscreen(!current);
    } else if (typeof document !== 'undefined') {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen?.().catch(() => {});
      } else {
        await document.exitFullscreen?.().catch(() => {});
      }
    }
  } catch {
    // Ignore unsupported fullscreen environments
  }
}

export interface WorkspaceCommandHandlers {
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onSave?: () => void;
  onSaveIncremental?: () => void;
  onSaveAs?: () => void;
  onNewLayer?: () => void;
  onDuplicateLayer?: () => void;
  onClearLayer?: () => void;
  onMergeDown?: () => void;
  onFlipHorizontal?: () => void;
  onFlipVertical?: () => void;
  flipX?: boolean;
  flipY?: boolean;
  onToggleValueCheck?: () => void;
  valueCheckEnabled?: boolean;
  onResetZoom?: () => void;
  onResetZoomTo100?: () => void;
  onResetRotation?: () => void;
  onTransform?: () => void;
  onDeselect?: () => void;
  onSwapColors?: () => void;
  onToggleTransparentColor?: () => void;
  onToggleFullscreen?: () => void;
  hasOpenDocument: boolean;
}

export function renderCommandIcon(id: CommandActionId, palettesHidden = false): React.ReactNode {
  const cls = 'w-3.5 h-3.5 shrink-0';
  switch (id) {
    case 'save':
    case 'save-as':
      return <Save className={cls} />;
    case 'save-incremental':
      return (
        <span className="relative inline-flex items-center justify-center shrink-0">
          <Save className={cls} />
          <span
            aria-hidden="true"
            className="absolute -bottom-0.5 -right-1 text-[8px] font-bold leading-none text-ui-accent bg-ui-input rounded-full px-[1px]"
          >
            +
          </span>
        </span>
      );
    case 'undo':
      return <Undo2 className={cls} />;
    case 'redo':
      return <Redo2 className={cls} />;
    case 'flip-h':
      return <FlipHorizontal className={cls} />;
    case 'flip-v':
      return <FlipVertical className={cls} />;
    case 'value-check':
      return <Contrast className={cls} />;
    case 'clear-layer':
      return <Eraser className={cls} />;
    case 'merge-down':
      return <Layers className={cls} />;
    case 'new-layer':
      return <Plus className={cls} />;
    case 'duplicate-layer':
      return <Copy className={cls} />;
    case 'transform':
      return <Scaling className={cls} />;
    case 'deselect':
      return <X className={cls} />;
    case 'reset-zoom':
      return <Maximize2 className={cls} />;
    case 'zoom-100':
      return <span className="text-[9px] font-ui-mono tabular-nums font-bold leading-none tracking-tighter">1:1</span>;
    case 'reset-rotation':
      return <RotateCcw className={cls} />;
    case 'swap-colors':
      return <ArrowLeftRight className={cls} />;
    case 'transparent-ink':
      return <Sparkles className={cls} />;
    case 'eyedropper':
      return <Pipette className={cls} />;
    case 'selection':
      return <Lasso className={cls} />;
    case 'symmetry':
      return <SymmetryIcon className={cls} />;
    case 'fullscreen':
      return <Expand className={cls} />;
    case 'toggle-palettes':
      return palettesHidden ? <Eye className={cls} /> : <EyeOff className={cls} />;
    case 'toggle-quick-brushes':
      return <Star className={cls} />;
    case 'toggle-finger-tools':
      return <Hand className={cls} />;
    default:
      return <Sparkles className={cls} />;
  }
}

export function executeWorkspaceCommand(
  id: CommandActionId,
  handlers: WorkspaceCommandHandlers
): void {
  switch (id) {
    case 'undo':
      if (handlers.canUndo) handlers.onUndo();
      break;
    case 'redo':
      if (handlers.canRedo) handlers.onRedo();
      break;
    case 'save':
      handlers.onSave?.();
      break;
    case 'save-incremental':
      handlers.onSaveIncremental?.();
      break;
    case 'save-as':
      handlers.onSaveAs?.();
      break;
    case 'new-layer':
      handlers.onNewLayer?.();
      break;
    case 'duplicate-layer':
      handlers.onDuplicateLayer?.();
      break;
    case 'clear-layer':
      handlers.onClearLayer?.();
      break;
    case 'merge-down':
      handlers.onMergeDown?.();
      break;
    case 'flip-h':
      handlers.onFlipHorizontal?.();
      break;
    case 'flip-v':
      handlers.onFlipVertical?.();
      break;
    case 'value-check':
      handlers.onToggleValueCheck?.();
      break;
    case 'reset-zoom':
      handlers.onResetZoom?.();
      break;
    case 'zoom-100':
      handlers.onResetZoomTo100?.();
      break;
    case 'reset-rotation':
      handlers.onResetRotation?.();
      break;
    case 'transform':
      handlers.onTransform?.();
      break;
    case 'deselect':
      handlers.onDeselect?.();
      break;
    case 'swap-colors':
      handlers.onSwapColors?.();
      break;
    case 'transparent-ink':
      handlers.onToggleTransparentColor?.();
      break;
    case 'eyedropper':
      toolStoreActions.selectTool('pipette');
      break;
    case 'selection':
      toolStoreActions.selectTool('select-lasso');
      break;
    case 'symmetry': {
      const current = readSymmetryRulerState();
      const isActive = current.enabled && current.mode !== 'off';
      const next = updateSymmetryRulerState({ enabled: !isActive }, current);
      uiStoreActions.showToast(
        next.enabled
          ? translate('Symmetry Ruler: ON ({mode})', { mode: next.mode })
          : translate('Symmetry Ruler: OFF')
      );
      break;
    }
    case 'fullscreen':
      if (handlers.onToggleFullscreen) {
        handlers.onToggleFullscreen();
      } else {
        void toggleAppFullscreen();
      }
      break;
    case 'toggle-palettes':
      workspaceStoreActions.togglePalettesHidden();
      break;
    case 'toggle-quick-brushes':
      workspaceStoreActions.toggleQuickBrushPanelVisible();
      break;
    case 'toggle-finger-tools': {
      const enabled = uiStoreActions.toggleUseToolsWithFinger();
      uiStoreActions.showToast(
        enabled ? translate('Use tools with finger: ON') : translate('Use tools with finger: OFF')
      );
      break;
    }
  }
}

export function isCommandDisabled(
  id: CommandActionId,
  handlers: WorkspaceCommandHandlers
): boolean {
  if (
    id === 'toggle-palettes' ||
    id === 'toggle-quick-brushes' ||
    id === 'toggle-finger-tools' ||
    id === 'swap-colors' ||
    id === 'transparent-ink' ||
    id === 'eyedropper' ||
    id === 'selection' ||
    id === 'fullscreen'
  ) {
    return false;
  }
  if (!handlers.hasOpenDocument) return true;
  if (id === 'undo') return !handlers.canUndo;
  if (id === 'redo') return !handlers.canRedo;
  return false;
}

export function isCommandActive(
  id: CommandActionId,
  handlers: WorkspaceCommandHandlers,
  palettesHidden: boolean,
  quickBrushPanelVisible?: boolean,
  activeTool?: ToolType
): boolean {
  if (id === 'flip-h') return Boolean(handlers.flipX);
  if (id === 'flip-v') return Boolean(handlers.flipY);
  if (id === 'value-check') return Boolean(handlers.valueCheckEnabled);
  if (id === 'toggle-palettes') return palettesHidden;
  if (id === 'toggle-quick-brushes') {
    return quickBrushPanelVisible ?? useWorkspaceStore.getState().quickBrushPanel.visible;
  }
  if (id === 'toggle-finger-tools') {
    return useUiStore.getState().appSettings.touchGestures.useToolsWithFinger;
  }
  if (id === 'eyedropper') {
    return (activeTool ?? useToolStore.getState().tool) === 'pipette';
  }
  if (id === 'selection') {
    const tool = activeTool ?? useToolStore.getState().tool;
    return (
      tool === 'select-lasso' ||
      tool === 'select-rect' ||
      tool === 'select-wand' ||
      tool === 'select-pen' ||
      tool === 'select-eraser'
    );
  }
  if (id === 'symmetry') {
    const sym = readSymmetryRulerState();
    return sym.enabled && sym.mode !== 'off';
  }
  return false;
}

interface CommandBarPopoverProps {
  anchorRef: React.RefObject<HTMLElement | null>;
  popoverRef: React.RefObject<HTMLDivElement | null>;
  width: number;
  className: string;
  testId: string;
  children: React.ReactNode;
}

/**
 * A menu hanging below its button in the top bar. It renders into `document.body`, because the
 * top bar clips everything that sticks out of it.
 */
const CommandBarPopover: React.FC<CommandBarPopoverProps> = ({
  anchorRef,
  popoverRef,
  width,
  className,
  testId,
  children,
}) => {
  const [pos, setPos] = useState({ top: 36, left: 8 });

  useLayoutEffect(() => {
    const place = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect) return;
      setPos({
        top: Math.round(rect.bottom + 4),
        left: Math.round(Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))),
      });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchorRef, width]);

  return createPortal(
    <div
      ref={popoverRef}
      data-testid={testId}
      data-native-occluder="true"
      style={{ top: pos.top, left: pos.left, width }}
      className={`fixed max-h-[calc(100vh-44px)] overflow-y-auto rounded-ui-md shadow-ui-popover z-[9998] text-[11px] bg-ui-elevated border border-ui-default text-ui-primary select-none ${className}`}
    >
      {children}
    </div>,
    document.body
  );
};

interface CommandBarProps {
  handlers: WorkspaceCommandHandlers;
  themePreset?: ThemePreset;
}

export const CommandBar: React.FC<CommandBarProps> = React.memo(({
  handlers,
  themePreset: _themePreset = 'modern',
}) => {
  const { t, td } = useI18n();
  const commandBarIds = useWorkspaceStore((s) => s.commandBarIds);
  const headerButtonIds = useWorkspaceStore((s) => s.headerButtonIds);
  const showCommandBar = useWorkspaceStore((s) => s.showCommandBar);
  const activePreset = useWorkspaceStore((s) => s.activePreset);
  const activeSavedWorkspaceId = useWorkspaceStore((s) => s.activeSavedWorkspaceId);
  const savedWorkspaces = useWorkspaceStore((s) => s.savedWorkspaces);
  const leftHandedMode = useWorkspaceStore((s) => s.leftHandedMode);
  const workspaceLocks = useWorkspaceStore((s) => s.workspaceLocks);
  const showToolOptionsBar = useWorkspaceStore((s) => s.showToolOptionsBar);
  const palettesHidden = useWorkspaceStore((s) => s.palettesHidden);
  const quickBrushPanelVisible = useWorkspaceStore((s) => s.quickBrushPanel.visible);
  // Subscribe so the toggle-finger-tools & symmetry pills reflect live changes immediately
  useUiStore((s) => s.appSettings.touchGestures.useToolsWithFinger);
  useSymmetryRulerState();

  const [isCustomizeOpen, setIsCustomizeOpen] = useState(false);
  const [isPresetMenuOpen, setIsPresetMenuOpen] = useState(false);
  const [isSaveFormOpen, setIsSaveFormOpen] = useState(false);
  const [saveNameDraft, setSaveNameDraft] = useState('');
  const customizeRef = useRef<HTMLDivElement>(null);
  const presetRef = useRef<HTMLDivElement>(null);
  const customizePopoverRef = useRef<HTMLDivElement>(null);
  const presetPopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isCustomizeOpen && !isPresetMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const isOutside = (...refs: React.RefObject<HTMLDivElement | null>[]) =>
        refs.every((ref) => !ref.current?.contains(target));
      if (isCustomizeOpen && isOutside(customizeRef, customizePopoverRef)) {
        setIsCustomizeOpen(false);
      }
      if (isPresetMenuOpen && isOutside(presetRef, presetPopoverRef)) {
        setIsPresetMenuOpen(false);
        setIsSaveFormOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        setIsCustomizeOpen(false);
        setIsPresetMenuOpen(false);
        setIsSaveFormOpen(false);
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKey);
    };
  }, [isCustomizeOpen, isPresetMenuOpen]);

  const catalogById = React.useMemo(() => {
    const map = new Map(COMMAND_CATALOG.map((c) => [c.id, c]));
    return map;
  }, []);

  const activeSavedProfile = React.useMemo(
    () =>
      activeSavedWorkspaceId
        ? savedWorkspaces.find((ws) => ws.id === activeSavedWorkspaceId) ?? null
        : null,
    [activeSavedWorkspaceId, savedWorkspaces]
  );

  const anyLockActive =
    workspaceLocks.lockWidth || workspaceLocks.lockHeight || workspaceLocks.lockMove;
  const allLocksActive =
    workspaceLocks.lockWidth && workspaceLocks.lockHeight && workspaceLocks.lockMove;

  const activePresetDisplayLabel = activeSavedProfile
    ? activeSavedProfile.name
    : td(WORKSPACE_PRESET_LABELS[activePreset]);

  const handleCommitSaveWorkspace = () => {
    const name = saveNameDraft.trim();
    if (!name) return;
    const saved = workspaceStoreActions.saveCustomWorkspace(name);
    setSaveNameDraft('');
    setIsSaveFormOpen(false);
    uiStoreActions.showToast(t('Saved workspace "{name}"', { name: saved.name }));
  };

  return (
    <div
      data-testid="command-bar"
      className="flex items-center gap-1 min-w-0"
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      {/* Customizable Command Buttons */}
      {showCommandBar && (
        <div className="flex items-center gap-0.5 px-1 h-6 rounded-ui-sm overflow-x-auto no-scrollbar bg-ui-input">
          {commandBarIds.map((cmdId) => {
            const entry = catalogById.get(cmdId);
            if (!entry) return null;
            const disabled = isCommandDisabled(cmdId, handlers);
            const active = isCommandActive(cmdId, handlers, palettesHidden, quickBrushPanelVisible);
            const cmdLabel = td(entry.label);

            return (
              <button
                key={cmdId}
                type="button"
                disabled={disabled}
                onClick={() => executeWorkspaceCommand(cmdId, handlers)}
                title={`${cmdLabel}${entry.shortcut ? ` (${entry.shortcut})` : ''}`}
                aria-label={cmdLabel}
                aria-pressed={active || undefined}
                className={`w-5 h-5 rounded-ui-xs flex items-center justify-center transition-colors shrink-0 ${
                  disabled
                    ? 'opacity-35 cursor-not-allowed text-ui-disabled'
                    : active
                    ? 'bg-ui-control-active text-ui-accent cursor-pointer'
                    : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer'
                }`}
              >
                {renderCommandIcon(cmdId, palettesHidden)}
              </button>
            );
          })}

          {/* Customize Command Bar Button */}
          <div className="relative" ref={customizeRef}>
            <button
              type="button"
              onClick={() => {
                setIsPresetMenuOpen(false);
                setIsCustomizeOpen((v) => !v);
              }}
              title={t('Customize Command Bar')}
              aria-label={t('Customize Command Bar')}
              className={`w-5 h-5 rounded-ui-xs flex items-center justify-center transition-colors cursor-pointer ${
                isCustomizeOpen
                  ? 'bg-ui-control-active text-ui-accent'
                  : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
            >
              <SlidersHorizontal className="w-3 h-3" />
            </button>

            {isCustomizeOpen && (
              <CommandBarPopover
                anchorRef={customizeRef}
                popoverRef={customizePopoverRef}
                width={256}
                className="p-2"
                testId="command-bar-customize-menu"
              >
                <div className="flex items-center justify-between pb-1.5 mb-1.5 border-b border-ui-subtle">
                  <span className="font-medium text-xs">{t('Command Bar')}</span>
                  <button
                    type="button"
                    onClick={() => workspaceStoreActions.resetCommandBar()}
                    className="text-[10px] text-ui-muted hover:text-ui-primary cursor-pointer"
                  >
                    {t('Reset')}
                  </button>
                </div>

                {/* Active order */}
                {commandBarIds.length > 0 && (
                  <div className="mb-2 space-y-0.5 max-h-32 overflow-y-auto">
                    <div className="text-[10px] uppercase tracking-wider text-ui-muted px-1 mb-0.5 tabular-nums">
                      {t('Pinned ({count})', { count: commandBarIds.length })}
                    </div>
                    {commandBarIds.map((cid, idx) => {
                      const entry = catalogById.get(cid);
                      if (!entry) return null;
                      return (
                        <div
                          key={cid}
                          className="flex items-center justify-between gap-1 px-1.5 py-0.5 rounded-ui-xs bg-ui-input border border-ui-subtle"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            {renderCommandIcon(cid)}
                            <span className="truncate">{td(entry.label)}</span>
                          </div>
                          <div className="flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => workspaceStoreActions.moveCommandBarItem(cid, -1)}
                              className="p-0.5 text-ui-muted hover:text-ui-primary disabled:opacity-25 cursor-pointer"
                              title={t('Move left')}
                            >
                              <ChevronUp className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === commandBarIds.length - 1}
                              onClick={() => workspaceStoreActions.moveCommandBarItem(cid, 1)}
                              className="p-0.5 text-ui-muted hover:text-ui-primary disabled:opacity-25 cursor-pointer"
                              title={t('Move right')}
                            >
                              <ChevronDown className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => workspaceStoreActions.toggleCommandBarItem(cid)}
                              className="p-0.5 text-ui-muted hover:text-ui-danger cursor-pointer"
                              title={t('Remove')}
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Optional buttons on the right side of the top bar */}
                <div className="text-[10px] uppercase tracking-wider text-ui-muted px-1 mb-0.5">
                  {t('Right Side Buttons')}
                </div>
                <div className="mb-2 grid grid-cols-1 gap-0.5">
                  {HEADER_BUTTONS.map((entry) => {
                    const shown = headerButtonIds.includes(entry.id);
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        data-testid={`header-button-toggle-${entry.id}`}
                        aria-pressed={shown}
                        onClick={() => workspaceStoreActions.toggleHeaderButton(entry.id)}
                        className={`w-full flex items-center justify-between gap-2 px-1.5 py-0.5 rounded-ui-xs text-left transition-colors cursor-pointer ${
                          shown
                            ? 'bg-ui-control-active text-ui-primary'
                            : 'text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
                        }`}
                      >
                        <span className="truncate">{td(entry.label)}</span>
                        {shown && <Check className="w-3 h-3 text-ui-accent shrink-0" />}
                      </button>
                    );
                  })}
                </div>

                {/* Toggle all catalog commands */}
                <div className="text-[10px] uppercase tracking-wider text-ui-muted px-1 mb-0.5">
                  {t('Available Commands')}
                </div>
                <div className="max-h-44 overflow-y-auto space-y-0.5">
                  {COMMAND_CATALOG.map((entry) => {
                    const pinned = commandBarIds.includes(entry.id);
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        onClick={() => workspaceStoreActions.toggleCommandBarItem(entry.id)}
                        className={`w-full flex items-center justify-between gap-2 px-1.5 py-1 rounded-ui-xs text-left transition-colors cursor-pointer ${
                          pinned
                            ? 'bg-ui-control-active text-ui-primary'
                            : 'text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
                        }`}
                      >
                        <span className="flex items-center gap-1.5 min-w-0">
                          {renderCommandIcon(entry.id)}
                          <span className="truncate">{td(entry.label)}</span>
                        </span>
                        {pinned && <Check className="w-3 h-3 text-ui-accent shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </CommandBarPopover>
            )}
          </div>
        </div>
      )}

      {/* Workspace Preset Selector */}
      <div className="relative shrink-0" ref={presetRef}>
        <button
          type="button"
          onClick={() => {
            setIsCustomizeOpen(false);
            setIsPresetMenuOpen((v) => {
              if (v) setIsSaveFormOpen(false);
              return !v;
            });
          }}
          data-testid="workspace-preset-trigger"
          title={t('Workspace Archetypes, Saved Profiles & Left-Handed Mirror')}
          className="h-6 px-2 rounded-ui-sm flex items-center gap-1 text-[11px] transition-colors cursor-pointer bg-ui-input hover:bg-ui-control-hover text-ui-secondary hover:text-ui-primary"
        >
          <LayoutGrid className="w-3 h-3 text-ui-accent shrink-0" />
          <span className="hidden xl:inline max-w-[120px] truncate">
            {activePresetDisplayLabel}
          </span>
          {leftHandedMode && (
            <span
              data-testid="workspace-left-handed-badge"
              title={t('Left-Handed Mirror Active')}
              className="px-1 rounded-ui-xs bg-ui-accent-subtle text-ui-accent font-ui-mono text-[9px] leading-tight"
            >
              {t('LH')}
            </span>
          )}
          {anyLockActive && (
            <span
              data-testid="workspace-lock-indicator"
              title={
                allLocksActive
                  ? t('All palette locks active (Width, Height, Move)')
                  : t('Palette locks active: {locks}', {
                      locks: [
                        workspaceLocks.lockWidth ? t('Width') : null,
                        workspaceLocks.lockHeight ? t('Height') : null,
                        workspaceLocks.lockMove ? t('Move') : null,
                      ]
                        .filter(Boolean)
                        .join(', '),
                    })
              }
              className="text-ui-accent flex items-center shrink-0"
            >
              <Lock className="w-2.5 h-2.5" />
            </span>
          )}
          <ChevronDown className="w-3 h-3 text-ui-muted shrink-0" />
        </button>

        {isPresetMenuOpen && (
          <CommandBarPopover
            anchorRef={presetRef}
            popoverRef={presetPopoverRef}
            width={240}
            className="p-1.5"
            testId="workspace-preset-menu"
          >
            <div className="px-2 py-0.5 text-[9.5px] uppercase tracking-wider text-ui-muted">
              {t('Workspace Archetypes')}
            </div>
            {BUILT_IN_WORKSPACE_PRESET_IDS.map((preset) => {
              const selected = activePreset === preset && !activeSavedWorkspaceId;
              return (
                <button
                  key={preset}
                  type="button"
                  data-testid={`workspace-preset-opt-${preset}`}
                  onClick={() => {
                    workspaceStoreActions.applyPreset(preset);
                    setIsPresetMenuOpen(false);
                  }}
                  className={`w-full flex items-center justify-between gap-2 px-2 py-1 rounded-ui-sm text-left transition-colors cursor-pointer ${
                    selected
                      ? 'bg-ui-control-active text-ui-primary font-medium'
                      : 'text-ui-secondary hover:bg-ui-control-hover hover:text-ui-primary'
                  }`}
                >
                  <span className="truncate">{td(WORKSPACE_PRESET_LABELS[preset])}</span>
                  <span className="flex items-center gap-1 shrink-0">
                    {getPresetDefaultToolOptionsBar(preset) && (
                      <span className="text-[9px] font-ui-mono text-ui-muted">{t('Options')}</span>
                    )}
                    {selected && <Check className="w-3 h-3 text-ui-accent" />}
                  </span>
                </button>
              );
            })}

            {/* Saved Named Custom Workspaces */}
            <div className="my-1 border-t border-ui-subtle" />
            <div className="px-2 py-0.5 flex items-center justify-between text-[9.5px] uppercase tracking-wider text-ui-muted">
              <span>{t('Saved Workspaces')}</span>
              {savedWorkspaces.length > 0 && (
                <span className="font-ui-mono tabular-nums">{savedWorkspaces.length}</span>
              )}
            </div>

            {savedWorkspaces.length > 0 && (
              <div className="max-h-32 overflow-y-auto space-y-0.5 mb-1">
                {savedWorkspaces.map((ws) => {
                  const selected = activeSavedWorkspaceId === ws.id;
                  return (
                    <div
                      key={ws.id}
                      className={`group flex items-center gap-1 rounded-ui-sm px-2 py-1 transition-colors ${
                        selected
                          ? 'bg-ui-control-active text-ui-primary font-medium'
                          : 'text-ui-secondary hover:bg-ui-control-hover hover:text-ui-primary'
                      }`}
                    >
                      <button
                        type="button"
                        data-testid={`workspace-saved-opt-${ws.id}`}
                        onClick={() => {
                          workspaceStoreActions.loadCustomWorkspace(ws.id);
                          setIsPresetMenuOpen(false);
                        }}
                        className="flex-1 min-w-0 flex items-center justify-between gap-1 text-left cursor-pointer"
                      >
                        <span className="truncate">{ws.name}</span>
                        {selected && <Check className="w-3 h-3 text-ui-accent shrink-0" />}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          workspaceStoreActions.deleteCustomWorkspace(ws.id);
                        }}
                        title={t('Delete "{name}"', { name: ws.name })}
                        aria-label={t('Delete {name}', { name: ws.name })}
                        className="opacity-0 group-hover:opacity-100 p-0.5 rounded-ui-xs text-ui-muted hover:text-ui-danger cursor-pointer transition-opacity shrink-0"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {isSaveFormOpen ? (
              <div className="p-1.5 rounded-ui-sm bg-ui-header border border-ui-subtle space-y-1">
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    autoFocus
                    data-testid="workspace-save-name-input"
                    aria-label={t('Workspace Name')}
                    placeholder={t('e.g. Lineart, Coloring...')}
                    maxLength={48}
                    value={saveNameDraft}
                    onChange={(e) => setSaveNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleCommitSaveWorkspace();
                      } else if (e.key === 'Escape') {
                        e.stopPropagation();
                        setIsSaveFormOpen(false);
                      }
                    }}
                    className="flex-1 min-w-0 h-6 px-1.5 rounded-ui-xs bg-ui-input border border-ui-default text-[10.5px] text-ui-primary"
                  />
                  <button
                    type="button"
                    data-testid="workspace-save-confirm-btn"
                    disabled={!saveNameDraft.trim()}
                    onClick={handleCommitSaveWorkspace}
                    className="h-6 px-2 rounded-ui-xs bg-ui-control-active hover:bg-ui-control-hover border border-ui-accent-border text-[10px] font-medium text-ui-primary disabled:opacity-40 cursor-pointer shrink-0"
                  >
                    {t('Save')}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                data-testid="workspace-save-current-trigger"
                onClick={() => {
                  setSaveNameDraft('');
                  setIsSaveFormOpen(true);
                }}
                className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm text-left text-ui-secondary hover:bg-ui-control-hover hover:text-ui-primary cursor-pointer"
              >
                <BookmarkPlus className="w-3 h-3 text-ui-accent" />
                <span>{t('Save Current Workspace...')}</span>
              </button>
            )}

            <div className="my-1 border-t border-ui-subtle" />

            {/* Granular Palette & Workspace Locks */}
            <div className="px-2 py-0.5 flex items-center justify-between text-[9.5px] uppercase tracking-wider text-ui-muted">
              <span>{t('Palette Locks')}</span>
              <button
                type="button"
                data-testid="workspace-lock-all-btn"
                aria-pressed={allLocksActive}
                onClick={() => {
                  const locked = workspaceStoreActions.toggleLockAllWorkspace();
                  uiStoreActions.showToast(
                    locked ? t('All palette locks enabled') : t('All palette locks disabled')
                  );
                }}
                className={`px-1.5 py-[1px] rounded-ui-xs border font-ui-mono text-[9px] normal-case flex items-center gap-1 transition-colors cursor-pointer ${
                  allLocksActive
                    ? 'bg-ui-control-active border-ui-accent-border text-ui-accent'
                    : anyLockActive
                      ? 'bg-ui-input border-ui-default text-ui-primary'
                      : 'bg-ui-input border-ui-subtle text-ui-muted hover:text-ui-primary'
                }`}
              >
                {allLocksActive ? (
                  <Lock className="w-2.5 h-2.5" />
                ) : (
                  <Unlock className="w-2.5 h-2.5" />
                )}
                <span>{allLocksActive ? t('Unlock All') : t('Lock All')}</span>
              </button>
            </div>

            <div className="space-y-0.5 mb-0.5">
              {(
                [
                  { key: 'lockWidth', label: 'Lock Width', testId: 'workspace-lock-width' },
                  { key: 'lockHeight', label: 'Lock Height', testId: 'workspace-lock-height' },
                  { key: 'lockMove', label: 'Lock Position / Move', testId: 'workspace-lock-move' },
                ] as const
              ).map(({ key, label, testId }) => {
                const checked = workspaceLocks[key];
                return (
                  <button
                    key={key}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={checked}
                    data-testid={testId}
                    onClick={() => workspaceStoreActions.toggleWorkspaceLock(key)}
                    className={`w-full flex items-center justify-between gap-2 px-2 py-1 rounded-ui-sm text-left transition-colors cursor-pointer ${
                      checked
                        ? 'bg-ui-control-active text-ui-primary font-medium'
                        : 'text-ui-secondary hover:bg-ui-control-hover hover:text-ui-primary'
                    }`}
                  >
                    <span className="truncate">{t(label)}</span>
                    {checked && <Check className="w-3 h-3 text-ui-accent shrink-0" />}
                  </button>
                );
              })}
            </div>

            <div className="my-1 border-t border-ui-subtle" />

            {/* 1-Click Left-Handed Workspace Mirror Toggle */}
            <button
              type="button"
              data-testid="workspace-left-handed-toggle"
              aria-pressed={leftHandedMode}
              onClick={() => {
                const next = workspaceStoreActions.toggleLeftHandedMode();
                uiStoreActions.showToast(
                  next ? t('Left-Handed Workspace Mirror: ON') : t('Left-Handed Workspace Mirror: OFF')
                );
              }}
              className={`w-full flex items-center justify-between gap-2 px-2 py-1 rounded-ui-sm text-left transition-colors cursor-pointer ${
                leftHandedMode
                  ? 'bg-ui-control-active text-ui-primary font-medium'
                  : 'text-ui-secondary hover:bg-ui-control-hover hover:text-ui-primary'
              }`}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <FlipHorizontal className="w-3 h-3 text-ui-accent shrink-0" />
                <span className="truncate">{t('Left-Handed Mirror')}</span>
              </span>
              <span
                className={`text-[9.5px] font-ui-mono uppercase ${
                  leftHandedMode ? 'text-ui-accent' : 'text-ui-muted'
                }`}
              >
                {leftHandedMode ? t('ON') : t('OFF')}
              </span>
            </button>

            <button
              type="button"
              data-testid="workspace-tool-options-toggle"
              aria-pressed={showToolOptionsBar}
              onClick={() => {
                workspaceStoreActions.toggleToolOptionsBar();
              }}
              className={`w-full flex items-center justify-between gap-2 px-2 py-1 rounded-ui-sm text-left transition-colors cursor-pointer ${
                showToolOptionsBar
                  ? 'bg-ui-control-active text-ui-primary font-medium'
                  : 'text-ui-secondary hover:bg-ui-control-hover hover:text-ui-primary'
              }`}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <PanelTop className="w-3 h-3 text-ui-muted shrink-0" />
                <span className="truncate">{t('Tool Options Bar')}</span>
              </span>
              {showToolOptionsBar && <Check className="w-3 h-3 text-ui-accent shrink-0" />}
            </button>

            <button
              type="button"
              onClick={() => {
                workspaceStoreActions.togglePalettesHidden();
                setIsPresetMenuOpen(false);
              }}
              className="w-full flex items-center justify-between px-2 py-1 rounded-ui-sm text-left text-ui-secondary hover:bg-ui-control-hover hover:text-ui-primary cursor-pointer"
            >
              <span>{palettesHidden ? t('Show Palettes') : t('Hide Palettes')}</span>
              <span className="text-[10px] font-ui-mono text-ui-muted">Tab</span>
            </button>

            <button
              type="button"
              onClick={() => {
                workspaceStoreActions.toggleQuickBrushPanelVisible();
                setIsPresetMenuOpen(false);
              }}
              className="w-full flex items-center justify-between px-2 py-1 rounded-ui-sm text-left text-ui-secondary hover:bg-ui-control-hover hover:text-ui-primary cursor-pointer"
            >
              <span>{quickBrushPanelVisible ? t('Hide Quick Brushes') : t('Show Quick Brushes')}</span>
              <span className="text-[10px] font-ui-mono text-ui-muted">Shift+B</span>
            </button>

            <div className="my-1 border-t border-ui-subtle" />

            <button
              type="button"
              onClick={() => {
                workspaceStoreActions.resetWorkspace();
                setIsPresetMenuOpen(false);
              }}
              data-testid="reset-workspace-btn"
              className="w-full flex items-center gap-1.5 px-2 py-1 rounded-ui-sm text-left text-ui-warning hover:bg-ui-control-hover cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>{t('Reset Workspace')}</span>
            </button>
          </CommandBarPopover>
        )}
      </div>
    </div>
  );
});

CommandBar.displayName = 'CommandBar';
