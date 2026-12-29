import { describe, it, expect, beforeEach } from 'vitest';
import {
  DEFAULT_COMMANDS,
  SPRING_LOADED_HOLD_MS,
  ShortcutManager,
  SpringLoadedToolController,
  cloneKeyboardEventLike,
  findShortcutConflicts,
  formatShortcutFromEvent,
  formatShortcutLabel,
  getEffectiveModifierKeysForTool,
  isModifierSlotReservedByTool,
  isSelectionCombineTool,
  matchesKeyboardEvent,
  normalizeShortcut,
  parseShortcut,
  resolveHeldKeyModifierAction,
  resolvePointerModifierAction,
} from '../shortcutManager';
import {
  DEFAULT_APP_SETTINGS,
  DEFAULT_MODIFIER_KEY_SETTINGS,
  loadAppSettings,
  saveAppSettings,
} from '../../types/settings';

describe('Shortcut Parsing, Normalization & Matching', () => {
  it('parses and normalizes standard, modifier, and punctuation shortcuts', () => {
    expect(normalizeShortcut('ctrl + z')).toBe('Ctrl+Z');
    expect(normalizeShortcut('CMD+SHIFT+s')).toBe('Ctrl+Shift+S');
    expect(normalizeShortcut('alt + c')).toBe('Alt+C');
    expect(normalizeShortcut('ctrl + ,')).toBe('Ctrl+,');
    expect(normalizeShortcut('[')).toBe('[');
    expect(normalizeShortcut(']')).toBe(']');
    expect(normalizeShortcut('ctrl + +')).toBe('Ctrl+=');
    expect(normalizeShortcut('del')).toBe('Delete');
    expect(normalizeShortcut('Control')).toBe('');

    expect(formatShortcutLabel('Ctrl+Shift+S', 'windows')).toBe('Ctrl + Shift + S');
    expect(formatShortcutLabel('Ctrl+Shift+S', 'mac')).toBe('Cmd + Shift + S');
    expect(formatShortcutLabel('')).toBe('Unassigned');

    const parsed = parseShortcut('Ctrl+Alt+0');
    expect(parsed).toMatchObject({
      ctrl: true,
      shift: false,
      alt: true,
      key: '0',
      code: 'Digit0',
    });
  });

  it('matches KeyboardEvents layout-independently via e.code and numpad aliases', () => {
    // Cyrillic layout pressing physical Z key with Ctrl
    expect(
      matchesKeyboardEvent({ key: 'я', code: 'KeyZ', ctrlKey: true }, 'Ctrl+Z')
    ).toBe(true);

    // QWERTZ layout pressing Z (located on physical KeyY) triggers Ctrl+Z, not Ctrl+Y
    expect(
      matchesKeyboardEvent({ key: 'z', code: 'KeyY', ctrlKey: true }, 'Ctrl+Z')
    ).toBe(true);
    expect(
      matchesKeyboardEvent({ key: 'z', code: 'KeyY', ctrlKey: true }, 'Ctrl+Y')
    ).toBe(false);

    // AZERTY layout pressing Z (located on physical KeyW) triggers Ctrl+Z
    expect(
      matchesKeyboardEvent({ key: 'z', code: 'KeyW', ctrlKey: true }, 'Ctrl+Z')
    ).toBe(true);

    // Rejects extra modifiers
    expect(
      matchesKeyboardEvent({ key: 'z', code: 'KeyZ', ctrlKey: true, shiftKey: true }, 'Ctrl+Z')
    ).toBe(false);

    // Numpad aliases for zoom & reset
    expect(
      matchesKeyboardEvent({ key: '0', code: 'Numpad0', ctrlKey: true }, 'Ctrl+0')
    ).toBe(true);
    expect(
      matchesKeyboardEvent({ key: '+', code: 'NumpadAdd', ctrlKey: true }, 'Ctrl+=')
    ).toBe(true);
    expect(
      matchesKeyboardEvent({ key: '-', code: 'NumpadSubtract', ctrlKey: true }, 'Ctrl+-')
    ).toBe(true);

    // Brackets & comma
    expect(matchesKeyboardEvent({ key: '[', code: 'BracketLeft' }, '[')).toBe(true);
    expect(
      matchesKeyboardEvent({ key: ',', code: 'Comma', ctrlKey: true }, 'Ctrl+,')
    ).toBe(true);
  });

  it('supports distinct numeric keypad keys (Num/, Num*, Num-, Num+, Num., Num0-9, NumEnter) separately from main keyboard keys', () => {
    // Recording Numpad / produces 'Num/', NOT main keyboard '/'
    expect(formatShortcutFromEvent({ key: '/', code: 'NumpadDivide' })).toBe('Num/');
    expect(formatShortcutFromEvent({ key: '/', code: 'Slash' })).toBe('/');
    expect(formatShortcutFromEvent({ key: '*', code: 'NumpadMultiply' })).toBe('Num*');
    expect(formatShortcutFromEvent({ key: '-', code: 'NumpadSubtract' })).toBe('Num-');
    expect(formatShortcutFromEvent({ key: '+', code: 'NumpadAdd' })).toBe('Num+');
    expect(formatShortcutFromEvent({ key: '+', code: 'NumpadAdd', ctrlKey: true })).toBe('Ctrl+Num+');
    expect(formatShortcutFromEvent({ key: '.', code: 'NumpadDecimal' })).toBe('Num.');
    expect(formatShortcutFromEvent({ key: 'Enter', code: 'NumpadEnter' })).toBe('NumEnter');
    expect(formatShortcutFromEvent({ key: '8', code: 'Numpad8' })).toBe('Num8');

    // Parse & normalize round-trip (including trailing '+' in Num+)
    expect(normalizeShortcut('Num/')).toBe('Num/');
    expect(normalizeShortcut('Ctrl+Num/')).toBe('Ctrl+Num/');
    expect(normalizeShortcut('Num+')).toBe('Num+');
    expect(normalizeShortcut('Ctrl+Num+')).toBe('Ctrl+Num+');
    expect(normalizeShortcut('Ctrl + Num +')).toBe('Ctrl+Num+');
    expect(normalizeShortcut('Shift+Num*')).toBe('Shift+Num*');
    expect(normalizeShortcut('Num8')).toBe('Num8');
    expect(parseShortcut('Num/')).toMatchObject({ key: 'Num/', code: 'NumpadDivide' });
    expect(parseShortcut('Ctrl+Num+')).toMatchObject({ ctrl: true, key: 'Num+', code: 'NumpadAdd' });

    // NumpadDivide matches 'Num/' and NEVER main '/' (and vice versa)
    expect(matchesKeyboardEvent({ key: '/', code: 'NumpadDivide' }, 'Num/')).toBe(true);
    expect(matchesKeyboardEvent({ key: '/', code: 'NumpadDivide' }, '/')).toBe(false);
    expect(matchesKeyboardEvent({ key: '/', code: 'Slash' }, 'Num/')).toBe(false);
    expect(matchesKeyboardEvent({ key: '/', code: 'Slash' }, '/')).toBe(true);

    // ShortcutManager: explicit Num/ and Ctrl+Num+ bindings trigger accurately and win over altCodes fallbacks
    const mgr = new ShortcutManager(DEFAULT_COMMANDS);
    mgr.setOverrides({
      'view.flipHorizontal': 'Num/',
      'view.flipVertical': 'Ctrl+Num+',
    });
    expect(mgr.matchEvent({ key: '/', code: 'NumpadDivide' })?.id).toBe('view.flipHorizontal');
    // Main '/' (Slash) stays independent and continues triggering its default command
    expect(mgr.matchEvent({ key: '/', code: 'Slash' })?.id).toBe('layer.toggleAlphaLock');
    // Explicit Ctrl+Num+ wins over default Ctrl+= (view.zoomIn)
    expect(mgr.matchEvent({ key: '+', code: 'NumpadAdd', ctrlKey: true })?.id).toBe('view.flipVertical');
    // Unbound Ctrl+NumpadSubtract still falls back to default Ctrl+- (view.zoomOut)
    expect(mgr.matchEvent({ key: '-', code: 'NumpadSubtract', ctrlKey: true })?.id).toBe('view.zoomOut');
  });

  it('captures live KeyboardEvents for recording UI and ignores bare modifiers', () => {
    expect(formatShortcutFromEvent({ key: 'Control', code: 'ControlLeft', ctrlKey: true })).toBeNull();
    expect(formatShortcutFromEvent({ key: 'Shift', code: 'ShiftLeft', shiftKey: true })).toBeNull();
    expect(formatShortcutFromEvent({ key: 'Alt', code: 'AltLeft', altKey: true })).toBeNull();

    expect(
      formatShortcutFromEvent({ key: 'q', code: 'KeyQ', ctrlKey: true, shiftKey: true })
    ).toBe('Ctrl+Shift+Q');
    expect(formatShortcutFromEvent({ key: 'e', code: 'KeyE' })).toBe('E');

    // Consistent layout recording: AZERTY 'q' on physical KeyA records 'Q' and matches back;
    // Cyrillic 'й' on physical KeyQ falls back to 'Q' via physical code.
    expect(formatShortcutFromEvent({ key: 'q', code: 'KeyA' })).toBe('Q');
    expect(matchesKeyboardEvent({ key: 'q', code: 'KeyA' }, 'Q')).toBe(true);
    expect(formatShortcutFromEvent({ key: 'й', code: 'KeyQ' })).toBe('Q');
    expect(matchesKeyboardEvent({ key: 'й', code: 'KeyQ' }, 'Q')).toBe(true);
  });

  it('preserves prototype-getter KeyboardEvent fields in cloneKeyboardEventLike and macOS Cmd matching', () => {
    class NativeLikeKeyboardEvent {
      private readonly _init: Record<string, unknown>;
      constructor(init: Record<string, unknown>) {
        this._init = init;
      }
      get key() {
        return String(this._init.key ?? '');
      }
      get code() {
        return String(this._init.code ?? '');
      }
      get ctrlKey() {
        return Boolean(this._init.ctrlKey);
      }
      get metaKey() {
        return Boolean(this._init.metaKey);
      }
      get shiftKey() {
        return Boolean(this._init.shiftKey);
      }
      get altKey() {
        return Boolean(this._init.altKey);
      }
      get repeat() {
        return Boolean(this._init.repeat);
      }
    }

    const nativeQ = new NativeLikeKeyboardEvent({ key: 'q', code: 'KeyQ' });
    // Sanity check: object spread drops prototype getters (the root cause of the hotkey bug)
    expect(({ ...nativeQ } as unknown as { key?: string }).key).toBeUndefined();

    const cloned = cloneKeyboardEventLike(nativeQ);
    expect(cloned).toEqual({
      key: 'q',
      code: 'KeyQ',
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      repeat: false,
    });
    expect(formatShortcutFromEvent(cloned)).toBe('Q');

    const mgr = new ShortcutManager(DEFAULT_COMMANDS);
    const nativeCmdZ = new NativeLikeKeyboardEvent({ key: 'z', code: 'KeyZ', metaKey: true });
    expect(mgr.matchEvent(nativeCmdZ, undefined, 'mac')?.id).toBe('edit.undo');
  });
});

describe('Command Registry, Remapping, Conflict Detection & Persistence', () => {
  beforeEach(() => {
    const storage: Record<string, string> = {};
    (globalThis as any).localStorage = {
      getItem: (k: string) => storage[k] ?? null,
      setItem: (k: string, v: string) => {
        storage[k] = String(v);
      },
      removeItem: (k: string) => {
        delete storage[k];
      },
      clear: () => {
        Object.keys(storage).forEach((k) => delete storage[k]);
      },
    };
  });

  it('covers all 5 required categories and dispatches remapped commands immediately', () => {
    const categories = new Set(DEFAULT_COMMANDS.map((c) => c.category));
    expect(categories.has('Tools')).toBe(true);
    expect(categories.has('Menu')).toBe(true);
    expect(categories.has('Canvas View')).toBe(true);
    expect(categories.has('Layer')).toBe(true);
    expect(categories.has('Edit')).toBe(true);

    const mgr = new ShortcutManager(DEFAULT_COMMANDS);
    let undoCount = 0;
    mgr.registerHandler('edit.undo', () => {
      undoCount++;
    });

    // Default Ctrl+Z works
    const defMatch = mgr.matchEvent({ key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(defMatch?.id).toBe('edit.undo');
    expect(mgr.executeCommand(defMatch!.id)).toBe(true);
    expect(undoCount).toBe(1);

    // Remap immediately to Alt+Z without reload
    mgr.setOverrides({ 'edit.undo': 'Alt+Z' });
    expect(mgr.matchEvent({ key: 'z', code: 'KeyZ', ctrlKey: true })).toBeNull();
    const remappedMatch = mgr.matchEvent({ key: 'z', code: 'KeyZ', altKey: true });
    expect(remappedMatch?.id).toBe('edit.undo');
    expect(mgr.executeCommand(remappedMatch!.id)).toBe(true);
    expect(undoCount).toBe(2);
  });

  it('detects conflicts accurately against defaults and user overrides', () => {
    const conflicts = findShortcutConflicts('tool.brush', 'E', {});
    expect(conflicts.map((c) => c.id)).toEqual(['tool.eraser']);

    // Rebinding eraser away clears conflict on E
    const afterRebind = findShortcutConflicts('tool.brush', 'E', { 'tool.eraser': 'Q' });
    expect(afterRebind).toHaveLength(0);

    // Conflict against overridden key Q is detected
    const conflictOnQ = findShortcutConflicts('tool.brush', 'Q', { 'tool.eraser': 'Q' });
    expect(conflictOnQ.map((c) => c.id)).toEqual(['tool.eraser']);
  });

  it('persists remapped shortcuts and modifier keys in AppSettings', () => {
    saveAppSettings({
      ...DEFAULT_APP_SETTINGS,
      shortcuts: { 'tool.eraser': 'Q', 'edit.undo': 'Alt+Z' },
      modifierKeys: {
        ...DEFAULT_MODIFIER_KEY_SETTINGS,
        rightClick: 'quick-palette',
        mouseWheel: 'brush-size',
        stylusButton1: 'temp-eraser',
      },
    });

    const loaded = loadAppSettings();
    expect(loaded.shortcuts).toEqual({ 'tool.eraser': 'Q', 'edit.undo': 'Alt+Z' });
    expect(loaded.modifierKeys.rightClick).toBe('quick-palette');
    expect(loaded.modifierKeys.mouseWheel).toBe('brush-size');
    expect(loaded.modifierKeys.stylusButton1).toBe('temp-eraser');
  });
});

describe('Spring-Loaded Tool Switching (> 250ms hold-and-revert)', () => {
  it('switches permanently on quick tap (< 250ms) when unused', () => {
    let clock = 1000;
    const ctrl = new SpringLoadedToolController(SPRING_LOADED_HOLD_MS, () => clock);

    const activated = ctrl.handleToolKeyDown('KeyE', 'eraser', 'brush');
    expect(activated).toBe('eraser');

    clock += 120; // quick tap < 250ms
    const restored = ctrl.handleKeyUp('KeyE', 'eraser');
    expect(restored).toBeNull();
  });

  it('reverts to previous tool on keyup when held longer than 250ms', () => {
    let clock = 1000;
    const ctrl = new SpringLoadedToolController(SPRING_LOADED_HOLD_MS, () => clock);

    expect(ctrl.handleToolKeyDown('KeyE', 'eraser', 'brush')).toBe('eraser');

    clock += 260; // > 250ms hold
    const restored = ctrl.handleKeyUp('KeyE', 'eraser');
    expect(restored).toBe('brush');
  });

  it('reverts to previous tool on keyup when pointer was used while held even if < 250ms', () => {
    let clock = 1000;
    const ctrl = new SpringLoadedToolController(SPRING_LOADED_HOLD_MS, () => clock);

    expect(ctrl.handleToolKeyDown('KeyI', 'pipette', 'brush')).toBe('pipette');
    ctrl.markUsedWhileHeld();

    clock += 100;
    expect(ctrl.handleKeyUp('KeyI', 'pipette')).toBe('brush');
  });

  it('does not revert if current tool changed to something else before release', () => {
    let clock = 1000;
    const ctrl = new SpringLoadedToolController(SPRING_LOADED_HOLD_MS, () => clock);

    expect(ctrl.handleToolKeyDown('KeyE', 'eraser', 'brush')).toBe('eraser');
    clock += 400;
    expect(ctrl.handleKeyUp('KeyE', 'fill')).toBeNull();
  });

  it('supports remapped tool keys seamlessly via physical key code', () => {
    let clock = 5000;
    const ctrl = new SpringLoadedToolController(SPRING_LOADED_HOLD_MS, () => clock);

    expect(ctrl.handleToolKeyDown('KeyQ', 'eraser', 'brush')).toBe('eraser');
    clock += 300;
    expect(ctrl.handleKeyUp('KeyQ', 'eraser')).toBe('brush');
  });
});

describe('Modifier Key Resolution', () => {
  it('resolves default CSP modifier mappings including Ctrl+Alt and Shift+Alt brush resize', () => {
    const base = {
      button: 0,
      pointerType: 'mouse',
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      isSpaceDown: false,
    };

    expect(
      resolvePointerModifierAction({ ...base, ctrlKey: true, altKey: true })
    ).toEqual({ slot: 'ctrlAlt', action: 'brush-size' });

    expect(
      resolvePointerModifierAction({ ...base, shiftKey: true, altKey: true })
    ).toEqual({ slot: 'shiftAlt', action: 'brush-size' });

    expect(
      resolvePointerModifierAction({ ...base, ctrlKey: true, isSpaceDown: true })
    ).toEqual({ slot: 'ctrlSpace', action: 'zoom-drag' });

    expect(
      resolvePointerModifierAction({ ...base, shiftKey: true, isSpaceDown: true })
    ).toEqual({ slot: 'shiftSpace', action: 'rotate' });

    // Alt+Space defaults to 'none' (so Animation Timeline playback works out of the box)
    expect(
      resolvePointerModifierAction({ ...base, altKey: true, isSpaceDown: true })
    ).toBeNull();

    expect(resolvePointerModifierAction({ ...base, isSpaceDown: true })).toEqual({
      slot: 'space',
      action: 'pan',
    });

    expect(resolvePointerModifierAction({ ...base, button: 2 })).toEqual({
      slot: 'rightClick',
      action: 'eyedropper',
    });

    expect(resolvePointerModifierAction({ ...base, button: 1 })).toEqual({
      slot: 'middleClick',
      action: 'pan',
    });

    expect(resolvePointerModifierAction({ ...base, pointerType: 'pen', button: 2 })).toEqual({
      slot: 'stylusButton1',
      action: 'eyedropper',
    });

    expect(resolvePointerModifierAction({ ...base, pointerType: 'pen', button: 4 })).toEqual({
      slot: 'stylusButton2',
      action: 'pan',
    });

    // W3C Pointer Events: button === 5 on pen is Pen Eraser (PEN_FLAG_ERASER), NEVER Hand/Pan!
    expect(resolvePointerModifierAction({ ...base, pointerType: 'pen', button: 5 })).toBeNull();
  });

  it('respects remapped modifier actions for pointer and held-key states', () => {
    const custom = {
      ...DEFAULT_MODIFIER_KEY_SETTINGS,
      rightClick: 'quick-palette' as const,
      space: 'rotate' as const,
      stylusButton1: 'brush-size' as const,
    };

    expect(
      resolvePointerModifierAction(
        {
          button: 2,
          pointerType: 'mouse',
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          isSpaceDown: false,
        },
        custom
      )
    ).toEqual({ slot: 'rightClick', action: 'quick-palette' });

    expect(
      resolvePointerModifierAction(
        {
          button: 2,
          pointerType: 'pen',
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          isSpaceDown: false,
        },
        custom
      )
    ).toEqual({ slot: 'stylusButton1', action: 'brush-size' });

    expect(
      resolveHeldKeyModifierAction({ ctrl: false, shift: false, alt: false, space: true }, custom)
    ).toBe('rotate');

    const cspStyle = {
      ...DEFAULT_MODIFIER_KEY_SETTINGS,
      altSpace: 'rotate' as const,
    };
    expect(
      resolvePointerModifierAction(
        {
          button: 0,
          pointerType: 'mouse',
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: true,
          isSpaceDown: true,
        },
        cspStyle
      )
    ).toEqual({ slot: 'altSpace', action: 'rotate' });
    expect(
      resolveHeldKeyModifierAction({ ctrl: false, shift: false, alt: true, space: true }, cspStyle)
    ).toBe('rotate');
  });

  it('prioritizes inherent Shift, Alt, and Shift+Alt shortcuts for selection combine tools over Modifier Key settings', () => {
    const base = {
      button: 0,
      pointerType: 'mouse',
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      isSpaceDown: false,
    };

    expect(isSelectionCombineTool('select-rect')).toBe(true);
    expect(isSelectionCombineTool('select-lasso')).toBe(true);
    expect(isSelectionCombineTool('select-wand')).toBe(true);
    expect(isSelectionCombineTool('select-pen')).toBe(false);
    expect(isSelectionCombineTool('select-eraser')).toBe(false);
    expect(isSelectionCombineTool('brush')).toBe(false);

    expect(isModifierSlotReservedByTool('alt', 'select-rect')).toBe(true);
    expect(isModifierSlotReservedByTool('shift', 'select-rect')).toBe(true);
    expect(isModifierSlotReservedByTool('shiftAlt', 'select-rect')).toBe(true);
    expect(isModifierSlotReservedByTool('space', 'select-rect')).toBe(false);
    expect(isModifierSlotReservedByTool('ctrl', 'select-rect')).toBe(false);
    expect(isModifierSlotReservedByTool('ctrlAlt', 'select-rect')).toBe(false);
    expect(isModifierSlotReservedByTool('rightClick', 'select-rect')).toBe(false);
    expect(isModifierSlotReservedByTool('alt', 'brush')).toBe(false);

    const custom = {
      ...DEFAULT_MODIFIER_KEY_SETTINGS,
      alt: 'eyedropper' as const,
      shift: 'pan' as const,
      shiftAlt: 'brush-size' as const,
      ctrl: 'eyedropper' as const,
      altSpace: 'rotate' as const,
    };

    for (const selTool of ['select-rect', 'select-lasso', 'select-wand'] as const) {
      const effective = getEffectiveModifierKeysForTool(custom, selTool);
      expect(effective.alt).toBe('none');
      expect(effective.shift).toBe('none');
      expect(effective.shiftAlt).toBe('none');
      expect(effective.space).toBe('pan');
      expect(effective.ctrl).toBe('eyedropper');
      expect(effective.ctrlAlt).toBe('brush-size');
      expect(effective.altSpace).toBe('rotate');
      expect(effective.rightClick).toBe('eyedropper');

      // Reserved selection combine shortcuts must never be intercepted by Modifier Key settings
      expect(resolvePointerModifierAction({ ...base, altKey: true }, custom, selTool)).toBeNull();
      expect(resolvePointerModifierAction({ ...base, shiftKey: true }, custom, selTool)).toBeNull();
      expect(
        resolvePointerModifierAction({ ...base, shiftKey: true, altKey: true }, custom, selTool)
      ).toBeNull();

      expect(
        resolveHeldKeyModifierAction({ ctrl: false, shift: false, alt: true, space: false }, custom, selTool)
      ).toBe('none');
      expect(
        resolveHeldKeyModifierAction({ ctrl: false, shift: true, alt: false, space: false }, custom, selTool)
      ).toBe('none');
      expect(
        resolveHeldKeyModifierAction({ ctrl: false, shift: true, alt: true, space: false }, custom, selTool)
      ).toBe('none');

      // Non-conflicting modifier slots keep working while selection tool is active
      expect(resolvePointerModifierAction({ ...base, isSpaceDown: true }, custom, selTool)).toEqual({
        slot: 'space',
        action: 'pan',
      });
      expect(
        resolvePointerModifierAction({ ...base, altKey: true, isSpaceDown: true }, custom, selTool)
      ).toEqual({
        slot: 'altSpace',
        action: 'rotate',
      });
      expect(resolvePointerModifierAction({ ...base, ctrlKey: true }, custom, selTool)).toEqual({
        slot: 'ctrl',
        action: 'eyedropper',
      });
      expect(
        resolvePointerModifierAction({ ...base, ctrlKey: true, altKey: true }, custom, selTool)
      ).toEqual({
        slot: 'ctrlAlt',
        action: 'brush-size',
      });
      expect(resolvePointerModifierAction({ ...base, button: 2 }, custom, selTool)).toEqual({
        slot: 'rightClick',
        action: 'eyedropper',
      });
      expect(resolvePointerModifierAction({ ...base, button: 1 }, custom, selTool)).toEqual({
        slot: 'middleClick',
        action: 'pan',
      });
      expect(
        resolveHeldKeyModifierAction({ ctrl: true, shift: false, alt: false, space: false }, custom, selTool)
      ).toBe('eyedropper');
      expect(
        resolveHeldKeyModifierAction({ ctrl: false, shift: false, alt: false, space: true }, custom, selTool)
      ).toBe('pan');
    }

    // Non-combine tools (e.g. Brush, Select Pen) retain global Alt/Shift/Shift+Alt modifier bindings
    expect(resolvePointerModifierAction({ ...base, altKey: true }, custom, 'brush')).toEqual({
      slot: 'alt',
      action: 'eyedropper',
    });
    expect(resolvePointerModifierAction({ ...base, shiftKey: true }, custom, 'brush')).toEqual({
      slot: 'shift',
      action: 'pan',
    });
    expect(
      resolvePointerModifierAction({ ...base, shiftKey: true, altKey: true }, custom, 'select-pen')
    ).toEqual({
      slot: 'shiftAlt',
      action: 'brush-size',
    });
  });
});
