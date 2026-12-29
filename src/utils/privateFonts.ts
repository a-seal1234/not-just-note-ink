import { isTauriEnvironment } from './tauriEnv';

/** One font of a file; collections (.ttc, .otc) hold several. */
export interface PrivateFontFace {
  index: number;
  family: string;
  /** The family, the name of the style group, the full name, then those in other languages. */
  names: string[];
  weight: string;
  italic: boolean;
  /** CSS `font-stretch`; a range for variable fonts. */
  stretch: string;
  /** The system has this family by now. The text tool uses that one, not the added copy. */
  installed: boolean;
}

/** A font file that the user added to the app. Nothing is installed in the system. */
export interface PrivateFont {
  id: string;
  size: number;
  faces: PrivateFontFace[];
}

/** Why a file was not added. */
export type PrivateFontError =
  | 'invalid'
  | 'too-large'
  | 'too-many'
  | 'duplicate'
  | 'installed'
  | 'unreadable'
  | 'unusable';

export interface AddFontResult {
  name: string;
  font: PrivateFont | null;
  error: PrivateFontError | null;
}

interface PrivateFontsState {
  fonts: ReadonlyArray<PrivateFont>;
  /** Grows when a font was loaded or removed: text measured before then is out of date. */
  version: number;
}

/** The fonts that come with the app in `public/fonts`, by the name of their file. */
const BUNDLED_FONTS: ReadonlyArray<PrivateFont> = [
  { id: 'WalrusManga-Regular', style: 'Regular', weight: '400', italic: false },
  { id: 'WalrusManga-Italic', style: 'Italic', weight: '400', italic: true },
  { id: 'WalrusManga-Bold', style: 'Bold', weight: '700', italic: false },
  { id: 'WalrusManga-BoldItalic', style: 'Bold Italic', weight: '700', italic: true },
].map(({ id, style, weight, italic }) => {
  const family = 'Walrus Manga';
  const names = [family, `${family} ${style}`];
  const face = { index: 0, family, names, weight, italic, stretch: '100%', installed: false };
  return { id, size: 0, faces: [face] };
});

let state: PrivateFontsState = { fonts: [], version: 0 };
let listRequest: Promise<void> | null = null;
let isListed = false;
/** Loaded fonts by lower-case name and then by file and index, and the loads that still run. */
const loadedFaces = new Map<string, Map<string, FontFace>>();
const loading = new Map<string, Promise<void>>();
/** When fonts that could not be loaded may be tried again. */
const retryAt = new Map<string, number>();
const RETRY_MS = 2000;
/** The same limit as in Rust. */
const MAX_FONT_BYTES = 100 * 1024 * 1024;
const listeners = new Set<() => void>();

function setState(next: Partial<PrivateFontsState>): void {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

export function subscribePrivateFonts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPrivateFonts(): PrivateFontsState {
  return state;
}

/** Added fonts come last: they win over a bundled font of the same name and style. */
function loadableFonts(): PrivateFont[] {
  return [...BUNDLED_FONTS, ...state.fonts];
}

/** Private fonts need the desktop app, which keeps the files. */
export function canUsePrivateFonts(): boolean {
  return isTauriEnvironment() && typeof FontFace === 'function';
}

async function invokeFonts<T>(cmd: string, args?: Record<string, unknown> | Uint8Array): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(`private_fonts_${cmd}`, args);
}

/** Reads the list of added fonts, once per launch unless it fails. */
export function loadPrivateFontList(): Promise<void> {
  if (!canUsePrivateFonts()) return Promise.resolve();
  listRequest ??= invokeFonts<PrivateFont[]>('list')
    .then((fonts) => {
      if (Array.isArray(fonts) && fonts.length > 0) setState({ fonts });
    })
    .catch((err) => {
      console.warn('[Fonts] The added fonts could not be read:', err);
      listRequest = null;
    })
    .finally(() => {
      isListed = true;
    });
  return listRequest;
}

interface FaceEntry {
  id: string;
  ref: string;
  face: PrivateFontFace;
}

/** The fonts that texts can use, by each lower-case name they answer to. */
function facesByName(fonts: ReadonlyArray<PrivateFont>): Map<string, FaceEntry[]> {
  const byName = new Map<string, FaceEntry[]>();
  for (const { id, faces } of fonts) {
    for (const face of faces.filter((f) => !f.installed)) {
      const entry = { id, ref: `${id} ${face.index}`, face };
      for (const key of new Set(face.names.map((n) => n.toLowerCase()))) {
        byName.set(key, [...(byName.get(key) ?? []), entry]);
      }
    }
  }
  return byName;
}

/** Distance of a font from what a text asks for, in the order in which CSS chooses. */
function cssDistance(face: PrivateFontFace, weight: 400 | 700, italic: boolean): number {
  const [narrow, wide = narrow] = face.stretch.split(' ').map(parseFloat);
  const [light, heavy = light] = face.weight.split(' ').map(Number);
  const byWidth = wide < 100 ? 100 - wide : narrow > 100 ? narrow : 0;
  let byWeight = 0;
  if (light > weight) byWeight = weight === 400 && light > 500 ? 1000 + light : light - weight;
  else if (heavy < weight) byWeight = 1000 - heavy;
  return byWidth * 1e5 + (face.italic === italic ? 0 : 1e4) + byWeight;
}

/** The fonts of one name that regular, bold and italic text gets. The others stay out of reach. */
function reachedFaces(entries: ReadonlyArray<FaceEntry>): FaceEntry[] {
  const reached = new Set<FaceEntry>();
  for (const weight of [400, 700] as const) {
    for (const italic of [false, true]) {
      const distances = entries.map(({ face }) => cssDistance(face, weight, italic));
      const best = entries[distances.lastIndexOf(Math.min(...distances))];
      if (best) reached.add(best);
    }
  }
  return entries.filter((entry) => reached.has(entry));
}

/**
 * Names of the added fonts for the picker: the families, and a name of its own for each font that
 * its family name does not reach, such as `Manga Condensed` or `Manga Black`.
 */
export function privateFontFamilies(fonts: ReadonlyArray<PrivateFont>): string[] {
  const byName = facesByName(fonts);
  const reachedBy = (name: string) => reachedFaces(byName.get(name.toLowerCase()) ?? []);
  const entries = new Set([...byName.values()].flat());
  const names = new Map<string, string>();
  const reached = new Set<FaceEntry>();
  const offer = (name: string) => {
    names.set(name.toLowerCase(), name);
    reachedBy(name).forEach((entry) => reached.add(entry));
  };
  for (const { face } of entries) if (!names.has(face.family.toLowerCase())) offer(face.family);
  for (const entry of entries) {
    if (reached.has(entry)) continue;
    const own = entry.face.names.find((name) => reachedBy(name).includes(entry));
    if (own) offer(own);
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

/** Whether an added or bundled font answers to a name, loaded or not. */
export function isPrivateFontName(name: string): boolean {
  return facesByName(loadableFonts()).has(name.toLowerCase());
}

/** Whether a text in these fonts would be drawn without a substitute for such a font. */
export function isTextFontReady(fontFamily: string): boolean {
  return parseFontFamilies(fontFamily).every(
    (name) => !isPrivateFontName(name) || Boolean(loadedFaces.get(name.toLowerCase())?.size)
  );
}

/** Names in a CSS `font-family` list. */
export function parseFontFamilies(fontFamily: string): string[] {
  return fontFamily
    .split(',')
    .map((name) => name.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

/** Fonts that texts of a name need and that are neither loaded nor failed a moment ago. */
function missingFaces(key: string): FaceEntry[] {
  const loaded = loadedFaces.get(key);
  return reachedFaces(facesByName(loadableFonts()).get(key) ?? []).filter(
    ({ ref }) => !loaded?.has(ref) && (retryAt.get(ref) ?? 0) <= Date.now()
  );
}

async function createFace(id: string, face: PrivateFontFace, name: string): Promise<FontFace> {
  const source = BUNDLED_FONTS.some((f) => f.id === id)
    ? `url("${import.meta.env.BASE_URL}fonts/${id}.woff2")`
    : await invokeFonts<ArrayBuffer>('read', { id, index: face.index });
  const fontFace = new FontFace(name, source, {
    weight: face.weight,
    style: face.italic ? 'italic' : 'normal',
    stretch: face.stretch,
  });
  return fontFace.load();
}

async function loadFamily(key: string, name: string): Promise<void> {
  const loaded = loadedFaces.get(key) ?? new Map<string, FontFace>();
  loadedFaces.set(key, loaded);
  const tried = new Set<string>();
  let isChanged = false;
  // The list is read again for each font: fonts can be added and removed in the meantime
  for (;;) {
    const next = missingFaces(key).find(({ ref }) => !tried.has(ref));
    if (!next) break;
    const { id, face, ref } = next;
    tried.add(ref);
    try {
      const fontFace = await createFace(id, face, name);
      if (!loadableFonts().some((f) => f.id === id)) continue;
      loaded.set(ref, fontFace);
      document.fonts.add(fontFace);
      isChanged = true;
    } catch (err) {
      console.warn(`[Fonts] ${name} could not be loaded:`, err);
      retryAt.set(ref, Date.now() + RETRY_MS);
    }
  }
  loading.delete(key);
  if (isChanged) setState({ version: state.version + 1 });
}

/**
 * Loads the added and bundled fonts of a CSS `font-family` list. They are loaded on first use,
 * because all of them together can take gigabytes. `null` when there is nothing to wait for.
 */
export function ensureTextFont(fontFamily: string | undefined): Promise<void> | null {
  if (!fontFamily || typeof FontFace !== 'function') return null;
  if (canUsePrivateFonts() && !isListed) {
    return loadPrivateFontList().then(() => ensureTextFont(fontFamily) ?? undefined);
  }
  const waits: Promise<void>[] = [];
  for (const name of parseFontFamilies(fontFamily)) {
    const key = name.toLowerCase();
    const running = loading.get(key);
    if (running) {
      waits.push(running);
      continue;
    }
    if (missingFaces(key).length === 0) continue;
    const load = loadFamily(key, name);
    loading.set(key, load);
    waits.push(load);
  }
  return waits.length > 0 ? Promise.all(waits).then(() => undefined) : null;
}

function unloadFont(font: PrivateFont): void {
  const refs = font.faces.map((face) => `${font.id} ${face.index}`);
  for (const ref of refs) {
    retryAt.delete(ref);
    for (const loaded of loadedFaces.values()) {
      const face = loaded.get(ref);
      if (face) document.fonts.delete(face);
      loaded.delete(ref);
    }
  }
}

export async function removePrivateFont(id: string): Promise<void> {
  await invokeFonts('remove', { id });
  const font = state.fonts.find((f) => f.id === id);
  if (!font) return;
  unloadFont(font);
  setState({ fonts: state.fonts.filter((f) => f.id !== id), version: state.version + 1 });
}

async function addFont(
  name: string,
  store: () => Promise<{ font: PrivateFont | null; error: PrivateFontError | null }>
): Promise<AddFontResult> {
  try {
    const { font, error } = await store();
    if (!font) return { name, font: null, error: error ?? 'unreadable' };
    // The browser is stricter than the check of the file: keep only what it can draw
    try {
      for (const face of font.faces) {
        if (!face.installed) await createFace(font.id, face, 'ink-font-check');
      }
    } catch (err) {
      console.warn(`[Fonts] ${name} cannot be used:`, err);
      await invokeFonts('remove', { id: font.id });
      return { name, font: null, error: 'unusable' };
    }
    setState({ fonts: [...state.fonts.filter((f) => f.id !== font.id), font], version: state.version + 1 });
    return { name, font, error: null };
  } catch (err) {
    console.warn(`[Fonts] ${name} could not be added:`, err);
    return { name, font: null, error: 'unreadable' };
  }
}

/** Adds font files one after the other and reports each of them. */
export async function addPrivateFontFiles(files: ReadonlyArray<File>): Promise<AddFontResult[]> {
  await loadPrivateFontList();
  const results: AddFontResult[] = [];
  for (const file of files) {
    results.push(
      await addFont(file.name, async () =>
        file.size > MAX_FONT_BYTES
          ? { font: null, error: 'too-large' }
          : invokeFonts('add', new Uint8Array(await file.arrayBuffer()))
      )
    );
  }
  return results;
}

/**
 * Adds font files by path, for imports that find the files themselves. `onProgress` is called
 * after each file.
 */
export async function addPrivateFontPaths(
  paths: ReadonlyArray<string>,
  onProgress?: (done: number, total: number) => void
): Promise<AddFontResult[]> {
  await loadPrivateFontList();
  const results: AddFontResult[] = [];
  for (const path of paths) {
    const name = path.split(/[\\/]/).pop() || path;
    results.push(await addFont(name, () => invokeFonts('add_path', { path })));
    onProgress?.(results.length, paths.length);
  }
  return results;
}
