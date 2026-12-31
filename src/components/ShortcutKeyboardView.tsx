import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  Blend,
  Box,
  BoxSelect,
  ChevronRight,
  Clipboard,
  Contrast,
  Copy,
  Droplets,
  Eraser,
  Eye,
  FilePlus,
  Film,
  FlipHorizontal2,
  FlipVertical2,
  FolderOpen,
  Frame,
  Grid3x3,
  Hand,
  Lasso,
  Layers,
  Lock,
  Maximize2,
  Minimize2,
  MousePointer2,
  PaintBucket,
  PaintRoller,
  Paintbrush,
  Palette,
  PanelLeft,
  PenTool,
  Pipette,
  Plus,
  RotateCcw,
  RotateCw,
  Ruler,
  Scissors,
  Search,
  Shapes,
  Sliders,
  Sparkles,
  Trash2,
  Type,
  Undo2,
  Wand2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { LiquifyIcon } from './LiquifyIcon';
import {
  CommandDefinition,
  detectShortcutPlatform,
  formatShortcutLabel,
  getOsModifierDisplayName,
  resolveCommandShortcut,
} from '../utils/shortcutManager';
import {
  KEYBOARD_LAYOUT_OPTIONS,
  KeyBindingEntry,
  KeyboardLayoutId,
  KeyboardModifierLayer,
  ModifierHoldEntry,
  PhysicalKeySpec,
  ResolvedKeyboardLayoutId,
  buildKeyboardBindingsIndex,
  buildShortcutForKey,
  detectAutoKeyboardLayout,
  getKeyLayerSlots,
  getKeyboardLayout,
  getLayerModifiers,
  inferKeyboardLayoutFromLocale,
} from '../utils/keyboardLayoutData';
import { ModifierAction, ModifierKeySettings, ShortcutOverrides } from '../types/settings';
import { isImeComposing, useI18n } from '../i18n';

export interface ShortcutKeyboardViewProps {
  commands: readonly CommandDefinition[];
  shortcuts: ShortcutOverrides;
  modifierKeys: ModifierKeySettings;
  searchQuery: string;
  recordingCommandId: string | null;
  onStartRecording: (commandId: string) => void;
  onAssignDirect: (commandId: string, shortcut: string) => void;
  onClearShortcut: (commandId: string) => void;
  onResetShortcut: (commandId: string) => void;
  onOpenModifierKeysTab: () => void;
}

const KEYCAP_ICON_CLS = 'w-2.5 h-2.5 shrink-0 opacity-80';

function getCommandIcon(cmd: CommandDefinition): React.ReactNode {
  if (cmd.subToolPresetId || cmd.subToolGroupId) {
    return <Paintbrush className={KEYCAP_ICON_CLS} />;
  }
  switch (cmd.id) {
    case 'tool.brush':
      return <Paintbrush className={KEYCAP_ICON_CLS} />;
    case 'tool.decoration':
      return <Sparkles className={KEYCAP_ICON_CLS} />;
    case 'tool.eraser':
      return <Eraser className={KEYCAP_ICON_CLS} />;
    case 'tool.pipette':
      return <Pipette className={KEYCAP_ICON_CLS} />;
    case 'tool.liquify':
      return <LiquifyIcon className={KEYCAP_ICON_CLS} />;
    case 'tool.selectRect':
      return <BoxSelect className={KEYCAP_ICON_CLS} />;
    case 'tool.selectLasso':
    case 'tool.selectPen':
      return <Lasso className={KEYCAP_ICON_CLS} />;
    case 'tool.selectWand':
      return <Wand2 className={KEYCAP_ICON_CLS} />;
    case 'tool.fill':
    case 'edit.fill':
      return <PaintBucket className={KEYCAP_ICON_CLS} />;
    case 'tool.easyFill':
      return <PaintRoller className={KEYCAP_ICON_CLS} />;
    case 'tool.gradient':
      return <Blend className={KEYCAP_ICON_CLS} />;
    case 'tool.retouch':
      return <Droplets className={KEYCAP_ICON_CLS} />;
    case 'tool.shape':
      return <Shapes className={KEYCAP_ICON_CLS} />;
    case 'tool.pen':
      return <PenTool className={KEYCAP_ICON_CLS} />;
    case 'tool.text':
      return <Type className={KEYCAP_ICON_CLS} />;
    case 'tool.frame':
      return <Frame className={KEYCAP_ICON_CLS} />;
    case 'tool.3d':
      return <Box className={KEYCAP_ICON_CLS} />;
    case 'tool.object':
      return <MousePointer2 className={KEYCAP_ICON_CLS} />;
    case 'tool.brushSizeDown':
      return <Minimize2 className={KEYCAP_ICON_CLS} />;
    case 'tool.brushSizeUp':
      return <Maximize2 className={KEYCAP_ICON_CLS} />;
    case 'color.swap':
      return <ArrowLeftRight className={KEYCAP_ICON_CLS} />;
    case 'color.reset':
      return <Contrast className={KEYCAP_ICON_CLS} />;
    case 'color.transparent':
      return <Palette className={KEYCAP_ICON_CLS} />;
    case 'file.new':
      return <FilePlus className={KEYCAP_ICON_CLS} />;
    case 'file.open':
      return <FolderOpen className={KEYCAP_ICON_CLS} />;
    case 'app.searchCommands':
      return <Search className={KEYCAP_ICON_CLS} />;
    case 'app.preferences':
      return <Sliders className={KEYCAP_ICON_CLS} />;
    case 'view.togglePalettes':
    case 'view.toggleLeftPanel':
    case 'view.toggleQuickBrushPanel':
      return <PanelLeft className={KEYCAP_ICON_CLS} />;
    case 'view.zoomIn':
      return <ZoomIn className={KEYCAP_ICON_CLS} />;
    case 'view.zoomOut':
      return <ZoomOut className={KEYCAP_ICON_CLS} />;
    case 'view.flipHorizontal':
      return <FlipHorizontal2 className={KEYCAP_ICON_CLS} />;
    case 'view.flipVertical':
      return <FlipVertical2 className={KEYCAP_ICON_CLS} />;
    case 'view.straightRuler':
    case 'view.perspectiveRuler':
    case 'view.perspectiveSnap':
      return <Ruler className={KEYCAP_ICON_CLS} />;
    case 'view.grid':
      return <Grid3x3 className={KEYCAP_ICON_CLS} />;
    case 'view.rotateLeft':
    case 'view.resetRotation':
      return <RotateCcw className={KEYCAP_ICON_CLS} />;
    case 'view.rotateRight':
      return <RotateCw className={KEYCAP_ICON_CLS} />;
    case 'view.valueCheck':
    case 'view.navigatorValueMode':
    case 'view.softProof':
    case 'view.gamutWarning':
      return <Eye className={KEYCAP_ICON_CLS} />;
    case 'anim.toggleTimeline':
    case 'anim.addCel':
      return <Film className={KEYCAP_ICON_CLS} />;
    case 'layer.toggleAlphaLock':
    case 'layer.toggleLock':
      return <Lock className={KEYCAP_ICON_CLS} />;
    case 'edit.undo':
      return <Undo2 className={KEYCAP_ICON_CLS} />;
    case 'edit.cut':
      return <Scissors className={KEYCAP_ICON_CLS} />;
    case 'edit.copy':
      return <Copy className={KEYCAP_ICON_CLS} />;
    case 'edit.paste':
      return <Clipboard className={KEYCAP_ICON_CLS} />;
    case 'edit.delete':
      return <Trash2 className={KEYCAP_ICON_CLS} />;
    default:
      if (cmd.category === 'Layer') return <Layers className={KEYCAP_ICON_CLS} />;
      if (cmd.category === 'Panels') return <PanelLeft className={KEYCAP_ICON_CLS} />;
      return null;
  }
}

function getModifierActionIcon(action: ModifierAction): React.ReactNode {
  switch (action) {
    case 'pan':
      return <Hand className={KEYCAP_ICON_CLS} />;
    case 'rotate':
      return <RotateCw className={KEYCAP_ICON_CLS} />;
    case 'zoom-drag':
      return <ZoomIn className={KEYCAP_ICON_CLS} />;
    case 'eyedropper':
      return <Pipette className={KEYCAP_ICON_CLS} />;
    case 'temp-eraser':
      return <Eraser className={KEYCAP_ICON_CLS} />;
    case 'swap-colors':
      return <ArrowLeftRight className={KEYCAP_ICON_CLS} />;
    case 'undo':
      return <Undo2 className={KEYCAP_ICON_CLS} />;
    default:
      return null;
  }
}

export const ShortcutKeyboardView: React.FC<ShortcutKeyboardViewProps> = ({
  commands,
  shortcuts,
  modifierKeys,
  searchQuery,
  recordingCommandId,
  onStartRecording,
  onAssignDirect,
  onClearShortcut,
  onResetShortcut,
  onOpenModifierKeysTab,
}) => {
  const { t, tc, td, lang } = useI18n();
  const platform = useMemo(() => detectShortcutPlatform(), []);
  const osKeyLabel = getOsModifierDisplayName(platform);

  const [selectedLayout, setSelectedLayout] = useState<KeyboardLayoutId>('auto');
  const [autoResolvedLayout, setAutoResolvedLayout] = useState<ResolvedKeyboardLayoutId>(() =>
    inferKeyboardLayoutFromLocale(lang)
  );
  const [showNumpad, setShowNumpad] = useState<boolean>(true);
  const [activeLayer, setActiveLayer] = useState<KeyboardModifierLayer>('plain');
  const [hoveredKeyId, setHoveredKeyId] = useState<string | null>(null);
  const [selectedKeyToken, setSelectedKeyToken] = useState<string | null>(null);

  // Quick-assign form inside the Key Inspector
  const [assignCtrl, setAssignCtrl] = useState(false);
  const [assignShift, setAssignShift] = useState(false);
  const [assignAlt, setAssignAlt] = useState(false);
  const [assignOs, setAssignOs] = useState(false);
  const [assignSearch, setAssignSearch] = useState('');
  const [isAssignOpen, setIsAssignOpen] = useState(false);

  useEffect(() => {
    let mounted = true;
    void detectAutoKeyboardLayout(lang).then((detected) => {
      if (mounted) {
        setAutoResolvedLayout((cur) => (cur === detected ? cur : detected));
      }
    });
    return () => {
      mounted = false;
    };
  }, [lang]);

  const effectiveLayoutId: ResolvedKeyboardLayoutId =
    selectedLayout === 'auto' ? autoResolvedLayout : selectedLayout;

  const layout = useMemo(() => {
    const base = getKeyboardLayout(effectiveLayoutId, platform);
    return showNumpad ? base : { ...base, numpad: [] };
  }, [effectiveLayoutId, platform, showNumpad]);

  const index = useMemo(
    () => buildKeyboardBindingsIndex(commands, shortcuts, modifierKeys, layout),
    [commands, shortcuts, modifierKeys, layout]
  );

  // Sync quick-assign modifier defaults when opening/selecting a key or switching layer
  useEffect(() => {
    const mods = getLayerModifiers(activeLayer);
    setAssignCtrl(false);
    setAssignShift(mods.shift);
    setAssignAlt(mods.alt);
    setAssignOs(mods.meta);
  }, [selectedKeyToken, activeLayer]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const matchesSearchCommand = useMemo(() => {
    if (!normalizedQuery) return () => false;
    return (cmd: CommandDefinition, shortcutStr?: string): boolean => {
      const bound = formatShortcutLabel(
        shortcutStr ?? resolveCommandShortcut(cmd, shortcuts),
        platform
      );
      const trLabel = td(cmd.label);
      const trDesc = td(cmd.description);
      const trCat = td(cmd.category);
      const trGroup = cmd.groupBadge ? td(cmd.groupBadge) : '';
      return (
        cmd.label.toLowerCase().includes(normalizedQuery) ||
        trLabel.toLowerCase().includes(normalizedQuery) ||
        cmd.description.toLowerCase().includes(normalizedQuery) ||
        trDesc.toLowerCase().includes(normalizedQuery) ||
        cmd.category.toLowerCase().includes(normalizedQuery) ||
        trCat.toLowerCase().includes(normalizedQuery) ||
        (Boolean(cmd.groupBadge) && cmd.groupBadge!.toLowerCase().includes(normalizedQuery)) ||
        (Boolean(trGroup) && trGroup.toLowerCase().includes(normalizedQuery)) ||
        bound.toLowerCase().includes(normalizedQuery)
      );
    };
  }, [normalizedQuery, shortcuts, platform, td]);

  // Compute matching keyTokens and matching unassigned commands when searching
  const searchSummary = useMemo(() => {
    if (!normalizedQuery) {
      return {
        matchedKeys: new Set<string>(),
        matchedOffKeyboard: index.offKeyboard,
        matchedUnassigned: [] as CommandDefinition[],
        totalMatchedBound: 0,
      };
    }

    const matchedKeys = new Set<string>();
    let totalMatchedBound = 0;

    for (const [keyToken, list] of index.byKey.entries()) {
      for (const entry of list) {
        if (matchesSearchCommand(entry.command, entry.shortcut)) {
          matchedKeys.add(keyToken);
          totalMatchedBound++;
        }
      }
    }

    // Also match Space/modifier holds if user searches "pan", "zoom", "rotate", "eyedropper", "space"
    for (const [keyToken, holds] of index.modifierHoldsByKey.entries()) {
      for (const hold of holds) {
        const translatedAction = t(hold.actionLabel).toLowerCase();
        if (
          hold.actionLabel.toLowerCase().includes(normalizedQuery) ||
          translatedAction.includes(normalizedQuery) ||
          hold.comboLabel.toLowerCase().includes(normalizedQuery)
        ) {
          matchedKeys.add(keyToken);
        }
      }
    }

    const matchedOffKeyboard = index.offKeyboard.filter((entry) =>
      matchesSearchCommand(entry.command, entry.shortcut)
    );

    const matchedUnassigned = commands
      .filter((cmd) => !resolveCommandShortcut(cmd, shortcuts) && matchesSearchCommand(cmd, ''))
      .slice(0, 12);

    return {
      matchedKeys,
      matchedOffKeyboard,
      matchedUnassigned,
      totalMatchedBound,
    };
  }, [normalizedQuery, index, matchesSearchCommand, commands, shortcuts, t]);

  const handleToggleModifierKeycap = (role: PhysicalKeySpec['modifierRole']) => {
    if (role === 'shift') {
      setActiveLayer((prev) =>
        prev === 'shift' ? 'plain' : prev === 'alt' ? 'shift+alt' : prev === 'shift+alt' ? 'alt' : 'shift'
      );
    } else if (role === 'alt') {
      setActiveLayer((prev) =>
        prev === 'alt' ? 'plain' : prev === 'shift' ? 'shift+alt' : prev === 'shift+alt' ? 'shift' : 'alt'
      );
    } else if (role === 'os') {
      setActiveLayer((prev) => (prev === 'os' ? 'plain' : 'os'));
    }
  };

  const handleSelectKeycap = (keyToken: string) => {
    setSelectedKeyToken((prev) => {
      if (prev === keyToken) return null;
      return keyToken;
    });
    const existing = index.byKey.get(keyToken);
    setIsAssignOpen(!existing || existing.length === 0);
    setAssignSearch('');
  };

  // Filtered commands for the quick-assign picker inside Key Inspector
  const assignCandidates = useMemo(() => {
    if (!selectedKeyToken || !isAssignOpen) return [];
    const q = assignSearch.trim().toLowerCase();
    return commands.filter((cmd) => {
      if (!q) return true;
      const trLabel = td(cmd.label).toLowerCase();
      const trCat = td(cmd.category).toLowerCase();
      const trGroup = cmd.groupBadge ? td(cmd.groupBadge).toLowerCase() : '';
      return (
        cmd.label.toLowerCase().includes(q) ||
        trLabel.includes(q) ||
        cmd.category.toLowerCase().includes(q) ||
        trCat.includes(q) ||
        trGroup.includes(q)
      );
    });
  }, [selectedKeyToken, isAssignOpen, assignSearch, commands, td]);

  const targetAssignShortcut = useMemo(() => {
    if (!selectedKeyToken) return '';
    return buildShortcutForKey(selectedKeyToken, {
      ctrl: assignCtrl,
      meta: assignOs,
      shift: assignShift,
      alt: assignAlt,
    });
  }, [selectedKeyToken, assignCtrl, assignOs, assignShift, assignAlt]);

  const selectedKeyBindings = selectedKeyToken ? index.byKey.get(selectedKeyToken) ?? [] : [];
  const selectedKeyHolds = selectedKeyToken ? index.modifierHoldsByKey.get(selectedKeyToken) ?? [] : [];
  const existingOnTargetSlot = useMemo(() => {
    if (!targetAssignShortcut || !selectedKeyToken) return null;
    return (
      selectedKeyBindings.find((b) => b.shortcut === targetAssignShortcut && !b.isAltDefault) ?? null
    );
  }, [targetAssignShortcut, selectedKeyToken, selectedKeyBindings]);

  const layerOptions: Array<{ id: KeyboardModifierLayer; label: string }> = [
    { id: 'plain', label: t('Plain') },
    { id: 'shift', label: 'Shift' },
    { id: 'alt', label: platform === 'mac' ? 'Option' : 'Alt' },
    { id: 'shift+alt', label: platform === 'mac' ? 'Shift+Opt' : 'Shift+Alt' },
    { id: 'os', label: osKeyLabel },
  ];

  const getSpaceHoldsForLayer = (
    holds: ModifierHoldEntry[]
  ): { primaryHold: ModifierHoldEntry | null; ctrlHold: ModifierHoldEntry | null } => {
    const mods = getLayerModifiers(activeLayer);
    if (mods.meta) return { primaryHold: null, ctrlHold: null };
    const primaryHold =
      holds.find((h) => !h.ctrl && h.shift === mods.shift && h.alt === mods.alt) ?? null;
    const ctrlHold =
      holds.find((h) => h.ctrl && h.shift === mods.shift && h.alt === mods.alt) ?? null;
    return { primaryHold, ctrlHold };
  };

  const renderKeyTooltip = (
    spec: PhysicalKeySpec,
    bindings: KeyBindingEntry[],
    holds: ModifierHoldEntry[],
    align: 'left' | 'center' | 'right',
    placeBelow: boolean
  ) => {
    const alignClass =
      align === 'left'
        ? 'left-0'
        : align === 'right'
          ? 'right-0'
          : 'left-1/2 -translate-x-1/2';
    const verticalClass = placeBelow ? 'top-full mt-1.5' : 'bottom-full mb-1.5';

    return (
      <div
        role="tooltip"
        data-testid={`kbd-tooltip-${spec.keyToken ?? spec.id}`}
        className={`absolute ${verticalClass} ${alignClass} z-50 pointer-events-none min-w-[205px] max-w-[300px] rounded-ui-md bg-ui-elevated border border-ui-strong shadow-ui-popover px-2.5 py-2 text-left space-y-1`}
      >
        {bindings.length === 0 && holds.length === 0 ? (
          <div className="text-[10.5px] text-ui-muted">
            <span className="font-ui-mono font-semibold text-ui-primary mr-1.5">
              {spec.keyToken?.startsWith('Num') ? spec.keyToken : spec.label}
            </span>
            {spec.kind === 'modifier'
              ? spec.modifierRole === 'shift' ||
                spec.modifierRole === 'alt' ||
                spec.modifierRole === 'os'
                ? t('Click to preview modifier layer')
                : t('Modifier / lock key')
              : t('No shortcuts assigned · Click to assign')}
          </div>
        ) : (
          <>
            {bindings.map((entry) => {
              const isMatch =
                Boolean(normalizedQuery) && matchesSearchCommand(entry.command, entry.shortcut);
              return (
                <div
                  key={`${entry.command.id}:${entry.shortcut}`}
                  className={`flex items-baseline gap-1.5 text-[10.5px] leading-snug rounded-ui-xs px-1 -mx-1 ${
                    isMatch ? 'bg-ui-accent-subtle text-ui-primary' : ''
                  }`}
                >
                  <span
                    className={`font-ui-mono text-[10px] font-semibold shrink-0 ${
                      entry.ctrl ? 'text-ui-accent' : 'text-ui-primary'
                    }`}
                  >
                    {formatShortcutLabel(entry.shortcut, platform)}:
                  </span>
                  <span className="text-ui-secondary truncate">
                    {td(entry.command.label)}
                    {entry.isAltDefault && (
                      <span className="text-[9px] text-ui-muted ml-1">({t('Alt default')})</span>
                    )}
                  </span>
                </div>
              );
            })}
            {holds.map((hold) => (
              <div
                key={hold.slot}
                className="flex items-baseline gap-1.5 text-[10.5px] leading-snug"
              >
                <span
                  className={`font-ui-mono text-[10px] font-semibold shrink-0 ${
                    hold.ctrl ? 'text-ui-accent' : 'text-ui-primary'
                  }`}
                >
                  {hold.comboLabel}:
                </span>
                <span className="text-ui-secondary truncate">{t(hold.actionLabel)}</span>
              </div>
            ))}
            {spec.kind === 'key' && spec.keyToken && (
              <div className="pt-1 mt-1 border-t border-ui-subtle text-[9.5px] text-ui-muted">
                {t('Click key to edit or assign shortcuts')}
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  const renderKeyCell = (
    spec: PhysicalKeySpec,
    rowIndex: number,
    section: 'main' | 'nav' | 'numpad',
    colOffset: number,
    totalSectionCols: number,
    compactRow: boolean
  ) => {
    const cellStyle: React.CSSProperties = {
      gridColumn: `span ${spec.colSpan} / span ${spec.colSpan}`,
      ...(spec.rowSpan && spec.rowSpan > 1
        ? { gridRow: `span ${spec.rowSpan} / span ${spec.rowSpan}` }
        : {}),
    };
    if (spec.kind === 'spacer') {
      return <div key={spec.id} style={cellStyle} aria-hidden="true" />;
    }

    const isModifier = spec.kind === 'modifier';
    const keyToken = spec.keyToken;
    const isSpace = keyToken === 'Space';
    const bindings = keyToken ? index.byKey.get(keyToken) ?? [] : [];
    const slots = getKeyLayerSlots(bindings, activeLayer);

    // Resolve hold-drag labels for Space & modifier keys
    const modifierHoldLookupKey =
      isSpace
        ? 'Space'
        : spec.modifierRole === 'shift'
          ? 'Shift'
          : spec.modifierRole === 'alt'
            ? 'Alt'
            : spec.modifierRole === 'ctrl'
              ? 'Ctrl'
              : '';
    const keyHolds = modifierHoldLookupKey
      ? index.modifierHoldsByKey.get(modifierHoldLookupKey) ?? []
      : [];
    const spaceHolds = isSpace ? getSpaceHoldsForLayer(keyHolds) : { primaryHold: null, ctrlHold: null };

    const hasPrimary = Boolean(slots.primary || spaceHolds.primaryHold);
    const hasCtrlSecondary = Boolean(slots.ctrlSecondary || spaceHolds.ctrlHold);
    const hasAnyActiveLayerBinding = hasPrimary || hasCtrlSecondary;

    const isModifierLayerActive =
      (spec.modifierRole === 'shift' && (activeLayer === 'shift' || activeLayer === 'shift+alt')) ||
      (spec.modifierRole === 'alt' && (activeLayer === 'alt' || activeLayer === 'shift+alt')) ||
      (spec.modifierRole === 'os' && activeLayer === 'os');

    const isSelected = Boolean(keyToken && selectedKeyToken === keyToken);
    const isHovered = hoveredKeyId === spec.id;

    const isSearchActive = Boolean(normalizedQuery);
    const isSearchMatch = Boolean(
      isSearchActive &&
        ((keyToken && searchSummary.matchedKeys.has(keyToken)) ||
          (modifierHoldLookupKey && searchSummary.matchedKeys.has(modifierHoldLookupKey)))
    );

    const isRecordingOnKey = Boolean(
      recordingCommandId && bindings.some((b) => b.command.id === recordingCommandId)
    );

    const tooltipAlign: 'left' | 'center' | 'right' =
      section === 'nav' || section === 'numpad'
        ? 'right'
        : colOffset < totalSectionCols * 0.22
          ? 'left'
          : colOffset > totalSectionCols * 0.72
            ? 'right'
            : 'center';

    const heightClass =
      section === 'numpad' ? 'h-full' : compactRow ? 'h-[44px]' : 'h-[54px]';
    const isClickable = isModifier
      ? spec.modifierRole === 'shift' || spec.modifierRole === 'alt' || spec.modifierRole === 'os'
      : Boolean(keyToken);

    let surfaceClass =
      'bg-ui-header/75 border-ui-subtle/80 text-ui-muted hover:border-ui-default hover:bg-ui-control/70';

    if (isRecordingOnKey) {
      surfaceClass =
        'bg-ui-accent-subtle border-ui-accent ring-1 ring-ui-accent text-ui-primary';
    } else if (isSelected) {
      surfaceClass =
        'bg-ui-control-active border-ui-accent ring-1 ring-ui-accent-border text-ui-primary';
    } else if (isSearchMatch) {
      surfaceClass =
        'bg-ui-accent-subtle border-ui-accent ring-1 ring-ui-accent-border text-ui-primary';
    } else if (isModifierLayerActive) {
      surfaceClass =
        'bg-ui-accent-subtle border-ui-accent-border text-ui-accent font-medium';
    } else if (hasAnyActiveLayerBinding) {
      surfaceClass =
        'bg-ui-control border-ui-default hover:bg-ui-control-hover hover:border-ui-strong text-ui-primary shadow-[inset_0_-1px_0_rgba(0,0,0,0.22)]';
    } else if (isModifier) {
      surfaceClass =
        'bg-ui-header/85 border-ui-subtle text-ui-secondary hover:bg-ui-control-hover hover:border-ui-default';
    }

    const dimClass = isSearchActive && !isSearchMatch && !isSelected ? 'opacity-30' : '';
    const ariaKeyName = keyToken?.startsWith('Num') ? keyToken : spec.label;

    return (
      <div
        key={spec.id}
        style={cellStyle}
        className="relative"
        onMouseEnter={() => setHoveredKeyId(spec.id)}
        onMouseLeave={() => setHoveredKeyId((cur) => (cur === spec.id ? null : cur))}
      >
        <button
          type="button"
          data-testid={
            keyToken
              ? `kbd-key-${keyToken}`
              : `kbd-mod-${spec.id}`
          }
          data-key-bound={hasAnyActiveLayerBinding ? 'true' : 'false'}
          data-search-match={isSearchMatch ? 'true' : 'false'}
          aria-pressed={isSelected || isModifierLayerActive}
          aria-label={
            slots.primary
              ? `${ariaKeyName}: ${td(slots.primary.command.label)}`
              : slots.ctrlSecondary
                ? `${ariaKeyName}: ${platform === 'mac' ? 'Cmd' : 'Ctrl'}+${ariaKeyName} ${td(slots.ctrlSecondary.command.label)}`
                : ariaKeyName
          }
          disabled={!isClickable}
          onClick={() => {
            if (isModifier) {
              handleToggleModifierKeycap(spec.modifierRole);
            } else if (keyToken) {
              handleSelectKeycap(keyToken);
            }
          }}
          className={`w-full ${heightClass} rounded-ui-sm border px-1.5 py-1 flex flex-col justify-between text-left transition-colors relative overflow-hidden ${surfaceClass} ${dimClass} ${
            isClickable ? 'cursor-pointer' : 'cursor-default opacity-65'
          }`}
        >
          {/* Subtle indicator dot when this key has bindings on other modifier layers */}
          {slots.otherLayerCount > 0 && !isModifier && (
            <span
              className="absolute top-1 right-1 w-1 h-1 rounded-full bg-ui-accent/70"
              aria-hidden="true"
            />
          )}

          {/* Top area: primary active-layer binding (or Space hold-drag label) */}
          <div className="w-full min-h-0 flex items-start gap-1 pr-1">
            {slots.primary ? (
              <>
                <span className="mt-[1px] text-ui-icon">{getCommandIcon(slots.primary.command)}</span>
                <span className="text-[9px] leading-[1.12] text-ui-primary line-clamp-2 break-words">
                  {td(slots.primary.command.label)}
                </span>
              </>
            ) : spaceHolds.primaryHold ? (
              <>
                <span className="mt-[1px] text-ui-icon">
                  {getModifierActionIcon(spaceHolds.primaryHold.action)}
                </span>
                <span className="text-[9px] leading-[1.12] text-ui-secondary line-clamp-2 break-words">
                  {t(spaceHolds.primaryHold.actionLabel)}
                </span>
              </>
            ) : null}
          </div>

          {/* Bottom row: Key legend (left) + Ctrl+ secondary binding in accent (right) */}
          <div className="w-full flex items-end justify-between gap-1 mt-auto min-w-0">
            <span
              className={`font-ui-mono text-[9.5px] leading-none shrink-0 ${
                hasAnyActiveLayerBinding || isModifierLayerActive || isSelected
                  ? 'font-semibold text-ui-primary'
                  : 'font-medium text-ui-muted'
              }`}
            >
              {spec.label}
            </span>

            {slots.ctrlSecondary ? (
              <span className="text-[8.5px] leading-[1.08] text-ui-accent font-medium text-right line-clamp-2 break-words min-w-0">
                {td(slots.ctrlSecondary.command.label)}
              </span>
            ) : spaceHolds.ctrlHold ? (
              <span className="text-[8.5px] leading-[1.08] text-ui-accent font-medium text-right truncate min-w-0">
                {t(spaceHolds.ctrlHold.actionLabel)}
              </span>
            ) : null}
          </div>
        </button>

        {/* Rich Hover Popover */}
        {isHovered &&
          (keyToken || keyHolds.length > 0 || isModifier) &&
          renderKeyTooltip(spec, bindings, keyHolds, tooltipAlign, rowIndex <= 1)}
      </div>
    );
  };

  const offKeyboardList = normalizedQuery ? searchSummary.matchedOffKeyboard : index.offKeyboard;

  return (
    <div className="space-y-2.5" data-testid="shortcut-keyboard-view">
      {/* Layout Selector + Modifier Layer Switcher + Accent Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <label
              htmlFor="shortcut-keyboard-layout-select"
              className="text-[11px] text-ui-muted shrink-0"
            >
              {t('Keyboard layout')}
            </label>
            <select
              id="shortcut-keyboard-layout-select"
              data-testid="kbd-layout-select"
              value={selectedLayout}
              onChange={(e) => setSelectedLayout(e.target.value as KeyboardLayoutId)}
              className="h-6 bg-ui-input border border-ui-default rounded-ui-sm px-2 text-[11px] text-ui-primary cursor-pointer"
            >
              {KEYBOARD_LAYOUT_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.id === 'auto'
                    ? `${t('Auto')} (${getKeyboardLayout(autoResolvedLayout, platform).name})`
                    : opt.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            data-testid="kbd-numpad-toggle"
            aria-pressed={showNumpad}
            onClick={() => setShowNumpad((v) => !v)}
            title={t('Show or hide extended numeric keypad')}
            className={`h-6 px-2 rounded-ui-sm text-[10.5px] transition-colors cursor-pointer border ${
              showNumpad
                ? 'bg-ui-control-active text-ui-primary font-medium border-ui-accent-border'
                : 'bg-ui-input text-ui-muted border-ui-subtle hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
          >
            {t('Numpad')}
          </button>

          <div
            className="flex items-center gap-0.5 bg-ui-input p-0.5 rounded-ui-sm border border-ui-subtle"
            role="tablist"
            aria-label={t('Modifier layer')}
          >
            {layerOptions.map((opt) => {
              const active = activeLayer === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`kbd-layer-${opt.id}`}
                  onClick={() => setActiveLayer(opt.id)}
                  className={`h-5 px-2 rounded-ui-xs text-[10.5px] transition-colors cursor-pointer border ${
                    active
                      ? 'bg-ui-control-active text-ui-primary font-medium border-ui-accent-border'
                      : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover border-transparent'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Inline Legend */}
        <div className="flex items-center gap-3 text-[10px] text-ui-muted">
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-ui-primary/80 inline-block" />
            <span>
              {activeLayer === 'plain'
                ? tc('shortcut', 'Key')
                : `${layerOptions.find((o) => o.id === activeLayer)?.label} + ${tc('shortcut', 'Key')}`}
            </span>
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-ui-accent inline-block" />
            <span>
              {activeLayer === 'plain'
                ? `${platform === 'mac' ? 'Cmd' : 'Ctrl'} + ${tc('shortcut', 'Key')}`
                : `${platform === 'mac' ? 'Cmd' : 'Ctrl'} + ${layerOptions.find((o) => o.id === activeLayer)?.label} + ${tc('shortcut', 'Key')}`}
            </span>
          </span>
        </div>
      </div>

      {/* Visual Keyboard Board */}
      <div className="overflow-x-auto min-[1220px]:overflow-visible pb-1">
        <div
          className={`${
            showNumpad ? 'min-w-[1020px]' : 'min-w-[820px]'
          } rounded-ui-md bg-ui-void/45 border border-ui-subtle p-2 flex items-stretch gap-2`}
        >
          {/* Main 15u + Navigation 3u (18u total) */}
          <div className="flex-[18] min-w-0 space-y-1">
            {layout.rows.map((row, rowIdx) => {
              let mainOffset = 0;
              let navOffset = 0;
              return (
                <div key={row.id} className="flex items-stretch gap-2">
                  {/* Main 15u block (60 sub-columns) */}
                  <div
                    className="grid gap-1 flex-[15]"
                    style={{ gridTemplateColumns: 'repeat(60, minmax(0, 1fr))' }}
                  >
                    {row.main.map((spec) => {
                      const colStart = mainOffset;
                      mainOffset += spec.colSpan;
                      return renderKeyCell(spec, rowIdx, 'main', colStart, 60, Boolean(row.compact));
                    })}
                  </div>

                  {/* Right 3u navigation / arrows cluster (12 sub-columns) */}
                  <div
                    className="grid gap-1 flex-[3]"
                    style={{ gridTemplateColumns: 'repeat(12, minmax(0, 1fr))' }}
                  >
                    {row.nav.map((spec) => {
                      const colStart = navOffset;
                      navOffset += spec.colSpan;
                      return renderKeyCell(spec, rowIdx, 'nav', colStart, 12, Boolean(row.compact));
                    })}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Extended 4u Numeric Keypad (aligned row-for-row with Main + Nav) */}
          {showNumpad && layout.numpad.length > 0 && (
            <div
              data-testid="kbd-numpad-section"
              className="grid gap-1 flex-[4] min-w-0"
              style={{
                gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                gridTemplateRows: '44px repeat(5, 54px)',
              }}
            >
              {layout.numpad.map((spec, idx) => {
                // Row 0 = spacer (idx 0); Row 1 = NumLock, /, *, - (idx 1..4) -> place tooltips below
                const approxRow = idx === 0 ? 0 : idx <= 4 ? 1 : 2;
                return renderKeyCell(spec, approxRow, 'numpad', 0, 4, false);
              })}
            </div>
          )}
        </div>
      </div>

      {/* Inline Key Inspector & Quick Assignment Drawer (when a keycap is clicked) */}
      {selectedKeyToken && (
        <div
          data-testid="kbd-key-inspector"
          className="rounded-ui-md bg-ui-header border border-ui-accent-border p-3 space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="px-2 py-0.5 rounded-ui-xs bg-ui-control border border-ui-default font-ui-mono text-xs font-semibold text-ui-primary">
                {selectedKeyToken}
              </span>
              <span className="text-[11px] text-ui-secondary">
                {selectedKeyBindings.length === 0
                  ? t('No commands bound to this key')
                  : selectedKeyBindings.length === 1
                    ? t('1 shortcut on this key')
                    : t('{count} shortcuts on this key', { count: selectedKeyBindings.length })}
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="kbd-inspector-toggle-assign"
                onClick={() => setIsAssignOpen((v) => !v)}
                className={`flex items-center gap-1 px-2 py-1 rounded-ui-xs text-[10.5px] cursor-pointer border transition-colors ${
                  isAssignOpen
                    ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent-border font-medium'
                    : 'bg-ui-control text-ui-primary border-ui-default hover:bg-ui-control-hover'
                }`}
              >
                <Plus className="w-3 h-3" />
                <span>{t('Assign command')}</span>
              </button>
              <button
                type="button"
                data-testid="kbd-inspector-close"
                onClick={() => setSelectedKeyToken(null)}
                aria-label={t('Close key details')}
                className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Existing bindings on this key */}
          {selectedKeyBindings.length > 0 && (
            <div className="space-y-1">
              {selectedKeyBindings.map((entry) => {
                const isRec = recordingCommandId === entry.command.id;
                return (
                  <div
                    key={`${entry.command.id}:${entry.shortcut}`}
                    className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-ui-sm bg-ui-panel/70 border border-ui-subtle"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`font-ui-mono text-[10.5px] px-1.5 py-0.5 rounded-ui-xs bg-ui-input border border-ui-default shrink-0 ${
                          entry.ctrl ? 'text-ui-accent font-medium' : 'text-ui-primary'
                        }`}
                      >
                        {formatShortcutLabel(entry.shortcut, platform)}
                      </span>
                      <span className="text-xs text-ui-primary truncate">
                        {td(entry.command.label)}
                      </span>
                      <span className="text-[9px] px-1.5 py-0.5 rounded-ui-xs bg-ui-header border border-ui-subtle text-ui-muted shrink-0">
                        {td(entry.command.category)}
                      </span>
                      {entry.isAltDefault && (
                        <span className="text-[9px] px-1.5 py-0.5 rounded-ui-xs bg-ui-control text-ui-muted shrink-0">
                          {t('Alt default')}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid={`kbd-inspector-rebind-${entry.command.id}`}
                        onClick={() => onStartRecording(entry.command.id)}
                        className={`px-2 py-0.5 rounded-ui-xs text-[10px] font-ui-mono cursor-pointer border transition-colors ${
                          isRec
                            ? 'bg-ui-accent text-ui-accent-contrast border-transparent font-semibold'
                            : 'bg-ui-control text-ui-primary border-ui-default hover:bg-ui-control-hover'
                        }`}
                      >
                        {isRec ? t('Press keys...') : t('Rebind')}
                      </button>
                      {!entry.isAltDefault && (
                        <button
                          type="button"
                          data-testid={`kbd-inspector-clear-${entry.command.id}`}
                          onClick={() => onClearShortcut(entry.command.id)}
                          title={t('Unbind shortcut')}
                          className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                      {entry.isOverridden && (
                        <button
                          type="button"
                          data-testid={`kbd-inspector-reset-${entry.command.id}`}
                          onClick={() => onResetShortcut(entry.command.id)}
                          title={t('Reset to default ({shortcut})', {
                            shortcut: formatShortcutLabel(entry.command.defaultShortcut, platform),
                          })}
                          className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Hold-modifier gestures on Space */}
          {selectedKeyHolds.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5 rounded-ui-sm bg-ui-panel/50 border border-ui-subtle text-[11px]">
              <div className="flex flex-wrap items-center gap-2 text-ui-secondary">
                {selectedKeyHolds.map((h) => (
                  <span key={h.slot} className="inline-flex items-center gap-1">
                    <span className="font-ui-mono text-[10px] text-ui-accent">{h.comboLabel}:</span>
                    <span>{t(h.actionLabel)}</span>
                  </span>
                ))}
              </div>
              <button
                type="button"
                onClick={onOpenModifierKeysTab}
                className="text-[10.5px] text-ui-accent hover:underline cursor-pointer shrink-0"
              >
                {t('Edit in Modifier Keys')}
              </button>
            </div>
          )}

          {/* Quick Assign Command Picker */}
          {isAssignOpen && (
            <div className="pt-2 border-t border-ui-subtle space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-ui-muted">{t('Target shortcut:')}</span>
                  {(
                    [
                      {
                        key: 'ctrl',
                        label: platform === 'mac' ? 'Cmd' : 'Ctrl',
                        active: assignCtrl,
                        toggle: () => setAssignCtrl((v) => !v),
                      },
                      { key: 'shift', label: 'Shift', active: assignShift, toggle: () => setAssignShift((v) => !v) },
                      {
                        key: 'alt',
                        label: platform === 'mac' ? 'Opt' : 'Alt',
                        active: assignAlt,
                        toggle: () => setAssignAlt((v) => !v),
                      },
                      ...(platform === 'mac'
                        ? []
                        : [{ key: 'os', label: osKeyLabel, active: assignOs, toggle: () => setAssignOs((v) => !v) }]),
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.key}
                      type="button"
                      data-testid={`kbd-assign-mod-${m.key}`}
                      aria-pressed={m.active}
                      onClick={m.toggle}
                      className={`px-1.5 py-0.5 rounded-ui-xs font-ui-mono text-[10px] border cursor-pointer transition-colors ${
                        m.active
                          ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent-border font-semibold'
                          : 'bg-ui-input text-ui-muted border-ui-subtle hover:text-ui-primary hover:bg-ui-control-hover'
                      }`}
                    >
                      + {m.label}
                    </button>
                  ))}
                  <span
                    data-testid="kbd-assign-target-preview"
                    className="px-2 py-0.5 rounded-ui-xs bg-ui-control border border-ui-default font-ui-mono text-[10.5px] font-semibold text-ui-primary"
                  >
                    {formatShortcutLabel(targetAssignShortcut, platform)}
                  </span>
                </div>

                {existingOnTargetSlot && (
                  <span className="text-[10px] text-ui-warning">
                    {t('Currently: {command}', { command: td(existingOnTargetSlot.command.label) })}
                  </span>
                )}
              </div>

              <div className="relative">
                <Search className="w-3 h-3 text-ui-icon-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  data-testid="kbd-assign-search"
                  value={assignSearch}
                  onChange={(e) => setAssignSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) e.stopPropagation();
                  }}
                  placeholder={t('Filter commands to assign to {shortcut}...', {
                    shortcut: formatShortcutLabel(targetAssignShortcut, platform),
                  })}
                  className="w-full bg-ui-input border border-ui-default rounded-ui-sm pl-7 pr-2.5 py-1 text-[11px] text-ui-primary placeholder:text-ui-muted"
                />
              </div>

              <div className="max-h-36 overflow-y-auto space-y-0.5 pr-0.5">
                {assignCandidates.length === 0 ? (
                  <div className="text-[11px] text-ui-muted py-2 text-center">
                    {t('No matching commands')}
                  </div>
                ) : (
                  assignCandidates.map((cmd) => {
                    const current = resolveCommandShortcut(cmd, shortcuts);
                    const isAlreadyThis = current === targetAssignShortcut;
                    return (
                      <button
                        key={cmd.id}
                        type="button"
                        data-testid={`kbd-assign-cmd-${cmd.id}`}
                        disabled={isAlreadyThis}
                        onClick={() => {
                          onAssignDirect(cmd.id, targetAssignShortcut);
                          setIsAssignOpen(false);
                        }}
                        className="w-full flex items-center justify-between gap-2 px-2 py-1 rounded-ui-xs text-left hover:bg-ui-control-hover transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[11px] text-ui-primary truncate">
                            {td(cmd.label)}
                          </span>
                          <span className="text-[9px] px-1 py-0.5 rounded-ui-xs bg-ui-panel border border-ui-subtle text-ui-muted shrink-0">
                            {td(cmd.category)}
                          </span>
                        </div>
                        <span className="font-ui-mono text-[10px] text-ui-muted shrink-0">
                          {isAlreadyThis
                            ? t('Assigned')
                            : current
                              ? formatShortcutLabel(current, platform)
                              : t('Unassigned')}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* "Not on this keyboard" section (for layouts where some shortcuts map to off-layout keys) */}
      {offKeyboardList.length > 0 && (
        <div
          data-testid="kbd-not-on-keyboard"
          className="flex flex-wrap items-center gap-1.5 pt-0.5"
        >
          <span className="text-[11px] text-ui-muted mr-1">{t('Not on this keyboard')}</span>
          {offKeyboardList.map((entry) => (
            <button
              key={`${entry.command.id}:${entry.shortcut}`}
              type="button"
              data-testid={`kbd-offkey-${entry.command.id}`}
              onClick={() => onStartRecording(entry.command.id)}
              title={t('Click and press a key combination to rebind')}
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default text-[10.5px] text-ui-primary cursor-pointer transition-colors"
            >
              <span
                className={`font-ui-mono font-semibold ${
                  entry.ctrl ? 'text-ui-accent' : 'text-ui-primary'
                }`}
              >
                {formatShortcutLabel(entry.shortcut, platform)}
              </span>
              <span className="text-ui-secondary">{td(entry.command.label)}</span>
            </button>
          ))}
        </div>
      )}

      {/* Matching Unassigned Commands when searching in Keyboard view */}
      {normalizedQuery && searchSummary.matchedUnassigned.length > 0 && (
        <div
          data-testid="kbd-unassigned-matches"
          className="flex flex-wrap items-center gap-1.5 pt-0.5"
        >
          <span className="text-[11px] text-ui-muted mr-1">{t('Unassigned matches')}</span>
          {searchSummary.matchedUnassigned.map((cmd) => (
            <button
              key={cmd.id}
              type="button"
              data-testid={`kbd-unassigned-cmd-${cmd.id}`}
              onClick={() => onStartRecording(cmd.id)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-ui-sm bg-ui-header hover:bg-ui-control-hover border border-ui-subtle text-[10.5px] text-ui-secondary hover:text-ui-primary cursor-pointer transition-colors"
            >
              <Plus className="w-2.5 h-2.5 text-ui-accent" />
              <span>{td(cmd.label)}</span>
            </button>
          ))}
        </div>
      )}

      {/* Footer note & Canvas gestures / Modifier Keys jump link */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-ui-subtle/70 text-[10.5px] text-ui-muted">
        <div>
          {platform === 'mac'
            ? t('⌘ Cmd, ⌥ Option = Alt · Click any key to inspect or rebind')
            : t('Click any key to inspect or assign · Click Shift, Alt, or {osKey} to preview layers', {
                osKey: osKeyLabel,
              })}
        </div>
        <button
          type="button"
          data-testid="kbd-open-modifiers-btn"
          onClick={onOpenModifierKeysTab}
          className="inline-flex items-center gap-0.5 text-ui-secondary hover:text-ui-primary cursor-pointer transition-colors"
        >
          <ChevronRight className="w-3 h-3" />
          <span>{t('Canvas hold gestures & Modifier Keys')}</span>
        </button>
      </div>
    </div>
  );
};
