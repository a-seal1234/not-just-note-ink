import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MODIFIER_KEY_SETTINGS } from '../../types/settings';
import {
  DEFAULT_COMMANDS,
  DOCK_PANEL_SHORTCUT_COMMANDS,
  ShortcutManager,
  getSubToolCommandId,
  normalizeShortcut,
  parseShortcut,
  resolveCommandShortcut,
} from '../shortcutManager';
import { ALL_BUILTIN_BRUSHES } from '../presetBrushes';
import {
  BUILTIN_SHORTCUT_PRESETS,
  addUserShortcutPreset,
  findActivePreset,
  loadUserShortcutPresets,
  parseShortcutPresetFile,
  resolvePresetSetup,
  saveUserShortcutPresets,
  serializeShortcutPresetFile,
} from '../shortcutPresets';

const preset = (id: string) => BUILTIN_SHORTCUT_PRESETS.find((p) => p.id === `builtin:${id}`)!;
const commandIds = new Set(DEFAULT_COMMANDS.map((c) => c.id));

describe('built-in shortcut presets', () => {
  it.each(BUILTIN_SHORTCUT_PRESETS.map((p) => [p.name, p] as const))(
    '%s uses real commands and valid keys, with no key bound twice',
    (_name, p) => {
      const owners = new Map<string, string[]>();
      const own = (key: string, id: string) => owners.set(key, [...(owners.get(key) ?? []), id]);
      for (const [id, raw] of Object.entries(p.shortcuts)) {
        const brushId = id.startsWith('subtool:') ? id.slice('subtool:'.length) : null;
        expect(brushId ? ALL_BUILTIN_BRUSHES.some((b) => b.id === brushId) : commandIds.has(id), id).toBe(true);
        if (raw) expect(normalizeShortcut(raw), id).toBe(raw);
        if (brushId) own(normalizeShortcut(raw), id);
      }
      for (const cmd of DEFAULT_COMMANDS) {
        const key = resolveCommandShortcut(cmd, p.shortcuts);
        if (key) own(key, cmd.id);
        if (!(cmd.id in p.shortcuts) && cmd.altDefaultShortcut) {
          own(normalizeShortcut(cmd.altDefaultShortcut), cmd.id);
        }
      }
      expect([...owners].filter(([, ids]) => new Set(ids).size > 1)).toEqual([]);
    }
  );

  it.each([
    ['photoshop', 'Ctrl+K', 'app.preferences'],
    ['clip-studio', 'O', 'tool.object'],
    ['krita', 'Insert', 'layer.newRaster'],
    ['krita', 'Ctrl+PageUp', 'layer.moveUp'],
  ])('%s: %s runs %s', (id, keys, commandId) => {
    const parsed = parseShortcut(keys)!;
    const event = {
      key: parsed.key,
      code: parsed.code,
      ctrlKey: parsed.ctrl,
      shiftKey: parsed.shift,
      altKey: parsed.alt,
      metaKey: false,
    };
    const matched = new ShortcutManager().matchEvent(event, preset(id).shortcuts, 'windows');
    expect(matched?.id).toBe(commandId);
  });

  it('keeps sub tool keys unless the preset needs them, and drops keys of the previous preset', () => {
    const mine = { 'subtool:my-brush': 'Q', 'subtool:other': 'V' };
    const clip = resolvePresetSetup(preset('clip-studio'), mine);
    expect(clip.shortcuts).toMatchObject({ ...mine, [getSubToolCommandId('g-pen')]: 'P' });

    const photoshop = resolvePresetSetup(preset('photoshop'), clip.shortcuts);
    expect(photoshop.shortcuts['subtool:my-brush']).toBe('Q');
    expect(photoshop.shortcuts).not.toHaveProperty('subtool:other');
    const ink = resolvePresetSetup(preset('ink-studio'), clip.shortcuts);
    expect(ink.shortcuts).not.toHaveProperty(getSubToolCommandId('g-pen'));
    expect(findActivePreset(photoshop, [])?.id).toBe('builtin:photoshop');
  });

  it('stops matching a preset once a key or a modifier changes', () => {
    const krita = resolvePresetSetup(preset('krita'), {});
    expect(findActivePreset(krita, [])?.id).toBe('builtin:krita');
    expect(
      findActivePreset({ ...krita, shortcuts: { ...krita.shortcuts, 'tool.brush': 'Q' } }, [])
    ).toBeNull();
    expect(
      findActivePreset({ ...krita, modifierKeys: { ...krita.modifierKeys, mouseWheel: 'scroll' } }, [])
    ).toBeNull();
  });
});

describe('preset files', () => {
  it('round-trips the name, shortcuts and modifier keys', () => {
    const setup = resolvePresetSetup(preset('krita'), {});
    const parsed = parseShortcutPresetFile(serializeShortcutPresetFile(setup, 'Mine'), 'x.json');
    expect(parsed).toEqual({ name: 'Mine', ...setup });
  });

  it('reads older files without modifier keys and names them after the file', () => {
    const old = '{"format":"ink-studio-shortcuts","version":1,"shortcuts":{"tool.brush":"q"}}';
    expect(parseShortcutPresetFile(old, 'My keys.json')).toEqual({
      name: 'My keys',
      shortcuts: { 'tool.brush': 'Q' },
    });
    expect(parseShortcutPresetFile('nope', 'a.json')).toBeNull();
  });

  it('replaces unknown modifier actions with defaults', () => {
    const raw = '{"shortcuts":{},"modifierKeys":{"alt":"format-disk","shift":"pan"}}';
    expect(parseShortcutPresetFile(raw, 'a.json')?.modifierKeys).toEqual({
      ...DEFAULT_MODIFIER_KEY_SETTINGS,
      shift: 'pan',
    });
  });
});

it('lets a key chosen for another command win over the page keys', () => {
  const event = { key: 'PageUp', code: 'PageUp', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false };
  const idFor = (overrides: Record<string, string>) =>
    new ShortcutManager().matchEvent(event, overrides, 'windows')?.id;
  expect(idFor({ 'layer.moveUp': 'Ctrl+PageUp' })).toBe('layer.moveUp');
  const panel = DOCK_PANEL_SHORTCUT_COMMANDS[0].id;
  expect(idFor({ [panel]: 'Ctrl+PageUp' })).toBe(panel);
  expect(idFor({})).toBe('page.previous');
});

describe('user presets', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('persists presets, never overwrites one, and reuses an identical one', () => {
    const a = { shortcuts: { 'tool.brush': 'Q' }, modifierKeys: { ...DEFAULT_MODIFIER_KEY_SETTINGS } };
    const b = { ...a, shortcuts: { 'tool.brush': 'Z' } };
    const first = addUserShortcutPreset([], 'Mine', a);
    const second = addUserShortcutPreset(first.presets, 'mine', b);
    expect(second.preset.name).toBe('mine (2)');
    expect(addUserShortcutPreset(second.presets, 'Mine', a).preset.id).toBe(first.preset.id);

    expect(saveUserShortcutPresets(second.presets)).toBe(true);
    expect(loadUserShortcutPresets()).toEqual(second.presets);
    expect(findActivePreset(b, second.presets)?.id).toBe(second.preset.id);
  });

  it('ignores damaged storage', () => {
    store.set('ink-studio-shortcut-presets', '{broken');
    expect(loadUserShortcutPresets()).toEqual([]);
    store.set('ink-studio-shortcut-presets', '[null,{"id":1}]');
    expect(loadUserShortcutPresets()).toEqual([]);
  });
});
