import React, { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, BookOpen, Check, Trash2, X } from 'lucide-react';
import { isImeComposing, useI18n } from '../i18n';
import { projectManager } from '../services/projectManager';
import { uiStoreActions } from '../stores';
import type { CanvasColorMode } from '../types/editor';
import type { ComicProject, PageSide, PrintGuides } from '../types/project';
import { MAX_CANVAS_DIM } from '../utils/canvasResizeCrop';
import { saveFileWithDialog } from '../utils/fileSaveDialog';
import {
  addUserProjectPreset,
  guidesFitPaper,
  loadUserProjectPresets,
  MAX_PROJECT_PRESET_NAME_LENGTH,
  mmToWholePixels,
  parseProjectPresetFile,
  PROJECT_PRESETS,
  ProjectPreset,
  ProjectPresetSettings,
  saveUserProjectPresets,
  serializeProjectPresetFile,
} from '../utils/projectPresets';

export interface NewProjectModalProps {
  /** Changes the settings of this project instead of making a new one. */
  project?: ComicProject;
  onClose: () => void;
}

const MAX_PAGES = 500;
const DEFAULT_PAGE_COUNT = 24;
const DEFAULT_GUIDES: PrintGuides = PROJECT_PRESETS[0].guides!;
const DPI_CHOICES = [150, 300, 350, 600, 1200];
const COLOR_MODES: Array<{ id: CanvasColorMode; label: string }> = [
  { id: 'monochrome', label: 'Monochrome' },
  { id: 'grayscale', label: 'Grayscale' },
  { id: 'color', label: 'Color' },
];
const LABEL = 'text-[11px] font-medium text-ui-muted block';
const INPUT =
  'w-full px-2 py-1.5 text-xs bg-ui-input border border-ui-default rounded-ui-sm text-ui-primary font-ui-mono tabular-nums';
const PRESET_BUTTON =
  'flex-1 min-w-0 truncate px-1.5 py-1.5 rounded-ui-sm text-[11px] bg-ui-control hover:bg-ui-control-hover border border-ui-subtle transition-colors cursor-pointer disabled:opacity-40 disabled:pointer-events-none';
const ICON_BUTTON =
  'shrink-0 px-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle transition-colors cursor-pointer disabled:opacity-40 disabled:pointer-events-none';

type NumberKey = 'paperWidth' | 'paperHeight' | 'pageCount' | 'tone' | keyof PrintGuides;
type Drafts = Record<NumberKey, string>;

const formatMm = (mm: number) => String(Number(mm.toFixed(1)));

function draftsOf(preset: ProjectPreset, pageCount: string): Drafts {
  const guides = preset.guides ?? DEFAULT_GUIDES;
  return {
    paperWidth: formatMm(preset.paperWidthMm),
    paperHeight: formatMm(preset.paperHeightMm),
    pageCount,
    tone: String(preset.toneFrequency),
    trimWidthMm: formatMm(guides.trimWidthMm),
    trimHeightMm: formatMm(guides.trimHeightMm),
    bleedMm: formatMm(guides.bleedMm),
    innerWidthMm: formatMm(guides.innerWidthMm),
    innerHeightMm: formatMm(guides.innerHeightMm),
  };
}

/** The settings of an open project in the form of a preset. */
function settingsOf({ page, layout }: ComicProject): ProjectPreset {
  const mm = (px: number) => (px / page.dpi) * 25.4;
  return {
    id: 'project',
    name: '',
    paperWidthMm: mm(page.width),
    paperHeightMm: mm(page.height),
    dpi: page.dpi,
    colorMode: page.colorMode,
    toneFrequency: page.toneFrequency,
    guides: page.guides,
    frameFolder: page.frameFolder,
    layout,
  };
}

export const NewProjectModal: React.FC<NewProjectModalProps> = ({ project, onClose }) => {
  const { t, tc, td } = useI18n();
  const titleId = useId();
  const fieldId = useId();

  const [initial] = useState(() => (project ? settingsOf(project) : PROJECT_PRESETS[0]));
  const [presetId, setPresetId] = useState(initial.id);
  const [name, setName] = useState(() => project?.title ?? t('Untitled'));
  const [drafts, setDrafts] = useState(() => draftsOf(initial, String(DEFAULT_PAGE_COUNT)));
  const [dpi, setDpi] = useState(initial.dpi);
  const [colorMode, setColorMode] = useState(initial.colorMode);
  const [layout, setLayout] = useState(initial.layout);
  const [hasGuides, setHasGuides] = useState(initial.guides !== null);
  const [frameFolder, setFrameFolder] = useState(initial.frameFolder ?? true);
  const [isCreating, setIsCreating] = useState(false);
  const [userPresets, setUserPresets] = useState(loadUserProjectPresets);
  /** Name typed for a new preset, or null while none is being saved. */
  const [presetName, setPresetName] = useState<string | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const isConfirmingRef = useRef(false);

  const applyPreset = (preset: ProjectPreset) => {
    setPresetId(preset.id);
    setDrafts((prev) => draftsOf(preset, prev.pageCount));
    // The art of an open project has its resolution and color mode already.
    if (!project) {
      setDpi(preset.dpi);
      setColorMode(preset.colorMode);
    }
    setLayout(preset.layout);
    setHasGuides(preset.guides !== null);
    setFrameFolder(preset.frameFolder ?? preset.guides !== null);
  };

  const editNumber = (key: NumberKey, value: string) => {
    setDrafts((prev) => ({ ...prev, [key]: value }));
    if (key !== 'pageCount') setPresetId('custom');
  };

  // Values used for creation, all derived from the text fields
  const num = (key: NumberKey) => Number(drafts[key].trim().replace(',', '.') || NaN);
  // The fields show rounded sizes. One that still shows the size of the open project keeps it exactly.
  const guideMm = (key: keyof PrintGuides) => {
    const current = project?.page.guides?.[key];
    return current !== undefined && drafts[key] === formatMm(current) ? current : num(key);
  };
  const guides: PrintGuides = {
    trimWidthMm: guideMm('trimWidthMm'),
    trimHeightMm: guideMm('trimHeightMm'),
    bleedMm: guideMm('bleedMm'),
    innerWidthMm: guideMm('innerWidthMm'),
    innerHeightMm: guideMm('innerHeightMm'),
  };
  // The preset keeps its exact size: the fields show it rounded.
  const preset = [initial, ...PROJECT_PRESETS, ...userPresets].find((p) => p.id === presetId);
  const width =
    project && drafts.paperWidth === formatMm(initial.paperWidthMm)
      ? project.page.width
      : mmToWholePixels(preset?.paperWidthMm ?? num('paperWidth'), dpi);
  const height =
    project && drafts.paperHeight === formatMm(initial.paperHeightMm)
      ? project.page.height
      : mmToWholePixels(preset?.paperHeightMm ?? num('paperHeight'), dpi);
  const pageCount = num('pageCount');
  const tone = num('tone');

  /** Concerns the settings a preset keeps. Name and page count belong to one project only. */
  const settingsProblem = !(num('paperWidth') >= 1 && num('paperHeight') >= 1)
    ? t('Enter a paper size.')
    : Math.max(width, height) > MAX_CANVAS_DIM
      ? t('The page is larger than {max} px.', { max: MAX_CANVAS_DIM })
      : !(tone >= 20 && tone <= 85)
        ? t('Enter a tone frequency from 20 to 85.')
        : hasGuides && !Object.values(guides).every((v) => v >= 0)
          ? t('Enter all print guide sizes.')
          : hasGuides && !guidesFitPaper(guides, num('paperWidth'), num('paperHeight'))
            ? t('The inner frame has to fit into the trim size, and trim plus bleed onto the paper.')
            : null;
  const problem = !name.trim()
    ? t('Enter a project name.')
    : !(Number.isInteger(pageCount) && pageCount >= 1 && pageCount <= MAX_PAGES)
      ? t('Enter 1 to {max} pages.', { max: MAX_PAGES })
      : settingsProblem;

  const currentSettings = (): ProjectPresetSettings => ({
    paperWidthMm: preset?.paperWidthMm ?? num('paperWidth'),
    paperHeightMm: preset?.paperHeightMm ?? num('paperHeight'),
    dpi,
    colorMode,
    toneFrequency: tone,
    guides: hasGuides ? guides : null,
    frameFolder,
    layout,
  });

  const storePresets = (next: ProjectPreset[]): boolean => {
    if (!saveUserProjectPresets(next)) {
      uiStoreActions.showToast(t('The preset could not be saved.'));
      return false;
    }
    setUserPresets(next);
    return true;
  };

  const handleSavePreset = () => {
    if (!presetName?.trim() || settingsProblem) return;
    const added = addUserProjectPreset(userPresets, presetName, currentSettings());
    if (!storePresets(added.presets)) return;
    setPresetName(null);
    applyPreset(added.preset);
    uiStoreActions.showToast(t('Saved preset "{name}"', { name: added.preset.name }));
  };

  const handleDeletePreset = async (target: ProjectPreset) => {
    isConfirmingRef.current = true;
    const confirmed = await uiStoreActions.confirmDialog({
      variant: 'danger',
      title: t('Delete Preset'),
      message: t('Delete preset "{name}"?', { name: target.name }),
      confirmLabel: t('Delete'),
    });
    // The key that closed the dialog must not reach this window as well.
    window.setTimeout(() => {
      isConfirmingRef.current = false;
    });
    if (!confirmed || !storePresets(userPresets.filter((p) => p.id !== target.id))) return;
    if (presetId === target.id) setPresetId('custom');
  };

  const handleExportPreset = async () => {
    if (settingsProblem) return;
    const isUserPreset = userPresets.some((p) => p.id === presetId);
    const exportName = preset ? (isUserPreset ? preset.name : td(preset.name)) : name.trim();
    const fileName = exportName.replace(/[\\/:*?"<>|]/g, '_') || 'comic-preset';
    try {
      const result = await saveFileWithDialog({
        data: serializeProjectPresetFile(exportName, currentSettings()),
        suggestedName: `${fileName}.json`,
        mimeType: 'application/json',
        description: t('Comic Project Preset'),
        extensions: ['.json'],
        category: 'other',
        title: t('Export Preset'),
      });
      if (!result.canceled) uiStoreActions.showToast(t('Exported {fileName}', { fileName: result.fileName }));
    } catch {
      uiStoreActions.showToast(t('Export failed'));
    }
  };

  const handleImportPreset = async (file: File) => {
    const parsed = parseProjectPresetFile(await file.text().catch(() => ''), file.name);
    if (!parsed) {
      uiStoreActions.showToast(t('This file is not a usable comic project preset.'));
      return;
    }
    const added = addUserProjectPreset(userPresets, parsed.name, parsed.settings);
    if (!storePresets(added.presets)) return;
    applyPreset(added.preset);
    uiStoreActions.showToast(t('Imported "{name}"', { name: added.preset.name }));
  };

  const handleApply = async (open: ComicProject) => {
    const { page } = open;
    const nextGuides = hasGuides ? guides : null;
    const isCropped = width < page.width || height < page.height;
    const isRefitted =
      width !== page.width ||
      height !== page.height ||
      (nextGuides === null) !== (page.guides === null) ||
      Object.entries(nextGuides ?? {}).some(([key, mm]) => mm !== page.guides?.[key as keyof PrintGuides]);
    if (isRefitted) {
      const confirmed = await uiStoreActions.confirmDialog({
        variant: isCropped ? 'danger' : 'confirm',
        title: t('Change Project Settings'),
        message: isCropped
          ? t('The paper gets smaller. Everything outside of it is cut off on every page.')
          : t('Fit all pages to the new settings?'),
        detail: t(
          'The art stays in the middle of the page and keeps its size. Open pages are saved and opened again without their undo history. The old files move to the "removed" folder of the project.'
        ),
        confirmLabel: t('Apply'),
      });
      if (!confirmed) return false;
    }
    return projectManager.setSettings(layout, {
      ...page,
      width,
      height,
      toneFrequency: tone,
      frameFolder,
      guides: nextGuides,
    });
  };

  const handleCreate = async () => {
    if (problem || isCreating) return;
    setIsCreating(true);
    if (project) {
      if (await handleApply(project)) onClose();
      // The key that closed the dialog must not reach this window as well.
      else window.setTimeout(() => setIsCreating(false));
      return;
    }
    const created = await projectManager.create({
      name: name.trim(),
      layout,
      page: {
        width,
        height,
        dpi,
        colorMode,
        backgroundColor: '#ffffff',
        toneFrequency: tone,
        frameFolder,
        guides: hasGuides ? guides : null,
      },
      pageCount,
    });
    if (created) onClose();
    else setIsCreating(false);
  };

  const handlersRef = React.useRef({ handleCreate, onClose, isCreating });
  handlersRef.current = { handleCreate, onClose, isCreating };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // While creating, the save or error dialog on top owns the keyboard.
      if (isImeComposing(e) || handlersRef.current.isCreating || isConfirmingRef.current) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        handlersRef.current.onClose();
      } else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        void handlersRef.current.handleCreate();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const numberField = (key: NumberKey, label: string) => (
    <div className="flex-1 min-w-0 space-y-1">
      <label htmlFor={`${fieldId}-${key}`} className={LABEL}>
        {label}
      </label>
      <input
        id={`${fieldId}-${key}`}
        type="text"
        inputMode="decimal"
        value={drafts[key]}
        onChange={(e) => editNumber(key, e.target.value)}
        className={INPUT}
      />
    </div>
  );

  const choice = <T extends string | number>(
    label: string,
    value: T,
    options: Array<{ id: T; label: string }>,
    onChange: (next: T) => void
  ) => (
    <div className="flex-1 min-w-0 space-y-1">
      <span className={LABEL}>{label}</span>
      <div role="group" aria-label={label} className="flex bg-ui-input border border-ui-subtle p-0.5 rounded-ui-sm gap-0.5">
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            aria-pressed={value === o.id}
            onClick={() => onChange(o.id)}
            className={`flex-1 px-1.5 py-1 rounded-ui-xs text-[11px] truncate transition-colors cursor-pointer ${
              value === o.id
                ? 'bg-ui-control-active text-ui-primary font-medium'
                : 'text-ui-muted hover:text-ui-primary'
            }`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );

  const checkbox = (label: string, checked: boolean, onChange: (next: boolean) => void) => (
    <label className="flex items-center gap-2 text-[11px] cursor-pointer">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );

  const presetRow = (p: ProjectPreset, label: string, onDelete?: () => void) => (
    <div
      key={p.id}
      className={`flex items-center rounded-ui-sm transition-colors border ${
        presetId === p.id
          ? 'bg-ui-control-active border-ui-accent-border'
          : 'bg-ui-panel/70 text-ui-secondary border-transparent hover:bg-ui-control-hover hover:text-ui-primary'
      }`}
    >
      <button
        type="button"
        aria-pressed={presetId === p.id}
        onClick={() => applyPreset(p)}
        className="flex-1 min-w-0 text-left px-2.5 py-2 cursor-pointer flex items-center justify-between gap-2"
      >
        <div className="min-w-0">
          <div className="font-medium truncate">{label}</div>
          <div className="text-[10px] font-ui-mono tabular-nums text-ui-muted mt-0.5">
            {formatMm(p.paperWidthMm)} × {formatMm(p.paperHeightMm)} mm · {p.dpi} DPI
          </div>
        </div>
        {presetId === p.id && <Check className="w-3.5 h-3.5 text-ui-accent shrink-0" />}
      </button>
      {onDelete && (
        <button
          type="button"
          onClick={onDelete}
          disabled={isCreating}
          title={t('Delete Preset')}
          aria-label={t('Delete Preset')}
          className="p-1.5 mr-1 rounded-ui-xs text-ui-icon-muted hover:text-ui-danger cursor-pointer shrink-0"
        >
          <Trash2 className="w-3 h-3" />
        </button>
      )}
    </div>
  );

  const sides: Array<{ id: PageSide; label: string }> = [
    { id: 'left', label: tc('pageSide', 'Left') },
    { id: 'right', label: tc('pageSide', 'Right') },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ui-overlay p-4 select-none"
      onClick={isCreating ? undefined : onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-ui-panel rounded-ui-lg shadow-ui-popover border border-ui-default w-full max-w-[780px] max-h-[88vh] flex flex-col overflow-hidden text-xs text-ui-primary"
      >
        <div className="h-10 px-4 flex items-center justify-between bg-ui-header border-b border-ui-subtle shrink-0">
          <div className="flex items-center gap-2">
            <BookOpen className="w-3.5 h-3.5 text-ui-accent" />
            <h2 id={titleId} className="text-xs font-medium">
              {project ? t('Project Settings') : t('New Comic Project')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isCreating}
            className="w-6 h-6 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
            title={t('Close (Esc)')}
            aria-label={t('Close (Esc)')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex flex-col md:flex-row flex-1 min-h-0 overflow-hidden">
          {/* Presets */}
          <div className="md:w-[240px] bg-ui-header md:border-r border-b md:border-b-0 border-ui-subtle shrink-0 flex flex-col max-h-[200px] md:max-h-none min-h-0">
            <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1">
              {PROJECT_PRESETS.map((p) => presetRow(p, td(p.name)))}
              {userPresets.length > 0 && (
                <div className="px-2.5 pt-2 text-[10px] font-medium text-ui-muted">{t('My Presets')}</div>
              )}
              {userPresets.map((p) => presetRow(p, p.name, () => void handleDeletePreset(p)))}
            </div>
            <div className="p-2 border-t border-ui-subtle shrink-0">
              {presetName === null ? (
                <div className="flex gap-1">
                  <button
                    type="button"
                    disabled={Boolean(settingsProblem) || isCreating}
                    onClick={() => setPresetName('')}
                    title={t('Save the current settings as a preset')}
                    className={PRESET_BUTTON}
                  >
                    {t('Save')}
                  </button>
                  <button
                    type="button"
                    disabled={isCreating}
                    onClick={() => importInputRef.current?.click()}
                    title={t('Import a preset file')}
                    className={PRESET_BUTTON}
                  >
                    {t('Import')}
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(settingsProblem) || isCreating}
                    onClick={() => void handleExportPreset()}
                    title={t('Export the current settings as a preset file')}
                    className={PRESET_BUTTON}
                  >
                    {t('Export')}
                  </button>
                </div>
              ) : (
                <div className="flex gap-1">
                  <input
                    type="text"
                    autoFocus
                    value={presetName}
                    maxLength={MAX_PROJECT_PRESET_NAME_LENGTH}
                    placeholder={t('Preset name')}
                    aria-label={t('Preset name')}
                    onChange={(e) => setPresetName(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e.nativeEvent) || (e.key !== 'Enter' && e.key !== 'Escape')) return;
                      // Enter would create the project and Escape close the window.
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.key === 'Enter') handleSavePreset();
                      else setPresetName(null);
                    }}
                    className="flex-1 min-w-0 px-2 py-1.5 text-xs bg-ui-input border border-ui-default rounded-ui-sm text-ui-primary"
                  />
                  <button
                    type="button"
                    disabled={!presetName.trim() || Boolean(settingsProblem)}
                    onClick={handleSavePreset}
                    title={t('Save')}
                    aria-label={t('Save')}
                    className={ICON_BUTTON}
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setPresetName(null)}
                    title={t('Cancel')}
                    aria-label={t('Cancel')}
                    className={ICON_BUTTON}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
              <input
                ref={importInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void handleImportPreset(file);
                }}
              />
            </div>
          </div>

          {/* Settings */}
          <div className="flex-1 p-4 overflow-y-auto space-y-4 min-h-0">
            {!project && (
              <section className="flex gap-2">
                <div className="flex-[3] min-w-0 space-y-1">
                  <label htmlFor={`${fieldId}-name`} className={LABEL}>
                    {t('Project Name')}
                  </label>
                  <input
                    id={`${fieldId}-name`}
                    type="text"
                    autoFocus
                    value={name}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs bg-ui-input border border-ui-default rounded-ui-sm text-ui-primary"
                  />
                </div>
                {numberField('pageCount', t('Pages'))}
              </section>
            )}

            <section className="space-y-2">
              <div className="flex gap-2">
                {numberField('paperWidth', t('Paper Width (mm)'))}
                {numberField('paperHeight', t('Paper Height (mm)'))}
                {numberField('tone', t('Tone (LPI)'))}
              </div>
              {!project && (
                <>
                  {choice(
                    t('Resolution (DPI)'),
                    dpi,
                    DPI_CHOICES.map((d) => ({ id: d, label: String(d) })),
                    setDpi
                  )}
                  {choice(
                    t('Color Mode'),
                    colorMode,
                    COLOR_MODES.map((m) => ({ id: m.id, label: td(m.label) })),
                    setColorMode
                  )}
                </>
              )}
              {Number.isFinite(width) && Number.isFinite(height) && (
                <p className="text-[10px] font-ui-mono tabular-nums text-ui-muted">
                  {width} × {height} px
                </p>
              )}
            </section>

            <section className="space-y-2">
              {checkbox(t('Print Guides'), hasGuides, setHasGuides)}
              {hasGuides && (
                <>
                  <div className="flex gap-2">
                    {numberField('trimWidthMm', t('Trim Width (mm)'))}
                    {numberField('trimHeightMm', t('Trim Height (mm)'))}
                    {numberField('bleedMm', t('Bleed (mm)'))}
                  </div>
                  <div className="flex gap-2">
                    {numberField('innerWidthMm', t('Inner Frame Width (mm)'))}
                    {numberField('innerHeightMm', t('Inner Frame Height (mm)'))}
                  </div>
                </>
              )}
              {checkbox(project ? t('Add a frame border folder to new pages') : t('Add a frame border folder to every page'), frameFolder, setFrameFolder)}
            </section>

            <section className="space-y-2">
              {checkbox(t('Facing Pages'), layout.facing, (facing) => setLayout({ ...layout, facing }))}
              {layout.facing && (
                <div className="flex gap-2">
                  {choice(t('Binding'), layout.binding, sides, (binding) => setLayout({ ...layout, binding }))}
                  {choice(t('First Page'), layout.startSide, sides, (startSide) =>
                    setLayout({ ...layout, startSide })
                  )}
                </div>
              )}
            </section>
          </div>
        </div>

        <div className="min-h-12 px-4 py-2 flex items-center justify-between gap-3 bg-ui-header border-t border-ui-subtle shrink-0">
          <span className="text-[11px] text-ui-muted flex items-center gap-1.5" role={problem ? 'alert' : undefined}>
            {problem && <AlertTriangle className="w-3.5 h-3.5 text-ui-danger shrink-0" />}
            {problem ??
              (project
                ? t('Pages that you gave another size yourself stay as they are.')
                : t('You choose the location next. The project gets its own folder there.'))}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              disabled={isCreating}
              className="px-3.5 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default font-medium transition-colors cursor-pointer disabled:opacity-40"
            >
              {t('Cancel')}
            </button>
            <button
              type="button"
              onClick={() => void handleCreate()}
              disabled={Boolean(problem) || isCreating}
              className="px-4 py-1.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast font-medium transition-opacity hover:opacity-90 cursor-pointer disabled:opacity-40"
            >
              {project ? t('Apply') : t('Create Project...')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
