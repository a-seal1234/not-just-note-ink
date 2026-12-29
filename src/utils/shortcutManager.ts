import { BrushPresetId, CspBrush, ToolType, isBrushLikeTool } from '../types/editor';
import {
  DEFAULT_MODIFIER_KEY_SETTINGS,
  ModifierAction,
  ModifierKeySettings,
  ModifierKeySlot,
  ShortcutCategory,
  ShortcutOverrides,
} from '../types/settings';
import { ALL_BUILTIN_BRUSHES, ALL_BUILTIN_BRUSH_SECTIONS } from './presetBrushes';
import { isBuiltinBrushDeleted } from './brushStorage';
import { CustomSubToolGroup, buildBrushToCustomGroupMap } from './subToolGroups';
import { t, td } from '../i18n';
import { ALL_DOCK_PANEL_IDS, DOCK_PANEL_META, DockPanelId } from '../types/workspace';

export const SPRING_LOADED_HOLD_MS = 250;

export const SUBTOOL_COMMAND_PREFIX = 'subtool:';
export const SUBTOOL_GROUP_COMMAND_PREFIX = 'subtool-group:';

export function getSubToolCommandId(presetId: BrushPresetId): string {
  return `${SUBTOOL_COMMAND_PREFIX}${presetId}`;
}

export function getSubToolGroupCommandId(groupId: string): string {
  return `${SUBTOOL_GROUP_COMMAND_PREFIX}${groupId}`;
}

export type ShortcutPlatform = 'windows' | 'mac' | 'linux';

export function detectShortcutPlatform(): ShortcutPlatform {
  if (typeof navigator === 'undefined') return 'windows';
  const info = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
  if (info.includes('mac') || info.includes('darwin')) return 'mac';
  if (info.includes('linux') && !info.includes('android')) return 'linux';
  return 'windows';
}

export function getOsModifierDisplayName(
  platform: ShortcutPlatform = detectShortcutPlatform()
): string {
  if (platform === 'mac') return 'Cmd';
  if (platform === 'windows') return 'Win';
  return 'OS';
}

export function getPrimaryModifierDisplayName(
  platform: ShortcutPlatform = detectShortcutPlatform()
): string {
  return platform === 'mac' ? 'Cmd' : 'Ctrl';
}

/**
 * Replaces user-facing `Ctrl` labels with `Cmd` on macOS (display names only; canonical
 * shortcut storage and key matching stay untouched).
 */
export function adaptShortcutTextForPlatform(
  text: string,
  platform: ShortcutPlatform = detectShortcutPlatform()
): string {
  if (platform !== 'mac' || !text || !text.includes('Ctrl')) {
    return text;
  }
  return text.replace(/\bCtrl\s*\/\s*Cmd\b/g, 'Cmd').replace(/\bCtrl\b/g, 'Cmd');
}

export interface CommandDefinition {
  id: string;
  label: string;
  description: string;
  category: ShortcutCategory;
  defaultShortcut: string;
  /** Optional secondary default shortcut (only active when user has not overridden this command) */
  altDefaultShortcut?: string;
  /** Tool selected by this command (enables spring-loaded hold-to-revert) */
  toolId?: ToolType;
  /** Brush / sub tool preset ID opened directly by this command */
  subToolPresetId?: BrushPresetId;
  /** Sub tool group ID (custom or built-in) opened directly by this command */
  subToolGroupId?: string;
  /** Whether this command represents a user-defined custom brush or custom sub tool group */
  isCustomSubTool?: boolean;
  /** Optional section/group badge text shown in the Shortcuts UI */
  groupBadge?: string;
  /** Whether holding the key (> 250ms or used while held) reverts on keyup */
  springLoaded?: boolean;
  /** Runtime handler */
  handler?: () => void;
}

export interface ParsedShortcut {
  ctrl: boolean;
  /** OS / Windows / Super / Meta modifier key */
  meta: boolean;
  shift: boolean;
  alt: boolean;
  /** Canonical display key token (e.g. 'Z', '[', '0', 'Delete', 'Tab', ',') */
  key: string;
  /** Primary KeyboardEvent.code (e.g. 'KeyZ', 'BracketLeft', 'Digit0', 'Delete') */
  code: string;
  /** Optional alternate codes (e.g. 'Numpad0' for 'Digit0', 'NumpadAdd' for 'Equal') */
  altCodes?: readonly string[];
}

export interface KeyboardEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
}

export const SHORTCUT_CATEGORIES: readonly ShortcutCategory[] = [
  'Tools',
  'Sub Tools',
  'Menu',
  'Canvas View',
  'Layer',
  'Edit',
  'Panels',
];

/** Command id prefix for the per-dock-panel show/hide shortcuts (no default keys). */
export const DOCK_PANEL_COMMAND_PREFIX = 'panel.toggle.';

export function getDockPanelCommandId(panelId: DockPanelId): string {
  return `${DOCK_PANEL_COMMAND_PREFIX}${panelId}`;
}

export function parseDockPanelCommandId(commandId: string): DockPanelId | null {
  if (!commandId.startsWith(DOCK_PANEL_COMMAND_PREFIX)) return null;
  const pid = commandId.slice(DOCK_PANEL_COMMAND_PREFIX.length) as DockPanelId;
  return ALL_DOCK_PANEL_IDS.includes(pid) ? pid : null;
}

/** "Show/Hide <Panel> Panel" commands — users assign keys from Settings or a panel's options menu. */
export const DOCK_PANEL_SHORTCUT_COMMANDS: readonly CommandDefinition[] = ALL_DOCK_PANEL_IDS.map(
  (pid) => ({
    id: getDockPanelCommandId(pid),
    label: `Show/Hide ${DOCK_PANEL_META[pid].title} Panel`,
    description: 'Hide the panel, or bring it back where it was',
    category: 'Panels' as ShortcutCategory,
    defaultShortcut: '',
  })
);

export const DEFAULT_COMMANDS: readonly CommandDefinition[] = [
  // --- Tools (spring-loaded where toolId is set) ---
  {
    id: 'tool.brush',
    label: 'Brush Tool',
    description: 'Switch to brush (hold > 250ms for temporary switch)',
    category: 'Tools',
    defaultShortcut: 'B',
    toolId: 'brush',
    springLoaded: true,
  },
  {
    id: 'tool.decoration',
    label: 'Decoration Tool',
    description: 'Switch to Decoration tool group (Background, Clothing, Effect)',
    category: 'Tools',
    defaultShortcut: '',
    toolId: 'decoration',
    springLoaded: true,
  },
  {
    id: 'tool.eraser',
    label: 'Eraser Tool',
    description: 'Switch to eraser (hold > 250ms for temporary switch)',
    category: 'Tools',
    defaultShortcut: 'E',
    toolId: 'eraser',
    springLoaded: true,
  },
  {
    id: 'tool.pipette',
    label: 'Eyedropper Tool',
    description: 'Sample color from canvas (hold > 250ms for temporary switch)',
    category: 'Tools',
    defaultShortcut: 'I',
    toolId: 'pipette',
    springLoaded: true,
  },
  {
    id: 'tool.liquify',
    label: 'Liquify Tool',
    description: 'Warp pixels with liquify brush',
    category: 'Tools',
    defaultShortcut: 'J',
    toolId: 'liquify',
    springLoaded: true,
  },
  {
    id: 'tool.selectRect',
    label: 'Rectangle Selection',
    description: 'Rectangular marquee selection',
    category: 'Tools',
    defaultShortcut: 'M',
    toolId: 'select-rect',
    springLoaded: true,
  },
  {
    id: 'tool.selectLasso',
    label: 'Lasso Selection',
    description: 'Freehand lasso selection',
    category: 'Tools',
    defaultShortcut: 'L',
    toolId: 'select-lasso',
    springLoaded: true,
  },
  {
    id: 'tool.selectWand',
    label: 'Magic Wand',
    description: 'Contiguous color area selection',
    category: 'Tools',
    defaultShortcut: 'W',
    toolId: 'select-wand',
    springLoaded: true,
  },
  {
    id: 'tool.fill',
    label: 'Fill Bucket',
    description: 'Flood fill enclosed regions',
    category: 'Tools',
    defaultShortcut: 'G',
    toolId: 'fill',
    springLoaded: true,
  },
  {
    id: 'tool.easyFill',
    label: 'Easy Fill Brush',
    description: 'Brush over lineart to fill every area the stroke crosses',
    category: 'Tools',
    defaultShortcut: '',
    toolId: 'easy-fill',
    springLoaded: true,
  },
  {
    id: 'tool.lassoErase',
    label: 'Lasso Erase',
    description: 'Draw a freehand lasso to erase inside the enclosed area',
    category: 'Tools',
    defaultShortcut: '',
  },
  {
    id: 'tool.gradient',
    label: 'Gradient Tool',
    description: 'Draw linear, radial, and interactive mesh gradients',
    category: 'Tools',
    defaultShortcut: 'Shift+G',
    toolId: 'gradient',
    springLoaded: true,
  },
  {
    id: 'tool.retouch',
    label: 'Retouch Tool',
    description: 'Smudge, Blur, Dodge, Burn, and Clone Stamp brush',
    category: 'Tools',
    defaultShortcut: 'S',
    toolId: 'retouch',
    springLoaded: true,
  },
  {
    id: 'tool.shape',
    label: 'Geometric Shapes',
    description: 'Draw lines, rectangles, ellipses, triangles, polygons, stars, and arrows',
    category: 'Tools',
    defaultShortcut: 'U',
    toolId: 'shape',
    springLoaded: true,
  },
  {
    id: 'tool.pen',
    label: 'Bézier Pen Tool',
    description: 'Plot true cubic Bézier curves with editable anchor handles',
    category: 'Tools',
    defaultShortcut: 'P',
    toolId: 'pen',
    springLoaded: true,
  },
  {
    id: 'tool.text',
    label: 'Text Tool',
    description: 'Place and edit manga typography',
    category: 'Tools',
    defaultShortcut: 'T',
    toolId: 'text',
    springLoaded: true,
  },
  {
    id: 'tool.frame',
    label: 'Manga Frame Tool',
    description: 'Create panel borders',
    category: 'Tools',
    defaultShortcut: 'F',
    toolId: 'frame',
    springLoaded: true,
  },
  {
    id: 'tool.3d',
    label: '3D Object & Camera Tool',
    description: 'Manipulate 3D models, lighting, camera, and poses on the canvas',
    category: 'Tools',
    defaultShortcut: 'K',
    toolId: '3d',
    springLoaded: false,
  },
  {
    id: 'tool.selectPen',
    label: 'Selection Pen',
    description: 'Paint freehand selection mask strokes',
    category: 'Tools',
    defaultShortcut: '',
    toolId: 'select-pen',
    springLoaded: true,
  },
  {
    id: 'tool.object',
    label: 'Object Tool',
    description: 'Select and manipulate vector and frame objects',
    category: 'Tools',
    defaultShortcut: '',
    toolId: 'object',
    springLoaded: true,
  },
  {
    id: 'tool.prevSubTool',
    label: 'Previous Sub Tool',
    description: 'Switch to the previous sub tool in the active group',
    category: 'Tools',
    defaultShortcut: ',',
  },
  {
    id: 'tool.nextSubTool',
    label: 'Next Sub Tool',
    description: 'Switch to the next sub tool in the active group',
    category: 'Tools',
    defaultShortcut: '.',
  },
  {
    id: 'tool.prevTool',
    label: 'Previous Instrument / Tool',
    description: 'Switch to the previous instrument on the tool bar',
    category: 'Tools',
    defaultShortcut: 'Shift+,',
  },
  {
    id: 'tool.nextTool',
    label: 'Next Instrument / Tool',
    description: 'Switch to the next instrument on the tool bar',
    category: 'Tools',
    defaultShortcut: 'Shift+.',
  },
  {
    id: 'tool.prevSubToolGroup',
    label: 'Previous Sub Tool Group',
    description: 'Switch to the previous sub tool group tab',
    category: 'Tools',
    defaultShortcut: 'Alt+,',
  },
  {
    id: 'tool.nextSubToolGroup',
    label: 'Next Sub Tool Group',
    description: 'Switch to the next sub tool group tab',
    category: 'Tools',
    defaultShortcut: 'Alt+.',
  },
  {
    id: 'tool.brushSizeDown',
    label: 'Decrease Brush Size',
    description: 'Step brush diameter down',
    category: 'Tools',
    defaultShortcut: '[',
  },
  {
    id: 'tool.brushSizeUp',
    label: 'Increase Brush Size',
    description: 'Step brush diameter up',
    category: 'Tools',
    defaultShortcut: ']',
  },
  {
    id: 'color.swap',
    label: 'Swap Colors',
    description: 'Swap primary and secondary colors',
    category: 'Tools',
    defaultShortcut: 'X',
  },
  {
    id: 'color.reset',
    label: 'Default Colors',
    description: 'Reset primary/secondary colors to black & white',
    category: 'Tools',
    defaultShortcut: 'D',
  },
  {
    id: 'color.transparent',
    label: 'Transparent Ink Mode',
    description: 'Toggle drawing with transparent color',
    category: 'Tools',
    defaultShortcut: 'C',
  },

  // --- Menu ---
  {
    id: 'file.new',
    label: 'New Canvas',
    description: 'Create a new document',
    category: 'Menu',
    defaultShortcut: 'Ctrl+N',
  },
  {
    id: 'file.open',
    label: 'Open File',
    description: 'Open image, PSD, or CSP file',
    category: 'Menu',
    defaultShortcut: 'Ctrl+O',
  },
  {
    id: 'file.save',
    label: 'Save',
    description: 'Save active document',
    category: 'Menu',
    defaultShortcut: 'Ctrl+S',
  },
  {
    id: 'file.saveIncremental',
    label: 'Save Incremental',
    description: 'Save a new numbered copy next to the current file',
    category: 'Menu',
    defaultShortcut: 'Ctrl+Alt+S',
  },
  {
    id: 'file.saveAs',
    label: 'Save As',
    description: 'Save document to a new file',
    category: 'Menu',
    defaultShortcut: 'Ctrl+Shift+S',
  },
  {
    id: 'app.searchCommands',
    label: 'Search Commands',
    description: 'Open Search Commands palette to find and run commands, tools, and panels',
    category: 'Menu',
    defaultShortcut: 'Ctrl+F',
  },
  {
    id: 'app.preferences',
    label: 'Preferences',
    description: 'Open application preferences',
    category: 'Menu',
    defaultShortcut: 'Ctrl+,',
  },
  {
    id: 'app.touchSettings',
    label: 'Touch Gesture Settings',
    description: 'Open Touch Gestures preferences',
    category: 'Menu',
    defaultShortcut: '',
  },
  {
    id: 'touch.toggleFingerTools',
    label: 'Toggle Use Tools with Finger',
    description: 'Enable or disable drawing with finger on canvas',
    category: 'Tools',
    defaultShortcut: '',
  },
  {
    id: 'view.togglePalettes',
    label: 'Toggle Palettes',
    description: 'Show or hide docked UI palettes',
    category: 'Menu',
    defaultShortcut: 'Tab',
  },
  {
    id: 'view.toggleQuickBrushPanel',
    label: 'Toggle Quick Brush Panel',
    description: 'Show or hide the floating Quick-Access Brush Panel',
    category: 'Menu',
    defaultShortcut: 'Shift+B',
  },
  {
    id: 'view.toggleLeftPanel',
    label: 'Toggle Left Panel',
    description: 'Show or hide the left tool panel',
    category: 'Menu',
    defaultShortcut: 'Shift+Tab',
  },
  {
    id: 'view.softProof',
    label: 'Toggle Soft Proof',
    description: 'Preview CMYK/print soft proofing',
    category: 'Menu',
    defaultShortcut: 'Ctrl+Alt+Y',
  },
  {
    id: 'view.gamutWarning',
    label: 'Toggle Gamut Warning',
    description: 'Highlight out-of-gamut colors',
    category: 'Menu',
    defaultShortcut: 'Ctrl+Shift+Y',
  },
  {
    id: 'anim.toggleTimeline',
    label: 'Toggle Animation Timeline',
    description: 'Show or hide frame animation timeline',
    category: 'Menu',
    defaultShortcut: 'Ctrl+Alt+A',
  },
  {
    id: 'anim.addCel',
    label: 'Add Animation Cel',
    description: 'Insert a new animation cel at current frame',
    category: 'Menu',
    defaultShortcut: 'Alt+C',
  },

  // --- Canvas View ---
  {
    id: 'view.zoomIn',
    label: 'Zoom In',
    description: 'Increase canvas magnification',
    category: 'Canvas View',
    defaultShortcut: 'Ctrl+=',
  },
  {
    id: 'view.zoomOut',
    label: 'Zoom Out',
    description: 'Decrease canvas magnification',
    category: 'Canvas View',
    defaultShortcut: 'Ctrl+-',
  },
  {
    id: 'view.resetZoom',
    label: 'Reset Zoom & Fit',
    description: 'Fit and center canvas in viewport',
    category: 'Canvas View',
    defaultShortcut: 'Ctrl+0',
  },
  {
    id: 'view.zoomActualSize',
    label: 'Reset Zoom to 100%',
    description: 'Reset canvas zoom level to 100% (actual pixels)',
    category: 'Canvas View',
    defaultShortcut: 'Ctrl+1',
  },
  {
    id: 'view.resetRotation',
    label: 'Reset Rotation',
    description: 'Reset canvas angle to 0 deg',
    category: 'Canvas View',
    defaultShortcut: 'Ctrl+Alt+0',
  },
  {
    id: 'view.flipHorizontal',
    label: 'Flip View Horizontally',
    description: 'Non-destructive horizontal canvas mirror',
    category: 'Canvas View',
    defaultShortcut: 'Shift+H',
  },
  {
    id: 'view.flipVertical',
    label: 'Flip View Vertically',
    description: 'Non-destructive vertical canvas mirror',
    category: 'Canvas View',
    defaultShortcut: 'Shift+V',
  },
  {
    id: 'view.valueCheck',
    label: 'Value Check (Live B/W)',
    description: '1-click non-destructive live B/W tonal value check on main canvas',
    category: 'Canvas View',
    defaultShortcut: 'Shift+Y',
  },
  {
    id: 'view.navigatorValueMode',
    label: 'Cycle Navigator B/W / Split View',
    description: 'Cycle Navigator preview between Color, Live B/W, and Color | B/W Split View',
    category: 'Canvas View',
    defaultShortcut: 'Alt+Shift+Y',
  },
  {
    id: 'view.straightRuler',
    label: 'Straight Ruler',
    description: 'Toggle interactive straight ruler overlay',
    category: 'Canvas View',
    defaultShortcut: 'R',
  },
  {
    id: 'view.perspectiveRuler',
    label: 'Toggle Perspective Ruler',
    description: 'Add or toggle 2-point perspective ruler',
    category: 'Canvas View',
    defaultShortcut: 'Ctrl+Shift+R',
  },
  {
    id: 'view.perspectiveSnap',
    label: 'Toggle Perspective Snapping',
    description: 'Enable or disable brush snapping to perspective guides',
    category: 'Canvas View',
    defaultShortcut: 'Ctrl+Shift+P',
  },
  {
    id: 'view.grid',
    label: 'Show Grid',
    description: 'Toggle the non-destructive canvas grid guide',
    category: 'Canvas View',
    defaultShortcut: "Ctrl+'",
  },
  {
    id: 'page.previous',
    label: 'Previous Page',
    description: 'Open the previous page of the comic project',
    category: 'Canvas View',
    defaultShortcut: 'Ctrl+PageUp',
  },
  {
    id: 'page.next',
    label: 'Next Page',
    description: 'Open the next page of the comic project',
    category: 'Canvas View',
    defaultShortcut: 'Ctrl+PageDown',
  },
  {
    id: 'view.rotateLeft',
    label: 'Rotate View Left',
    description: 'Rotate the canvas view 15° counter-clockwise',
    category: 'Canvas View',
    defaultShortcut: '-',
  },
  {
    id: 'view.rotateRight',
    label: 'Rotate View Right',
    description: 'Rotate the canvas view 15° clockwise',
    category: 'Canvas View',
    defaultShortcut: '=',
  },

  // --- Layer ---
  {
    id: 'layer.newRaster',
    label: 'New Raster Layer',
    description: 'Add transparent raster layer',
    category: 'Layer',
    defaultShortcut: 'Ctrl+Shift+N',
  },
  {
    id: 'layer.duplicate',
    label: 'Duplicate Layer',
    description: 'Clone active layer',
    category: 'Layer',
    defaultShortcut: 'Ctrl+J',
  },
  {
    id: 'layer.group',
    label: 'Group Selected Layers',
    description: 'Place selected layers in a folder',
    category: 'Layer',
    defaultShortcut: 'Ctrl+G',
  },
  {
    id: 'layer.mergeDown',
    label: 'Merge with Layer Below',
    description: 'Merge the selected layers, or the active layer into the raster layer below it',
    category: 'Layer',
    defaultShortcut: 'Ctrl+E',
  },
  {
    id: 'layer.mergeVisibleToNew',
    label: 'Merge Visible to New Layer',
    description: 'Copy everything currently visible into one new layer (originals stay untouched)',
    category: 'Layer',
    defaultShortcut: 'Ctrl+Shift+Alt+E',
  },
  {
    id: 'layer.selectAbove',
    label: 'Select Upper Layer',
    description: 'Make the layer above the active layer active',
    category: 'Layer',
    defaultShortcut: 'Alt+]',
  },
  {
    id: 'layer.selectBelow',
    label: 'Select Lower Layer',
    description: 'Make the layer below the active layer active',
    category: 'Layer',
    defaultShortcut: 'Alt+[',
  },
  {
    id: 'layer.moveUp',
    label: 'Move Layer Up',
    description: 'Move the active layer one step up in the layer stack',
    category: 'Layer',
    defaultShortcut: 'Ctrl+]',
  },
  {
    id: 'layer.moveDown',
    label: 'Move Layer Down',
    description: 'Move the active layer one step down in the layer stack',
    category: 'Layer',
    defaultShortcut: 'Ctrl+[',
  },
  {
    id: 'layer.toggleClipping',
    label: 'Clip to Layer Below',
    description: 'Toggle clipping of the active layer to the layer below',
    category: 'Layer',
    defaultShortcut: 'Ctrl+Alt+G',
  },
  {
    id: 'layer.toggleAlphaLock',
    label: 'Lock Transparent Pixels',
    description: 'Toggle transparency lock on the active layer',
    category: 'Layer',
    defaultShortcut: '/',
  },
  {
    id: 'layer.toggleLock',
    label: 'Lock Layer',
    description: 'Toggle full lock on the active layer',
    category: 'Layer',
    defaultShortcut: 'Ctrl+/',
  },
  {
    id: 'layer.toggleVisibility',
    label: 'Show / Hide Layer',
    description: 'Toggle visibility of the active layer',
    category: 'Layer',
    defaultShortcut: '',
  },
  {
    id: 'layer.selectPixels',
    label: 'Select Layer Pixels',
    description: 'Create a selection from the opaque pixels of the active layer',
    category: 'Layer',
    defaultShortcut: '',
  },
  {
    id: 'layer.delete',
    label: 'Delete Layer',
    description: 'Delete the active or selected unlocked layers',
    category: 'Layer',
    defaultShortcut: 'Shift+Delete',
  },

  // --- Edit ---
  {
    id: 'edit.undo',
    label: 'Undo',
    description: 'Undo last canvas action',
    category: 'Edit',
    defaultShortcut: 'Ctrl+Z',
  },
  {
    id: 'edit.redo',
    label: 'Redo',
    description: 'Redo previously undone action',
    category: 'Edit',
    defaultShortcut: 'Ctrl+Y',
    altDefaultShortcut: 'Ctrl+Shift+Z',
  },
  {
    id: 'edit.cut',
    label: 'Cut',
    description: 'Cut active selection or layer to clipboard',
    category: 'Edit',
    defaultShortcut: 'Ctrl+X',
  },
  {
    id: 'edit.copy',
    label: 'Copy',
    description: 'Copy active selection or layer to clipboard',
    category: 'Edit',
    defaultShortcut: 'Ctrl+C',
  },
  {
    id: 'edit.paste',
    label: 'Paste',
    description: 'Paste clipboard contents into a new layer',
    category: 'Edit',
    defaultShortcut: 'Ctrl+V',
  },
  {
    id: 'edit.moveSelectionToNewLayer',
    label: 'Move Selection to New Layer',
    description: 'Cut selected section and paste into a new layer',
    category: 'Edit',
    defaultShortcut: 'Ctrl+Shift+J',
  },
  {
    id: 'edit.delete',
    label: 'Clear Selection / Layer',
    description: 'Clear active selection or clear active layer content',
    category: 'Edit',
    defaultShortcut: 'Delete',
    altDefaultShortcut: 'Backspace',
  },
  {
    id: 'edit.transform',
    label: 'Free Transform',
    description: 'Scale, rotate, or move layer/selection',
    category: 'Edit',
    defaultShortcut: 'Ctrl+T',
  },
  {
    id: 'edit.puppetWarp',
    label: 'Puppet Warp',
    description: 'Place joint pins to smoothly bend limbs, tilt head, or adjust folds',
    category: 'Edit',
    defaultShortcut: 'Ctrl+Shift+T',
  },
  {
    id: 'edit.cageTransform',
    label: 'Cage Transform',
    description: 'Warp artwork smoothly inside an editable polygon cage',
    category: 'Edit',
    defaultShortcut: '',
  },
  {
    id: 'edit.flipLayerHorizontal',
    label: 'Flip Layer Horizontally',
    description: 'Mirror the active layer (or selection) left-to-right',
    category: 'Edit',
    defaultShortcut: '',
  },
  {
    id: 'edit.flipLayerVertical',
    label: 'Flip Layer Vertically',
    description: 'Mirror the active layer (or selection) top-to-bottom',
    category: 'Edit',
    defaultShortcut: '',
  },
  {
    id: 'edit.rotateLayerCw',
    label: 'Rotate Layer 90° Clockwise',
    description: 'Rotate the active layer (or selection) 90° clockwise',
    category: 'Edit',
    defaultShortcut: '',
  },
  {
    id: 'edit.rotateLayerCcw',
    label: 'Rotate Layer 90° Counter-Clockwise',
    description: 'Rotate the active layer (or selection) 90° counter-clockwise',
    category: 'Edit',
    defaultShortcut: '',
  },
  {
    id: 'edit.fill',
    label: 'Fill with Main Color',
    description: 'Fill the selection (or the whole layer) with the main color',
    category: 'Edit',
    defaultShortcut: 'Alt+Backspace',
  },
  {
    id: 'edit.cropToSelection',
    label: 'Crop Canvas to Selection',
    description: 'Crop the canvas to the bounds of the current selection',
    category: 'Edit',
    defaultShortcut: '',
  },
  {
    id: 'edit.selectAll',
    label: 'Select All',
    description: 'Select entire canvas',
    category: 'Edit',
    defaultShortcut: 'Ctrl+A',
  },
  {
    id: 'edit.deselect',
    label: 'Deselect',
    description: 'Clear current selection marquee',
    category: 'Edit',
    defaultShortcut: 'Ctrl+D',
  },
  {
    id: 'edit.invertSelection',
    label: 'Invert Selection',
    description: 'Invert active selection mask',
    category: 'Edit',
    defaultShortcut: 'Ctrl+Shift+I',
  },
  {
    id: 'edit.invertColors',
    label: 'Invert Colors',
    description: 'Invert pixel colors on active raster layer',
    category: 'Edit',
    defaultShortcut: 'Ctrl+I',
  },
  {
    id: 'edit.hueSaturation',
    label: 'Hue / Saturation',
    description: 'Open Hue & Saturation tonal correction',
    category: 'Edit',
    defaultShortcut: 'Ctrl+U',
  },
  ...DOCK_PANEL_SHORTCUT_COMMANDS,
];

// Bidirectional lookup tables for non-alphanumeric keys & layout-independent codes
interface KeyCodeSpec {
  key: string;
  code: string;
  altCodes?: readonly string[];
  aliases?: readonly string[];
}

const SPECIAL_KEY_SPECS: readonly KeyCodeSpec[] = [
  { key: '[', code: 'BracketLeft', aliases: ['bracketleft'] },
  { key: ']', code: 'BracketRight', aliases: ['bracketright'] },
  { key: ',', code: 'Comma', aliases: ['comma', '<'] },
  { key: '.', code: 'Period', aliases: ['period', '>'] },
  { key: '/', code: 'Slash', aliases: ['slash', '?'] },
  { key: '\\', code: 'Backslash', aliases: ['backslash', '|'] },
  { key: ';', code: 'Semicolon', aliases: ['semicolon', ':'] },
  { key: "'", code: 'Quote', aliases: ['quote', '"'] },
  { key: '`', code: 'Backquote', aliases: ['backquote', '~'] },
  { key: '=', code: 'Equal', altCodes: ['NumpadAdd'], aliases: ['equal', 'plus', '+'] },
  { key: '-', code: 'Minus', altCodes: ['NumpadSubtract'], aliases: ['minus', 'subtract', '_'] },
  { key: 'Num/', code: 'NumpadDivide', aliases: ['numpaddivide', 'num /', 'numpad/', 'kp/'] },
  { key: 'Num*', code: 'NumpadMultiply', aliases: ['numpadmultiply', 'num *', 'numpad*', 'kp*', '*'] },
  { key: 'Num-', code: 'NumpadSubtract', aliases: ['numpadsubtract', 'num -', 'numpad-', 'kp-'] },
  { key: 'Num+', code: 'NumpadAdd', aliases: ['numpadadd', 'num +', 'numpad+', 'kp+'] },
  { key: 'Num.', code: 'NumpadDecimal', aliases: ['numpaddecimal', 'num .', 'numpad.', 'kp.'] },
  { key: 'NumEnter', code: 'NumpadEnter', aliases: ['numpadenter', 'num enter', 'kpenter'] },
  { key: 'Tab', code: 'Tab', aliases: ['tab'] },
  { key: 'Space', code: 'Space', aliases: ['space', ' '] },
  { key: 'Enter', code: 'Enter', altCodes: ['NumpadEnter'], aliases: ['enter', 'return'] },
  { key: 'Escape', code: 'Escape', aliases: ['escape', 'esc'] },
  { key: 'Delete', code: 'Delete', aliases: ['delete', 'del'] },
  { key: 'Backspace', code: 'Backspace', aliases: ['backspace'] },
  { key: 'ArrowUp', code: 'ArrowUp', aliases: ['arrowup', 'up'] },
  { key: 'ArrowDown', code: 'ArrowDown', aliases: ['arrowdown', 'down'] },
  { key: 'ArrowLeft', code: 'ArrowLeft', aliases: ['arrowleft', 'left'] },
  { key: 'ArrowRight', code: 'ArrowRight', aliases: ['arrowright', 'right'] },
  { key: 'Insert', code: 'Insert', aliases: ['insert', 'ins'] },
  { key: 'Home', code: 'Home', aliases: ['home'] },
  { key: 'End', code: 'End', aliases: ['end'] },
  { key: 'PageUp', code: 'PageUp', aliases: ['pageup'] },
  { key: 'PageDown', code: 'PageDown', aliases: ['pagedown'] },
];

const PURE_MODIFIER_KEYS = new Set([
  'control',
  'ctrl',
  'shift',
  'alt',
  'meta',
  'os',
  'win',
  'windows',
  'super',
  'command',
  'cmd',
]);

const PURE_MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'ShiftLeft',
  'ShiftRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
]);

function resolveKeyToken(rawToken: string): KeyCodeSpec | null {
  const token = rawToken.trim();
  if (!token) return null;
  const lower = token.toLowerCase();

  // Single ASCII letter A-Z
  if (/^[a-z]$/.test(lower)) {
    const upper = lower.toUpperCase();
    return { key: upper, code: `Key${upper}` };
  }

  // Single digit 0-9
  if (/^[0-9]$/.test(token)) {
    return { key: token, code: `Digit${token}`, altCodes: [`Numpad${token}`] };
  }

  // Dedicated numeric keypad digits Num0-Num9 / Numpad0-Numpad9 / KP0-KP9
  const numDigitMatch = /^(?:num(?:pad)?\s*|kp)([0-9])$/i.exec(token);
  if (numDigitMatch) {
    const d = numDigitMatch[1];
    return { key: `Num${d}`, code: `Numpad${d}` };
  }

  // Function keys F1-F12
  const fMatch = /^f([1-9]|1[0-2])$/i.exec(token);
  if (fMatch) {
    const fn = `F${fMatch[1]}`;
    return { key: fn, code: fn };
  }

  // Direct KeyboardEvent.code like KeyB or Digit0
  if (/^Key[A-Z]$/.test(token)) {
    const ch = token.slice(3);
    return { key: ch, code: token };
  }
  if (/^Digit[0-9]$/.test(token)) {
    const d = token.slice(5);
    return { key: d, code: token, altCodes: [`Numpad${d}`] };
  }

  for (const spec of SPECIAL_KEY_SPECS) {
    if (
      spec.key.toLowerCase() === lower ||
      spec.code.toLowerCase() === lower ||
      spec.aliases?.includes(lower)
    ) {
      return spec;
    }
  }

  return null;
}

function resolveEventKeySpec(e: KeyboardEventLike): KeyCodeSpec | null {
  const code = e.code || '';
  if (PURE_MODIFIER_CODES.has(code) || PURE_MODIFIER_KEYS.has((e.key || '').toLowerCase())) {
    return null;
  }

  // For single ASCII letters (QWERTY, QWERTZ, AZERTY, Dvorak), respect the layout's
  // actual letter so recorded bindings match `matchesKeyboardEvent` consistently.
  // For non-Latin layouts (e.g. Cyrillic 'й' on KeyQ or macOS Alt-composed symbols),
  // fall through to layout-independent physical `e.code`.
  if (e.key && /^[a-zA-Z]$/.test(e.key) && /^Key[A-Z]$/.test(code)) {
    const upper = e.key.toUpperCase();
    return { key: upper, code: `Key${upper}` };
  }

  // Prefer layout-independent physical e.code next
  if (/^Key[A-Z]$/.test(code)) {
    const ch = code.slice(3);
    return { key: ch, code };
  }
  if (/^Digit[0-9]$/.test(code)) {
    const d = code.slice(5);
    return { key: d, code, altCodes: [`Numpad${d}`] };
  }
  if (/^Numpad[0-9]$/.test(code)) {
    const d = code.slice(6);
    return { key: `Num${d}`, code };
  }
  if (/^F([1-9]|1[0-2])$/.test(code)) {
    return { key: code, code };
  }

  // Match exact physical e.code first so distinct numpad keys (Num/, Num*, Num-, Num+, Num., NumEnter)
  // never collapse onto main-keyboard keys that list them as altCodes.
  for (const spec of SPECIAL_KEY_SPECS) {
    if (spec.code === code) {
      return spec;
    }
  }
  for (const spec of SPECIAL_KEY_SPECS) {
    if (spec.altCodes?.includes(code)) {
      return spec;
    }
  }

  // Fallback to e.key when e.code is absent (e.g. synthetic events)
  if (e.key) {
    return resolveKeyToken(e.key);
  }
  return null;
}

/**
 * Parses a shortcut string such as 'Ctrl+Shift+S', 'OS+Q', 'Win+1', 'Ctrl + ,', '[', or 'Alt+C'.
 * Returns null if invalid or empty.
 */
export function parseShortcut(raw: string): ParsedShortcut | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Handle literal '+' key carefully (e.g. 'Ctrl++' or '+')
  let ctrl = false;
  let meta = false;
  let shift = false;
  let alt = false;
  let mainToken = '';

  if (trimmed === '+') {
    mainToken = '+';
  } else {
    const parts: string[] = [];
    let buf = '';
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === '+') {
        const cleaned = buf.trim();
        const restIsWhitespace = trimmed.slice(i + 1).trim() === '';
        if (cleaned && restIsWhitespace && /^(?:num|numpad|kp)$/i.test(cleaned)) {
          // Trailing '+' in 'Num+' / 'Numpad+' / 'KP+' is part of the numpad plus key token
          buf += '+';
        } else if (cleaned) {
          parts.push(cleaned);
          buf = '';
        } else {
          // Trailing or doubled '+' represents the plus key itself
          buf += '+';
        }
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) parts.push(buf.trim());

    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const lower = p.toLowerCase();
      if (i < parts.length - 1) {
        if (lower === 'ctrl' || lower === 'control' || lower === 'cmd' || lower === 'command') {
          ctrl = true;
          continue;
        }
        if (
          lower === 'os' ||
          lower === 'win' ||
          lower === 'windows' ||
          lower === 'meta' ||
          lower === 'super'
        ) {
          meta = true;
          continue;
        }
        if (lower === 'shift') {
          shift = true;
          continue;
        }
        if (lower === 'alt' || lower === 'option') {
          alt = true;
          continue;
        }
      }
      mainToken = p;
    }
  }

  if (!mainToken || PURE_MODIFIER_KEYS.has(mainToken.toLowerCase())) {
    return null;
  }

  const spec = resolveKeyToken(mainToken);
  if (!spec) return null;

  return {
    ctrl,
    meta,
    shift,
    alt,
    key: spec.key,
    code: spec.code,
    altCodes: spec.altCodes,
  };
}

/**
 * Serializes a ParsedShortcut into canonical storage format: 'Ctrl+OS+Shift+Alt+Key'.
 */
export function serializeShortcut(parsed: ParsedShortcut): string {
  const parts: string[] = [];
  if (parsed.ctrl) parts.push('Ctrl');
  if (parsed.meta) parts.push('OS');
  if (parsed.shift) parts.push('Shift');
  if (parsed.alt) parts.push('Alt');
  parts.push(parsed.key);
  return parts.join('+');
}

/**
 * Normalizes any shortcut string into canonical form, or returns '' if invalid/empty.
 */
export function normalizeShortcut(raw: string): string {
  const parsed = parseShortcut(raw);
  return parsed ? serializeShortcut(parsed) : '';
}

/**
 * Formats a canonical shortcut for clean UI display (e.g. 'Ctrl + Shift + S', 'Win + Q').
 */
export function formatShortcutLabel(
  raw: string,
  platform: ShortcutPlatform = detectShortcutPlatform()
): string {
  const parsed = parseShortcut(raw);
  if (!parsed) return t('Unassigned');
  const parts: string[] = [];
  if (parsed.ctrl) parts.push(platform === 'mac' && !parsed.meta ? 'Cmd' : 'Ctrl');
  if (parsed.meta) parts.push(getOsModifierDisplayName(platform));
  if (parsed.shift) parts.push('Shift');
  if (parsed.alt) parts.push('Alt');
  parts.push(parsed.key);
  return parts.join(' + ');
}

/**
 * Extracts a plain `KeyboardEventLike` snapshot from a native DOM `KeyboardEvent` or plain object.
 * Native `KeyboardEvent` properties (`key`, `code`, `ctrlKey`, `metaKey`, `shiftKey`, `altKey`)
 * live on the prototype as non-enumerable getters, so `{ ...e }` silently drops them.
 */
export function cloneKeyboardEventLike(
  e: KeyboardEventLike,
  overrides?: Partial<KeyboardEventLike>
): KeyboardEventLike {
  return {
    key: overrides?.key !== undefined ? overrides.key : e.key,
    code: overrides?.code !== undefined ? overrides.code : e.code,
    ctrlKey: overrides?.ctrlKey !== undefined ? overrides.ctrlKey : Boolean(e.ctrlKey),
    metaKey: overrides?.metaKey !== undefined ? overrides.metaKey : Boolean(e.metaKey),
    shiftKey: overrides?.shiftKey !== undefined ? overrides.shiftKey : Boolean(e.shiftKey),
    altKey: overrides?.altKey !== undefined ? overrides.altKey : Boolean(e.altKey),
    repeat: overrides?.repeat !== undefined ? overrides.repeat : Boolean(e.repeat),
  };
}

/**
 * Captures a canonical shortcut string from a live KeyboardEvent (for click-to-record UI).
 * Supports Ctrl, OS/Win/Meta, Shift, and Alt independently. Returns null for pure modifier presses.
 */
export function formatShortcutFromEvent(e: KeyboardEventLike): string | null {
  const spec = resolveEventKeySpec(e);
  if (!spec) return null;
  return serializeShortcut({
    ctrl: Boolean(e.ctrlKey),
    meta: Boolean(e.metaKey),
    shift: Boolean(e.shiftKey),
    alt: Boolean(e.altKey),
    key: spec.key,
    code: spec.code,
    altCodes: spec.altCodes,
  });
}

/**
 * Matches a live KeyboardEvent against a shortcut string (layout-independent via e.code).
 * Treats Ctrl and OS/Win/Meta as independent modifiers so users can bind distinct OS-key hotkeys.
 */
export function matchesKeyboardEvent(
  e: KeyboardEventLike,
  shortcutStr: string,
  options?: { allowAltCodes?: boolean }
): boolean {
  const parsed = parseShortcut(shortcutStr);
  if (!parsed) return false;
  const allowAltCodes = options?.allowAltCodes !== false;

  const eventCtrl = Boolean(e.ctrlKey);
  const eventMeta = Boolean(e.metaKey);
  const eventShift = Boolean(e.shiftKey);
  const eventAlt = Boolean(e.altKey);

  if (
    parsed.ctrl !== eventCtrl ||
    parsed.meta !== eventMeta ||
    parsed.shift !== eventShift ||
    parsed.alt !== eventAlt
  ) {
    return false;
  }

  // For single ASCII letters (e.g. QWERTY, QWERTZ, AZERTY, Dvorak), respect the layout's
  // actual letter so Ctrl+Z on QWERTZ/AZERTY triggers Undo instead of Redo/nothing.
  // For non-Latin layouts (e.g. Cyrillic 'я' on KeyZ), fall through to layout-independent e.code.
  if (e.key && /^[a-zA-Z]$/.test(e.key) && /^Key[A-Z]$/.test(parsed.code)) {
    return e.key.toUpperCase() === parsed.key;
  }

  if (e.code) {
    if (e.code === parsed.code) return true;
    if (allowAltCodes && parsed.altCodes && parsed.altCodes.includes(e.code)) return true;
    return false;
  }

  const evSpec = resolveEventKeySpec(e);
  return evSpec !== null && evSpec.code === parsed.code;
}

/**
 * Returns the active canonical shortcut string for a command ('' if explicitly cleared).
 */
export function resolveCommandShortcut(
  cmd: CommandDefinition,
  overrides?: ShortcutOverrides
): string {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, cmd.id)) {
    const raw = overrides[cmd.id];
    return raw === '' ? '' : normalizeShortcut(raw);
  }
  return normalizeShortcut(cmd.defaultShortcut);
}

/**
 * Detects other commands currently bound to the same candidate shortcut.
 */
export function findShortcutConflicts(
  commandId: string,
  candidateShortcut: string,
  overrides?: ShortcutOverrides,
  commands: readonly CommandDefinition[] = DEFAULT_COMMANDS
): CommandDefinition[] {
  const canonical = normalizeShortcut(candidateShortcut);
  if (!canonical) return [];

  const conflicts: CommandDefinition[] = [];
  for (const cmd of commands) {
    if (cmd.id === commandId) continue;
    const active = resolveCommandShortcut(cmd, overrides);
    if (active && active === canonical) {
      conflicts.push(cmd);
    }
  }
  return conflicts;
}

export interface ActiveToolHold {
  code: string;
  prevTool: ToolType;
  targetTool: ToolType;
  downAt: number;
  usedWhileHeld: boolean;
}

/**
 * Spring-loaded tool switch controller (CSP-style):
 * - Quick tap (< thresholdMs, unused): permanently switches to targetTool.
 * - Hold (>= thresholdMs) OR pointer used while held: reverts to prevTool on keyup.
 */
export class SpringLoadedToolController {
  private activeHold: ActiveToolHold | null = null;
  private thresholdMs: number;
  private nowFn: () => number;

  constructor(
    thresholdMs: number = SPRING_LOADED_HOLD_MS,
    nowFn: () => number = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
  ) {
    this.thresholdMs = thresholdMs;
    this.nowFn = nowFn;
  }

  public getActiveHold(): Readonly<ActiveToolHold> | null {
    return this.activeHold;
  }

  /**
   * Call on spring-loaded tool keydown. Returns the tool to activate (or null if already active).
   */
  public handleToolKeyDown(
    code: string,
    targetTool: ToolType,
    currentTool: ToolType
  ): ToolType | null {
    if (currentTool === targetTool) return null;
    this.activeHold = {
      code,
      prevTool: currentTool,
      targetTool,
      downAt: this.nowFn(),
      usedWhileHeld: false,
    };
    return targetTool;
  }

  /**
   * Call when the user starts a pointer interaction while a tool key is held down.
   */
  public markUsedWhileHeld(): void {
    if (this.activeHold) {
      this.activeHold.usedWhileHeld = true;
    }
  }

  /**
   * Call on keyup. Returns the previous tool to restore if spring-loaded revert should trigger, else null.
   */
  public handleKeyUp(code: string, currentTool: ToolType): ToolType | null {
    const hold = this.activeHold;
    if (!hold || hold.code !== code) return null;
    this.activeHold = null;

    const heldMs = this.nowFn() - hold.downAt;
    if ((heldMs >= this.thresholdMs || hold.usedWhileHeld) && currentTool === hold.targetTool) {
      return hold.prevTool;
    }
    return null;
  }

  /**
   * Clears active hold on window blur. Returns prevTool if currently in a spring-loaded hold > threshold.
   */
  public cancel(currentTool?: ToolType): ToolType | null {
    const hold = this.activeHold;
    this.activeHold = null;
    if (!hold || !currentTool) return null;
    const heldMs = this.nowFn() - hold.downAt;
    if ((heldMs >= this.thresholdMs || hold.usedWhileHeld) && currentTool === hold.targetTool) {
      return hold.prevTool;
    }
    return null;
  }
}

export interface ActiveSubToolHold {
  code: string;
  prevTool: ToolType;
  prevPresetId: BrushPresetId;
  targetPresetId: BrushPresetId;
  downAt: number;
  usedWhileHeld: boolean;
}

/**
 * Spring-loaded direct subtool hold controller:
 * - Quick tap (< thresholdMs, unused): stays on target subtool permanently.
 * - Hold (>= thresholdMs) OR pointer used while held: reverts to previous tool + preset on keyup.
 */
export class SpringLoadedSubToolController {
  private activeHold: ActiveSubToolHold | null = null;
  private thresholdMs: number;
  private nowFn: () => number;

  constructor(
    thresholdMs: number = SPRING_LOADED_HOLD_MS,
    nowFn: () => number = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
  ) {
    this.thresholdMs = thresholdMs;
    this.nowFn = nowFn;
  }

  public getActiveHold(): Readonly<ActiveSubToolHold> | null {
    return this.activeHold;
  }

  public handleSubToolKeyDown(
    code: string,
    targetPresetId: BrushPresetId,
    currentTool: ToolType,
    currentPresetId: BrushPresetId
  ): boolean {
    if (
      isBrushLikeTool(currentTool) &&
      currentPresetId === targetPresetId
    ) {
      return false;
    }
    this.activeHold = {
      code,
      prevTool: currentTool,
      prevPresetId: currentPresetId,
      targetPresetId,
      downAt: this.nowFn(),
      usedWhileHeld: false,
    };
    return true;
  }

  public markUsedWhileHeld(): void {
    if (this.activeHold) {
      this.activeHold.usedWhileHeld = true;
    }
  }

  public handleKeyUp(
    code: string,
    currentTool: ToolType,
    currentPresetId: BrushPresetId
  ): { tool: ToolType; presetId: BrushPresetId } | null {
    const hold = this.activeHold;
    if (!hold || hold.code !== code) return null;
    this.activeHold = null;

    const heldMs = this.nowFn() - hold.downAt;
    if (
      (heldMs >= this.thresholdMs || hold.usedWhileHeld) &&
      isBrushLikeTool(currentTool) &&
      currentPresetId === hold.targetPresetId
    ) {
      return { tool: hold.prevTool, presetId: hold.prevPresetId };
    }
    return null;
  }

  public cancel(
    currentTool?: ToolType,
    currentPresetId?: BrushPresetId
  ): { tool: ToolType; presetId: BrushPresetId } | null {
    const hold = this.activeHold;
    this.activeHold = null;
    if (!hold || !currentTool || !currentPresetId) return null;
    const heldMs = this.nowFn() - hold.downAt;
    if (
      (heldMs >= this.thresholdMs || hold.usedWhileHeld) &&
      isBrushLikeTool(currentTool) &&
      currentPresetId === hold.targetPresetId
    ) {
      return { tool: hold.prevTool, presetId: hold.prevPresetId };
    }
    return null;
  }
}

/**
 * Builds dynamic CommandDefinitions for all Custom SubTool Groups, Custom/Imported Brushes,
 * and Built-in SubTools (Brush + Decoration) so users can bind direct keyboard shortcuts to any of them.
 */
export function buildSubToolShortcutCommands(
  customBrushes: readonly CspBrush[],
  customGroups: readonly CustomSubToolGroup[]
): CommandDefinition[] {
  const ownerMap = buildBrushToCustomGroupMap(customGroups);
  const sectionLabelMap = new Map<string, string>(
    ALL_BUILTIN_BRUSH_SECTIONS.map((s) => [s.id, s.label])
  );
  const result: CommandDefinition[] = [];

  // 1. Custom SubTool Groups
  for (const group of customGroups) {
    const count = group.brushIds.length;
    result.push({
      id: getSubToolGroupCommandId(group.id),
      label: t('Group: {name}', { name: group.name }),
      description:
        count === 1
          ? t('Open custom sub tool group "{name}" ({count} sub tool)', {
              name: group.name,
              count,
            })
          : t('Open custom sub tool group "{name}" ({count} sub tools)', {
              name: group.name,
              count,
            }),
      category: 'Sub Tools',
      defaultShortcut: '',
      subToolGroupId: group.id,
      isCustomSubTool: true,
      groupBadge: 'Custom Group',
    });
  }

  // 2. Custom / Imported User Brushes
  for (const brush of customBrushes) {
    const owner = ownerMap.get(brush.id);
    result.push({
      id: getSubToolCommandId(brush.id),
      label: brush.name,
      description: t(
        'Directly open custom sub tool "{name}" (hold > 250ms for temporary switch)',
        { name: brush.name }
      ),
      category: 'Sub Tools',
      defaultShortcut: '',
      subToolPresetId: brush.id,
      isCustomSubTool: true,
      groupBadge: owner ? owner.name : brush.badge || 'Custom',
      springLoaded: true,
    });
  }

  // 3. Built-in Sub Tools (Brush + Decoration), excluding user-deleted defaults
  for (const builtin of ALL_BUILTIN_BRUSHES) {
    if (isBuiltinBrushDeleted(builtin.id)) continue;
    const owner = ownerMap.get(builtin.id);
    const sectionLabel = owner ? owner.name : sectionLabelMap.get(builtin.category) || builtin.badge;
    result.push({
      id: getSubToolCommandId(builtin.id),
      label: builtin.name,
      description: t(
        'Directly open {name} sub tool (hold > 250ms for temporary switch)',
        { name: td(builtin.name) }
      ),
      category: 'Sub Tools',
      defaultShortcut: '',
      subToolPresetId: builtin.id,
      isCustomSubTool: false,
      groupBadge: sectionLabel,
      springLoaded: true,
    });
  }

  return result;
}

/**
 * Centralized Command & Shortcut Manager.
 */
export class ShortcutManager {
  private commands: CommandDefinition[];
  private commandMap: Map<string, CommandDefinition>;
  private dynamicCommands: CommandDefinition[] = [];
  private dynamicCommandMap: Map<string, CommandDefinition> = new Map();
  private overrides: ShortcutOverrides = {};
  private handlers: Map<string, () => void> = new Map();

  constructor(initialCommands: readonly CommandDefinition[] = DEFAULT_COMMANDS) {
    this.commands = initialCommands.map((c) => ({ ...c }));
    this.commandMap = new Map(this.commands.map((c) => [c.id, c]));
  }

  public setDynamicCommands(dynamicCommands: readonly CommandDefinition[]): void {
    this.dynamicCommands = dynamicCommands.map((c) => ({ ...c }));
    this.dynamicCommandMap = new Map(this.dynamicCommands.map((c) => [c.id, c]));
  }

  public getDynamicCommands(): readonly CommandDefinition[] {
    return this.dynamicCommands;
  }

  public getCommands(): readonly CommandDefinition[] {
    return this.dynamicCommands.length > 0
      ? [...this.commands, ...this.dynamicCommands]
      : this.commands;
  }

  public getCommand(id: string): CommandDefinition | undefined {
    return this.commandMap.get(id) ?? this.dynamicCommandMap.get(id);
  }

  public setOverrides(overrides: ShortcutOverrides | undefined): void {
    this.overrides = overrides ? { ...overrides } : {};
  }

  public getOverrides(): ShortcutOverrides {
    return { ...this.overrides };
  }

  public getShortcut(commandId: string): string {
    const cmd = this.getCommand(commandId);
    if (!cmd) return '';
    return resolveCommandShortcut(cmd, this.overrides);
  }

  public registerHandler(commandId: string, handler: () => void): void {
    this.handlers.set(commandId, handler);
    const cmd = this.commandMap.get(commandId);
    if (cmd) cmd.handler = handler;
  }

  public registerHandlers(handlerMap: Record<string, () => void>): void {
    for (const [id, fn] of Object.entries(handlerMap)) {
      this.registerHandler(id, fn);
    }
  }

  public clearHandlers(): void {
    this.handlers.clear();
    for (const cmd of this.commands) {
      cmd.handler = undefined;
    }
  }

  public findConflicts(commandId: string, candidateShortcut: string): CommandDefinition[] {
    return findShortcutConflicts(commandId, candidateShortcut, this.overrides, this.getCommands());
  }

  /**
   * Finds the first matching command (static or dynamic subtool/group) for a KeyboardEvent.
   * Respects overrides immediately; falls back to altDefaultShortcut only if not overridden.
   * On macOS, falls back to matching Cmd (metaKey) against Ctrl shortcuts when no explicit OS/Meta shortcut matches.
   */
  public matchEvent(
    e: KeyboardEventLike,
    overridesOverride?: ShortcutOverrides,
    platform: ShortcutPlatform = detectShortcutPlatform()
  ): CommandDefinition | null {
    const activeOverrides = overridesOverride ?? this.overrides;
    // Keys set by the user win over default keys, also those of commands added later
    const isSet = (cmd: CommandDefinition) =>
      Object.prototype.hasOwnProperty.call(activeOverrides, cmd.id);
    const commands = this.getCommands();
    const allCommands = [...commands.filter(isSet), ...commands.filter((cmd) => !isSet(cmd))];

    const tryMatch = (ev: KeyboardEventLike): CommandDefinition | null => {
      // Pass 1: exact physical key match (so explicit Num+, Num-, Num0..9, NumEnter bindings
      // always take priority over main-keyboard altCodes fallbacks).
      for (const cmd of allCommands) {
        const bound = resolveCommandShortcut(cmd, activeOverrides);
        if (bound && matchesKeyboardEvent(ev, bound, { allowAltCodes: false })) {
          return cmd;
        }
        const isOverridden = Object.prototype.hasOwnProperty.call(activeOverrides, cmd.id);
        if (
          !isOverridden &&
          cmd.altDefaultShortcut &&
          matchesKeyboardEvent(ev, cmd.altDefaultShortcut, { allowAltCodes: false })
        ) {
          return cmd;
        }
      }
      // Pass 2: altCodes fallback (e.g. Ctrl+NumpadAdd -> Ctrl+= Zoom In when Num+ isn't explicitly bound).
      for (const cmd of allCommands) {
        const bound = resolveCommandShortcut(cmd, activeOverrides);
        if (bound && matchesKeyboardEvent(ev, bound, { allowAltCodes: true })) {
          return cmd;
        }
        const isOverridden = Object.prototype.hasOwnProperty.call(activeOverrides, cmd.id);
        if (
          !isOverridden &&
          cmd.altDefaultShortcut &&
          matchesKeyboardEvent(ev, cmd.altDefaultShortcut, { allowAltCodes: true })
        ) {
          return cmd;
        }
      }
      return null;
    };

    const direct = tryMatch(e);
    if (direct) return direct;

    // On macOS, allow Cmd (metaKey) to trigger Ctrl-based shortcuts when no explicit OS/Meta shortcut claimed it
    if (platform === 'mac' && e.metaKey && !e.ctrlKey) {
      return tryMatch(cloneKeyboardEventLike(e, { ctrlKey: true, metaKey: false }));
    }

    return null;
  }

  public executeCommand(commandId: string): boolean {
    const fn = this.handlers.get(commandId) ?? this.getCommand(commandId)?.handler;
    if (!fn) return false;
    fn();
    return true;
  }
}

export const shortcutManager = new ShortcutManager(DEFAULT_COMMANDS);

// ---------------------------------------------------------------------------
// Modifier Key Settings Helpers (shared by CanvasArea, GlobalShortcutListener, Navigation)
// ---------------------------------------------------------------------------

/**
 * Selection tools that inherently consume bare `Shift` (Add), bare `Alt` (Subtract),
 * and `Shift + Alt` (Intersect) via `getCombineMode` in `useSelectionTools.ts`.
 */
export function isSelectionCombineTool(tool?: ToolType | null): boolean {
  return tool === 'select-rect' || tool === 'select-lasso' || tool === 'select-wand';
}

/**
 * Returns `true` when `slot` is inherently reserved by `tool` and must take precedence
 * over global Modifier Key settings while `tool` is active.
 */
export function isModifierSlotReservedByTool(
  slot: ModifierKeySlot,
  tool?: ToolType | null
): boolean {
  if (isSelectionCombineTool(tool)) {
    return slot === 'shift' || slot === 'alt' || slot === 'shiftAlt';
  }
  return false;
}

/**
 * Returns a `ModifierKeySettings` view with any slots inherently reserved by `tool` masked to `'none'`.
 * Non-conflicting slots (`space`, `ctrl*`, `rightClick`, `middleClick`, stylus barrel buttons) are preserved.
 */
export function getEffectiveModifierKeysForTool(
  settings: ModifierKeySettings = DEFAULT_MODIFIER_KEY_SETTINGS,
  tool?: ToolType | null
): ModifierKeySettings {
  if (!isSelectionCombineTool(tool)) {
    return settings;
  }
  return {
    ...settings,
    shift: 'none',
    alt: 'none',
    shiftAlt: 'none',
  };
}

export interface PointerModifierContext {
  button: number;
  pointerType: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isSpaceDown: boolean;
}

export interface ResolvedPointerModifier {
  slot: ModifierKeySlot;
  action: ModifierAction;
}

/**
 * Resolves the highest-specificity modifier action for a pointerdown event on the canvas.
 * When `activeTool` is provided, slots inherently reserved by that tool take priority over global settings.
 */
export function resolvePointerModifierAction(
  ctx: PointerModifierContext,
  settings: ModifierKeySettings = DEFAULT_MODIFIER_KEY_SETTINGS,
  activeTool?: ToolType | null
): ResolvedPointerModifier | null {
  const effectiveSettings = activeTool
    ? getEffectiveModifierKeysForTool(settings, activeTool)
    : settings;
  const isPen = ctx.pointerType === 'pen';
  const ctrl =
    detectShortcutPlatform() === 'mac' ? ctx.ctrlKey || ctx.metaKey : ctx.ctrlKey;

  // 1. Non-primary buttons (Stylus barrel buttons, Right click, Middle click)
  if (isPen) {
    if (ctx.button === 2 || ctx.button === 3) {
      const action = effectiveSettings.stylusButton1;
      return action !== 'none' ? { slot: 'stylusButton1', action } : null;
    }
    // Per W3C Pointer Events Level 2/3, button === 5 on `pointerType === 'pen'` is the
    // Pen Eraser (PEN_FLAG_ERASER), NOT Stylus Barrel Button 2 — never map it to 'pan'.
    if (ctx.button === 4) {
      const action = effectiveSettings.stylusButton2;
      return action !== 'none' ? { slot: 'stylusButton2', action } : null;
    }
  } else {
    if (ctx.button === 2) {
      const action = effectiveSettings.rightClick;
      return action !== 'none' ? { slot: 'rightClick', action } : null;
    }
    if (ctx.button === 1) {
      const action = effectiveSettings.middleClick;
      return action !== 'none' ? { slot: 'middleClick', action } : null;
    }
    if (ctx.button === 3) {
      const action = effectiveSettings.stylusButton1;
      return action !== 'none' ? { slot: 'stylusButton1', action } : null;
    }
    if (ctx.button === 4) {
      const action = effectiveSettings.stylusButton2;
      return action !== 'none' ? { slot: 'stylusButton2', action } : null;
    }
  }

  // 2. Primary button (button 0) combined with held keyboard modifiers (2-key combos first)
  if (ctx.button === 0) {
    if (ctrl && ctx.altKey && !ctx.isSpaceDown) {
      return effectiveSettings.ctrlAlt !== 'none'
        ? { slot: 'ctrlAlt', action: effectiveSettings.ctrlAlt }
        : null;
    }
    if (ctx.shiftKey && ctx.altKey && !ctrl && !ctx.isSpaceDown) {
      return effectiveSettings.shiftAlt !== 'none'
        ? { slot: 'shiftAlt', action: effectiveSettings.shiftAlt }
        : null;
    }
    if (ctrl && ctx.isSpaceDown && !ctx.altKey) {
      return effectiveSettings.ctrlSpace !== 'none'
        ? { slot: 'ctrlSpace', action: effectiveSettings.ctrlSpace }
        : null;
    }
    if (ctx.shiftKey && ctx.isSpaceDown && !ctrl && !ctx.altKey) {
      return effectiveSettings.shiftSpace !== 'none'
        ? { slot: 'shiftSpace', action: effectiveSettings.shiftSpace }
        : null;
    }
    if (ctx.altKey && ctx.isSpaceDown && !ctrl && !ctx.shiftKey) {
      return effectiveSettings.altSpace !== 'none'
        ? { slot: 'altSpace', action: effectiveSettings.altSpace }
        : null;
    }
    if (ctx.isSpaceDown && !ctrl && !ctx.altKey && !ctx.shiftKey) {
      return effectiveSettings.space !== 'none'
        ? { slot: 'space', action: effectiveSettings.space }
        : null;
    }
    if (ctx.altKey && !ctrl && !ctx.shiftKey && !ctx.isSpaceDown) {
      return effectiveSettings.alt !== 'none'
        ? { slot: 'alt', action: effectiveSettings.alt }
        : null;
    }
    if (ctrl && !ctx.altKey && !ctx.shiftKey && !ctx.isSpaceDown) {
      return effectiveSettings.ctrl !== 'none'
        ? { slot: 'ctrl', action: effectiveSettings.ctrl }
        : null;
    }
    if (ctx.shiftKey && !ctrl && !ctx.altKey && !ctx.isSpaceDown) {
      return effectiveSettings.shift !== 'none'
        ? { slot: 'shift', action: effectiveSettings.shift }
        : null;
    }
  }

  return null;
}

/**
 * Resolves the active cursor/hover action for currently held keyboard modifiers (without clicking).
 * When `activeTool` is provided, slots inherently reserved by that tool resolve to `'none'`.
 */
export function resolveHeldKeyModifierAction(
  state: { ctrl: boolean; shift: boolean; alt: boolean; space: boolean },
  settings: ModifierKeySettings = DEFAULT_MODIFIER_KEY_SETTINGS,
  activeTool?: ToolType | null
): ModifierAction {
  const effectiveSettings = activeTool
    ? getEffectiveModifierKeysForTool(settings, activeTool)
    : settings;
  if (state.ctrl && state.alt && !state.space) return effectiveSettings.ctrlAlt;
  if (state.shift && state.alt && !state.ctrl && !state.space) return effectiveSettings.shiftAlt;
  if (state.ctrl && state.space && !state.alt) return effectiveSettings.ctrlSpace;
  if (state.shift && state.space && !state.ctrl && !state.alt) return effectiveSettings.shiftSpace;
  if (state.alt && state.space && !state.ctrl && !state.shift) return effectiveSettings.altSpace;
  if (state.space && !state.ctrl && !state.alt && !state.shift) return effectiveSettings.space;
  if (state.alt && !state.ctrl && !state.shift && !state.space) return effectiveSettings.alt;
  if (state.ctrl && !state.alt && !state.shift && !state.space) return effectiveSettings.ctrl;
  if (state.shift && !state.ctrl && !state.alt && !state.space) return effectiveSettings.shift;
  return 'none';
}
