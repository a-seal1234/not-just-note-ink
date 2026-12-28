import type { CanvasColorMode } from '../types/editor';
import type { PrintGuides, ProjectLayout } from '../types/project';
import { MAX_CANVAS_DIM } from './canvasResizeCrop';
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from './safeStorage';

/** Paper and guide sizes of a comic project preset, in millimetres. */
export interface ProjectPreset {
  id: string;
  name: string;
  paperWidthMm: number;
  paperHeightMm: number;
  dpi: number;
  colorMode: CanvasColorMode;
  toneFrequency: number;
  guides: PrintGuides | null;
  /** Built-in presets leave this out: they add the folder when they have print guides. */
  frameFolder?: boolean;
  layout: ProjectLayout;
}

/** What a preset sets, without its identity. */
export type ProjectPresetSettings = Omit<ProjectPreset, 'id' | 'name'>;

const MM_PER_INCH = 25.4;

/** Bound right to left: page 1 is a left page. */
const MANGA_LAYOUT: ProjectLayout = { facing: true, binding: 'right', startSide: 'left' };
/** Bound left to right: page 1 is a right page. */
const WESTERN_LAYOUT: ProjectLayout = { facing: true, binding: 'left', startSide: 'right' };

export const PROJECT_PRESETS: ProjectPreset[] = [
  {
    id: 'manga-commercial-b4',
    name: 'Commercial Manga (B4 paper)',
    paperWidthMm: 257,
    paperHeightMm: 364,
    dpi: 600,
    colorMode: 'monochrome',
    toneFrequency: 60,
    guides: { trimWidthMm: 220, trimHeightMm: 310, bleedMm: 5, innerWidthMm: 180, innerHeightMm: 270 },
    layout: MANGA_LAYOUT,
  },
  {
    id: 'doujinshi-b5',
    name: 'Doujinshi B5 (A4 paper)',
    paperWidthMm: 210,
    paperHeightMm: 297,
    dpi: 600,
    colorMode: 'monochrome',
    toneFrequency: 60,
    guides: { trimWidthMm: 182, trimHeightMm: 257, bleedMm: 3, innerWidthMm: 150, innerHeightMm: 220 },
    layout: MANGA_LAYOUT,
  },
  {
    id: 'doujinshi-a5',
    name: 'Doujinshi A5 (B5 paper)',
    paperWidthMm: 182,
    paperHeightMm: 257,
    dpi: 600,
    colorMode: 'monochrome',
    toneFrequency: 60,
    guides: { trimWidthMm: 148, trimHeightMm: 210, bleedMm: 3, innerWidthMm: 117, innerHeightMm: 174 },
    layout: MANGA_LAYOUT,
  },
  {
    id: 'us-comic',
    name: 'US Comic Book',
    paperWidthMm: 190.5,
    paperHeightMm: 282.6,
    dpi: 300,
    colorMode: 'color',
    toneFrequency: 60,
    guides: { trimWidthMm: 168.3, trimHeightMm: 260.4, bleedMm: 3.2, innerWidthMm: 152.4, innerHeightMm: 244.5 },
    layout: WESTERN_LAYOUT,
  },
  {
    id: 'a4-album',
    name: 'A4 Album',
    paperWidthMm: 230,
    paperHeightMm: 317,
    dpi: 300,
    colorMode: 'color',
    toneFrequency: 60,
    guides: { trimWidthMm: 210, trimHeightMm: 297, bleedMm: 3, innerWidthMm: 180, innerHeightMm: 267 },
    layout: WESTERN_LAYOUT,
  },
  {
    // 800 x 1280 px, same strip as the "Webtoon Episode" canvas preset.
    id: 'webtoon',
    name: 'Webtoon',
    paperWidthMm: (800 / 150) * MM_PER_INCH,
    paperHeightMm: (1280 / 150) * MM_PER_INCH,
    dpi: 150,
    colorMode: 'color',
    toneFrequency: 60,
    guides: null,
    layout: { facing: false, binding: 'left', startSide: 'right' },
  },
];

export function mmToWholePixels(mm: number, dpi: number): number {
  return Math.max(1, Math.round((mm * dpi) / MM_PER_INCH));
}

/** A guide has to fit into the one around it: inner frame < trim, trim plus bleed < paper. */
export function guidesFitPaper(guides: PrintGuides, paperWidthMm: number, paperHeightMm: number): boolean {
  return (
    guides.innerWidthMm <= guides.trimWidthMm &&
    guides.innerHeightMm <= guides.trimHeightMm &&
    guides.trimWidthMm + 2 * guides.bleedMm <= paperWidthMm + 0.05 &&
    guides.trimHeightMm + 2 * guides.bleedMm <= paperHeightMm + 0.05
  );
}

// ---------------------------------------------------------------------------
// Presets of the user
// ---------------------------------------------------------------------------

export const MAX_PROJECT_PRESET_NAME_LENGTH = 60;
const STORAGE_KEY = 'ink-studio-project-presets';
const PRESET_FILE_FORMAT = 'ink-studio-project-preset';
const PRESET_FILE_VERSION = 1;
const DEFAULT_PRESET_NAME = 'Comic Preset';

function cleanPresetName(raw: unknown): string {
  return typeof raw === 'string'
    ? raw.replace(/\s+/g, ' ').trim().slice(0, MAX_PROJECT_PRESET_NAME_LENGTH).trim()
    : '';
}

const isRecord = (raw: unknown): raw is Record<string, unknown> =>
  Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
const isNumberIn = (raw: unknown, min: number, max: number): raw is number =>
  typeof raw === 'number' && raw >= min && raw <= max;
const isSide = (raw: unknown): raw is ProjectLayout['binding'] => raw === 'left' || raw === 'right';

/** Reads settings from a file or storage. Null if a project could not be created with them. */
function readPresetSettings(raw: unknown): ProjectPresetSettings | null {
  if (!isRecord(raw) || !isRecord(raw.layout)) return null;
  const { paperWidthMm, paperHeightMm, dpi, colorMode, toneFrequency, frameFolder } = raw;
  const { facing, binding, startSide } = raw.layout;
  if (
    !isNumberIn(paperWidthMm, 1, Infinity) ||
    !isNumberIn(paperHeightMm, 1, Infinity) ||
    !isNumberIn(dpi, 1, 4800) ||
    !Number.isInteger(dpi) ||
    Math.max(mmToWholePixels(paperWidthMm, dpi), mmToWholePixels(paperHeightMm, dpi)) > MAX_CANVAS_DIM ||
    !isNumberIn(toneFrequency, 20, 85) ||
    (colorMode !== 'monochrome' && colorMode !== 'grayscale' && colorMode !== 'color') ||
    typeof facing !== 'boolean' ||
    !isSide(binding) ||
    !isSide(startSide)
  ) {
    return null;
  }

  let guides: PrintGuides | null = null;
  if (raw.guides !== null && raw.guides !== undefined) {
    if (!isRecord(raw.guides)) return null;
    const { trimWidthMm, trimHeightMm, bleedMm, innerWidthMm, innerHeightMm } = raw.guides;
    if (
      !isNumberIn(trimWidthMm, 0, Infinity) ||
      !isNumberIn(trimHeightMm, 0, Infinity) ||
      !isNumberIn(bleedMm, 0, Infinity) ||
      !isNumberIn(innerWidthMm, 0, Infinity) ||
      !isNumberIn(innerHeightMm, 0, Infinity)
    ) {
      return null;
    }
    guides = { trimWidthMm, trimHeightMm, bleedMm, innerWidthMm, innerHeightMm };
    if (!guidesFitPaper(guides, paperWidthMm, paperHeightMm)) return null;
  }

  return {
    paperWidthMm,
    paperHeightMm,
    dpi,
    colorMode,
    toneFrequency,
    guides,
    frameFolder: typeof frameFolder === 'boolean' ? frameFolder : guides !== null,
    layout: { facing, binding, startSide },
  };
}

export function serializeProjectPresetFile(name: string, settings: ProjectPresetSettings): string {
  return JSON.stringify(
    { format: PRESET_FILE_FORMAT, version: PRESET_FILE_VERSION, name, settings },
    null,
    2
  );
}

/** Reads an exported preset. Null if the file is not one or its settings are not usable. */
export function parseProjectPresetFile(
  rawJson: string,
  fileName: string
): { name: string; settings: ProjectPresetSettings } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.format !== PRESET_FILE_FORMAT) return null;
  if (!isNumberIn(raw.version, 1, PRESET_FILE_VERSION)) return null;
  const settings = readPresetSettings(raw.settings);
  if (!settings) return null;
  const name =
    cleanPresetName(raw.name) || cleanPresetName(fileName.replace(/\.json$/i, '')) || DEFAULT_PRESET_NAME;
  return { name, settings };
}

export function loadUserProjectPresets(): ProjectPreset[] {
  try {
    const parsed: unknown = JSON.parse(safeLocalStorageGetItem(STORAGE_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry: unknown): ProjectPreset[] => {
      const settings = readPresetSettings(entry);
      if (!settings || !isRecord(entry) || typeof entry.id !== 'string') return [];
      const name = cleanPresetName(entry.name);
      return name ? [{ id: entry.id, name, ...settings }] : [];
    });
  } catch {
    return [];
  }
}

export function saveUserProjectPresets(presets: readonly ProjectPreset[]): boolean {
  return safeLocalStorageSetItem(STORAGE_KEY, JSON.stringify(presets), 'Comic project presets');
}

/** Adds a preset. An existing one is never overwritten: a name already in use gets a number. */
export function addUserProjectPreset(
  presets: readonly ProjectPreset[],
  rawName: string,
  settings: ProjectPresetSettings
): { presets: ProjectPreset[]; preset: ProjectPreset } {
  const base = cleanPresetName(rawName) || DEFAULT_PRESET_NAME;
  const used = new Set([...PROJECT_PRESETS, ...presets].map((p) => p.name.toLowerCase()));
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    name = `${base.slice(0, MAX_PROJECT_PRESET_NAME_LENGTH - suffix.length)}${suffix}`;
  }
  const preset: ProjectPreset = {
    ...settings,
    id: `user:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name,
  };
  return { presets: [...presets, preset], preset };
}
