import React, { useState, useId, useMemo, useEffect, useCallback, useRef } from 'react';
import {
  X,
  Lock,
  Unlock,
  FilePlus,
  Paintbrush,
  BookOpen,
  Smartphone,
  Check,
  AlertTriangle,
  NotebookPen,
  FileText,
  Trash2,
} from 'lucide-react';
import {
  CanvasColorMode,
  CanvasTextureSettings,
  NewCanvasOptions,
  NewCanvasPdfSourceSelection,
  NoteinkPageTemplate,
  sanitizeCanvasTextureSettings,
} from '../types/editor';
import {
  DEFAULT_NOTEBOOK_PRESET,
  NOTEBOOK_PAGE_TEMPLATES,
  NOTEBOOK_PRESETS,
  type NotebookPreset,
  sanitizeNoteinkPageTemplate,
} from '../utils/notebookModel';
import {
  CanvasTexturePicker,
  getCachedCanvasTextureSwatchUrl,
  getCanvasTextureLabel,
} from './CanvasTexturePicker';
import { isImeComposing, useI18n } from '../i18n';
import { MAX_CANVAS_DIM } from '../utils/canvasResizeCrop';

export type ProjectCategory = 'illustration' | 'manga' | 'webtoon' | 'custom';
type PresetTabCategory = Exclude<ProjectCategory, 'custom'>;
type DimensionUnit = 'px' | 'cm' | 'mm' | 'in';

export interface PresetCanvas {
  id: string;
  name: string;
  category: ProjectCategory;
  groupLabel: string;
  width: number;
  height: number;
  ratioLabel: string;
  ratioX: number;
  ratioY: number;
  defaultMode: CanvasColorMode;
  defaultDpi: number;
  defaultFrequency?: number;
  description?: string;
}

export const CANVAS_PRESETS: PresetCanvas[] = [
  // Illustration & Print
  {
    id: 'fhd',
    name: 'Full HD (1080p)',
    category: 'illustration',
    groupLabel: 'Illustration & Screen',
    width: 1920,
    height: 1080,
    ratioLabel: '16:9',
    ratioX: 16,
    ratioY: 9,
    defaultMode: 'color',
    defaultDpi: 72,
    description: '1920 × 1080 standard landscape screen format',
  },
  {
    id: '4k',
    name: '4K Ultra HD',
    category: 'illustration',
    groupLabel: 'Illustration & Screen',
    width: 3840,
    height: 2160,
    ratioLabel: '16:9',
    ratioX: 16,
    ratioY: 9,
    defaultMode: 'color',
    defaultDpi: 150,
    description: '3840 × 2160 high-resolution digital art canvas',
  },
  {
    id: 'a4-300',
    name: 'A4 Print (300 DPI)',
    category: 'illustration',
    groupLabel: 'Commercial Manga & Print',
    width: 2480,
    height: 3508,
    ratioLabel: 'A4',
    ratioX: 2480,
    ratioY: 3508,
    defaultMode: 'color',
    defaultDpi: 300,
    description: 'Standard international A4 print format (300 DPI)',
  },
  {
    id: 'square',
    name: 'Square (1:1)',
    category: 'illustration',
    groupLabel: 'Illustration & Screen',
    width: 1080,
    height: 1080,
    ratioLabel: '1:1',
    ratioX: 1,
    ratioY: 1,
    defaultMode: 'color',
    defaultDpi: 72,
    description: '1:1 square canvas for avatars and social feeds',
  },
  {
    id: 'photo-3-2',
    name: 'Classic Photo (3:2)',
    category: 'illustration',
    groupLabel: 'Illustration & Screen',
    width: 1800,
    height: 1200,
    ratioLabel: '3:2',
    ratioX: 3,
    ratioY: 2,
    defaultMode: 'color',
    defaultDpi: 300,
    description: '3:2 35mm photography landscape ratio',
  },
  {
    id: 'cinema',
    name: 'Ultrawide (21:9)',
    category: 'illustration',
    groupLabel: 'Illustration & Screen',
    width: 2560,
    height: 1080,
    ratioLabel: '21:9',
    ratioX: 21,
    ratioY: 9,
    defaultMode: 'color',
    defaultDpi: 72,
    description: '21:9 ultrawide panoramic canvas',
  },

  // Manga & Print
  {
    id: 'shueisha-manga-a',
    name: 'Shueisha A (Shonen Jump)',
    category: 'manga',
    groupLabel: '--Shueisha--',
    width: 6071,
    height: 8598,
    ratioLabel: 'B5',
    ratioX: 6071,
    ratioY: 8598,
    defaultMode: 'monochrome',
    defaultDpi: 600,
    defaultFrequency: 60,
    description: 'Weekly Shonen Jump manuscript standard (600 DPI monochrome, 60 LPI)',
  },
  {
    id: 'shueisha-manga-b',
    name: 'Shueisha B (Young Jump)',
    category: 'manga',
    groupLabel: '--Shueisha--',
    width: 6071,
    height: 8598,
    ratioLabel: 'B5',
    ratioX: 6071,
    ratioY: 8598,
    defaultMode: 'monochrome',
    defaultDpi: 600,
    defaultFrequency: 60,
    description: 'Young Jump manuscript standard (600 DPI monochrome, 60 LPI)',
  },
  {
    id: 'manga-b5-600',
    name: 'Manga B5 Commercial',
    category: 'manga',
    groupLabel: 'Commercial Manga & Print',
    width: 4299,
    height: 6071,
    ratioLabel: 'B5',
    ratioX: 4299,
    ratioY: 6071,
    defaultMode: 'monochrome',
    defaultDpi: 600,
    defaultFrequency: 60,
    description: 'Standard commercial manga publishing (600 DPI)',
  },
  {
    id: 'manga-b5-300',
    name: 'Manga B5 Draft',
    category: 'manga',
    groupLabel: 'Commercial Manga & Print',
    width: 2150,
    height: 3035,
    ratioLabel: 'B5',
    ratioX: 2150,
    ratioY: 3035,
    defaultMode: 'monochrome',
    defaultDpi: 300,
    defaultFrequency: 60,
    description: 'Draft or web manga format at 300 DPI',
  },

  // Webtoon & Mobile
  {
    id: 'webtoon',
    name: 'Webtoon Episode',
    category: 'webtoon',
    groupLabel: 'Webtoon & Mobile',
    width: 800,
    height: 1280,
    ratioLabel: '5:8',
    ratioX: 5,
    ratioY: 8,
    defaultMode: 'color',
    defaultDpi: 150,
    description: 'Standard 800px width vertical webtoon canvas strip',
  },
  {
    id: 'story',
    name: 'Mobile Story (9:16)',
    category: 'webtoon',
    groupLabel: 'Webtoon & Mobile',
    width: 1080,
    height: 1920,
    ratioLabel: '9:16',
    ratioX: 9,
    ratioY: 16,
    defaultMode: 'color',
    defaultDpi: 72,
    description: 'Vertical mobile screen format',
  },

  // Custom
  {
    id: 'custom',
    name: 'Custom Size',
    category: 'custom',
    groupLabel: 'Custom',
    width: 1920,
    height: 1080,
    ratioLabel: '16:9',
    ratioX: 16,
    ratioY: 9,
    defaultMode: 'color',
    defaultDpi: 300,
    description: 'Freely configured canvas dimensions',
  },
];

export const DPI_PRESETS = [
  { dpi: 72, label: '72', desc: 'Screen' },
  { dpi: 150, label: '150', desc: 'Draft' },
  { dpi: 300, label: '300', desc: 'Print' },
  { dpi: 350, label: '350', desc: 'Color' },
  { dpi: 600, label: '600', desc: 'Manga' },
  { dpi: 1200, label: '1200', desc: 'Hi-Res' },
];

const QUICK_DPI_VALUES = [72, 150, 300, 600] as const;

export const COMMON_FREQUENCIES = [28, 42.5, 50, 60, 70, 85];

const UNITS: DimensionUnit[] = ['px', 'cm', 'mm', 'in'];

const BG_SWATCHES: Array<{ id: string; label: string; value: string; color?: string }> = [
  { id: 'transparent', label: 'None', value: 'transparent' },
  { id: 'white', label: 'White', value: '#ffffff', color: '#ffffff' },
  { id: 'warm', label: 'Warm', value: '#fcf8f2', color: '#fcf8f2' },
  { id: 'slate', label: 'Dark', value: '#1e1e1e', color: '#1e1e1e' },
  { id: 'black', label: 'Black', value: '#000000', color: '#000000' },
];

const CATEGORY_TABS: Array<{ id: PresetTabCategory; label: string; icon: React.ReactNode }> = [
  { id: 'illustration', label: 'Illustration', icon: <Paintbrush className="w-3 h-3" /> },
  { id: 'manga', label: 'Manga', icon: <BookOpen className="w-3 h-3" /> },
  { id: 'webtoon', label: 'Webtoon', icon: <Smartphone className="w-3 h-3" /> },
];

const MIN_PX = 1;
const MAX_PX = MAX_CANVAS_DIM;
const MIN_DPI = 1;
const MAX_DPI = 4800;
const LARGE_CANVAS_MP = 64;

function clampPx(val: number): number {
  if (!Number.isFinite(val)) return MIN_PX;
  return Math.max(MIN_PX, Math.min(MAX_PX, Math.round(val)));
}

function clampDpi(val: number): number {
  if (!Number.isFinite(val)) return 300;
  return Math.max(MIN_DPI, Math.min(MAX_DPI, Math.round(val)));
}

function clampFrequency(val: number): number {
  if (!Number.isFinite(val)) return 60;
  return Math.max(20, Math.min(85, val));
}

function gcd(a: number, b: number): number {
  let x = Math.round(Math.abs(a));
  let y = Math.round(Math.abs(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function pxToUnit(px: number, unit: DimensionUnit, dpi: number): number {
  const safeDpi = Math.max(1, dpi);
  switch (unit) {
    case 'px':
      return Math.round(px);
    case 'in':
      return px / safeDpi;
    case 'cm':
      return (px / safeDpi) * 2.54;
    case 'mm':
      return (px / safeDpi) * 25.4;
  }
}

function unitToPx(value: number, unit: DimensionUnit, dpi: number): number {
  const safeDpi = Math.max(1, dpi);
  switch (unit) {
    case 'px':
      return clampPx(value);
    case 'in':
      return clampPx(value * safeDpi);
    case 'cm':
      return clampPx((value / 2.54) * safeDpi);
    case 'mm':
      return clampPx((value / 25.4) * safeDpi);
  }
}

function formatUnitValue(px: number, unit: DimensionUnit, dpi: number): string {
  const val = pxToUnit(px, unit, dpi);
  if (unit === 'px') return String(Math.round(val));
  const decimals = unit === 'mm' ? 1 : 2;
  return String(Number(val.toFixed(decimals)));
}

function normalizeHex(raw: string): string | null {
  const trimmed = raw.trim();
  const shortMatch = /^#([0-9a-fA-F]{3})$/.exec(trimmed);
  if (shortMatch) {
    const [r, g, b] = shortMatch[1].split('');
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return null;
}

function isDarkHex(hex: string): boolean {
  const norm = normalizeHex(hex);
  if (!norm) return false;
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b < 110;
}

function findMatchingPreset(w: number, h: number, dpi?: number): PresetCanvas | undefined {
  return CANVAS_PRESETS.find(
    (p) =>
      p.category !== 'custom' &&
      p.width === w &&
      p.height === h &&
      (dpi === undefined || p.defaultDpi === dpi)
  );
}

function findMatchingNotebookPreset(w: number, h: number, dpi: number): NotebookPreset | undefined {
  return NOTEBOOK_PRESETS.find(
    (p) => p.width === w && p.height === h && p.defaultDpi === dpi
  );
}

function matchPresetIdForMode(
  mode: 'canvas' | 'notebook',
  w: number,
  h: number,
  dpi: number
): string {
  if (mode === 'notebook') {
    return findMatchingNotebookPreset(w, h, dpi)?.id ?? 'custom';
  }
  return findMatchingPreset(w, h, dpi)?.id ?? 'custom';
}

interface NewCanvasModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreate: (options: NewCanvasOptions) => void;
  initialWidth?: number;
  initialHeight?: number;
  initialDpi?: number;
  initialColorMode?: CanvasColorMode;
  initialName?: string;
  initialCanvasTexture?: CanvasTextureSettings | null;
}

export const NewCanvasModal: React.FC<NewCanvasModalProps> = ({
  isOpen,
  onClose,
  onCreate,
  initialWidth = 1920,
  initialHeight = 1080,
  initialDpi = 300,
  initialColorMode = 'color',
  initialName = 'Untitled',
  initialCanvasTexture = null,
}) => {
  const { t, tc, td } = useI18n();
  const titleId = useId();
  const nameInputId = useId();
  const widthInputId = useId();
  const heightInputId = useId();
  const dpiInputId = useId();
  const freqInputId = useId();

  const [activeTab, setActiveTab] = useState<PresetTabCategory>('illustration');
  const [selectedPresetId, setSelectedPresetId] = useState<string>('custom');
  const [documentName, setDocumentName] = useState<string>('Untitled');
  const [unit, setUnit] = useState<DimensionUnit>('px');

  const [width, setWidth] = useState<number>(() => clampPx(initialWidth));
  const [height, setHeight] = useState<number>(() => clampPx(initialHeight));
  const [dpi, setDpi] = useState<number>(() => clampDpi(initialDpi));

  // String-backed drafts prevent aggressive clamping mid-keystroke
  const [widthDraft, setWidthDraft] = useState<string>(() => String(clampPx(initialWidth)));
  const [heightDraft, setHeightDraft] = useState<string>(() => String(clampPx(initialHeight)));
  const [dpiDraft, setDpiDraft] = useState<string>(() => String(clampDpi(initialDpi)));

  const [lockRatio, setLockRatio] = useState<boolean>(false);
  const [ratioX, setRatioX] = useState<number>(() => clampPx(initialWidth));
  const [ratioY, setRatioY] = useState<number>(() => clampPx(initialHeight));

  const [colorMode, setColorMode] = useState<CanvasColorMode>(initialColorMode);
  const [defaultFrequency, setDefaultFrequency] = useState<number>(60);
  const [backgroundColor, setBackgroundColor] = useState<string>('#ffffff');
  const [customHex, setCustomHex] = useState<string>('#ffffff');
  const [canvasTexture, setCanvasTexture] = useState<CanvasTextureSettings | null>(() =>
    sanitizeCanvasTextureSettings(initialCanvasTexture)
  );

  // TASK-214 Slice 3 — document mode switcher (Canvas vs Notebook).
  // Default stays 'canvas' so the legacy 1-click path is untouched
  // (Invariant 1: New Blank Note remains primary, zero added steps).
  const [docMode, setDocMode] = useState<'canvas' | 'notebook'>('canvas');
  const [pageTemplate, setPageTemplate] = useState<NoteinkPageTemplate>('blank');
  const [pdfSource, setPdfSource] = useState<NewCanvasPdfSourceSelection | null>(null);
  const [pdfSourceError, setPdfSourceError] = useState<string | null>(null);
  const pdfFileInputRef = useRef<HTMLInputElement | null>(null);

  const handlePdfFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow re-picking the same file
    if (!file) return;
    const isPdf =
      file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
    if (!isPdf) {
      setPdfSourceError(t('Please choose a PDF file (.pdf)'));
      return;
    }
    setPdfSourceError(null);
    setPdfSource({ name: file.name, sizeBytes: file.size, file });
  }, [t]);

  const wasOpenRef = useRef(false);

  // Sync state strictly on open transition
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      const safeW = clampPx(initialWidth);
      const safeH = clampPx(initialHeight);
      const safeDpi = clampDpi(initialDpi);
      const matched = findMatchingPreset(safeW, safeH, safeDpi);

      setDocumentName((initialName || 'Untitled').replace(/\*+$/, '').trim() || 'Untitled');
      setWidth(safeW);
      setHeight(safeH);
      setDpi(safeDpi);
      setUnit('px');
      setWidthDraft(String(safeW));
      setHeightDraft(String(safeH));
      setDpiDraft(String(safeDpi));
      setRatioX(matched ? matched.ratioX : safeW);
      setRatioY(matched ? matched.ratioY : safeH);
      setColorMode(initialColorMode);
      setCanvasTexture(sanitizeCanvasTextureSettings(initialCanvasTexture));
      setSelectedPresetId(matched ? matched.id : 'custom');
      if (matched && matched.category !== 'custom') {
        setActiveTab(matched.category);
      }
      // TASK-214 — reset notebook-mode state on every open transition.
      setDocMode('canvas');
      setPageTemplate('blank');
      setPdfSource(null);
      setPdfSourceError(null);
    }
    wasOpenRef.current = isOpen;
  }, [
    isOpen,
    initialWidth,
    initialHeight,
    initialDpi,
    initialColorMode,
    initialName,
    initialCanvasTexture,
  ]);

  const syncDimensionDrafts = useCallback(
    (nextW: number, nextH: number, nextUnit: DimensionUnit, nextDpi: number) => {
      setWidthDraft(formatUnitValue(nextW, nextUnit, nextDpi));
      setHeightDraft(formatUnitValue(nextH, nextUnit, nextDpi));
    },
    []
  );

  const visiblePresets = useMemo(
    () => CANVAS_PRESETS.filter((p) => p.category === activeTab),
    [activeTab]
  );

  const simplifiedRatio = useMemo(() => {
    if (width <= 0 || height <= 0) return '1:1';
    const d = gcd(width, height);
    const sx = width / d;
    const sy = height / d;
    if (sx <= 32 && sy <= 32) return `${sx}:${sy}`;
    return `${(width / height).toFixed(2)}:1`;
  }, [width, height]);

  const printCm = useMemo(() => {
    const safeDpi = Math.max(1, dpi);
    return {
      w: ((width / safeDpi) * 2.54).toFixed(1),
      h: ((height / safeDpi) * 2.54).toFixed(1),
    };
  }, [width, height, dpi]);

  const megapixelsNum = useMemo(() => (width * height) / 1_000_000, [width, height]);
  const megapixels = useMemo(() => megapixelsNum.toFixed(1), [megapixelsNum]);

  const applyPreset = useCallback(
    (preset: PresetCanvas) => {
      setSelectedPresetId(preset.id);
      setWidth(preset.width);
      setHeight(preset.height);
      setDpi(preset.defaultDpi);
      setRatioX(preset.ratioX);
      setRatioY(preset.ratioY);
      setColorMode(preset.defaultMode);
      if (preset.defaultFrequency) {
        setDefaultFrequency(preset.defaultFrequency);
      }
      setDpiDraft(String(preset.defaultDpi));
      syncDimensionDrafts(preset.width, preset.height, unit, preset.defaultDpi);
    },
    [syncDimensionDrafts, unit]
  );

  const applyNotebookPreset = useCallback(
    (preset: NotebookPreset, overrideUnit?: DimensionUnit) => {
      const nextUnit = overrideUnit ?? preset.defaultUnit;
      setSelectedPresetId(preset.id);
      setWidth(preset.width);
      setHeight(preset.height);
      setDpi(preset.defaultDpi);
      setRatioX(preset.width);
      setRatioY(preset.height);
      setColorMode('color');
      setUnit(nextUnit);
      setDpiDraft(String(preset.defaultDpi));
      syncDimensionDrafts(preset.width, preset.height, nextUnit, preset.defaultDpi);
    },
    [syncDimensionDrafts]
  );

  const handleSwitchDocMode = useCallback(
    (nextMode: 'canvas' | 'notebook') => {
      if (nextMode === docMode) return;
      setDocMode(nextMode);
      if (nextMode === 'notebook') {
        // Notebook defaults: A4 Portrait @ 300 DPI, mm unit, opaque paper bg.
        applyNotebookPreset(DEFAULT_NOTEBOOK_PRESET, 'mm');
        if (backgroundColor === 'transparent') {
          setBackgroundColor('#ffffff');
          setCustomHex('#ffffff');
        }
        setCanvasTexture(null);
      } else {
        // Restore clean Canvas defaults when switching back from Notebook.
        const safeW = clampPx(initialWidth);
        const safeH = clampPx(initialHeight);
        const safeDpi = clampDpi(initialDpi);
        const matched = findMatchingPreset(safeW, safeH, safeDpi);
        setWidth(safeW);
        setHeight(safeH);
        setDpi(safeDpi);
        setUnit('px');
        setWidthDraft(String(safeW));
        setHeightDraft(String(safeH));
        setDpiDraft(String(safeDpi));
        setRatioX(matched ? matched.ratioX : safeW);
        setRatioY(matched ? matched.ratioY : safeH);
        setColorMode(initialColorMode);
        setCanvasTexture(sanitizeCanvasTextureSettings(initialCanvasTexture));
        setSelectedPresetId(matched ? matched.id : 'custom');
        if (matched && matched.category !== 'custom') {
          setActiveTab(matched.category);
        }
        setPdfSource(null);
        setPdfSourceError(null);
      }
    },
    [
      applyNotebookPreset,
      backgroundColor,
      docMode,
      initialCanvasTexture,
      initialColorMode,
      initialDpi,
      initialHeight,
      initialWidth,
    ]
  );

  const handleUnitChange = (nextUnit: DimensionUnit) => {
    setUnit(nextUnit);
    syncDimensionDrafts(width, height, nextUnit, dpi);
  };

  const handleWidthInputChange = (raw: string) => {
    setWidthDraft(raw);
    const parsed = Number(raw);
    if (!raw.trim() || !Number.isFinite(parsed) || parsed <= 0) return;

    const nextW = unitToPx(parsed, unit, dpi);
    let nextH = height;
    if (lockRatio && ratioX > 0 && ratioY > 0) {
      nextH = clampPx((nextW * ratioY) / ratioX);
      setHeight(nextH);
      setHeightDraft(formatUnitValue(nextH, unit, dpi));
    } else {
      setRatioX(nextW);
      setRatioY(nextH);
    }
    setWidth(nextW);
    setSelectedPresetId(matchPresetIdForMode(docMode, nextW, nextH, dpi));
  };

  const handleHeightInputChange = (raw: string) => {
    setHeightDraft(raw);
    const parsed = Number(raw);
    if (!raw.trim() || !Number.isFinite(parsed) || parsed <= 0) return;

    const nextH = unitToPx(parsed, unit, dpi);
    let nextW = width;
    if (lockRatio && ratioX > 0 && ratioY > 0) {
      nextW = clampPx((nextH * ratioX) / ratioY);
      setWidth(nextW);
      setWidthDraft(formatUnitValue(nextW, unit, dpi));
    } else {
      setRatioX(nextW);
      setRatioY(nextH);
    }
    setHeight(nextH);
    setSelectedPresetId(matchPresetIdForMode(docMode, nextW, nextH, dpi));
  };

  const handleDimensionBlur = () => {
    syncDimensionDrafts(width, height, unit, dpi);
  };

  const handleToggleLockRatio = () => {
    setLockRatio((prev) => {
      if (!prev) {
        setRatioX(width);
        setRatioY(height);
      }
      return !prev;
    });
  };

  const handleSetOrientation = (target: 'portrait' | 'landscape') => {
    if (width === height) return;
    const isCurrentlyLandscape = width > height;
    if ((target === 'landscape' && isCurrentlyLandscape) || (target === 'portrait' && !isCurrentlyLandscape)) {
      return;
    }
    const nextW = height;
    const nextH = width;
    setWidth(nextW);
    setHeight(nextH);
    setRatioX(ratioY);
    setRatioY(ratioX);
    syncDimensionDrafts(nextW, nextH, unit, dpi);
    setSelectedPresetId(matchPresetIdForMode(docMode, nextW, nextH, dpi));
  };

  const applyDpiChange = useCallback(
    (nextDpiRaw: number) => {
      const nextDpi = clampDpi(nextDpiRaw);
      let nextW = width;
      let nextH = height;
      if (unit !== 'px') {
        // Preserve physical print size when editing in cm/mm/in
        const physW = pxToUnit(width, unit, dpi);
        const physH = pxToUnit(height, unit, dpi);
        nextW = unitToPx(physW, unit, nextDpi);
        nextH = unitToPx(physH, unit, nextDpi);
        setWidth(nextW);
        setHeight(nextH);
        setRatioX(nextW);
        setRatioY(nextH);
        syncDimensionDrafts(nextW, nextH, unit, nextDpi);
      }
      setSelectedPresetId(matchPresetIdForMode(docMode, nextW, nextH, nextDpi));
      setDpi(nextDpi);
      setDpiDraft(String(nextDpi));
    },
    [docMode, dpi, height, syncDimensionDrafts, unit, width]
  );

  const handleDpiInputChange = (raw: string) => {
    setDpiDraft(raw);
    const parsed = Number(raw);
    if (!raw.trim() || !Number.isFinite(parsed) || parsed < 1) return;
    applyDpiChange(parsed);
  };

  const handleDpiBlur = () => {
    setDpiDraft(String(dpi));
  };

  const handleSelectColorMode = (mode: CanvasColorMode) => {
    setColorMode(mode);
    if (mode === 'monochrome' && dpi < 600) {
      applyDpiChange(600);
    }
  };

  const handleCreate = useCallback(() => {
    const safeW = clampPx(width);
    const safeH = clampPx(height);
    const safeDpi = clampDpi(dpi);
    const safeFreq = clampFrequency(defaultFrequency);
    const finalName = documentName.replace(/\*+$/, '').trim() || 'Untitled';

    onCreate({
      name: finalName,
      width: safeW,
      height: safeH,
      dpi: safeDpi,
      aspectRatioPreset: selectedPresetId,
      aspectRatioX: ratioX,
      aspectRatioY: ratioY,
      lockAspectRatio: lockRatio,
      backgroundColor,
      colorMode,
      defaultFrequency: safeFreq,
      canvasTexture: sanitizeCanvasTextureSettings(canvasTexture),
      // TASK-214 Slice 3 — notebook mode fields. Canvas mode omits them so
      // the legacy payload is byte-identical (Invariant 1).
      ...(docMode === 'notebook'
        ? {
            mode: 'notebook' as const,
            pageTemplate: sanitizeNoteinkPageTemplate(pageTemplate),
            pdfSource: pdfSource ?? null,
          }
        : {}),
    });
    onClose();
  }, [
    backgroundColor,
    canvasTexture,
    colorMode,
    defaultFrequency,
    docMode,
    documentName,
    dpi,
    height,
    lockRatio,
    onClose,
    onCreate,
    pageTemplate,
    pdfSource,
    ratioX,
    ratioY,
    selectedPresetId,
    width,
  ]);

  // Global Escape / Enter shortcuts while open
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Enter') {
        const target = e.target as HTMLElement | null;
        if (target instanceof HTMLButtonElement && !e.ctrlKey && !e.metaKey) {
          return;
        }
        e.preventDefault();
        handleCreate();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose, handleCreate]);

  if (!isOpen) return null;

  const isPdfSelected = docMode === 'notebook' && pdfSource !== null;
  const isTransparent = backgroundColor === 'transparent';
  const isCustomBg =
    !isTransparent &&
    !BG_SWATCHES.some((s) => s.value.toLowerCase() === backgroundColor.toLowerCase());
  const isLargeCanvas = megapixelsNum > LARGE_CANVAS_MP;
  const isLandscape = width > height;
  const isPortrait = height > width;
  const previewTextureUrl = canvasTexture
    ? getCachedCanvasTextureSwatchUrl(canvasTexture.textureId)
    : '';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ui-overlay p-4 select-none"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-ui-panel rounded-ui-lg shadow-ui-popover border border-ui-default w-full max-w-[780px] max-h-[88vh] flex flex-col overflow-hidden text-xs text-ui-primary"
      >
        {/* Header */}
        <div className="h-10 px-4 flex items-center justify-between bg-ui-header border-b border-ui-subtle shrink-0">
          <div className="flex items-center gap-2">
            <FilePlus className="w-3.5 h-3.5 text-ui-accent" />
            <h2 id={titleId} className="text-xs font-medium text-ui-primary">
              {docMode === 'notebook' ? t('New Notebook') : t('New Canvas')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-6 h-6 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
            title={t('Close (Esc)')}
            aria-label={t('Close new canvas dialog')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* TASK-214 Slice 3 — mode switcher: Canvas vs Notebook.
            Canvas stays the default so the 1-click blank-note path is
            unchanged (Invariant 1). */}
        <div className="px-4 pt-2.5 shrink-0" data-testid="new-canvas-mode-switcher">
          <div
            className="grid grid-cols-2 gap-0.5 bg-ui-input p-0.5 rounded-ui-sm border border-ui-subtle"
            role="tablist"
            aria-label={t('Document mode')}
          >
            <button
              type="button"
              role="tab"
              aria-selected={docMode === 'canvas'}
              data-testid="mode-canvas"
              onClick={() => handleSwitchDocMode('canvas')}
              className={`flex items-center justify-center gap-1.5 py-1.5 rounded-ui-xs text-[11px] transition-colors cursor-pointer ${
                docMode === 'canvas'
                  ? 'bg-ui-control-active text-ui-primary font-medium'
                  : 'text-ui-muted hover:text-ui-primary'
              }`}
            >
              <Paintbrush className="w-3 h-3" />
              <span>{t('Canvas')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={docMode === 'notebook'}
              data-testid="mode-notebook"
              onClick={() => handleSwitchDocMode('notebook')}
              className={`flex items-center justify-center gap-1.5 py-1.5 rounded-ui-xs text-[11px] transition-colors cursor-pointer ${
                docMode === 'notebook'
                  ? 'bg-ui-control-active text-ui-primary font-medium'
                  : 'text-ui-muted hover:text-ui-primary'
              }`}
            >
              <NotebookPen className="w-3 h-3" />
              <span>{t('Notebook')}</span>
            </button>
          </div>
        </div>

        {/* Body: 2-Pane Split */}
        <div className="flex flex-col md:flex-row flex-1 min-h-0 overflow-hidden">
          {/* Left Pane: Presets & Live Ratio Preview */}
          <div className="md:w-[272px] bg-ui-header md:border-r border-b md:border-b-0 border-ui-subtle flex flex-col shrink-0 min-h-0">
            {docMode === 'notebook' ? (
              isPdfSelected && pdfSource ? (
                <div
                  className="flex-1 flex flex-col items-center justify-center p-4 text-center space-y-2"
                  data-testid="notebook-pdf-left-summary"
                >
                  <div className="w-10 h-12 rounded-ui-sm bg-ui-panel border border-ui-accent-border/60 flex items-center justify-center text-ui-accent">
                    <FileText className="w-5 h-5" />
                  </div>
                  <div className="text-xs font-medium text-ui-primary max-w-full truncate">
                    {pdfSource.name}
                  </div>
                  <div className="text-[10px] font-ui-mono text-ui-muted">
                    {(pdfSource.sizeBytes / 1024 / 1024).toFixed(1)} MB · {t('PDF pages')}
                  </div>
                </div>
              ) : (
                <>
                  <div className="px-3 pt-2.5 pb-1 shrink-0">
                    <span className="text-[10.5px] font-medium uppercase tracking-[0.06em] text-ui-muted">
                      {t('Paper Size')}
                    </span>
                  </div>
                  <div
                    className="flex-1 overflow-y-auto px-2 py-1 space-y-1 max-h-[180px] md:max-h-none"
                    data-testid="notebook-preset-list"
                  >
                    {NOTEBOOK_PRESETS.map((preset) => {
                      const selected = selectedPresetId === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          data-testid={`notebook-preset-${preset.id}`}
                          onClick={() => applyNotebookPreset(preset)}
                          className={`w-full text-left px-2.5 py-2 rounded-ui-sm transition-colors cursor-pointer flex items-center justify-between gap-2 border ${
                            selected
                              ? 'bg-ui-control-active text-ui-primary border-ui-accent-border'
                              : 'bg-ui-panel/70 text-ui-secondary border-transparent hover:bg-ui-control-hover hover:text-ui-primary'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-medium truncate">{td(preset.name)}</span>
                              <span className="text-[9px] font-ui-mono px-1 py-0.25 rounded-ui-xs bg-ui-input border border-ui-subtle text-ui-muted shrink-0">
                                {preset.tag}
                              </span>
                            </div>
                            <div className="text-[10px] font-ui-mono tabular-nums text-ui-muted mt-0.5">
                              {preset.sizeLabel} · {preset.defaultDpi} DPI
                            </div>
                          </div>
                          {selected && <Check className="w-3.5 h-3.5 text-ui-accent shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                </>
              )
            ) : (
              <>
                {/* Category Tabs (Canvas mode only) */}
                <div className="p-2 pb-1.5 shrink-0" data-testid="canvas-preset-tabs">
                  <div className="grid grid-cols-3 gap-0.5 bg-ui-input p-0.5 rounded-ui-sm border border-ui-subtle">
                    {CATEGORY_TABS.map((tab) => {
                      const active = activeTab === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setActiveTab(tab.id)}
                          className={`flex items-center justify-center gap-1 py-1.5 px-1.5 rounded-ui-xs text-[11px] transition-colors cursor-pointer ${
                            active
                              ? 'bg-ui-control-active text-ui-primary font-medium'
                              : 'text-ui-muted hover:text-ui-primary'
                          }`}
                        >
                          <span className={active ? 'text-ui-accent' : ''}>{tab.icon}</span>
                          <span className="truncate">{td(tab.label)}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Preset List */}
                <div
                  className="flex-1 overflow-y-auto px-2 py-1 space-y-1 max-h-[180px] md:max-h-none"
                  data-testid="canvas-preset-list"
                >
                  {visiblePresets.map((preset) => {
                    const selected = selectedPresetId === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => applyPreset(preset)}
                        className={`w-full text-left px-2.5 py-2 rounded-ui-sm transition-colors cursor-pointer flex items-center justify-between gap-2 border ${
                          selected
                            ? 'bg-ui-control-active text-ui-primary border-ui-accent-border'
                            : 'bg-ui-panel/70 text-ui-secondary border-transparent hover:bg-ui-control-hover hover:text-ui-primary'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-medium truncate">{td(preset.name)}</span>
                            {preset.defaultMode === 'monochrome' && (
                              <span className="text-[9px] font-ui-mono px-1 py-0.25 rounded-ui-xs bg-ui-input border border-ui-subtle text-ui-muted shrink-0">
                                {t('MONO')}
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] font-ui-mono tabular-nums text-ui-muted mt-0.5">
                            {preset.width} × {preset.height} · {preset.defaultDpi} DPI
                          </div>
                        </div>
                        {selected && <Check className="w-3.5 h-3.5 text-ui-accent shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {/* Compact Proportional Preview */}
            <div className="p-3 bg-ui-header border-t border-ui-subtle shrink-0 space-y-2">
              <div
                className="w-full h-24 rounded-ui-sm border border-ui-subtle flex items-center justify-center p-2.5 overflow-hidden"
                style={{
                  backgroundImage:
                    'conic-gradient(var(--ui-bg-panel) 90deg, var(--ui-bg-void) 90deg 180deg, var(--ui-bg-panel) 180deg 270deg, var(--ui-bg-void) 270deg)',
                  backgroundSize: '12px 12px',
                }}
              >
                <div
                  className="max-w-full max-h-full transition-all duration-150 rounded-[2px] shadow-md relative border border-ui-strong flex items-center justify-center overflow-hidden"
                  style={{
                    aspectRatio: `${Math.max(1, width)} / ${Math.max(1, height)}`,
                    width: width >= height ? '88%' : 'auto',
                    height: height > width ? '94%' : 'auto',
                    backgroundColor: isTransparent ? undefined : backgroundColor,
                    backgroundImage: isTransparent
                      ? 'conic-gradient(#a3a3a3 90deg, #737373 90deg 180deg, #a3a3a3 180deg 270deg, #737373 270deg)'
                      : undefined,
                    backgroundSize: '8px 8px',
                  }}
                >
                  {canvasTexture && previewTextureUrl && (
                    <div
                      data-testid="new-canvas-preview-texture"
                      className="absolute inset-0 pointer-events-none"
                      style={{
                        backgroundImage: `url(${previewTextureUrl})`,
                        backgroundRepeat: 'repeat',
                        backgroundSize: `${Math.round(56 * canvasTexture.scale)}px ${Math.round(56 * canvasTexture.scale)}px`,
                        opacity: Math.max(0.15, Math.min(1, canvasTexture.strength * 1.1)),
                        mixBlendMode: !isTransparent && isDarkHex(backgroundColor) ? 'overlay' : 'multiply',
                      }}
                    />
                  )}
                  {colorMode === 'monochrome' && (
                    <div className="absolute inset-1.5 border border-dashed border-ui-muted/50 pointer-events-none" />
                  )}
                  <span
                    className={`text-[9px] font-ui-mono tabular-nums px-1.5 py-0.5 rounded-ui-xs font-medium z-10 ${
                      !isTransparent && isDarkHex(backgroundColor)
                        ? 'bg-white/20 text-white'
                        : 'bg-black/65 text-white'
                    }`}
                  >
                    {simplifiedRatio}
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-between text-[10px] font-ui-mono tabular-nums text-ui-muted">
                <span className="text-ui-primary">
                  {width} × {height} px
                </span>
                <span>
                  {printCm.w} × {printCm.h} cm · {megapixels} MP
                </span>
              </div>
            </div>
          </div>

          {/* Right Pane: Configuration Form */}
          <div className="flex-1 bg-ui-panel p-4 overflow-y-auto space-y-4 min-h-0">
            {/* Document Name */}
            <section className="space-y-1.5">
              <label htmlFor={nameInputId} className="text-[11px] font-medium text-ui-muted block">
                {t('Document Name')}
              </label>
              <input
                id={nameInputId}
                type="text"
                value={documentName}
                onChange={(e) => setDocumentName(e.target.value)}
                placeholder={t('Untitled')}
                className="w-full px-2.5 py-1.5 text-xs bg-ui-input border border-ui-default rounded-ui-sm text-ui-primary placeholder:text-ui-muted/60"
              />
            </section>

            {/* TASK-214 Slice 3 — notebook-only: page template + Start from PDF */}
            {docMode === 'notebook' && (
              <section className="space-y-2" data-testid="notebook-options">
                {!isPdfSelected && (
                  <>
                    <span className="text-[11px] font-medium text-ui-muted block">
                      {t('Page Template')}
                    </span>
                    <div
                      className="grid grid-cols-4 gap-1"
                      role="radiogroup"
                      aria-label={t('Page Template')}
                      data-testid="notebook-page-templates"
                    >
                      {NOTEBOOK_PAGE_TEMPLATES.map((tpl) => {
                        const active = pageTemplate === tpl.id;
                        return (
                          <button
                            key={tpl.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            data-testid={`page-template-${tpl.id}`}
                            onClick={() => setPageTemplate(tpl.id)}
                            className={`px-2 py-1.5 rounded-ui-sm border text-[11px] transition-colors cursor-pointer ${
                              active
                                ? 'bg-ui-control-active text-ui-primary border-ui-accent-border font-medium'
                                : 'bg-ui-panel/70 text-ui-secondary border-transparent hover:bg-ui-control-hover hover:text-ui-primary'
                            }`}
                          >
                            {td(tpl.label)}
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}

                <div className={`space-y-1.5 ${isPdfSelected ? '' : 'pt-1'}`}>
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-medium text-ui-muted">
                      {t('Start from PDF')}
                    </span>
                    <span className="text-[10px] text-ui-muted">
                      {t('Optional')}
                    </span>
                  </div>
                  {pdfSource ? (
                    <div
                      className="space-y-2"
                      data-testid="pdf-source-selected"
                    >
                      <div className="flex items-center gap-2 px-2.5 py-2 rounded-ui-sm bg-ui-input border border-ui-accent-border/60">
                        <FileText className="w-3.5 h-3.5 text-ui-accent shrink-0" />
                        <span className="text-[11px] font-medium text-ui-primary truncate flex-1">
                          {pdfSource.name}
                        </span>
                        <span className="text-[10px] font-ui-mono text-ui-muted shrink-0">
                          {(pdfSource.sizeBytes / 1024 / 1024).toFixed(1)} MB
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setPdfSource(null);
                            setPdfSourceError(null);
                          }}
                          className="w-5 h-5 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer shrink-0"
                          title={t('Remove PDF')}
                          aria-label={t('Remove PDF')}
                          data-testid="pdf-source-remove"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                      <p
                        className="text-[10px] text-ui-secondary leading-snug bg-ui-header border border-ui-subtle rounded-ui-sm px-2.5 py-2"
                        data-testid="pdf-source-summary"
                      >
                        {t(
                          'Page dimensions and count are read automatically from this PDF (one notebook page per PDF page). Remove the PDF above to configure blank page size and template.'
                        )}
                      </p>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => pdfFileInputRef.current?.click()}
                      className="w-full px-2.5 py-2 rounded-ui-sm border border-dashed border-ui-default text-[11px] text-ui-secondary hover:text-ui-primary hover:border-ui-accent-border transition-colors cursor-pointer flex items-center justify-center gap-1.5"
                      data-testid="pdf-source-pick"
                    >
                      <FileText className="w-3.5 h-3.5" />
                      {t('Choose a PDF to link pages from')}
                    </button>
                  )}
                  <input
                    ref={pdfFileInputRef}
                    type="file"
                    accept="application/pdf,.pdf"
                    className="hidden"
                    data-testid="pdf-source-input"
                    onChange={handlePdfFileChange}
                    aria-label={t('Choose a PDF to link pages from')}
                  />
                  {pdfSourceError && (
                    <div className="flex items-center gap-1.5 text-[10px] text-red-400">
                      <AlertTriangle className="w-3 h-3 shrink-0" />
                      <span>{pdfSourceError}</span>
                    </div>
                  )}
                  <p className="text-[10px] text-ui-muted leading-snug">
                    {t(
                      'PDF pages are stored inside the notebook as locked background layers with selectable text; original PDF pages are preserved on export.'
                    )}
                  </p>
                </div>
              </section>
            )}

            {/* Dimensions + Unit + Orientation (hidden when a PDF defines page geometry) */}
            {!isPdfSelected && (
            <>
            <section className="space-y-2" data-testid="canvas-dimensions-section">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-ui-muted">{t('Dimensions')}</span>
                <div className="inline-flex bg-ui-input border border-ui-subtle p-0.5 rounded-ui-sm gap-0.5">
                  {UNITS.map((u) => (
                    <button
                      key={u}
                      type="button"
                      onClick={() => handleUnitChange(u)}
                      className={`px-2 py-0.5 rounded-ui-xs text-[10px] font-ui-mono transition-colors cursor-pointer ${
                        unit === u
                          ? 'bg-ui-control-active text-ui-primary font-medium'
                          : 'text-ui-muted hover:text-ui-primary'
                      }`}
                    >
                      {u}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-end gap-1.5">
                <div className="flex-1 space-y-1">
                  <label htmlFor={widthInputId} className="text-[10px] text-ui-muted block">
                    {t('Width ({unit})', { unit })}
                  </label>
                  <input
                    id={widthInputId}
                    type="number"
                    min={unit === 'px' ? MIN_PX : 0.1}
                    max={unit === 'px' ? MAX_PX : undefined}
                    step={unit === 'px' ? 1 : 0.1}
                    value={widthDraft}
                    onChange={(e) => handleWidthInputChange(e.target.value)}
                    onBlur={handleDimensionBlur}
                    className="w-full px-2.5 py-1.5 bg-ui-input border border-ui-default rounded-ui-sm font-ui-mono tabular-nums text-xs text-ui-primary"
                  />
                </div>

                <button
                  type="button"
                  onClick={handleToggleLockRatio}
                  aria-pressed={lockRatio}
                  title={lockRatio ? t('Aspect ratio locked') : t('Lock aspect ratio')}
                  className={`h-[30px] w-[30px] shrink-0 rounded-ui-sm border flex items-center justify-center transition-colors cursor-pointer ${
                    lockRatio
                      ? 'bg-ui-accent-subtle border-ui-accent-border text-ui-accent'
                      : 'bg-ui-control border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
                  }`}
                >
                  {lockRatio ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
                </button>

                <div className="flex-1 space-y-1">
                  <label htmlFor={heightInputId} className="text-[10px] text-ui-muted block">
                    {t('Height ({unit})', { unit })}
                  </label>
                  <input
                    id={heightInputId}
                    type="number"
                    min={unit === 'px' ? MIN_PX : 0.1}
                    max={unit === 'px' ? MAX_PX : undefined}
                    step={unit === 'px' ? 1 : 0.1}
                    value={heightDraft}
                    onChange={(e) => handleHeightInputChange(e.target.value)}
                    onBlur={handleDimensionBlur}
                    className="w-full px-2.5 py-1.5 bg-ui-input border border-ui-default rounded-ui-sm font-ui-mono tabular-nums text-xs text-ui-primary"
                  />
                </div>

                {/* Orientation Switch */}
                <div className="h-[30px] shrink-0 bg-ui-input border border-ui-subtle p-0.5 rounded-ui-sm inline-flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => handleSetOrientation('portrait')}
                    disabled={width === height}
                    title={t('Portrait orientation')}
                    aria-label={t('Portrait orientation')}
                    aria-pressed={isPortrait}
                    className={`h-full px-2 rounded-ui-xs flex items-center justify-center transition-colors ${
                      width === height
                        ? 'opacity-35 cursor-default text-ui-muted'
                        : isPortrait
                        ? 'bg-ui-control-active text-ui-accent cursor-pointer'
                        : 'text-ui-muted hover:text-ui-primary cursor-pointer'
                    }`}
                  >
                    <span className="w-2.5 h-3.5 rounded-[1px] border border-current block" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSetOrientation('landscape')}
                    disabled={width === height}
                    title={t('Landscape orientation')}
                    aria-label={t('Landscape orientation')}
                    aria-pressed={isLandscape}
                    className={`h-full px-2 rounded-ui-xs flex items-center justify-center transition-colors ${
                      width === height
                        ? 'opacity-35 cursor-default text-ui-muted'
                        : isLandscape
                        ? 'bg-ui-control-active text-ui-accent cursor-pointer'
                        : 'text-ui-muted hover:text-ui-primary cursor-pointer'
                    }`}
                  >
                    <span className="w-3.5 h-2.5 rounded-[1px] border border-current block" />
                  </button>
                </div>
              </div>

              {isLargeCanvas && (
                <div className="flex items-center gap-1.5 text-[11px] text-ui-warning pt-0.5 tabular-nums">
                  <AlertTriangle className="w-3 h-3 shrink-0" />
                  <span>
                    {t('Large canvas ({mp} MP) — may increase memory usage.', { mp: megapixels })}
                  </span>
                </div>
              )}
            </section>

            {/* Resolution (DPI) */}
            <section className="space-y-1.5" data-testid="canvas-dpi-section">
              <div className="flex items-center justify-between">
                <label htmlFor={dpiInputId} className="text-[11px] font-medium text-ui-muted">
                  {t('Resolution (DPI)')}
                </label>
                <span className="text-[10px] font-ui-mono text-ui-muted">
                  {dpi <= 96
                    ? tc('dpiPreset', 'Screen')
                    : dpi < 300
                      ? t('Draft')
                      : dpi < 600
                        ? t('Print')
                        : t('Manga / Hi-Res')}
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                <div className="grid grid-cols-4 gap-1.5 flex-1">
                  {QUICK_DPI_VALUES.map((val) => {
                    const selected = dpi === val;
                    return (
                      <button
                        key={val}
                        type="button"
                        onClick={() => applyDpiChange(val)}
                        className={`py-1.5 rounded-ui-sm font-ui-mono tabular-nums text-xs transition-colors cursor-pointer border ${
                          selected
                            ? 'bg-ui-control-active text-ui-primary border-ui-accent-border font-medium'
                            : 'bg-ui-header text-ui-secondary border-ui-subtle hover:text-ui-primary hover:bg-ui-control-hover'
                        }`}
                      >
                        {val}
                      </button>
                    );
                  })}
                </div>
                <div className="relative w-20 shrink-0">
                  <input
                    id={dpiInputId}
                    type="number"
                    min={MIN_DPI}
                    max={MAX_DPI}
                    value={dpiDraft}
                    onChange={(e) => handleDpiInputChange(e.target.value)}
                    onBlur={handleDpiBlur}
                    aria-label={t('Custom DPI')}
                    className="w-full px-2 py-1.5 bg-ui-input border border-ui-default rounded-ui-sm font-ui-mono tabular-nums text-xs text-center text-ui-primary"
                  />
                </div>
              </div>
            </section>

            {/* Color Mode (Canvas mode only) */}
            {docMode === 'canvas' && (
            <section className="space-y-2" data-testid="canvas-color-mode-section">
              <span className="text-[11px] font-medium text-ui-muted block">{t('Color Mode')}</span>

              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    {
                      id: 'color' as CanvasColorMode,
                      label: 'Color',
                      swatch: 'bg-gradient-to-tr from-rose-500 via-emerald-400 to-sky-500',
                    },
                    {
                      id: 'grayscale' as CanvasColorMode,
                      label: 'Grayscale',
                      swatch: 'bg-gradient-to-r from-neutral-900 via-neutral-500 to-neutral-100',
                    },
                    {
                      id: 'monochrome' as CanvasColorMode,
                      label: 'Monochrome',
                      swatch: 'bg-gradient-to-r from-black from-50% to-white to-50%',
                    },
                  ] as const
                ).map((item) => {
                  const selected = colorMode === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSelectColorMode(item.id)}
                      className={`flex items-center justify-center gap-2 py-1.5 px-2.5 rounded-ui-sm text-xs transition-colors cursor-pointer border ${
                        selected
                          ? 'bg-ui-control-active text-ui-primary border-ui-accent-border font-medium'
                          : 'bg-ui-header text-ui-secondary border-ui-subtle hover:text-ui-primary hover:bg-ui-control-hover'
                      }`}
                    >
                      <span
                        className={`w-2.5 h-2.5 rounded-full shrink-0 border border-ui-default ${item.swatch}`}
                      />
                      <span>{td(item.label)}</span>
                    </button>
                  );
                })}
              </div>

              {colorMode === 'monochrome' && (
                <div className="bg-ui-header border border-ui-subtle rounded-ui-md p-2.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <label htmlFor={freqInputId} className="text-[11px] text-ui-muted">
                      {t('Screentone Frequency')}
                    </label>
                    <span className="text-[11px] font-ui-mono tabular-nums text-ui-primary">
                      {defaultFrequency} LPI
                    </span>
                  </div>

                  <div className="flex items-center gap-2.5">
                    <input
                      type="range"
                      min="20"
                      max="85"
                      step="0.5"
                      value={defaultFrequency}
                      onChange={(e) => setDefaultFrequency(clampFrequency(Number(e.target.value)))}
                      className="flex-1"
                    />
                    <input
                      id={freqInputId}
                      type="number"
                      min="20"
                      max="85"
                      step="0.5"
                      value={defaultFrequency}
                      onChange={(e) =>
                        setDefaultFrequency(clampFrequency(Number(e.target.value) || 60))
                      }
                      className="w-14 px-1.5 py-1 bg-ui-input border border-ui-default rounded-ui-sm text-center font-ui-mono tabular-nums text-[11px] text-ui-primary"
                    />
                  </div>

                  <div className="flex items-center gap-1 flex-wrap">
                    {COMMON_FREQUENCIES.map((f) => {
                      const active = defaultFrequency === f;
                      return (
                        <button
                          key={f}
                          type="button"
                          onClick={() => setDefaultFrequency(f)}
                          className={`px-2 py-0.5 rounded-ui-xs text-[10px] font-ui-mono tabular-nums transition-colors cursor-pointer border ${
                            active
                              ? 'bg-ui-control-active text-ui-primary border-ui-accent-border font-medium'
                              : 'bg-ui-input text-ui-secondary border-ui-subtle hover:text-ui-primary hover:bg-ui-control-hover'
                          }`}
                        >
                          {f}L
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>
            )}

            {/* Paper Background */}
            <section className="space-y-1.5" data-testid="canvas-background-section">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-ui-muted">
                  {docMode === 'notebook' ? t('Paper Color') : t('Background')}
                </span>
                <span className="text-[10px] font-ui-mono text-ui-muted">
                  {isTransparent ? t('Transparent') : backgroundColor.toUpperCase()}
                </span>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                {(docMode === 'notebook'
                  ? BG_SWATCHES.filter((s) => s.id !== 'transparent')
                  : BG_SWATCHES
                ).map((swatch) => {
                  const selected =
                    backgroundColor.toLowerCase() === swatch.value.toLowerCase();
                  return (
                    <button
                      key={swatch.id}
                      type="button"
                      onClick={() => {
                        setBackgroundColor(swatch.value);
                        if (swatch.color) setCustomHex(swatch.color);
                      }}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-ui-sm text-[11px] transition-colors cursor-pointer border ${
                        selected
                          ? 'bg-ui-control-active text-ui-primary border-ui-accent-border font-medium'
                          : 'bg-ui-header text-ui-secondary border-ui-subtle hover:text-ui-primary hover:bg-ui-control-hover'
                      }`}
                    >
                      {swatch.color ? (
                        <span
                          className="w-2.5 h-2.5 rounded-full border border-ui-strong shrink-0"
                          style={{ backgroundColor: swatch.color }}
                        />
                      ) : (
                        <span
                          className="w-2.5 h-2.5 rounded-full border border-ui-strong shrink-0"
                          style={{
                            backgroundImage:
                              'conic-gradient(#a3a3a3 90deg, #636363 90deg 180deg, #a3a3a3 180deg 270deg, #636363 270deg)',
                            backgroundSize: '6px 6px',
                          }}
                        />
                      )}
                      <span>{td(swatch.label)}</span>
                    </button>
                  );
                })}

                <div
                  className={`flex items-center gap-1.5 rounded-ui-sm px-2 py-1 ml-auto border ${
                    isCustomBg
                      ? 'bg-ui-control-active border-ui-accent-border'
                      : 'bg-ui-header border-ui-subtle'
                  }`}
                >
                  <input
                    type="color"
                    value={normalizeHex(customHex) ?? '#ffffff'}
                    onChange={(e) => {
                      const hex = e.target.value.toLowerCase();
                      setCustomHex(hex);
                      setBackgroundColor(hex);
                    }}
                    className="w-4 h-4 cursor-pointer bg-transparent border-0 p-0 rounded-ui-xs shrink-0"
                    title={t('Pick custom background color')}
                    aria-label={t('Custom background color picker')}
                  />
                  <input
                    type="text"
                    value={customHex}
                    maxLength={7}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomHex(val);
                      const norm = normalizeHex(val);
                      if (norm) setBackgroundColor(norm);
                    }}
                    onBlur={() => {
                      const norm = normalizeHex(customHex);
                      if (!norm && !isTransparent) {
                        setCustomHex(backgroundColor);
                      }
                    }}
                    aria-label={t('Custom background hex color')}
                    className="w-[58px] bg-ui-input font-ui-mono text-[11px] text-ui-primary px-1 py-0.5 rounded-ui-xs"
                  />
                </div>
              </div>
            </section>

            {/* Canvas / Paper Texture Overlay (Canvas mode only) */}
            {docMode === 'canvas' && (
            <section className="space-y-2" data-testid="canvas-texture-section">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-ui-muted">
                  {t('Canvas Texture')}
                </span>
                <span className="text-[10px] font-ui-mono text-ui-muted">
                  {canvasTexture
                    ? `${td(getCanvasTextureLabel(canvasTexture.textureId))} · ${Math.round(canvasTexture.strength * 100)}%`
                    : t('None')}
                </span>
              </div>
              <CanvasTexturePicker
                compact
                value={canvasTexture}
                onChange={setCanvasTexture}
              />
            </section>
            )}
            </>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="h-12 px-4 flex items-center justify-between bg-ui-header border-t border-ui-subtle shrink-0">
          <span className="text-[11px] text-ui-muted hidden sm:inline">
            <kbd className="px-1.5 py-0.5 rounded-ui-xs bg-ui-control border border-ui-subtle text-ui-secondary font-ui-mono text-[10px]">
              Enter
            </kbd>{' '}
            {t('to create')}
          </span>

          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default text-ui-primary text-xs font-medium transition-colors cursor-pointer"
            >
              {t('Cancel')}
            </button>
            <button
              type="button"
              onClick={handleCreate}
              className="px-4 py-1.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast text-xs font-medium transition-opacity hover:opacity-90 cursor-pointer flex items-center gap-1.5"
              data-testid="create-button"
            >
              <span>{docMode === 'notebook' ? t('Create Notebook') : t('Create Canvas')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
