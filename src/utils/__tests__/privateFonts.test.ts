// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PrivateFont } from '../privateFonts';

const rust = vi.hoisted(() => ({
  fonts: [] as unknown[],
  calls: [] as string[],
  add: (): unknown => ({ font: null, error: 'invalid' }),
  read: async (_id?: string): Promise<ArrayBuffer> => new ArrayBuffer(4),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args?: { id?: string; index?: number; path?: string }) => {
    const name = cmd.replace('private_fonts_', '');
    rust.calls.push([name, args?.id ?? args?.path, args?.index].filter((v) => v !== undefined).join(' '));
    if (cmd === 'list_system_fonts') return ['Kana System'];
    if (name === 'list') return rust.fonts;
    if (name === 'read') return rust.read(args?.id);
    if (name.startsWith('add')) return rust.add();
    return null;
  },
}));

class FakeFontFace {
  static fails = false;
  constructor(
    public family: string,
    public data: ArrayBuffer,
    public descriptors: { weight: string; style: string; stretch: string }
  ) {}
  async load() {
    if (FakeFontFace.fails) throw new Error('rejected');
    return this;
  }
}

const face = (index: number, family: string, weight = '400', names = [family]) => ({
  index, family, names, weight, italic: false, installed: false, stretch: '100%',
});
const font = (id: string, ...faces: ReturnType<typeof face>[]): PrivateFont => ({ id, size: 9, faces });

let added: Set<FakeFontFace>;
beforeEach(() => {
  vi.resetModules();
  Object.assign(rust, { fonts: [], calls: [], read: async () => new ArrayBuffer(4) });
  FakeFontFace.fails = false;
  added = new Set();
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  vi.stubGlobal('document', { fonts: added });
  vi.stubGlobal('FontFace', FakeFontFace);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const load = () => import('../privateFonts');

it('loads a font on first use only, under the name that the text asks for', async () => {
  rust.fonts = [
    font('a', face(0, 'Manga', '300', ['Manga', '漫画']), face(1, 'Manga', '700', ['Manga', '漫画'])),
    font('b', face(0, 'Other')),
  ];
  const { ensureTextFont, getPrivateFonts } = await load();
  await ensureTextFont("'漫画', sans-serif");
  expect(rust.calls).toEqual(['list', 'read a 0', 'read a 1']);
  expect([...added].map((f) => [f.family, f.descriptors.weight])).toEqual([['漫画', '300'], ['漫画', '700']]);
  expect(getPrivateFonts().version).toBe(1);

  expect(ensureTextFont("'漫画', sans-serif")).toBeNull();
  expect(ensureTextFont('Arial, serif')).toBeNull();
  await Promise.all([ensureTextFont('MANGA'), ensureTextFont("'manga'")]);
  expect(rust.calls).toHaveLength(5);
});

it('has nothing to wait for in the browser version', async () => {
  vi.stubGlobal('window', {});
  const { ensureTextFont } = await load();
  expect(ensureTextFont('Manga')).toBeNull();
  expect(rust.calls).toEqual([]);
});

it('goes on with a substitute after a failed read and tries again later', async () => {
  rust.fonts = [font('a', face(0, 'Manga')), font('b', face(0, 'Manga', '700'))];
  const isGone = { a: false, b: true };
  rust.read = async (id) => {
    if (isGone[id as 'a' | 'b']) throw new Error('gone');
    return new ArrayBuffer(4);
  };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { ensureTextFont, getPrivateFonts } = await load();
  await ensureTextFont('Manga');
  expect([added.size, getPrivateFonts().version]).toEqual([1, 1]);
  // Not again for every drawing
  expect(ensureTextFont('Manga')).toBeNull();

  isGone.b = false;
  now += 5000;
  await ensureTextFont('Manga');
  expect([...added].map((f) => f.descriptors.weight)).toEqual(['400', '700']);
  expect(rust.calls).toEqual(['list', 'read a 0', 'read b 0', 'read b 0']);
  expect(ensureTextFont('Manga')).toBeNull();
});

it('tries a font only once in a run, however long the others take', async () => {
  rust.fonts = [font('a', face(0, 'Manga')), font('b', face(0, 'Manga', '700'))];
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  rust.read = async () => {
    if (rust.calls.length > 9) return new ArrayBuffer(4);
    now += 5000;
    throw new Error('slow');
  };
  const { ensureTextFont } = await load();
  await ensureTextFont('Manga');
  expect(rust.calls).toEqual(['list', 'read a 0', 'read b 0']);
});

it('loads what a text can reach and gives the other fonts of a family a name of their own', async () => {
  const add = (id: string, family: string, weight: string, names: string[], more = {}) =>
    font(id, { ...face(0, family, weight, [family, ...names]), ...more });
  rust.fonts = [
    add('r', 'Manga', '400', ['Manga Regular']),
    add('b', 'Manga', '700', ['Manga Bold']),
    add('l', 'Manga', '300', ['Manga Light', 'Manga Light Regular']),
    add('li', 'Manga', '300', ['Manga Light', 'Manga Light Italic'], { italic: true }),
    add('k', 'Manga', '900', ['Manga Black']),
    add('c', 'Manga', '400', ['Manga Condensed'], { stretch: '75%' }),
    add('cb', 'Manga', '700', ['Manga Condensed', 'Manga Condensed Bold'], { stretch: '75%' }),
    // Two designs with the same weight and only one font of a width
    add('o1', 'Sound', '400', ['Sound One']),
    add('o2', 'Sound', '400', ['Sound Two']),
    add('w', 'Slim Narrow', '500', ['Slim Narrow Medium'], { stretch: '75%' }),
    // A variable font reaches everything
    add('v', 'Var', '100 900', ['Var Regular'], { stretch: '75% 125%' }),
    // Without 400 and 700, CSS goes to 500 first and to the heavier one for bold
    add('m5', 'Mid', '500', ['Mid Medium']),
    add('m3', 'Mid', '300', ['Mid Light']),
    add('m8', 'Mid', '800', ['Mid Extrabold']),
  ];
  const { ensureTextFont, getPrivateFonts, privateFontFamilies } = await load();
  const reads = async (name: string) => {
    rust.calls = [];
    await ensureTextFont(name);
    return rust.calls.filter((c) => c.startsWith('read')).map((c) => c.split(' ')[1]);
  };
  await ensureTextFont('Nothing');
  expect(privateFontFamilies(getPrivateFonts().fonts)).toEqual([
    'Manga', 'Manga Black', 'Manga Condensed', 'Manga Light', 'Mid', 'Mid Light', 'Slim Narrow', 'Sound', 'Sound One', 'Var',
  ]);
  expect(await reads('Manga')).toEqual(['r', 'b', 'li']);
  expect(await reads('Manga Light')).toEqual(['l', 'li']);
  expect(await reads('Manga Black')).toEqual(['k']);
  expect(await reads('Manga Condensed')).toEqual(['c', 'cb']);
  expect(await reads('Mid')).toEqual(['m5', 'm8']);
  expect(await reads('Sound')).toEqual(['o2']);
  expect([...added].find((f) => f.family === 'Manga Condensed')?.descriptors.stretch).toBe('75%');
});

it('does not call a font missing that is in a list', async () => {
  rust.fonts = [font('a', face(0, 'Kana'))];
  // Every font looks like its substitute, as one without Latin letters does
  const context = { font: '', measureText: () => ({ width: 5 }) };
  vi.stubGlobal('document', { fonts: added, createElement: () => ({ getContext: () => context }) });
  const { loadPrivateFontList } = await load();
  const { isFontFamilyMissing, queryInstalledSystemFonts } = await import('../textSettings');
  const missing = () => ["'Kana', serif", "'kana system', serif", 'Gone'].map(isFontFamilyMissing);
  expect(missing()).toEqual([true, true, true]);
  await loadPrivateFontList();
  await queryInstalledSystemFonts();
  expect(missing()).toEqual([false, false, true]);
});

it('reads the list again when that failed', async () => {
  rust.fonts = [font('a', face(0, 'Manga'))];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { getPrivateFonts, loadPrivateFontList } = await load();
  const { fonts } = rust;
  Object.defineProperty(rust, 'fonts', { configurable: true, get: () => { throw new Error('busy'); } });
  await loadPrivateFontList();
  Object.defineProperty(rust, 'fonts', { configurable: true, writable: true, value: fonts });
  await loadPrivateFontList();
  expect(getPrivateFonts().fonts).toEqual(fonts);
});

it('uses a font that is added while its family loads', async () => {
  rust.fonts = [font('a', face(0, 'Manga'))];
  const reads = new Map<string, () => void>();
  rust.read = (id) =>
    new Promise((resolve) => {
      const go = () => resolve(new ArrayBuffer(4));
      if (reads.has(id!) || id === 'a') reads.set(id!, go);
      // The check of the added file
      else { reads.set(id!, go); go(); }
    });
  const { addPrivateFontPaths, ensureTextFont } = await load();
  const loading = ensureTextFont('Manga');
  await vi.waitFor(() => expect(reads.has('a')).toBe(true));
  rust.add = () => ({ font: font('b', face(0, 'Manga', '700')), error: null });
  await addPrivateFontPaths(['/bold.ttf']);
  reads.get('a')!();
  await vi.waitFor(() => expect(rust.calls.filter((c) => c === 'read b 0')).toHaveLength(2));
  reads.get('b')!();
  await loading;
  expect([...added].map((f) => f.descriptors.weight)).toEqual(['400', '700']);
  expect(ensureTextFont('Manga')).toBeNull();
});

it('keeps fonts that were installed later in the list, but does not use them', async () => {
  const installed = { ...face(0, 'Arial'), installed: true };
  rust.fonts = [{ ...font('a'), faces: [installed] }, font('b', face(0, 'Manga'))];
  const { addPrivateFontPaths, ensureTextFont, getPrivateFonts, privateFontFamilies, removePrivateFont } =
    await load();
  await ensureTextFont('Arial');
  expect(rust.calls).toEqual(['list']);
  expect(privateFontFamilies(getPrivateFonts().fonts)).toEqual(['Manga']);
  // Only the usable font of a collection has to be drawn
  rust.add = () => ({ font: { ...font('c'), faces: [installed, face(1, 'New')] }, error: null });
  await addPrivateFontPaths(['/c.ttc']);
  expect(rust.calls.filter((c) => c.startsWith('read'))).toEqual(['read c 1']);
  await removePrivateFont('a');
  expect(getPrivateFonts().fonts.map((f) => f.id)).toEqual(['b', 'c']);
});

it('refuses a file that is too large before it is read', async () => {
  const { addPrivateFontFiles } = await load();
  const arrayBuffer = vi.fn(async () => new ArrayBuffer(4));
  const file = { name: 'huge.ttf', size: 100 * 1024 * 1024 + 1, arrayBuffer } as unknown as File;
  expect(await addPrivateFontFiles([file])).toEqual([{ name: 'huge.ttf', font: null, error: 'too-large' }]);
  expect(arrayBuffer).not.toHaveBeenCalled();
  expect(rust.calls).toEqual(['list']);
});

it('adds files, reports the refused ones and removes what the browser cannot draw', async () => {
  const { addPrivateFontFiles, addPrivateFontPaths, getPrivateFonts } = await load();
  const file = (name: string) => ({ name, arrayBuffer: async () => new ArrayBuffer(4) }) as File;

  rust.add = () => ({ font: null, error: 'duplicate' });
  expect(await addPrivateFontFiles([file('a.ttf')])).toEqual([{ name: 'a.ttf', font: null, error: 'duplicate' }]);

  const good = font('good', face(0, 'Good'));
  rust.add = () => ({ font: good, error: null });
  const progress = vi.fn();
  expect(await addPrivateFontPaths(['C:\\Fonts\\good.ttf'], progress)).toEqual([
    { name: 'good.ttf', font: good, error: null },
  ]);
  expect(progress).toHaveBeenCalledWith(1, 1);
  expect(rust.calls).toContain('add_path C:\\Fonts\\good.ttf');

  vi.spyOn(console, 'warn').mockImplementation(() => {});
  FakeFontFace.fails = true;
  rust.add = () => ({ font: font('bad', face(0, 'Bad')), error: null });
  expect(await addPrivateFontFiles([file('b.otf')])).toMatchObject([{ error: 'unusable' }]);
  expect(rust.calls).toContain('remove bad');
  expect(getPrivateFonts().fonts).toEqual([good]);
  // Checking a font does not register it
  expect(added.size).toBe(0);
});

it('stops using a removed font and loads it again when it comes back', async () => {
  const manga = font('a', face(0, 'Manga'));
  rust.fonts = [manga];
  const { addPrivateFontPaths, ensureTextFont, getPrivateFonts, removePrivateFont } = await load();
  await ensureTextFont('Manga');
  expect(added.size).toBe(1);
  await removePrivateFont('a');
  expect([added.size, getPrivateFonts().fonts.length, getPrivateFonts().version]).toEqual([0, 0, 2]);
  expect(ensureTextFont('Manga')).toBeNull();

  rust.add = () => ({ font: manga, error: null });
  await addPrivateFontPaths(['/a.ttf']);
  await ensureTextFont('Manga');
  expect(added.size).toBe(1);
});

it('does not bring back a font that is removed while it loads', async () => {
  rust.fonts = [font('a', face(0, 'Manga'))];
  let finish = () => {};
  rust.read = () => new Promise((resolve) => { finish = () => resolve(new ArrayBuffer(4)); });
  const { ensureTextFont, loadPrivateFontList, removePrivateFont } = await load();
  await loadPrivateFontList();
  const loading = ensureTextFont('Manga');
  await vi.waitFor(() => expect(rust.calls).toContain('read a 0'));
  await removePrivateFont('a');
  finish();
  await loading;
  expect(added.size).toBe(0);
});

it('lists added fonts before the installed ones and marks missing fonts', async () => {
  const { privateFontFamilies } = await load();
  const { getTextFontOptions, isFontFamilyMissing, TEXT_FONT_PRESETS } = await import('../textSettings');
  const families = privateFontFamilies([
    font('a', face(0, 'Zeta'), face(1, 'zeta')),
    font('b', face(0, 'Alpha')),
  ]);
  expect(families).toEqual(['Alpha', 'Zeta']);
  const options = getTextFontOptions(undefined, ['Alpha', 'Cantarell'], families).slice(TEXT_FONT_PRESETS.length);
  expect(options).toEqual([
    { value: "'Alpha', sans-serif", label: 'Alpha', category: 'Added' },
    { value: "'Zeta', sans-serif", label: 'Zeta', category: 'Added' },
    { value: "'Cantarell', sans-serif", label: 'Cantarell', category: 'System' },
  ]);

  // The label of a preset hides an added font only when the preset draws that font
  const added = getTextFontOptions(undefined, [], ['Palatino', 'Verdana', 'Monospace']).filter(
    (o) => o.category === 'Added'
  );
  expect(added.map((o) => o.value)).toEqual(["'Palatino', sans-serif", "'Monospace', sans-serif"]);

  // Every font is as wide as its substitute here, except Known
  const context = {
    font: '',
    measureText() {
      return { width: this.font.includes('Known') ? 5 : this.font.endsWith('monospace') ? 9 : 7 };
    },
  };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
  expect(isFontFamilyMissing("'Gone', sans-serif")).toBe(true);
  for (const family of ["'Known', sans-serif", 'system-ui, sans-serif', '', TEXT_FONT_PRESETS[0].value]) {
    expect(isFontFamilyMissing(family)).toBe(false);
  }
});

it('loads the bundled font from the app, also without the desktop app', async () => {
  vi.stubGlobal('window', {});
  const { ensureTextFont, getPrivateFonts, isTextFontReady, privateFontFamilies } = await load();
  const { TEXT_FONT_PRESETS } = await import('../textSettings');
  const preset = TEXT_FONT_PRESETS.find((p) => p.label === 'Walrus Manga')!.value;
  expect(isTextFontReady(preset)).toBe(false);
  await ensureTextFont(preset);
  expect(isTextFontReady(preset)).toBe(true);
  expect([...added].map(({ data, descriptors }) => [data, descriptors.weight, descriptors.style])).toEqual([
    ['url("/fonts/WalrusManga-Regular.woff2")', '400', 'normal'],
    ['url("/fonts/WalrusManga-Italic.woff2")', '400', 'italic'],
    ['url("/fonts/WalrusManga-Bold.woff2")', '700', 'normal'],
    ['url("/fonts/WalrusManga-BoldItalic.woff2")', '700', 'italic'],
  ]);
  for (const { data } of added) {
    const path = `public${String(data).slice('url("'.length, -2)}`;
    expect(fs.existsSync(path), path).toBe(true);
  }
  // It is a preset and no font that the user can remove
  expect(rust.calls).toEqual([]);
  expect(privateFontFamilies(getPrivateFonts().fonts)).toEqual([]);
});

it('finds a bundled style by its full name, as Clip Studio files store it', async () => {
  const { ensureTextFont, isPrivateFontName } = await load();
  expect(isPrivateFontName('Walrus Manga Bold')).toBe(true);
  await ensureTextFont("'Walrus Manga Bold', system-ui, sans-serif");
  expect([...added].map((f) => [f.family, f.data])).toEqual([
    ['Walrus Manga Bold', 'url("/fonts/WalrusManga-Bold.woff2")'],
  ]);
});

it('prefers an added font to the bundled one of the same name', async () => {
  rust.fonts = [font('own', face(0, 'Walrus Manga'))];
  const { ensureTextFont } = await load();
  await ensureTextFont("'Walrus Manga', sans-serif");
  expect(rust.calls).toEqual(['list', 'read own 0']);
  expect([...added].map((f) => typeof f.data === 'string')).toEqual([true, true, true, false]);
});
