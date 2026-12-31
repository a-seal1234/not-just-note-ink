export interface LayerTintSwatch {
  id: string;
  name?: string;
  mainColor: string;
  subColor: string;
}

export const LAYER_TINT_SWATCHES_STORAGE_KEY = 'inkstudio:layerTintSwatches:v1';

export const DEFAULT_LAYER_TINT_SWATCHES: readonly LayerTintSwatch[] = [
  {
    id: 'default-blue-white',
    name: 'Blue',
    mainColor: '#1c73c2',
    subColor: '#ffffff',
  },
  {
    id: 'default-red-white',
    name: 'Red',
    mainColor: '#d9383a',
    subColor: '#ffffff',
  },
] as const;

const HEX_6_RE = /^#[0-9a-f]{6}$/i;
const HEX_3_RE = /^#[0-9a-f]{3}$/i;

export function normalizeHexColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (HEX_6_RE.test(trimmed)) return trimmed.toLowerCase();
  if (HEX_3_RE.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return fallback;
}

export function isSameTintSwatchPair(
  swatch: Pick<LayerTintSwatch, 'mainColor' | 'subColor'>,
  mainColor: string,
  subColor: string
): boolean {
  return (
    normalizeHexColor(swatch.mainColor, '') === normalizeHexColor(mainColor, '') &&
    normalizeHexColor(swatch.subColor, '') === normalizeHexColor(subColor, '')
  );
}

export function sanitizeLayerTintSwatches(raw: unknown): LayerTintSwatch[] | null {
  if (!Array.isArray(raw)) return null;
  const out: LayerTintSwatch[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const mainColor = normalizeHexColor(rec.mainColor, '');
    const subColor = normalizeHexColor(rec.subColor, '');
    if (!mainColor || !subColor) continue;
    const rawId = typeof rec.id === 'string' && rec.id.trim().length > 0 ? rec.id.trim() : `tint-${i}`;
    let id = rawId;
    while (seenIds.has(id)) {
      id = `${rawId}-${out.length}`;
    }
    seenIds.add(id);
    const name = typeof rec.name === 'string' && rec.name.trim().length > 0 ? rec.name.trim() : undefined;
    out.push({ id, name, mainColor, subColor });
  }
  return out;
}

export function loadLayerTintSwatches(): LayerTintSwatch[] {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(LAYER_TINT_SWATCHES_STORAGE_KEY);
      if (raw !== null) {
        const parsed = JSON.parse(raw);
        const sanitized = sanitizeLayerTintSwatches(parsed);
        if (sanitized !== null) {
          return sanitized;
        }
      }
    }
  } catch {
    // Ignore storage/parse errors and fall back to defaults
  }
  return DEFAULT_LAYER_TINT_SWATCHES.map((s) => ({ ...s }));
}

export function saveLayerTintSwatches(swatches: readonly LayerTintSwatch[]): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LAYER_TINT_SWATCHES_STORAGE_KEY, JSON.stringify(swatches));
    }
  } catch {
    // Ignore storage errors (quota / restricted environment)
  }
}

export function addLayerTintSwatch(
  swatches: readonly LayerTintSwatch[],
  mainColor: string,
  subColor: string,
  name?: string
): LayerTintSwatch[] {
  const normMain = normalizeHexColor(mainColor, '#1c73c2');
  const normSub = normalizeHexColor(subColor, '#ffffff');
  if (swatches.some((s) => isSameTintSwatchPair(s, normMain, normSub))) {
    return [...swatches];
  }
  const id = `tint-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const trimmedName = typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined;
  return [...swatches, { id, name: trimmedName, mainColor: normMain, subColor: normSub }];
}

export function removeLayerTintSwatch(
  swatches: readonly LayerTintSwatch[],
  id: string
): LayerTintSwatch[] {
  return swatches.filter((s) => s.id !== id);
}
