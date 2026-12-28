import {
  DEFAULT_MODIFIER_KEY_SETTINGS,
  ModifierKeySettings,
  ShortcutOverrides,
  sanitizeModifierKeys,
} from '../types/settings';
import { parseShortcutsImportJson, serializeShortcutsExportJson } from './keyboardLayoutData';
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from './safeStorage';
import {
  DEFAULT_COMMANDS,
  SUBTOOL_COMMAND_PREFIX,
  SUBTOOL_GROUP_COMMAND_PREFIX,
  getSubToolCommandId,
  normalizeShortcut,
  resolveCommandShortcut,
} from './shortcutManager';

export interface ShortcutPreset {
  id: string;
  /** Shown as written: product names and names typed by the user are never translated. */
  name: string;
  builtIn: boolean;
  shortcuts: ShortcutOverrides;
  modifierKeys: ModifierKeySettings;
}

export interface ShortcutPresetFile {
  name: string;
  shortcuts: ShortcutOverrides;
  /** Missing in files exported before presets existed. */
  modifierKeys?: ModifierKeySettings;
}

export interface ShortcutSetup {
  shortcuts: ShortcutOverrides;
  modifierKeys: ModifierKeySettings;
}

export const DEFAULT_SHORTCUT_PRESET_ID = 'builtin:ink-studio';
export const MAX_PRESET_NAME_LENGTH = 60;
const STORAGE_KEY = 'ink-studio-shortcut-presets';

/**
 * Presets list only what differs from the Ink Studio defaults. A command is cleared ('') when its
 * default key does something unrelated in the emulated app; other Ink Studio keys stay as they are.
 */
export const BUILTIN_SHORTCUT_PRESETS: readonly ShortcutPreset[] = [
  {
    id: DEFAULT_SHORTCUT_PRESET_ID,
    name: 'Ink Studio',
    builtIn: true,
    shortcuts: {},
    modifierKeys: { ...DEFAULT_MODIFIER_KEY_SETTINGS },
  },
  {
    id: 'builtin:photoshop',
    name: 'Photoshop',
    builtIn: true,
    shortcuts: {
      'tool.object': 'V',
      'tool.frame': 'K',
      'tool.3d': '',
      'tool.liquify': 'Ctrl+Shift+X',
      'color.transparent': '',
      'view.straightRuler': '',
      'app.preferences': 'Ctrl+K',
      'layer.toggleVisibility': 'Ctrl+,',
      'edit.redo': 'Ctrl+Shift+Z',
      'view.softProof': 'Ctrl+Y',
    },
    modifierKeys: {
      ...DEFAULT_MODIFIER_KEY_SETTINGS,
      altSpace: 'zoom-drag',
      rightClick: 'quick-palette',
      mouseWheel: 'scroll',
    },
  },
  {
    id: 'builtin:clip-studio',
    name: 'Clip Studio Paint',
    builtIn: true,
    shortcuts: {
      // P is the inking pen in Clip Studio, not a Bézier path tool
      [getSubToolCommandId('g-pen')]: 'P',
      'tool.pen': '',
      'tool.object': 'O',
      'tool.retouch': 'J',
      'tool.liquify': '',
      'tool.3d': '',
      'view.straightRuler': '',
      'app.preferences': 'Ctrl+K',
      'view.zoomActualSize': 'Ctrl+Alt+0',
      'view.resetRotation': '',
      'layer.mergeVisibleToNew': 'Ctrl+Shift+E',
      'edit.fill': 'Alt+Delete',
    },
    // The Ink Studio modifier defaults already follow Clip Studio
    modifierKeys: { ...DEFAULT_MODIFIER_KEY_SETTINGS },
  },
  {
    id: 'builtin:krita',
    name: 'Krita',
    builtIn: true,
    shortcuts: {
      'tool.pipette': 'P',
      'tool.pen': '',
      'tool.fill': 'F',
      'tool.frame': '',
      'tool.gradient': 'G',
      'tool.object': 'T',
      'tool.text': '',
      'tool.selectRect': 'Ctrl+R',
      'tool.selectLasso': '',
      'tool.3d': '',
      'tool.shape': '',
      'app.searchCommands': 'Ctrl+Enter',
      'view.flipHorizontal': 'M',
      'view.zoomActualSize': '1',
      'view.resetZoom': '2',
      'view.rotateLeft': '4',
      'view.resetRotation': '5',
      'view.rotateRight': '6',
      'view.softProof': 'Ctrl+Y',
      'view.grid': "Ctrl+Shift+'",
      'layer.newRaster': 'Insert',
      'layer.selectAbove': 'PageUp',
      'layer.selectBelow': 'PageDown',
      'layer.moveUp': 'Ctrl+PageUp',
      'layer.moveDown': 'Ctrl+PageDown',
      'page.previous': '',
      'page.next': '',
      'layer.toggleClipping': 'Ctrl+Shift+G',
      'edit.redo': 'Ctrl+Shift+Z',
      'edit.deselect': 'Ctrl+Shift+A',
      'edit.fill': 'Shift+Backspace',
    },
    modifierKeys: {
      ...DEFAULT_MODIFIER_KEY_SETTINGS,
      shift: 'brush-size',
      ctrl: 'eyedropper',
      alt: 'none',
      ctrlAlt: 'eyedropper',
      shiftAlt: 'none',
      rightClick: 'quick-palette',
    },
  },
];

function isSubToolCommandId(id: string): boolean {
  return id.startsWith(SUBTOOL_COMMAND_PREFIX) || id.startsWith(SUBTOOL_GROUP_COMMAND_PREFIX);
}

function cleanPresetName(raw: unknown): string {
  return typeof raw === 'string'
    ? raw.replace(/\s+/g, ' ').trim().slice(0, MAX_PRESET_NAME_LENGTH).trim()
    : '';
}

/** Every key a setup binds, keyed by command, so equal setups compare equal however they are written. */
function effectiveBindings(shortcuts: ShortcutOverrides): Map<string, string> {
  const bound = new Map<string, string>();
  for (const cmd of DEFAULT_COMMANDS) bound.set(cmd.id, resolveCommandShortcut(cmd, shortcuts));
  for (const [id, raw] of Object.entries(shortcuts)) {
    const key = isSubToolCommandId(id) ? normalizeShortcut(raw) : '';
    if (key) bound.set(id, key);
  }
  return bound;
}

function sameSetup(a: ShortcutSetup, b: ShortcutSetup): boolean {
  const slots = Object.keys(DEFAULT_MODIFIER_KEY_SETTINGS) as Array<keyof ModifierKeySettings>;
  if (slots.some((slot) => a.modifierKeys[slot] !== b.modifierKeys[slot])) return false;
  const left = effectiveBindings(a.shortcuts);
  const right = effectiveBindings(b.shortcuts);
  return left.size === right.size && [...left].every(([id, key]) => right.get(id) === key);
}

/**
 * The setup that results from choosing a preset. Built-in presets know nothing about the user's own
 * brushes, so keys given to sub tools are kept unless the preset needs the same key.
 */
export function resolvePresetSetup(
  preset: ShortcutPreset,
  currentShortcuts: ShortcutOverrides
): ShortcutSetup {
  const shortcuts: ShortcutOverrides = { ...preset.shortcuts };
  if (preset.builtIn) {
    const taken = new Set(effectiveBindings(preset.shortcuts).values());
    const builtInSubToolKeys = new Set(
      BUILTIN_SHORTCUT_PRESETS.flatMap((p) =>
        Object.entries(p.shortcuts)
          .filter(([id]) => isSubToolCommandId(id))
          .map(([id, key]) => `${id}=${normalizeShortcut(key)}`)
      )
    );
    for (const [id, raw] of Object.entries(currentShortcuts)) {
      if (!isSubToolCommandId(id) || id in shortcuts) continue;
      const key = normalizeShortcut(raw);
      // A sub tool key that came from another built-in preset leaves together with that preset
      if (!key || taken.has(key) || builtInSubToolKeys.has(`${id}=${key}`)) continue;
      shortcuts[id] = key;
    }
  }
  return { shortcuts, modifierKeys: { ...preset.modifierKeys } };
}

/** The preset the current setup matches, or null once the user has changed something. */
export function findActivePreset(
  current: ShortcutSetup,
  userPresets: readonly ShortcutPreset[]
): ShortcutPreset | null {
  return (
    [...userPresets, ...BUILTIN_SHORTCUT_PRESETS].find((preset) =>
      sameSetup(resolvePresetSetup(preset, current.shortcuts), current)
    ) ?? null
  );
}

export function serializeShortcutPresetFile(setup: ShortcutSetup, name?: string): string {
  const base = JSON.parse(serializeShortcutsExportJson(setup.shortcuts)) as Record<string, unknown>;
  return JSON.stringify(
    { ...base, ...(name ? { name } : {}), modifierKeys: setup.modifierKeys },
    null,
    2
  );
}

/** Reads an exported file, including older ones that carry only shortcuts. Null if it is not one. */
export function parseShortcutPresetFile(
  rawJson: string,
  fileName: string
): ShortcutPresetFile | null {
  const shortcuts = parseShortcutsImportJson(rawJson);
  if (!shortcuts) return null;
  const obj = JSON.parse(rawJson) as Record<string, unknown>;
  const hasEnvelope = Boolean(obj.shortcuts) && typeof obj.shortcuts === 'object';
  const rawModifiers = hasEnvelope ? obj.modifierKeys : undefined;
  return {
    name:
      (hasEnvelope && cleanPresetName(obj.name)) ||
      cleanPresetName(fileName.replace(/\.json$/i, '')) ||
      'Shortcuts',
    shortcuts,
    ...(rawModifiers && typeof rawModifiers === 'object' && !Array.isArray(rawModifiers)
      ? { modifierKeys: sanitizeModifierKeys(rawModifiers) }
      : {}),
  };
}

export function loadUserShortcutPresets(): ShortcutPreset[] {
  const raw = safeLocalStorageGetItem(STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): ShortcutPreset[] => {
      if (!entry || typeof entry !== 'object') return [];
      const name = cleanPresetName(entry.name);
      const shortcuts = parseShortcutsImportJson(JSON.stringify({ shortcuts: entry.shortcuts }));
      if (!name || typeof entry.id !== 'string' || !shortcuts) return [];
      return [
        {
          id: entry.id,
          name,
          builtIn: false,
          shortcuts,
          modifierKeys: sanitizeModifierKeys(entry.modifierKeys),
        },
      ];
    });
  } catch {
    return [];
  }
}

export function saveUserShortcutPresets(presets: readonly ShortcutPreset[]): boolean {
  return safeLocalStorageSetItem(STORAGE_KEY, JSON.stringify(presets), 'Shortcut presets');
}

/**
 * Adds a setup to the user's presets. An existing preset is never overwritten: the same name with
 * different keys gets a number, and an identical preset is reused.
 */
export function addUserShortcutPreset(
  presets: readonly ShortcutPreset[],
  rawName: string,
  setup: ShortcutSetup
): { presets: ShortcutPreset[]; preset: ShortcutPreset } {
  const base = cleanPresetName(rawName) || 'Shortcuts';
  const nameKey = (name: string) => name.toLowerCase();
  const twin = [...BUILTIN_SHORTCUT_PRESETS, ...presets].find(
    (p) => nameKey(p.name) === nameKey(base) && sameSetup(p, setup)
  );
  if (twin) return { presets: [...presets], preset: twin };

  const used = new Set([...BUILTIN_SHORTCUT_PRESETS, ...presets].map((p) => nameKey(p.name)));
  let name = base;
  for (let n = 2; used.has(nameKey(name)); n++) {
    const suffix = ` (${n})`;
    name = `${base.slice(0, MAX_PRESET_NAME_LENGTH - suffix.length)}${suffix}`;
  }
  const preset: ShortcutPreset = {
    id: `user:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    builtIn: false,
    shortcuts: { ...setup.shortcuts },
    modifierKeys: { ...setup.modifierKeys },
  };
  return { presets: [...presets, preset], preset };
}
