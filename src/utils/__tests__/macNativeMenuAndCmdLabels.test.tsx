import { describe, expect, it, vi } from 'vitest';
import {
  adaptShortcutTextForPlatform,
  formatShortcutLabel,
  getPrimaryModifierDisplayName,
} from '../shortcutManager';
import {
  MAC_APP_ABOUT_ID,
  MAC_APP_QUIT_ID,
  MAC_APP_SETTINGS_ID,
  buildMacMenuSyncPayload,
  buildMenuItemLookup,
  dispatchMacMenuAction,
  resolveMacWindowCommand,
} from '../../components/MacNativeMenuSync';
import type { MenuSection } from '../../types/editor';
import { useUiStore } from '../../stores';

describe('macOS Cmd display labels', () => {
  it('formats Ctrl shortcuts as Cmd on macOS and preserves Ctrl on Windows/Linux', () => {
    expect(getPrimaryModifierDisplayName('windows')).toBe('Ctrl');
    expect(getPrimaryModifierDisplayName('linux')).toBe('Ctrl');
    expect(getPrimaryModifierDisplayName('mac')).toBe('Cmd');

    expect(formatShortcutLabel('Ctrl+Z', 'windows')).toBe('Ctrl + Z');
    expect(formatShortcutLabel('Ctrl+Z', 'linux')).toBe('Ctrl + Z');
    expect(formatShortcutLabel('Ctrl+Z', 'mac')).toBe('Cmd + Z');
    expect(formatShortcutLabel('Ctrl+Shift+S', 'mac')).toBe('Cmd + Shift + S');
    expect(formatShortcutLabel('OS+Q', 'mac')).toBe('Cmd + Q');
    expect(formatShortcutLabel('Ctrl+OS+Q', 'mac')).toBe('Ctrl + Cmd + Q');
  });

  it('replaces Ctrl with Cmd in display text on macOS without touching Windows or whole words', () => {
    expect(adaptShortcutTextForPlatform('Zoom In (Ctrl++)', 'mac')).toBe('Zoom In (Cmd++)');
    expect(adaptShortcutTextForPlatform('Zoom In (Ctrl++)', 'windows')).toBe('Zoom In (Ctrl++)');
    expect(adaptShortcutTextForPlatform('Hold Ctrl / Cmd while clicking', 'mac')).toBe(
      'Hold Cmd while clicking'
    );
    expect(adaptShortcutTextForPlatform('Control Panel (Ctrl+,)', 'mac')).toBe(
      'Control Panel (Cmd+,)'
    );
  });
});

describe('macOS native menu synchronization & dispatch', () => {
  const createSampleSections = (spies: {
    onSave: () => void;
    onUndo: () => void;
    onDisabled: () => void;
    onNested: () => void;
  }): MenuSection[] => [
    {
      id: 'file',
      label: 'File',
      items: [
        { id: 'file-save', label: 'Save', shortcut: 'Cmd+S', onClick: spies.onSave },
        { id: 'file-disabled', label: 'Disabled', disabled: true, onClick: spies.onDisabled },
      ],
    },
    {
      id: 'edit',
      label: 'Edit',
      items: [
        { id: 'edit-undo', label: 'Undo', shortcut: 'Cmd+Z', onClick: spies.onUndo },
        {
          id: 'edit-sub',
          label: 'Transform',
          submenu: [{ id: 'edit-sub-flip', label: 'Flip H', onClick: spies.onNested }],
        },
      ],
    },
    {
      id: 'help',
      label: 'Help',
      items: [
        { id: 'help-check-updates', label: 'Check for Updates...', onClick: vi.fn() },
        { id: 'help-issues', label: 'Report an Issue', onClick: vi.fn() },
        { id: 'help-about', label: 'About Ink Studio', onClick: vi.fn() },
      ],
    },
  ];

  it('serializes sections and promotes Check for Updates / About to the macOS Application menu', () => {
    const sections = createSampleSections({
      onSave: vi.fn(),
      onUndo: vi.fn(),
      onDisabled: vi.fn(),
      onNested: vi.fn(),
    });

    const payload = buildMacMenuSyncPayload(sections, {
      appLabels: {
        about: 'About Ink Studio',
        settings: 'Preferences...',
        services: 'Services',
        hide: 'Hide Ink Studio',
        hideOthers: 'Hide Others',
        showAll: 'Show All',
        quit: 'Quit Ink Studio',
        minimize: 'Minimize',
        zoom: 'Zoom',
        fullscreen: 'Toggle Full Screen',
      },
      textInputFocused: true,
      suppressCustomAccelerators: false,
    });

    expect(payload.appLabels.checkForUpdates).toBe('Check for Updates...');
    expect(payload.textInputFocused).toBe(true);
    expect(payload.suppressCustomAccelerators).toBe(false);

    const help = payload.sections.find((s) => s.id === 'help');
    expect(help?.items.map((i) => i.id)).toEqual(['help-issues']);

    const editSub = payload.sections
      .find((s) => s.id === 'edit')
      ?.items.find((i) => i.id === 'edit-sub');
    expect(editSub?.submenu?.[0]?.id).toBe('edit-sub-flip');
  });

  it('dispatches native menu actions, ignores disabled items, and enforces transform lock', () => {
    const onSave = vi.fn();
    const onUndo = vi.fn();
    const onDisabled = vi.fn();
    const onNested = vi.fn();
    const onTransformBlocked = vi.fn();
    const onAbout = vi.fn();
    const onSettings = vi.fn();
    const onQuit = vi.fn();

    const lookup = buildMenuItemLookup(
      createSampleSections({ onSave, onUndo, onDisabled, onNested })
    );

    expect(dispatchMacMenuAction('file-save', lookup)).toBe(true);
    expect(onSave).toHaveBeenCalledTimes(1);

    expect(dispatchMacMenuAction('edit-sub-flip', lookup)).toBe(true);
    expect(onNested).toHaveBeenCalledTimes(1);

    expect(dispatchMacMenuAction('file-disabled', lookup)).toBe(false);
    expect(onDisabled).not.toHaveBeenCalled();

    // Transform lock blocks Save, but allows Undo
    expect(
      dispatchMacMenuAction('file-save', lookup, {
        isTransformActive: true,
        onTransformBlocked,
      })
    ).toBe(false);
    expect(onTransformBlocked).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledTimes(1);

    expect(
      dispatchMacMenuAction('edit-undo', lookup, {
        isTransformActive: true,
        onTransformBlocked,
      })
    ).toBe(true);
    expect(onUndo).toHaveBeenCalledTimes(1);

    // App menu built-ins
    expect(dispatchMacMenuAction(MAC_APP_ABOUT_ID, lookup, { onAbout })).toBe(true);
    expect(onAbout).toHaveBeenCalledTimes(1);
    expect(dispatchMacMenuAction(MAC_APP_SETTINGS_ID, lookup, { onSettings })).toBe(true);
    expect(onSettings).toHaveBeenCalledTimes(1);
    expect(dispatchMacMenuAction(MAC_APP_QUIT_ID, lookup, { onQuit })).toBe(true);
    expect(onQuit).toHaveBeenCalledTimes(1);
  });
});

describe('macOS Cmd+Q / Cmd+M', () => {
  const press = (init: Partial<KeyboardEvent>) =>
    ({
      ctrlKey: false,
      metaKey: true,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      ...init,
    }) as KeyboardEvent;

  it('recognizes both keys on Latin and Cyrillic layouts', () => {
    expect(resolveMacWindowCommand(press({ key: 'q', code: 'KeyQ' }))).toBe('quit');
    expect(resolveMacWindowCommand(press({ key: 'й', code: 'KeyQ' }))).toBe('quit');
    expect(resolveMacWindowCommand(press({ key: 'm', code: 'KeyM' }))).toBe('minimize');
    expect(resolveMacWindowCommand(press({ key: 'ь', code: 'KeyM' }))).toBe('minimize');
  });

  it('leaves other keys, handled presses and user-bound shortcuts alone', () => {
    expect(resolveMacWindowCommand(press({ key: 'm', code: 'KeyM', metaKey: false }))).toBeNull();
    expect(resolveMacWindowCommand(press({ key: 'm', code: 'KeyM', altKey: true }))).toBeNull();
    expect(resolveMacWindowCommand(press({ key: 's', code: 'KeyS' }))).toBeNull();
    expect(
      resolveMacWindowCommand(press({ key: 'q', code: 'KeyQ', defaultPrevented: true }))
    ).toBeNull();

    const settings = useUiStore.getState().appSettings;
    useUiStore.setState({
      appSettings: {
        ...settings,
        shortcuts: { ...settings.shortcuts, 'edit.undo': 'OS+M' },
      },
    });
    try {
      expect(resolveMacWindowCommand(press({ key: 'm', code: 'KeyM' }))).toBeNull();
    } finally {
      useUiStore.setState({ appSettings: settings });
    }
  });
});
