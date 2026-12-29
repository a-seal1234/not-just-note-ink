import {
  CommandDefinition,
  ShortcutPlatform,
  detectShortcutPlatform,
  normalizeShortcut,
  parseShortcut,
  resolveCommandShortcut,
  serializeShortcut,
} from './shortcutManager';
import {
  ModifierAction,
  ModifierKeySettings,
  ShortcutOverrides,
} from '../types/settings';

export type KeyboardLayoutId =
  | 'auto'
  | 'qwerty-us'
  | 'qwertz-de'
  | 'azerty-fr'
  | 'jis-jp'
  | 'es-es';

export type ResolvedKeyboardLayoutId = Exclude<KeyboardLayoutId, 'auto'>;

export type KeyboardModifierLayer = 'plain' | 'shift' | 'alt' | 'shift+alt' | 'os';

export type PhysicalKeyKind = 'key' | 'modifier' | 'spacer';

export interface PhysicalKeySpec {
  /** Stable unique ID within the layout (e.g. 'KeyQ', 'ShiftLeft', 'Spacer0') */
  id: string;
  kind: PhysicalKeyKind;
  /** Width in grid sub-columns where 1u = 4 sub-columns (main = 60 cols, nav = 12 cols; numpad = 4 cols) */
  colSpan: number;
  /** Optional vertical row span (used for tall 2u numeric keypad keys like Num+ and NumEnter) */
  rowSpan?: number;
  /** Canonical shortcut key token matching `ParsedShortcut.key` (e.g. 'Q', '[', 'Space', 'ArrowUp', 'Num/') */
  keyToken?: string;
  /** Display legend printed in the bottom-left corner of the keycap */
  label?: string;
  /** Which modifier layer this physical modifier key activates when clicked */
  modifierRole?: 'ctrl' | 'shift' | 'alt' | 'os' | 'caps' | 'menu' | 'numlock';
}

export interface KeyboardRowSpec {
  id: string;
  /** Main 15u block (60 sub-columns) */
  main: PhysicalKeySpec[];
  /** Right 3u navigation/arrow cluster (12 sub-columns) */
  nav: PhysicalKeySpec[];
  /** Slightly shorter height for the Function row */
  compact?: boolean;
}

export interface KeyboardLayoutDefinition {
  id: ResolvedKeyboardLayoutId;
  name: string;
  rows: KeyboardRowSpec[];
  /** Full-size extended numeric keypad block (4 cols × 6 rows aligned with `rows[0..5]`) */
  numpad: PhysicalKeySpec[];
}

export interface KeyBindingEntry {
  command: CommandDefinition;
  /** Canonical shortcut string, e.g. 'Ctrl+Shift+Z' */
  shortcut: string;
  keyToken: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  alt: boolean;
  /** True when this binding comes from `cmd.altDefaultShortcut` (not user-overridden) */
  isAltDefault: boolean;
  /** True when the user has customized or overridden this command */
  isOverridden: boolean;
}

export interface ModifierHoldEntry {
  slot: string;
  comboLabel: string;
  action: ModifierAction;
  actionLabel: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
}

export interface KeyLayerSlots {
  /** Primary action shown in the upper body of the keycap for the active modifier layer */
  primary: KeyBindingEntry | null;
  /** Secondary Ctrl+ action shown in accent color at bottom-right of the keycap */
  ctrlSecondary: KeyBindingEntry | null;
  /** Number of bindings on this key in OTHER modifier layers */
  otherLayerCount: number;
  /** All bindings across every modifier combination on this key */
  allBindings: KeyBindingEntry[];
}

export interface KeyboardBindingsIndex {
  /** All bindings grouped by canonical keyToken (e.g. 'T', 'Space', '[') */
  byKey: Map<string, KeyBindingEntry[]>;
  /** All bound commands whose keyToken does not exist on the currently selected keyboard layout */
  offKeyboard: KeyBindingEntry[];
  /** Set of keyTokens present on the current physical keyboard layout */
  layoutKeyTokens: Set<string>;
  /** Modifier hold entries (from ModifierKeySettings) mapped to 'Space', 'Shift', 'Alt', 'Ctrl' */
  modifierHoldsByKey: Map<string, ModifierHoldEntry[]>;
  /** Total active command bindings */
  totalBoundCount: number;
}

export const KEYBOARD_LAYOUT_OPTIONS: readonly { id: KeyboardLayoutId; label: string }[] = [
  { id: 'auto', label: 'Auto' },
  { id: 'qwerty-us', label: 'QWERTY (US)' },
  { id: 'qwertz-de', label: 'QWERTZ (DE)' },
  { id: 'azerty-fr', label: 'AZERTY (FR)' },
  { id: 'jis-jp', label: 'JIS (JP)' },
  { id: 'es-es', label: 'Español (ES)' },
];

export const MODIFIER_ACTION_SHORT_LABELS: Record<ModifierAction, string> = {
  none: '',
  pan: 'Hold to pan',
  rotate: 'Hold to rotate',
  'zoom-drag': 'Hold to zoom',
  eyedropper: 'Hold Eyedropper',
  'brush-size': 'Brush size drag',
  'straight-line': 'Straight line',
  'temp-eraser': 'Temp eraser',
  'quick-palette': 'Quick palette',
  'swap-colors': 'Swap colors',
  undo: 'Undo',
};

const k = (
  id: string,
  keyToken: string | undefined,
  label: string,
  colSpan = 4,
  rowSpan?: number
): PhysicalKeySpec => ({
  id,
  kind: 'key',
  colSpan,
  ...(rowSpan && rowSpan > 1 ? { rowSpan } : {}),
  keyToken,
  label,
});

const mod = (
  id: string,
  label: string,
  modifierRole: NonNullable<PhysicalKeySpec['modifierRole']>,
  colSpan: number
): PhysicalKeySpec => ({
  id,
  kind: 'modifier',
  colSpan,
  label,
  modifierRole,
});

const sp = (id: string, colSpan: number): PhysicalKeySpec => ({
  id,
  kind: 'spacer',
  colSpan,
});

function buildFunctionRow(): KeyboardRowSpec {
  return {
    id: 'row-fn',
    compact: true,
    main: [
      k('Escape', 'Escape', 'Esc', 4),
      sp('sp-fn-0', 4),
      k('F1', 'F1', 'F1', 4),
      k('F2', 'F2', 'F2', 4),
      k('F3', 'F3', 'F3', 4),
      k('F4', 'F4', 'F4', 4),
      sp('sp-fn-1', 2),
      k('F5', 'F5', 'F5', 4),
      k('F6', 'F6', 'F6', 4),
      k('F7', 'F7', 'F7', 4),
      k('F8', 'F8', 'F8', 4),
      sp('sp-fn-2', 2),
      k('F9', 'F9', 'F9', 4),
      k('F10', 'F10', 'F10', 4),
      k('F11', 'F11', 'F11', 4),
      k('F12', 'F12', 'F12', 4),
    ],
    nav: [sp('sp-fn-nav', 12)],
  };
}

function buildBottomRow(platform: ShortcutPlatform): KeyboardRowSpec {
  const osLabel = platform === 'mac' ? 'Cmd' : platform === 'windows' ? 'Win' : 'OS';
  const altLabel = platform === 'mac' ? 'Opt' : 'Alt';
  return {
    id: 'row-bottom',
    main: [
      mod('ControlLeft', 'Ctrl', 'ctrl', 5),
      mod('MetaLeft', osLabel, 'os', 5),
      mod('AltLeft', altLabel, 'alt', 5),
      k('Space', 'Space', 'Space', 25),
      mod('AltRight', altLabel, 'alt', 5),
      mod('MetaRight', osLabel, 'os', 5),
      mod('ContextMenu', 'Menu', 'menu', 5),
      mod('ControlRight', 'Ctrl', 'ctrl', 5),
    ],
    nav: [
      k('ArrowLeft', 'ArrowLeft', '←', 4),
      k('ArrowDown', 'ArrowDown', '↓', 4),
      k('ArrowRight', 'ArrowRight', '→', 4),
    ],
  };
}

function buildNavRowTop(): PhysicalKeySpec[] {
  return [
    k('Insert', 'Insert', 'Ins', 4),
    k('Home', 'Home', 'Home', 4),
    k('PageUp', 'PageUp', 'PgUp', 4),
  ];
}

function buildNavRowMid(): PhysicalKeySpec[] {
  return [
    k('Delete', 'Delete', 'Del', 4),
    k('End', 'End', 'End', 4),
    k('PageDown', 'PageDown', 'PgDn', 4),
  ];
}

function buildNavRowArrowsTop(): PhysicalKeySpec[] {
  return [
    sp('sp-arrow-l', 4),
    k('ArrowUp', 'ArrowUp', '↑', 4),
    sp('sp-arrow-r', 4),
  ];
}

interface LayoutRowOverrides {
  numRow: PhysicalKeySpec[]; // 13 keys * 4 = 52 cols (+ Bksp 8 = 60)
  topRow: PhysicalKeySpec[]; // 12 keys * 4 = 48 cols (+ Tab 6 + rightEnd 6 = 60)
  topRowRightEnd: PhysicalKeySpec; // 6 cols
  homeRow: PhysicalKeySpec[]; // 11 keys * 4 = 44 cols (+ Caps 7 + Enter 9 = 60)
  botRow: PhysicalKeySpec[]; // 10 keys * 4 = 40 cols (+ LShift 9 + RShift 11 = 60)
}

function buildNumpadBlock(): PhysicalKeySpec[] {
  return [
    // Row 0 (Function row alignment spacer: 4 columns × 1 row)
    sp('sp-numpad-fn', 4),
    // Row 1: NumLock, /, *, -
    mod('NumLock', 'Num', 'numlock', 1),
    k('NumpadDivide', 'Num/', '/', 1),
    k('NumpadMultiply', 'Num*', '*', 1),
    k('NumpadSubtract', 'Num-', '-', 1),
    // Row 2: 7, 8, 9, + (2 rows tall)
    k('Numpad7', 'Num7', '7', 1),
    k('Numpad8', 'Num8', '8', 1),
    k('Numpad9', 'Num9', '9', 1),
    k('NumpadAdd', 'Num+', '+', 1, 2),
    // Row 3: 4, 5, 6 (col 4 occupied by Num+)
    k('Numpad4', 'Num4', '4', 1),
    k('Numpad5', 'Num5', '5', 1),
    k('Numpad6', 'Num6', '6', 1),
    // Row 4: 1, 2, 3, Enter (2 rows tall)
    k('Numpad1', 'Num1', '1', 1),
    k('Numpad2', 'Num2', '2', 1),
    k('Numpad3', 'Num3', '3', 1),
    k('NumpadEnter', 'NumEnter', 'Ent', 1, 2),
    // Row 5: 0 (2 cols wide), . (col 4 occupied by NumEnter)
    k('Numpad0', 'Num0', '0', 2),
    k('NumpadDecimal', 'Num.', '.', 1),
  ];
}

function buildLayoutFromSpec(
  id: ResolvedKeyboardLayoutId,
  name: string,
  overrides: LayoutRowOverrides,
  platform: ShortcutPlatform
): KeyboardLayoutDefinition {
  return {
    id,
    name,
    rows: [
      buildFunctionRow(),
      {
        id: 'row-num',
        main: [...overrides.numRow, k('Backspace', 'Backspace', 'Bksp', 8)],
        nav: [sp('sp-num-nav', 12)],
      },
      {
        id: 'row-top',
        main: [
          k('Tab', 'Tab', 'Tab', 6),
          ...overrides.topRow,
          overrides.topRowRightEnd,
        ],
        nav: buildNavRowTop(),
      },
      {
        id: 'row-home',
        main: [
          mod('CapsLock', 'Caps', 'caps', 7),
          ...overrides.homeRow,
          k('Enter', 'Enter', 'Enter', 9),
        ],
        nav: buildNavRowMid(),
      },
      {
        id: 'row-bot',
        main: [
          mod('ShiftLeft', 'Shift', 'shift', 9),
          ...overrides.botRow,
          mod('ShiftRight', 'Shift', 'shift', 11),
        ],
        nav: buildNavRowArrowsTop(),
      },
      buildBottomRow(platform),
    ],
    numpad: buildNumpadBlock(),
  };
}

const letterKeys = (letters: string[]): PhysicalKeySpec[] =>
  letters.map((ch) => k(`Key${ch}`, ch, ch, 4));

const digitKeys = (): PhysicalKeySpec[] =>
  ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map((d) => k(`Digit${d}`, d, d, 4));

export function getKeyboardLayout(
  layoutId: ResolvedKeyboardLayoutId,
  platform: ShortcutPlatform = detectShortcutPlatform()
): KeyboardLayoutDefinition {
  switch (layoutId) {
    case 'qwertz-de':
      return buildLayoutFromSpec(
        'qwertz-de',
        'QWERTZ (DE)',
        {
          numRow: [
            k('Backquote', '`', '^'),
            ...digitKeys(),
            k('Minus', undefined, 'ß'),
            k('Equal', undefined, '´'),
          ],
          topRow: [
            ...letterKeys(['Q', 'W', 'E', 'R', 'T', 'Z', 'U', 'I', 'O', 'P']),
            k('BracketLeft', undefined, 'Ü'),
            k('BracketRight', '=', '+'),
          ],
          topRowRightEnd: k('Backslash', '\\', '#', 6),
          homeRow: [
            ...letterKeys(['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L']),
            k('Semicolon', undefined, 'Ö'),
            k('Quote', undefined, 'Ä'),
          ],
          botRow: [
            ...letterKeys(['Y', 'X', 'C', 'V', 'B', 'N', 'M']),
            k('Comma', ',', ','),
            k('Period', '.', '.'),
            k('Slash', '-', '-'),
          ],
        },
        platform
      );

    case 'azerty-fr':
      return buildLayoutFromSpec(
        'azerty-fr',
        'AZERTY (FR)',
        {
          numRow: [
            k('Backquote', '`', '²'),
            ...digitKeys(),
            k('Minus', '-', ')'),
            k('Equal', '=', '='),
          ],
          topRow: [
            ...letterKeys(['A', 'Z', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P']),
            k('BracketLeft', undefined, '^'),
            k('BracketRight', undefined, '$'),
          ],
          topRowRightEnd: k('Backslash', '\\', '*', 6),
          homeRow: [
            ...letterKeys(['Q', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L', 'M']),
            k('Quote', undefined, 'ù'),
          ],
          botRow: [
            ...letterKeys(['W', 'X', 'C', 'V', 'B', 'N']),
            k('Comma', ',', ','),
            k('Semicolon', ';', ';'),
            k('Period', '.', ':'),
            k('Slash', '/', '!'),
          ],
        },
        platform
      );

    case 'jis-jp':
      return buildLayoutFromSpec(
        'jis-jp',
        'JIS (JP)',
        {
          numRow: [
            k('Backquote', '`', '半/全'),
            ...digitKeys(),
            k('Minus', '-', '-'),
            k('Equal', '=', '^'),
          ],
          topRow: [
            ...letterKeys(['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P']),
            k('BracketLeft', '[', '@'),
            k('BracketRight', ']', '['),
          ],
          topRowRightEnd: k('Backslash', '\\', '¥', 6),
          homeRow: [
            ...letterKeys(['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L']),
            k('Semicolon', ';', ';'),
            k('Quote', "'", ':'),
          ],
          botRow: [
            ...letterKeys(['Z', 'X', 'C', 'V', 'B', 'N', 'M']),
            k('Comma', ',', ','),
            k('Period', '.', '.'),
            k('Slash', '/', '/'),
          ],
        },
        platform
      );

    case 'es-es':
      return buildLayoutFromSpec(
        'es-es',
        'Español (ES)',
        {
          numRow: [
            k('Backquote', '`', 'º'),
            ...digitKeys(),
            k('Minus', "'", "'"),
            k('Equal', undefined, '¡'),
          ],
          topRow: [
            ...letterKeys(['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P']),
            k('BracketLeft', undefined, '`'),
            k('BracketRight', '=', '+'),
          ],
          topRowRightEnd: k('Backslash', '\\', 'ç', 6),
          homeRow: [
            ...letterKeys(['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L']),
            k('Semicolon', undefined, 'Ñ'),
            k('Quote', undefined, '´'),
          ],
          botRow: [
            ...letterKeys(['Z', 'X', 'C', 'V', 'B', 'N', 'M']),
            k('Comma', ',', ','),
            k('Period', '.', '.'),
            k('Slash', '-', '-'),
          ],
        },
        platform
      );

    case 'qwerty-us':
    default:
      return buildLayoutFromSpec(
        'qwerty-us',
        'QWERTY (US)',
        {
          numRow: [
            k('Backquote', '`', '`'),
            ...digitKeys(),
            k('Minus', '-', '-'),
            k('Equal', '=', '='),
          ],
          topRow: [
            ...letterKeys(['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P']),
            k('BracketLeft', '[', '['),
            k('BracketRight', ']', ']'),
          ],
          topRowRightEnd: k('Backslash', '\\', '\\', 6),
          homeRow: [
            ...letterKeys(['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L']),
            k('Semicolon', ';', ';'),
            k('Quote', "'", "'"),
          ],
          botRow: [
            ...letterKeys(['Z', 'X', 'C', 'V', 'B', 'N', 'M']),
            k('Comma', ',', ','),
            k('Period', '.', '.'),
            k('Slash', '/', '/'),
          ],
        },
        platform
      );
  }
}

/**
 * Infers a fallback keyboard layout synchronously from browser/UI language.
 */
export function inferKeyboardLayoutFromLocale(lang?: string): ResolvedKeyboardLayoutId {
  const candidates: string[] = [];
  if (lang) candidates.push(lang);
  if (typeof navigator !== 'undefined') {
    if (navigator.language) candidates.push(navigator.language);
    if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
  }
  for (const raw of candidates) {
    const lower = raw.toLowerCase();
    if (lower.startsWith('de')) return 'qwertz-de';
    if (lower.startsWith('fr')) return 'azerty-fr';
    if (lower.startsWith('ja')) return 'jis-jp';
    if (lower.startsWith('es')) return 'es-es';
    if (lower.startsWith('en')) return 'qwerty-us';
  }
  return 'qwerty-us';
}

interface NavigatorKeyboardLike {
  getLayoutMap?: () => Promise<Map<string, string>>;
}

/**
 * Attempts to detect the user's real keyboard layout via the Web Keyboard API
 * (`navigator.keyboard.getLayoutMap()`), gracefully falling back to locale inference.
 */
export async function detectAutoKeyboardLayout(
  fallbackLang?: string
): Promise<ResolvedKeyboardLayoutId> {
  try {
    const nav =
      typeof navigator !== 'undefined'
        ? (navigator as unknown as { keyboard?: NavigatorKeyboardLike })
        : null;
    if (nav?.keyboard?.getLayoutMap) {
      const map = await nav.keyboard.getLayoutMap();
      const keyQ = (map.get('KeyQ') || '').toLowerCase();
      const keyY = (map.get('KeyY') || '').toLowerCase();
      const keySemicolon = (map.get('Semicolon') || '').toLowerCase();
      if (keyQ === 'a') return 'azerty-fr';
      if (keyY === 'z') return 'qwertz-de';
      if (keySemicolon === 'ñ') return 'es-es';
      if (keyQ === 'q' && keyY === 'y') {
        const localeGuess = inferKeyboardLayoutFromLocale(fallbackLang);
        return localeGuess === 'jis-jp' ? 'jis-jp' : 'qwerty-us';
      }
    }
  } catch {
    // Keyboard API may be unavailable or blocked in iframes/non-Chromium engines
  }
  return inferKeyboardLayoutFromLocale(fallbackLang);
}

/**
 * Collects all physical keyTokens represented in a KeyboardLayoutDefinition.
 */
export function getLayoutKeyTokens(layout: KeyboardLayoutDefinition): Set<string> {
  const tokens = new Set<string>();
  for (const row of layout.rows) {
    for (const spec of [...row.main, ...row.nav]) {
      if (spec.kind === 'key' && spec.keyToken) {
        tokens.add(spec.keyToken);
      }
    }
  }
  for (const spec of layout.numpad) {
    if (spec.kind === 'key' && spec.keyToken) {
      tokens.add(spec.keyToken);
    }
  }
  return tokens;
}

/**
 * Computes a sort rank for displaying modifier combos on a key in a predictable order:
 * Plain -> Ctrl -> Shift -> Ctrl+Shift -> Alt -> Ctrl+Alt -> Shift+Alt -> Ctrl+Shift+Alt -> OS combos
 */
export function getBindingSortRank(entry: Pick<KeyBindingEntry, 'ctrl' | 'meta' | 'shift' | 'alt'>): number {
  let rank = 0;
  if (entry.meta) rank += 8;
  if (entry.alt) rank += 4;
  if (entry.shift) rank += 2;
  if (entry.ctrl) rank += 1;
  return rank;
}

/**
 * Builds the complete index of all active shortcuts mapped onto physical keys for a layout,
 * plus off-keyboard shortcuts and live hold-modifier badges (Space/Alt/Shift/Ctrl).
 */
export function buildKeyboardBindingsIndex(
  commands: readonly CommandDefinition[],
  overrides: ShortcutOverrides | undefined,
  modifierKeys: ModifierKeySettings | undefined,
  layout: KeyboardLayoutDefinition
): KeyboardBindingsIndex {
  const layoutKeyTokens = getLayoutKeyTokens(layout);
  const byKey = new Map<string, KeyBindingEntry[]>();
  const offKeyboard: KeyBindingEntry[] = [];
  let totalBoundCount = 0;

  const pushBinding = (
    command: CommandDefinition,
    rawShortcut: string,
    isAltDefault: boolean,
    isOverridden: boolean
  ) => {
    const parsed = parseShortcut(rawShortcut);
    if (!parsed) return;
    const entry: KeyBindingEntry = {
      command,
      shortcut: serializeShortcut(parsed),
      keyToken: parsed.key,
      ctrl: parsed.ctrl,
      meta: parsed.meta,
      shift: parsed.shift,
      alt: parsed.alt,
      isAltDefault,
      isOverridden,
    };
    totalBoundCount++;

    const list = byKey.get(parsed.key);
    if (list) {
      // Avoid duplicate exact entry for the same command + shortcut
      if (!list.some((b) => b.command.id === command.id && b.shortcut === entry.shortcut)) {
        list.push(entry);
      }
    } else {
      byKey.set(parsed.key, [entry]);
    }

    if (!layoutKeyTokens.has(parsed.key)) {
      offKeyboard.push(entry);
    }
  };

  for (const cmd of commands) {
    const isOverridden = Boolean(
      overrides && Object.prototype.hasOwnProperty.call(overrides, cmd.id)
    );
    const active = resolveCommandShortcut(cmd, overrides);
    if (active) {
      pushBinding(cmd, active, false, isOverridden);
    }
    if (!isOverridden && cmd.altDefaultShortcut) {
      pushBinding(cmd, cmd.altDefaultShortcut, true, false);
    }
  }

  for (const list of byKey.values()) {
    list.sort((a, b) => getBindingSortRank(a) - getBindingSortRank(b));
  }
  offKeyboard.sort((a, b) => getBindingSortRank(a) - getBindingSortRank(b));

  const modifierHoldsByKey = new Map<string, ModifierHoldEntry[]>();
  if (modifierKeys) {
    const primaryMod = detectShortcutPlatform() === 'mac' ? 'Cmd' : 'Ctrl';
    const addHold = (key: string, entry: ModifierHoldEntry) => {
      if (entry.action === 'none') return;
      const list = modifierHoldsByKey.get(key) ?? [];
      list.push(entry);
      modifierHoldsByKey.set(key, list);
    };

    addHold('Space', {
      slot: 'space',
      comboLabel: 'Space + Drag',
      action: modifierKeys.space,
      actionLabel: MODIFIER_ACTION_SHORT_LABELS[modifierKeys.space],
      ctrl: false,
      shift: false,
      alt: false,
    });
    addHold('Space', {
      slot: 'ctrlSpace',
      comboLabel: `${primaryMod} + Space + Drag`,
      action: modifierKeys.ctrlSpace,
      actionLabel: MODIFIER_ACTION_SHORT_LABELS[modifierKeys.ctrlSpace],
      ctrl: true,
      shift: false,
      alt: false,
    });
    addHold('Space', {
      slot: 'shiftSpace',
      comboLabel: 'Shift + Space + Drag',
      action: modifierKeys.shiftSpace,
      actionLabel: MODIFIER_ACTION_SHORT_LABELS[modifierKeys.shiftSpace],
      ctrl: false,
      shift: true,
      alt: false,
    });
    addHold('Space', {
      slot: 'altSpace',
      comboLabel: 'Alt + Space + Drag',
      action: modifierKeys.altSpace,
      actionLabel: MODIFIER_ACTION_SHORT_LABELS[modifierKeys.altSpace],
      ctrl: false,
      shift: false,
      alt: true,
    });

    addHold('Shift', {
      slot: 'shift',
      comboLabel: 'Shift',
      action: modifierKeys.shift,
      actionLabel: MODIFIER_ACTION_SHORT_LABELS[modifierKeys.shift],
      ctrl: false,
      shift: true,
      alt: false,
    });
    addHold('Shift', {
      slot: 'shiftAlt',
      comboLabel: 'Shift + Alt + Drag',
      action: modifierKeys.shiftAlt,
      actionLabel: MODIFIER_ACTION_SHORT_LABELS[modifierKeys.shiftAlt],
      ctrl: false,
      shift: true,
      alt: true,
    });

    addHold('Alt', {
      slot: 'alt',
      comboLabel: 'Alt',
      action: modifierKeys.alt,
      actionLabel: MODIFIER_ACTION_SHORT_LABELS[modifierKeys.alt],
      ctrl: false,
      shift: false,
      alt: true,
    });
    addHold('Alt', {
      slot: 'ctrlAlt',
      comboLabel: `${primaryMod} + Alt + Drag`,
      action: modifierKeys.ctrlAlt,
      actionLabel: MODIFIER_ACTION_SHORT_LABELS[modifierKeys.ctrlAlt],
      ctrl: true,
      shift: false,
      alt: true,
    });
    addHold('Alt', {
      slot: 'altSpace',
      comboLabel: 'Alt + Space + Drag',
      action: modifierKeys.altSpace,
      actionLabel: MODIFIER_ACTION_SHORT_LABELS[modifierKeys.altSpace],
      ctrl: false,
      shift: false,
      alt: true,
    });

    addHold('Ctrl', {
      slot: 'ctrl',
      comboLabel: primaryMod,
      action: modifierKeys.ctrl,
      actionLabel: MODIFIER_ACTION_SHORT_LABELS[modifierKeys.ctrl],
      ctrl: true,
      shift: false,
      alt: false,
    });
    addHold('Ctrl', {
      slot: 'ctrlAlt',
      comboLabel: `${primaryMod} + Alt + Drag`,
      action: modifierKeys.ctrlAlt,
      actionLabel: MODIFIER_ACTION_SHORT_LABELS[modifierKeys.ctrlAlt],
      ctrl: true,
      shift: false,
      alt: true,
    });
  }

  return {
    byKey,
    offKeyboard,
    layoutKeyTokens,
    modifierHoldsByKey,
    totalBoundCount,
  };
}

/**
 * Matches whether a binding belongs to a given modifier layer (either primary or +Ctrl secondary).
 */
export function getLayerModifiers(layer: KeyboardModifierLayer): {
  shift: boolean;
  alt: boolean;
  meta: boolean;
} {
  switch (layer) {
    case 'shift':
      return { shift: true, alt: false, meta: false };
    case 'alt':
      return { shift: false, alt: true, meta: false };
    case 'shift+alt':
      return { shift: true, alt: true, meta: false };
    case 'os':
      return { shift: false, alt: false, meta: true };
    case 'plain':
    default:
      return { shift: false, alt: false, meta: false };
  }
}

/**
 * Resolves the primary (top) and Ctrl+ secondary (bottom-right) slots on a keycap
 * for the currently selected modifier layer.
 */
export function getKeyLayerSlots(
  entries: readonly KeyBindingEntry[] | undefined,
  layer: KeyboardModifierLayer
): KeyLayerSlots {
  if (!entries || entries.length === 0) {
    return { primary: null, ctrlSecondary: null, otherLayerCount: 0, allBindings: [] };
  }
  const { shift, alt, meta } = getLayerModifiers(layer);
  let primary: KeyBindingEntry | null = null;
  let ctrlSecondary: KeyBindingEntry | null = null;
  let otherLayerCount = 0;

  for (const entry of entries) {
    const matchesLayer =
      entry.shift === shift && entry.alt === alt && entry.meta === meta;
    if (matchesLayer && !entry.ctrl) {
      if (!primary || (primary.isAltDefault && !entry.isAltDefault)) {
        primary = entry;
      }
    } else if (matchesLayer && entry.ctrl) {
      if (!ctrlSecondary || (ctrlSecondary.isAltDefault && !entry.isAltDefault)) {
        ctrlSecondary = entry;
      }
    } else {
      otherLayerCount++;
    }
  }

  return {
    primary,
    ctrlSecondary,
    otherLayerCount,
    allBindings: [...entries],
  };
}

/**
 * Builds a canonical shortcut string for a physical keyToken with explicit modifier flags.
 */
export function buildShortcutForKey(
  keyToken: string,
  modifiers: { ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean }
): string {
  const parts: string[] = [];
  if (modifiers.ctrl) parts.push('Ctrl');
  if (modifiers.meta) parts.push('OS');
  if (modifiers.shift) parts.push('Shift');
  if (modifiers.alt) parts.push('Alt');
  parts.push(keyToken);
  return normalizeShortcut(parts.join('+'));
}

export interface ShortcutsExportPayload {
  format: 'ink-studio-shortcuts';
  version: 1;
  shortcuts: ShortcutOverrides;
}

/**
 * Serializes user shortcut overrides into a clean portable JSON string.
 */
export function serializeShortcutsExportJson(overrides: ShortcutOverrides): string {
  const cleaned: ShortcutOverrides = {};
  for (const [id, raw] of Object.entries(overrides)) {
    if (typeof raw !== 'string') continue;
    cleaned[id] = raw === '' ? '' : normalizeShortcut(raw);
  }
  const payload: ShortcutsExportPayload = {
    format: 'ink-studio-shortcuts',
    version: 1,
    shortcuts: cleaned,
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Parses and validates an imported shortcuts JSON string.
 * Accepts either `{ format: 'ink-studio-shortcuts', shortcuts: {...} }` or a plain `{ commandId: shortcut }` map.
 * Returns null if the JSON is invalid or contains no valid map.
 */
export function parseShortcutsImportJson(rawJson: string): ShortcutOverrides | null {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    let sourceMap: Record<string, unknown>;
    if (obj.shortcuts && typeof obj.shortcuts === 'object' && !Array.isArray(obj.shortcuts)) {
      sourceMap = obj.shortcuts as Record<string, unknown>;
    } else if ('format' in obj || 'version' in obj) {
      return null;
    } else {
      sourceMap = obj;
    }

    const result: ShortcutOverrides = {};
    for (const [id, val] of Object.entries(sourceMap)) {
      if (typeof id !== 'string' || !id.trim() || typeof val !== 'string') continue;
      if (val === '') {
        result[id] = '';
      } else {
        const normalized = normalizeShortcut(val);
        if (normalized) {
          result[id] = normalized;
        }
      }
    }
    return result;
  } catch {
    return null;
  }
}
