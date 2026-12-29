import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addUserProjectPreset,
  loadUserProjectPresets,
  parseProjectPresetFile,
  PROJECT_PRESETS,
  ProjectPresetSettings,
  saveUserProjectPresets,
  serializeProjectPresetFile,
} from '../projectPresets';

const settings: ProjectPresetSettings = {
  paperWidthMm: 200.5,
  paperHeightMm: 300,
  dpi: 350,
  colorMode: 'grayscale',
  toneFrequency: 55,
  guides: { trimWidthMm: 180, trimHeightMm: 280, bleedMm: 4, innerWidthMm: 150, innerHeightMm: 240 },
  frameFolder: false,
  layout: { facing: true, binding: 'right', startSide: 'left' },
};

const fileWith = (patch: object) =>
  serializeProjectPresetFile('P', { ...settings, ...patch } as ProjectPresetSettings);

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('user project presets', () => {
  it('come back from an exported file unchanged', () => {
    expect(parseProjectPresetFile(serializeProjectPresetFile('My Book', settings), 'x.json')).toEqual({
      name: 'My Book',
      settings,
    });
    expect(parseProjectPresetFile(serializeProjectPresetFile('', settings), 'Shared.json')?.name).toBe('Shared');
  });

  it('can be exported from every built-in preset', () => {
    for (const { id: _id, name, ...rest } of PROJECT_PRESETS) {
      expect(parseProjectPresetFile(serializeProjectPresetFile(name, rest), 'x.json'), name).not.toBeNull();
    }
  });

  it('are refused when a project could not be created with them', () => {
    const bad = [
      'not json',
      '[]',
      '{"shortcuts":{}}',
      fileWith({ dpi: 0 }),
      fileWith({ paperWidthMm: 1e6 }),
      fileWith({ paperWidthMm: '200' }),
      fileWith({ colorMode: 'cmyk' }),
      fileWith({ toneFrequency: 500 }),
      fileWith({ guides: { ...settings.guides, trimWidthMm: 400 } }),
      fileWith({ layout: { facing: true, binding: 'top', startSide: 'left' } }),
      serializeProjectPresetFile('P', settings).replace('"version": 1', '"version": 2'),
    ];
    for (const raw of bad) expect(parseProjectPresetFile(raw, 'x.json'), raw).toBeNull();
  });

  it('are stored, and a name in use gets a number', () => {
    const first = addUserProjectPreset([], '  My   Book ', settings);
    const second = addUserProjectPreset(first.presets, 'my book', { ...settings, guides: null });
    expect(second.presets.map((p) => p.name)).toEqual(['My Book', 'my book (2)']);
    expect(saveUserProjectPresets(second.presets)).toBe(true);
    expect(loadUserProjectPresets()).toEqual(second.presets);
  });

  it('survive a damaged entry in storage', () => {
    const { presets } = addUserProjectPreset([], 'Good', settings);
    localStorage.setItem('ink-studio-project-presets', JSON.stringify([null, { id: 'x' }, ...presets]));
    expect(loadUserProjectPresets()).toEqual(presets);
    localStorage.setItem('ink-studio-project-presets', '{');
    expect(loadUserProjectPresets()).toEqual([]);
  });
});
