import { BrushPresetId, CspBrush, MenuItem, MenuSection } from '../types/editor';
import { ShortcutOverrides } from '../types/settings';
import { ALL_DOCK_PANEL_IDS, DOCK_PANEL_META, DockPanelId } from '../types/workspace';
import { ALL_BUILTIN_BRUSHES, ALL_BUILTIN_BRUSH_SECTIONS } from './presetBrushes';
import { isBuiltinBrushDeleted } from './brushStorage';
import { CustomSubToolGroup, buildBrushToCustomGroupMap } from './subToolGroups';
import { activateSubToolGroup, activateSubToolPreset } from './subToolNavigation';
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from './safeStorage';
import {
  DEFAULT_COMMANDS,
  ShortcutPlatform,
  detectShortcutPlatform,
  getOsModifierDisplayName,
  getSubToolCommandId,
  getSubToolGroupCommandId,
  parseShortcut,
  resolveCommandShortcut,
} from './shortcutManager';
import {
  toolStoreActions,
  uiStoreActions,
  workspaceStoreActions,
} from '../stores';
import { t, td } from '../i18n';
import type { RetouchMode } from './toolConfigs';

export type SearchCommandKind = 'tool' | 'panel' | 'command' | 'subtool';

export interface SearchCommandEntry {
  id: string;
  label: string;
  englishLabel?: string;
  category: string;
  englishCategory?: string;
  kind: SearchCommandKind;
  shortcut?: string;
  shortcutCommandId?: string;
  subtitle?: string;
  keywords?: string[];
  disabled?: boolean;
  checked?: boolean;
  danger?: boolean;
  execute: () => void;
}

export interface RankedSearchCommand {
  entry: SearchCommandEntry;
  score: number;
  labelMatchRanges: Array<[number, number]>;
}

const RECENT_COMMANDS_STORAGE_KEY = 'ink_studio_recent_search_commands_v1';
const MAX_RECENT_COMMANDS = 16;

const DEFAULT_COMMAND_MAP = new Map(DEFAULT_COMMANDS.map((c) => [c.id, c]));

/**
 * Formats a canonical shortcut string in Photoshop's compact right-column style
 * (e.g. 'B', 'Ctrl+T', 'Shift+H', 'Ctrl+Alt+0', 'Del'). Returns '' when unassigned.
 */
export function formatCompactShortcut(
  raw: string | undefined,
  platform: ShortcutPlatform = detectShortcutPlatform()
): string {
  if (!raw) return '';
  const parsed = parseShortcut(raw);
  if (!parsed) return '';

  const parts: string[] = [];
  if (parsed.ctrl) parts.push(platform === 'mac' ? 'Cmd' : 'Ctrl');
  if (parsed.meta) parts.push(getOsModifierDisplayName(platform));
  if (parsed.shift) parts.push('Shift');
  if (parsed.alt) parts.push(platform === 'mac' ? 'Opt' : 'Alt');

  let displayKey = parsed.key;
  if (displayKey === 'Delete') displayKey = 'Del';
  else if (displayKey === 'Escape') displayKey = 'Esc';
  else if (displayKey === 'Backspace') displayKey = 'Bksp';
  else if (displayKey === 'ArrowUp') displayKey = '↑';
  else if (displayKey === 'ArrowDown') displayKey = '↓';
  else if (displayKey === 'ArrowLeft') displayKey = '←';
  else if (displayKey === 'ArrowRight') displayKey = '→';

  parts.push(displayKey);
  return parts.join('+');
}

/**
 * Resolves the live compact shortcut label for a registered command ID,
 * respecting user overrides in `appSettings.shortcuts`.
 */
export function resolveCompactCommandShortcut(
  commandId: string,
  overrides?: ShortcutOverrides,
  platform: ShortcutPlatform = detectShortcutPlatform()
): string {
  const cmd = DEFAULT_COMMAND_MAP.get(commandId);
  if (cmd) {
    const raw = resolveCommandShortcut(cmd, overrides);
    return formatCompactShortcut(raw, platform);
  }
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, commandId)) {
    return formatCompactShortcut(overrides[commandId], platform);
  }
  return '';
}

export function loadRecentSearchCommandIds(): string[] {
  try {
    const raw = safeLocalStorageGetItem(RECENT_COMMANDS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === 'string' && x.length > 0)
      .slice(0, MAX_RECENT_COMMANDS);
  } catch {
    return [];
  }
}

export function recordRecentSearchCommandId(commandId: string): string[] {
  if (!commandId) return loadRecentSearchCommandIds();
  const prev = loadRecentSearchCommandIds().filter((id) => id !== commandId);
  const next = [commandId, ...prev].slice(0, MAX_RECENT_COMMANDS);
  safeLocalStorageSetItem(RECENT_COMMANDS_STORAGE_KEY, JSON.stringify(next), 'recent search commands');
  return next;
}

// Map menu item IDs to centralized ShortcutManager command IDs so custom user
// shortcut overrides automatically appear in Search Commands.
const MENU_ITEM_TO_SHORTCUT_ID: Record<string, string> = {
  'file-new': 'file.new',
  'file-open': 'file.open',
  'file-save': 'file.save',
  'file-save-incremental': 'file.saveIncremental',
  'file-save-as': 'file.saveAs',
  'edit-undo': 'edit.undo',
  'edit-redo': 'edit.redo',
  'edit-cut': 'edit.cut',
  'edit-copy': 'edit.copy',
  'edit-paste': 'edit.paste',
  'edit-move-selection-layer': 'edit.moveSelectionToNewLayer',
  'edit-delete': 'edit.delete',
  'edit-transform': 'edit.transform',
  'edit-puppet-warp': 'edit.puppetWarp',
  'edit-cage-transform': 'edit.cageTransform',
  'edit-deselect': 'edit.deselect',
  'edit-tonal-hue-saturation': 'edit.hueSaturation',
  'edit-tonal-reverse-gradient': 'edit.invertColors',
  'edit-settings': 'app.preferences',
  'select-all': 'edit.selectAll',
  'select-deselect': 'edit.deselect',
  'select-invert': 'edit.invertSelection',
  'select-cut': 'edit.cut',
  'select-copy': 'edit.copy',
  'select-move-to-layer': 'edit.moveSelectionToNewLayer',
  'select-delete': 'edit.delete',
  'select-transform': 'edit.transform',
  'layer-new-raster': 'layer.newRaster',
  'layer-duplicate': 'layer.duplicate',
  'layer-delete': 'layer.delete',
  'view-zoom-in': 'view.zoomIn',
  'view-zoom-out': 'view.zoomOut',
  'view-reset-zoom': 'view.resetZoom',
  'view-zoom-100': 'view.zoomActualSize',
  'view-reset-rotation': 'view.resetRotation',
  'view-flip-horizontal': 'view.flipHorizontal',
  'view-flip-vertical': 'view.flipVertical',
  'view-value-check': 'view.valueCheck',
  'view-nav-mode-split': 'view.navigatorValueMode',
  'view-straight-ruler': 'view.straightRuler',
  'view-toggle-ruler': 'view.perspectiveRuler',
  'view-toggle-snap': 'view.perspectiveSnap',
  'view-proof-colors': 'view.softProof',
  'view-gamut-warning': 'view.gamutWarning',
  'ruler-toggle-visibility': 'view.perspectiveRuler',
  'ruler-toggle-snap': 'view.perspectiveSnap',
  'anim-toggle-timeline': 'anim.toggleTimeline',
  'anim-new-cel': 'anim.addCel',
  'window-toggle-palettes': 'view.togglePalettes',
  'window-toggle-quick-brushes': 'view.toggleQuickBrushPanel',
  'edit-touch-settings': 'app.touchSettings',
};

// Menu item IDs skipped when flattening menuSections to prevent duplicates
// (already represented as dedicated Panel entries, Search Commands itself, or duplicate aliases).
const SKIPPED_MENU_ITEM_IDS = new Set<string>([
  'edit-search-commands',
  'window-appearance-studio',
  'window-toggle-quick-brushes',
  'select-deselect',
  'select-move-to-layer',
  'edit-import-3d',
  'layer-add-ruler-1p',
  'layer-add-ruler-2p',
  'layer-add-ruler-3p-birds',
  'layer-add-ruler-3p-worms',
  'layer-remove-ruler',
  'view-toggle-ruler',
  'view-toggle-snap',
  'filter-levels', // same dialog as edit-tonal-level-correction
]);

// Extra discoverability synonyms keyed by menu item ID or command ID
const COMMAND_KEYWORDS: Record<string, string[]> = {
  'file-new': ['create', 'document', 'blank', 'canvas'],
  'file-open': ['load', 'import', 'psd', 'png', 'image'],
  'file-save': ['write', 'store', 'disk'],
  'file-save-incremental': ['version', 'increment', 'copy', 'backup', 'iteration', 'snapshot'],
  'file-save-as': ['copy', 'export', 'rename'],
  'file-export-image': ['png', 'jpg', 'jpeg', 'webp', 'psd', 'render'],
  'file-clear': ['wipe', 'erase all', 'reset canvas'],
  'edit-undo': ['back', 'revert'],
  'edit-redo': ['forward'],
  'edit-transform': ['scale', 'rotate', 'skew', 'resize', 'move', 'perspective', 'mesh'],
  'edit-puppet-warp': ['pins', 'bend', 'deform', 'mesh'],
  'edit-cage-transform': ['polygon', 'warp', 'deform'],
  'edit-resize-canvas': ['crop', 'dimensions', 'dpi', 'size', 'width', 'height'],
  'edit-canvas-texture': ['paper', 'grain', 'roughness'],
  'edit-settings': ['preferences', 'options', 'config', 'shortcuts', 'hotkeys'],
  'edit-tonal-reverse-gradient': ['invert colors', 'negative'],
  'edit-tonal-hue-saturation': ['hsl', 'hsv', 'color', 'luminosity'],
  'edit-tonal-level-correction': ['levels', 'histogram', 'contrast'],
  'edit-tonal-brightness-contrast': ['exposure', 'tone'],
  'view-flip-horizontal': ['mirror', 'reverse', 'flip h'],
  'view-flip-vertical': ['mirror', 'flip v'],
  'view-value-check': ['grayscale', 'black and white', 'bw', 'tone check', 'luminance'],
  'view-proof-colors': ['cmyk', 'soft proof', 'print'],
  'view-straight-ruler': ['line guide', 'ruler'],
  'window-toggle-palettes': ['focus mode', 'fullscreen', 'hide ui', 'zen'],
  'filter-gaussian-blur': ['soften', 'smooth', 'blur'],
  'filter-unsharp-mask': ['sharpen', 'crisp', 'detail'],
  'filter-film-grain': ['noise', 'texture'],
  'filter-sharpen': ['crisp', 'detail', 'focus'],
  'filter-tone-curve': ['curves', 'contrast'],
  'filter-gradient-map': ['recolor', 'duotone', 'tint'],
  'filter-color-balance': ['color adjustment', 'cast', 'cyan', 'magenta', 'yellow'],
  'filter-hsl-adjust': ['hue', 'saturation', 'lightness', 'value', 'colorize', 'color range'],
  'filter-desaturate': ['grayscale', 'black and white', 'gray'],
  'filter-auto-contrast': ['normalize', 'auto levels', 'color cast'],
  'filter-color-to-alpha': ['transparent', 'remove background', 'remove white'],
  'filter-halftone': ['dots', 'comic', 'print', 'cmyk', 'screentone'],
  'filter-oil-paint': ['painting', 'artistic', 'brush strokes'],
  'filter-pixelize': ['mosaic', 'pixelate', 'censor', 'pixel art'],
  'filter-reduce-colors': ['index colors', 'palettize', 'dither', 'palette'],
  'filter-edge-detect': ['outline', 'sobel', 'lines', 'extract'],
  'filter-emboss': ['relief', 'bump'],
  'layer-new-raster': ['add layer', 'create layer'],
  'layer-new-folder': ['group', 'directory'],
  'layer-styles': ['stroke', 'drop shadow', 'outer glow', 'effects', 'fx'],
};

const PANEL_KEYWORDS: Record<DockPanelId, string[]> = {
  tools: ['toolbar', 'tool strip', 'instruments'],
  subtool: ['brushes', 'presets', 'pens', 'sub tools'],
  'tool-property': ['settings', 'options', 'inspector', 'brush settings'],
  'brush-size': ['diameter', 'thickness', 'presets'],
  navigator: ['minimap', 'preview', 'zoom', 'bird eye'],
  'sub-view': ['reference', 'ref', 'images', 'moodboard'],
  'studio-3d': ['3d', 'model', 'mannequin', 'pose', 'figure'],
  'objects-3d': ['3d', 'model', 'objects', 'scene', 'list', 'layers'],
  'materials-3d': ['3d', 'model', 'mannequin', 'body', 'hand', 'head', 'face', 'primitive', 'library'],
  info: ['coordinates', 'rgb', 'hex', 'memory'],
  color: ['wheel', 'triangle', 'hue', 'hsv', 'picker'],
  'color-sliders': ['rgb', 'hsv', 'hsl', 'cmyk', 'sliders'],
  'color-sets': ['swatches', 'palette'],
  'color-history': ['recent colors', 'swatches'],
  layers: ['layer stack', 'opacity', 'blend mode', 'mask'],
  history: ['undo', 'redo', 'timeline', 'steps'],
  'quick-access': ['shortcuts', 'favorites', 'macros'],
  'auto-actions': ['macros', 'batch', 'record', 'play'],
  pages: ['page manager', 'comic', 'manga', 'project', 'story', 'spread'],
};

const RETOUCH_SUBTOOLS: ReadonlyArray<{
  mode: RetouchMode;
  label: string;
  keywords: string[];
}> = [
  { mode: 'smudge', label: 'Smudge Tool', keywords: ['retouch', 'blend', 'finger', 'smear'] },
  { mode: 'blur', label: 'Blur Tool', keywords: ['retouch', 'soften', 'smooth'] },
  { mode: 'dodge', label: 'Dodge Tool', keywords: ['retouch', 'lighten', 'brighten', 'highlight'] },
  { mode: 'burn', label: 'Burn Tool', keywords: ['retouch', 'darken', 'shadow'] },
  { mode: 'sponge', label: 'Sponge Tool', keywords: ['retouch', 'saturate', 'desaturate'] },
  { mode: 'clone-stamp', label: 'Clone Stamp Tool', keywords: ['retouch', 'stamp', 'duplicate', 'copy'] },
  { mode: 'heal', label: 'Healing Brush Tool', keywords: ['retouch', 'repair', 'spot', 'blemish'] },
];

function stripTrailingEllipsis(label: string): string {
  return label.replace(/(\.{3}|…)\s*$/, '').trim();
}

export interface BuildSearchCatalogParams {
  menuSections: MenuSection[];
  shortcuts: ShortcutOverrides;
  hasOpenDocument: boolean;
  visiblePanelIds: ReadonlySet<DockPanelId>;
  quickBrushPanelVisible: boolean;
  isAppearanceStudioOpen: boolean;
  customBrushes: readonly CspBrush[];
  customSubToolGroups: readonly CustomSubToolGroup[];
  onExecuteShortcutCommand: (commandId: string) => boolean;
  onOpenCollabModal?: () => void;
  onShowToast?: (msg: string) => void;
  platform?: ShortcutPlatform;
}

/**
 * Builds the complete live searchable catalog of Tools, Retouch/Gradient sub-tools,
 * Panels, Menu commands (including submenus), Settings shortcuts, and Sub Tools / Brushes.
 */
export function buildSearchCommandCatalog(params: BuildSearchCatalogParams): SearchCommandEntry[] {
  const {
    menuSections,
    shortcuts,
    hasOpenDocument,
    visiblePanelIds,
    quickBrushPanelVisible,
    isAppearanceStudioOpen,
    customBrushes,
    customSubToolGroups,
    onExecuteShortcutCommand,
    onOpenCollabModal,
    onShowToast,
    platform = detectShortcutPlatform(),
  } = params;

  const entries: SearchCommandEntry[] = [];
  const toolCategory = t('Tool');
  const panelCategory = t('Panel');
  const subToolCategory = t('Sub Tool');

  const getShortcut = (cmdId: string) => resolveCompactCommandShortcut(cmdId, shortcuts, platform);

  // -------------------------------------------------------------------------
  // 1. Primary Tools (all Tools from DEFAULT_COMMANDS with toolId)
  // -------------------------------------------------------------------------
  const toolKeywordsMap: Record<string, string[]> = {
    'tool.brush': ['paint', 'draw', 'pen', 'ink', 'pencil'],
    'tool.decoration': ['pattern', 'lace', 'sparkle', 'stamp', 'background', 'effect'],
    'tool.eraser': ['erase', 'rub', 'clear'],
    'tool.pipette': ['color picker', 'sample', 'eyedropper', 'pipette'],
    'tool.liquify': ['warp', 'push', 'expand', 'pinch', 'twirl'],
    'tool.selectRect': ['marquee', 'box', 'rectangular', 'select'],
    'tool.selectLasso': ['freehand', 'selection', 'lasso'],
    'tool.selectWand': ['auto select', 'contiguous', 'magic', 'wand'],
    'tool.selectPen': ['selection brush', 'mask pen', 'paint selection'],
    'tool.fill': ['paint bucket', 'flood fill', 'bucket'],
    'tool.easyFill': ['smart fill', 'flatting', 'flats', 'fill brush', 'bucket', 'recolor'],
    'tool.gradient': ['linear', 'radial', 'conical', 'diamond', 'mesh', 'fade'],
    'tool.retouch': ['smudge', 'blur', 'dodge', 'burn', 'sponge', 'clone', 'heal'],
    'tool.shape': ['line', 'rectangle', 'ellipse', 'circle', 'triangle', 'polygon', 'star', 'arrow', 'figure'],
    'tool.pen': ['bezier', 'vector', 'path', 'curve', 'anchor'],
    'tool.text': ['type', 'font', 'typography', 'letter', 'speech'],
    'tool.frame': ['manga', 'comic', 'panel', 'border'],
    'tool.3d': ['3d', 'model', 'camera', 'pose', 'mannequin', 'lighting'],
    'tool.object': ['vector select', 'edit vector', 'frame select'],
  };

  for (const cmd of DEFAULT_COMMANDS) {
    if (!cmd.toolId) continue;
    const toolId = cmd.toolId;
    const is3d = toolId === '3d';
    entries.push({
      id: cmd.id,
      label: td(cmd.label),
      englishLabel: cmd.label,
      category: toolCategory,
      englishCategory: 'Tool',
      kind: 'tool',
      shortcut: getShortcut(cmd.id),
      shortcutCommandId: cmd.id,
      keywords: [...(toolKeywordsMap[cmd.id] ?? []), cmd.description],
      disabled: is3d && !hasOpenDocument,
      execute: () => {
        if (is3d && !hasOpenDocument) return;
        toolStoreActions.selectTool(toolId);
      },
    });
  }

  // Dedicated Retouch sub-mode tools (Smudge, Blur, Dodge, Burn, Sponge, Clone Stamp, Healing Brush)
  const retouchShortcut = getShortcut('tool.retouch');
  for (const sub of RETOUCH_SUBTOOLS) {
    entries.push({
      id: `tool.retouch.${sub.mode}`,
      label: t(sub.label),
      englishLabel: sub.label,
      category: toolCategory,
      englishCategory: 'Tool',
      kind: 'tool',
      shortcut: retouchShortcut,
      shortcutCommandId: 'tool.retouch',
      keywords: sub.keywords,
      execute: () => {
        toolStoreActions.updateRetouchSettings({ mode: sub.mode });
        toolStoreActions.selectTool('retouch');
      },
    });
  }

  // Dedicated Mesh Gradient tool entry
  entries.push({
    id: 'tool.gradient.mesh',
    label: t('Mesh Gradient Tool'),
    englishLabel: 'Mesh Gradient Tool',
    category: toolCategory,
    englishCategory: 'Tool',
    kind: 'tool',
    shortcut: getShortcut('tool.gradient'),
    shortcutCommandId: 'tool.gradient',
    keywords: ['gradient', 'mesh', 'warp', 'nodes', 'color blend'],
    execute: () => {
      toolStoreActions.updateGradientSettings({ type: 'mesh' });
      toolStoreActions.selectTool('gradient');
    },
  });

  // -------------------------------------------------------------------------
  // 2. Panels & Studio Drawers
  // -------------------------------------------------------------------------
  for (const pid of ALL_DOCK_PANEL_IDS) {
    const meta = DOCK_PANEL_META[pid];
    entries.push({
      id: `panel.${pid}`,
      label: td(meta.title),
      englishLabel: meta.title,
      category: panelCategory,
      englishCategory: 'Panel',
      kind: 'panel',
      keywords: [...(PANEL_KEYWORDS[pid] ?? []), 'dock', 'window', 'palette'],
      checked: visiblePanelIds.has(pid),
      execute: () => {
        workspaceStoreActions.focusOrOpenPanel(pid);
      },
    });
  }

  entries.push({
    id: 'panel.quick-brush',
    label: t('Quick-Access Brush Panel'),
    englishLabel: 'Quick-Access Brush Panel',
    category: panelCategory,
    englishCategory: 'Panel',
    kind: 'panel',
    shortcut: getShortcut('view.toggleQuickBrushPanel'),
    shortcutCommandId: 'view.toggleQuickBrushPanel',
    keywords: ['quick brush', 'floating', 'palette', 'favorites'],
    checked: quickBrushPanelVisible,
    execute: () => {
      const visible = workspaceStoreActions.toggleQuickBrushPanelVisible();
      onShowToast?.(visible ? t('Quick Brush Panel: Shown') : t('Quick Brush Panel: Hidden'));
    },
  });

  entries.push({
    id: 'panel.appearance-studio',
    label: t('Appearance Studio'),
    englishLabel: 'Appearance Studio',
    category: panelCategory,
    englishCategory: 'Panel',
    kind: 'panel',
    keywords: ['theme', 'look', 'dark', 'light', 'accent', 'colors', 'chrome', 'ui'],
    checked: isAppearanceStudioOpen,
    execute: () => {
      uiStoreActions.toggleAppearanceStudio();
    },
  });

  entries.push({
    id: 'panel.brush-studio',
    label: t('Brush Studio'),
    englishLabel: 'Brush Studio',
    category: panelCategory,
    englishCategory: 'Panel',
    kind: 'panel',
    keywords: ['brush editor', 'tip', 'dynamics', 'grain', 'dual brush', 'texture'],
    execute: () => {
      uiStoreActions.setBrushStudioModalOpen(true);
    },
  });

  if (onOpenCollabModal) {
    entries.push({
      id: 'panel.collab',
      label: t('Collaborative Session'),
      englishLabel: 'Collaborative Session',
      category: panelCategory,
      englishCategory: 'Panel',
      kind: 'panel',
      keywords: ['multiplayer', 'collab', 'host', 'join', 'room', 'invite', 'peers'],
      execute: () => {
        onOpenCollabModal();
      },
    });
  }

  // Direct jump to Keyboard Shortcuts settings (for quick hotkey reassignment)
  entries.push({
    id: 'app.keyboardShortcuts',
    label: t('Keyboard Shortcuts'),
    englishLabel: 'Keyboard Shortcuts',
    category: t('Settings'),
    englishCategory: 'Settings',
    kind: 'command',
    keywords: ['hotkeys', 'keybindings', 'rebind', 'assign', 'search commands hotkey', 'shortcuts'],
    execute: () => {
      uiStoreActions.setSettingsModalOpen(true, 'shortcuts');
    },
  });

  // -------------------------------------------------------------------------
  // 3. Tool / Color / Navigation shortcut commands not duplicated in MenuBar
  // -------------------------------------------------------------------------
  const extraShortcutCommands: ReadonlyArray<{
    id: string;
    category: string;
    englishCategory: string;
    keywords: string[];
    requiresDoc?: boolean;
  }> = [
    {
      id: 'tool.brushSizeUp',
      category: t('Tool'),
      englishCategory: 'Tool',
      keywords: ['bigger', 'larger', 'radius', 'diameter'],
    },
    {
      id: 'tool.brushSizeDown',
      category: t('Tool'),
      englishCategory: 'Tool',
      keywords: ['smaller', 'radius', 'diameter'],
    },
    {
      id: 'color.swap',
      category: t('Color'),
      englishCategory: 'Color',
      keywords: ['foreground', 'background', 'primary', 'secondary', 'switch'],
    },
    {
      id: 'color.reset',
      category: t('Color'),
      englishCategory: 'Color',
      keywords: ['black', 'white', 'default', 'reset'],
    },
    {
      id: 'color.transparent',
      category: t('Color'),
      englishCategory: 'Color',
      keywords: ['alpha', 'erase with brush', 'clear ink'],
    },
    {
      id: 'tool.prevSubTool',
      category: t('Tool'),
      englishCategory: 'Tool',
      keywords: ['brush', 'cycle', 'previous'],
    },
    {
      id: 'tool.nextSubTool',
      category: t('Tool'),
      englishCategory: 'Tool',
      keywords: ['brush', 'cycle', 'next'],
    },
    {
      id: 'tool.prevSubToolGroup',
      category: t('Tool'),
      englishCategory: 'Tool',
      keywords: ['group', 'tab', 'previous'],
    },
    {
      id: 'tool.nextSubToolGroup',
      category: t('Tool'),
      englishCategory: 'Tool',
      keywords: ['group', 'tab', 'next'],
    },
    {
      id: 'layer.group',
      category: t('Layer'),
      englishCategory: 'Layer',
      keywords: ['folder', 'nest', 'combine'],
      requiresDoc: true,
    },
    {
      id: 'view.toggleLeftPanel',
      category: t('Window'),
      englishCategory: 'Window',
      keywords: ['sidebar', 'tools', 'hide', 'show'],
    },
  ];

  for (const extra of extraShortcutCommands) {
    const def = DEFAULT_COMMAND_MAP.get(extra.id);
    if (!def) continue;
    const isDisabled = Boolean(extra.requiresDoc && !hasOpenDocument);
    entries.push({
      id: `cmd.${def.id}`,
      label: td(def.label),
      englishLabel: def.label,
      category: extra.category,
      englishCategory: extra.englishCategory,
      kind: 'command',
      shortcut: getShortcut(def.id),
      shortcutCommandId: def.id,
      keywords: [...extra.keywords, def.description],
      disabled: isDisabled,
      execute: () => {
        if (isDisabled) return;
        onExecuteShortcutCommand(def.id);
      },
    });
  }

  // -------------------------------------------------------------------------
  // 4. Live Menu Commands (flattened recursively across all menuSections)
  // -------------------------------------------------------------------------
  const pushMenuItems = (
    items: readonly MenuItem[],
    sectionLabel: string,
    sectionId: string,
    parentTrail: string[] = []
  ) => {
    for (const item of items) {
      if (item.divider) continue;
      if (SKIPPED_MENU_ITEM_IDS.has(item.id)) continue;
      if (item.id.startsWith('window-panel-')) continue;

      if (item.submenu && item.submenu.length > 0) {
        const cleanGroup = stripTrailingEllipsis(item.label);
        pushMenuItems(item.submenu, sectionLabel, sectionId, [...parentTrail, cleanGroup]);
        continue;
      }

      if (!item.onClick) continue;

      const shortcutCmdId = MENU_ITEM_TO_SHORTCUT_ID[item.id];
      const liveShortcut = shortcutCmdId
        ? getShortcut(shortcutCmdId)
        : formatCompactShortcut(item.shortcut, platform);
      const cleanLabel = stripTrailingEllipsis(item.label);
      const subtitle = parentTrail.length > 0 ? parentTrail.join(' › ') : undefined;
      const shortcutDef = shortcutCmdId ? DEFAULT_COMMAND_MAP.get(shortcutCmdId) : undefined;

      entries.push({
        id: `menu.${item.id}`,
        label: cleanLabel,
        englishLabel: shortcutDef?.label,
        category: sectionLabel,
        englishCategory: sectionId,
        kind: 'command',
        shortcut: liveShortcut || undefined,
        shortcutCommandId: shortcutCmdId,
        subtitle,
        keywords: [
          ...parentTrail,
          ...(COMMAND_KEYWORDS[item.id] ?? []),
          ...(shortcutDef ? [shortcutDef.description] : []),
        ],
        disabled: Boolean(item.disabled),
        checked: item.checked,
        danger: item.danger,
        execute: () => {
          if (item.disabled) return;
          item.onClick?.();
        },
      });
    }
  };

  for (const section of menuSections) {
    pushMenuItems(section.items, section.label, section.id);
  }

  // -------------------------------------------------------------------------
  // 5. Sub Tools (Custom Sub Tool Groups, Custom Brushes, Built-in Brushes)
  // -------------------------------------------------------------------------
  const ownerMap = buildBrushToCustomGroupMap(customSubToolGroups);
  const sectionLabelMap = new Map<string, string>(
    ALL_BUILTIN_BRUSH_SECTIONS.map((s) => [s.id, s.label])
  );

  for (const group of customSubToolGroups) {
    const cmdId = getSubToolGroupCommandId(group.id);
    entries.push({
      id: cmdId,
      label: t('Group: {name}', { name: group.name }),
      englishLabel: `Group: ${group.name}`,
      category: subToolCategory,
      englishCategory: 'Sub Tool',
      kind: 'subtool',
      shortcut: getShortcut(cmdId) || undefined,
      shortcutCommandId: cmdId,
      subtitle: t('Custom Group'),
      keywords: [group.name, 'brush group', 'sub tool group'],
      execute: () => {
        const res = activateSubToolGroup(group.id, customBrushes);
        if (res) {
          onShowToast?.(
            res.activatedBrushName
              ? t('Group: {group} · {brush}', {
                  group: td(res.groupName),
                  brush: td(res.activatedBrushName),
                })
              : t('Group: {group}', { group: td(res.groupName) })
          );
        }
      },
    });
  }

  const pushBrushSubTool = (
    presetId: BrushPresetId,
    rawName: string,
    groupName: string,
    isCustom: boolean
  ) => {
    const cmdId = getSubToolCommandId(presetId);
    const displayLabel = isCustom ? rawName : td(rawName);
    entries.push({
      id: cmdId,
      label: displayLabel,
      englishLabel: rawName,
      category: subToolCategory,
      englishCategory: 'Sub Tool',
      kind: 'subtool',
      shortcut: getShortcut(cmdId) || undefined,
      shortcutCommandId: cmdId,
      subtitle: td(groupName),
      keywords: ['brush', 'pen', 'subtool', groupName, rawName],
      execute: () => {
        const res = activateSubToolPreset(presetId, customBrushes);
        if (res) {
          onShowToast?.(t('Sub Tool: {name}', { name: td(res.name) }));
        }
      },
    });
  };

  for (const brush of customBrushes) {
    const owner = ownerMap.get(brush.id);
    pushBrushSubTool(brush.id, brush.name, owner ? owner.name : brush.badge || 'Custom', true);
  }

  for (const builtin of ALL_BUILTIN_BRUSHES) {
    if (isBuiltinBrushDeleted(builtin.id)) continue;
    const owner = ownerMap.get(builtin.id);
    const sectionLabel =
      owner ? owner.name : sectionLabelMap.get(builtin.category) || builtin.badge || 'Brush';
    pushBrushSubTool(builtin.id, builtin.name, sectionLabel, false);
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Fast Fuzzy / Prefix / Multi-Token Ranking with Highlight Ranges
// ---------------------------------------------------------------------------

function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const last = out[out.length - 1];
    if (cur[0] <= last[1]) {
      last[1] = Math.max(last[1], cur[1]);
    } else {
      out.push([cur[0], cur[1]]);
    }
  }
  return out;
}

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1];
  return prev === ' ' || prev === '-' || prev === '_' || prev === '/' || prev === '(' || prev === ':';
}

interface TextMatchResult {
  score: number;
  ranges: Array<[number, number]>;
}

function scoreTokenAgainstText(text: string, token: string): TextMatchResult | null {
  if (!text || !token) return null;
  const lower = text.toLowerCase();

  // 1. Exact full match
  if (lower === token) {
    return { score: 1000, ranges: [[0, text.length]] };
  }

  // 2. Prefix match from start
  if (lower.startsWith(token)) {
    return { score: 640 - Math.min(80, text.length), ranges: [[0, token.length]] };
  }

  // 3. Word-boundary prefix match (e.g. "stamp" in "Clone Stamp Tool")
  let searchFrom = 0;
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(token, searchFrom);
    if (idx < 0) break;
    if (isWordBoundary(lower, idx)) {
      return {
        score: 480 - Math.min(80, idx * 2) - Math.min(40, text.length * 0.4),
        ranges: [[idx, idx + token.length]],
      };
    }
    searchFrom = idx + 1;
  }

  // 4. Contiguous substring match
  const subIdx = lower.indexOf(token);
  if (subIdx >= 0) {
    return {
      score: 300 - Math.min(80, subIdx * 2) - Math.min(40, text.length * 0.4),
      ranges: [[subIdx, subIdx + token.length]],
    };
  }

  // 5. Tight fuzzy subsequence match: allow compact typo/acronym matches (e.g. "gb" -> "Gaussian Blur",
  // "clst" -> "Clone Stamp") while rejecting noisy scattered hits across unrelated words.
  if (token.length >= 2) {
    let qi = 0;
    let consecutive = 0;
    let score = 120;
    let firstMatchIdx = -1;
    let lastMatchIdx = -1;
    let nonBoundaryJumps = 0;
    const rawRanges: Array<[number, number]> = [];
    for (let ti = 0; ti < lower.length && qi < token.length; ti += 1) {
      if (lower[ti] === token[qi]) {
        if (firstMatchIdx < 0) firstMatchIdx = ti;
        if (lastMatchIdx >= 0 && ti - lastMatchIdx > 1 && !isWordBoundary(lower, ti)) {
          nonBoundaryJumps += 1;
        }
        if (isWordBoundary(lower, ti)) score += 28;
        if (consecutive > 0) score += 20;
        score -= Math.min(10, ti * 0.15);
        rawRanges.push([ti, ti + 1]);
        lastMatchIdx = ti;
        consecutive += 1;
        qi += 1;
      } else {
        consecutive = 0;
      }
    }
    if (qi === token.length && firstMatchIdx >= 0) {
      const span = lastMatchIdx - firstMatchIdx + 1;
      const maxCompactSpan = Math.max(token.length + 4, Math.ceil(token.length * 2.2));
      const isCleanAcronym = nonBoundaryJumps === 0 && isWordBoundary(lower, firstMatchIdx);
      if (isCleanAcronym || (span <= maxCompactSpan && nonBoundaryJumps <= 1)) {
        return { score: Math.max(40, score), ranges: mergeRanges(rawRanges) };
      }
    }
  }

  return null;
}

const KIND_ORDER_EMPTY: Record<SearchCommandKind, number> = {
  tool: 0,
  panel: 1,
  command: 2,
  subtool: 3,
};

const KIND_SEARCH_BONUS: Record<SearchCommandKind, number> = {
  tool: 24,
  command: 18,
  panel: 16,
  subtool: 4,
};

/**
 * Filters and ranks catalog entries for a user query.
 * - Empty query: returns Tools alphabetically first (matching Photoshop's default Search Commands view),
 *   followed by Panels, Commands, and Sub Tools, with disabled items sorted to the end.
 * - Non-empty query: multi-token fuzzy/prefix/keyword/shortcut matching with inline label highlight spans.
 */
export function rankSearchCommands(
  entries: readonly SearchCommandEntry[],
  rawQuery: string,
  recentCommandIds: readonly string[] = []
): RankedSearchCommand[] {
  const query = rawQuery.trim().toLowerCase();

  if (!query) {
    return entries
      .map((entry, idx) => ({ entry, idx }))
      .sort((a, b) => {
        const disabledDiff = (a.entry.disabled ? 1 : 0) - (b.entry.disabled ? 1 : 0);
        if (disabledDiff !== 0) return disabledDiff;
        const kindDiff = KIND_ORDER_EMPTY[a.entry.kind] - KIND_ORDER_EMPTY[b.entry.kind];
        if (kindDiff !== 0) return kindDiff;
        if (a.entry.kind === 'tool' || a.entry.kind === 'panel') {
          return a.entry.label.localeCompare(b.entry.label);
        }
        return a.idx - b.idx;
      })
      .map(({ entry }) => ({
        entry,
        score: 0,
        labelMatchRanges: [],
      }));
  }

  const recentRankMap = new Map<string, number>();
  recentCommandIds.forEach((id, i) => {
    recentRankMap.set(id, Math.max(4, 36 - i * 3));
  });

  const tokens = query.split(/\s+/).filter(Boolean);
  const normalizedShortcutQuery = query.replace(/\s+/g, '');
  const results: RankedSearchCommand[] = [];

  for (const entry of entries) {
    let totalScore = 0;
    const allLabelRanges: Array<[number, number]> = [];
    let matchedAllTokens = true;

    // Bonus for full phrase matching directly on label
    const fullLabelMatch = scoreTokenAgainstText(entry.label, query);
    if (fullLabelMatch) {
      totalScore += fullLabelMatch.score * 1.15;
      allLabelRanges.push(...fullLabelMatch.ranges);
    }

    // Check direct full shortcut match (e.g. "ctrl+t" or "shift+h")
    const compactShortcutLower = entry.shortcut ? entry.shortcut.toLowerCase().replace(/\s+/g, '') : '';
    const fullShortcutExact =
      compactShortcutLower.length > 0 && compactShortcutLower === normalizedShortcutQuery;
    if (fullShortcutExact) {
      totalScore += 750;
    }

    for (const token of tokens) {
      let bestTokenScore = -1;

      const labelHit = scoreTokenAgainstText(entry.label, token);
      if (labelHit) {
        bestTokenScore = Math.max(bestTokenScore, labelHit.score);
        allLabelRanges.push(...labelHit.ranges);
      }

      if (entry.englishLabel && entry.englishLabel !== entry.label) {
        const enHit = scoreTokenAgainstText(entry.englishLabel, token);
        if (enHit) {
          bestTokenScore = Math.max(bestTokenScore, enHit.score * 0.92);
        }
      }

      const catHit = scoreTokenAgainstText(entry.category, token);
      if (catHit) {
        bestTokenScore = Math.max(bestTokenScore, catHit.score * 0.55);
      }

      if (entry.englishCategory && entry.englishCategory.toLowerCase() !== entry.category.toLowerCase()) {
        const enCatHit = scoreTokenAgainstText(entry.englishCategory, token);
        if (enCatHit) {
          bestTokenScore = Math.max(bestTokenScore, enCatHit.score * 0.5);
        }
      }

      if (entry.subtitle) {
        const subHit = scoreTokenAgainstText(entry.subtitle, token);
        if (subHit) {
          bestTokenScore = Math.max(bestTokenScore, subHit.score * 0.6);
        }
      }

      if (compactShortcutLower) {
        const cleanTok = token.replace(/\s+/g, '');
        if (compactShortcutLower === cleanTok) {
          bestTokenScore = Math.max(bestTokenScore, 520);
        } else if (cleanTok.length >= 2 && compactShortcutLower.includes(cleanTok)) {
          bestTokenScore = Math.max(bestTokenScore, 240);
        }
      }

      if (entry.keywords) {
        for (const kw of entry.keywords) {
          if (!kw) continue;
          const kwHit = scoreTokenAgainstText(kw, token);
          if (kwHit) {
            bestTokenScore = Math.max(bestTokenScore, kwHit.score * 0.52);
          }
        }
      }

      if (bestTokenScore < 0) {
        matchedAllTokens = false;
        break;
      }

      totalScore += bestTokenScore;
    }

    if (!matchedAllTokens) continue;

    totalScore += KIND_SEARCH_BONUS[entry.kind];
    totalScore += recentRankMap.get(entry.id) ?? 0;
    if (entry.disabled) {
      totalScore -= 650;
    }

    results.push({
      entry,
      score: totalScore,
      labelMatchRanges: mergeRanges(allLabelRanges),
    });
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.entry.label.localeCompare(b.entry.label);
  });

  return results;
}
