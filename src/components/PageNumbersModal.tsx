import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Hash, X } from 'lucide-react';
import { useTextFont } from '../hooks/usePrivateFonts';
import { isImeComposing, useI18n } from '../i18n';
import { projectManager } from '../services/projectManager';
import { useProjectStore } from '../stores/useProjectStore';
import { useUiStore } from '../stores/useUiStore';
import type { ComicProject, PageNumbers } from '../types/project';
import { mmToPixels } from '../utils/frameEngine';
import {
  DEFAULT_PAGE_NUMBERS,
  MAX_NUMBER_MARGIN_MM,
  MAX_NUMBER_SIZE_MM,
  MAX_START_NUMBER,
  getPageMarks,
  placeNumber,
  renderNumberImage,
} from '../utils/pageNumbers';
import { arrangePages, lastPageNumber, PageRow } from '../utils/projectLayout';
import { getTextFontOptions, queryInstalledSystemFonts } from '../utils/textSettings';
import { SegmentedControl, SegmentedOption } from './ui';

export interface PageNumbersModalProps {
  onClose: () => void;
}

const LABEL = 'text-[11px] font-medium text-ui-muted block';
const INPUT =
  'w-full px-2 py-1.5 text-xs bg-ui-input border border-ui-default rounded-ui-sm text-ui-primary';
/** Resolution of the number in the small preview. */
const PREVIEW_DPI = 150;

type NumberKey = 'start' | 'firstPage' | 'sizeMm' | 'marginXMm' | 'marginYMm';

export const PageNumbersModal: React.FC<PageNumbersModalProps> = ({ onClose }) => {
  const project = useProjectStore((s) => s.project);
  // Another project opened meanwhile starts with its own settings.
  return project && <PageNumbersDialog key={project.path} project={project} onClose={onClose} />;
};

const PageNumbersDialog: React.FC<PageNumbersModalProps & { project: ComicProject }> = ({
  project,
  onClose,
}) => {
  const { t, td } = useI18n();
  const titleId = useId();
  const fieldId = useId();
  const saved = project.pageNumbers ?? DEFAULT_PAGE_NUMBERS;

  const [settings, setSettings] = useState<PageNumbers>(saved);
  const [drafts, setDrafts] = useState<Record<NumberKey, string>>(() => ({
    start: String(saved.start),
    firstPage: String(saved.firstPage),
    sizeMm: String(saved.sizeMm),
    marginXMm: String(saved.marginXMm),
    marginYMm: String(saved.marginYMm),
  }));
  const [systemFonts, setSystemFonts] = useState<string[]>([]);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    let isOpen = true;
    void queryInstalledSystemFonts().then((fonts) => isOpen && setSystemFonts(fonts));
    return () => {
      isOpen = false;
    };
  }, []);

  const patch = (next: Partial<PageNumbers>) => setSettings((prev) => ({ ...prev, ...next }));

  // Settings to save, with the numbers taken from the text fields
  const num = (key: NumberKey) => Number(drafts[key].trim().replace(',', '.') || NaN);
  const numbers: PageNumbers = {
    ...settings,
    start: num('start'),
    firstPage: num('firstPage'),
    sizeMm: num('sizeMm'),
    // Centered numbers have no side distance: the hidden field is not used.
    marginXMm: settings.place === 'center' ? saved.marginXMm : num('marginXMm'),
    marginYMm: num('marginYMm'),
  };
  const lastPage = lastPageNumber(project.pages);
  const isCount = (v: number, min: number, max: number) => Number.isInteger(v) && v >= min && v <= max;
  const isMargin = (v: number) => v >= 0 && v <= MAX_NUMBER_MARGIN_MM;
  const problem = !isCount(numbers.start, 0, MAX_START_NUMBER)
    ? t('Enter a first number from 0 to {max}.', { max: MAX_START_NUMBER })
    : !isCount(numbers.firstPage, 1, lastPage)
      ? t('Enter a page from 1 to {max}.', { max: lastPage })
      : !(numbers.sizeMm >= 1 && numbers.sizeMm <= MAX_NUMBER_SIZE_MM)
        ? t('Enter a digit height from 1 to {max} mm.', { max: MAX_NUMBER_SIZE_MM })
        : !(isMargin(numbers.marginXMm) && isMargin(numbers.marginYMm))
          ? t('Enter distances from 0 to {max} mm.', { max: MAX_NUMBER_MARGIN_MM })
          : null;

  const handleSave = async () => {
    // Switched off, the settings stay as they were when a field is not valid.
    if (isSaving || (problem && numbers.enabled)) return;
    setIsSaving(true);
    const next = problem ? { ...saved, enabled: false } : numbers;
    if (await projectManager.setPageNumbers(next)) onClose();
    else setIsSaving(false);
  };

  const handlersRef = useRef({ handleSave, onClose, isSaving });
  handlersRef.current = { handleSave, onClose, isSaving };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // A message on top owns the keyboard.
      if (isImeComposing(e) || handlersRef.current.isSaving) return;
      if (useUiStore.getState().appDialog.isOpen) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        handlersRef.current.onClose();
      } else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        void handlersRef.current.handleSave();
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
        onChange={(e) => setDrafts((prev) => ({ ...prev, [key]: e.target.value }))}
        className={`${INPUT} font-ui-mono tabular-nums`}
      />
    </div>
  );

  const choice = <T extends string>(
    label: string,
    value: T,
    options: Array<SegmentedOption<T>>,
    onChange: (next: T) => void
  ) => (
    <div className="flex-1 min-w-0 space-y-1">
      <span className={LABEL}>{label}</span>
      <SegmentedControl
        aria-label={label}
        value={value}
        options={options}
        onChange={onChange}
        size="md"
        fullWidth
      />
    </div>
  );

  const checkbox = (label: string, checked: boolean, onChange: (next: boolean) => void) => (
    <label className="flex items-center gap-2 text-[11px] cursor-pointer">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );

  const places: Array<SegmentedOption<PageNumbers['place']>> = [
    { value: 'outer', label: t('Outer Edge') },
    { value: 'center', label: t('Center') },
    { value: 'inner', label: t('Inner Edge') },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ui-overlay p-4 select-none"
      onClick={isSaving ? undefined : onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-ui-panel rounded-ui-lg shadow-ui-popover border border-ui-default w-full max-w-[440px] max-h-[88vh] flex flex-col overflow-hidden text-xs text-ui-primary"
      >
        <div className="h-10 px-4 flex items-center justify-between bg-ui-header border-b border-ui-subtle shrink-0">
          <div className="flex items-center gap-2">
            <Hash className="w-3.5 h-3.5 text-ui-accent" />
            <h2 id={titleId} className="text-xs font-medium">
              {t('Page Numbers')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="w-6 h-6 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
            title={t('Close (Esc)')}
            aria-label={t('Close (Esc)')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {checkbox(t('Show page numbers'), settings.enabled, (enabled) => patch({ enabled }))}
          {settings.enabled && (
            <>
              <section className="flex gap-2">
                {numberField('start', t('Number of Page 1'))}
                {numberField('firstPage', t('Show From Page'))}
              </section>

              <section className="space-y-2">
                <div className="flex gap-2">
                  <div className="flex-[2] min-w-0 space-y-1">
                    <label htmlFor={`${fieldId}-font`} className={LABEL}>
                      {t('Font Family')}
                    </label>
                    <select
                      id={`${fieldId}-font`}
                      aria-label={t('Font Family')}
                      value={settings.fontFamily}
                      onChange={(e) => patch({ fontFamily: e.target.value })}
                      className={`${INPUT} cursor-pointer`}
                    >
                      {getTextFontOptions(settings.fontFamily, systemFonts).map((f) => (
                        <option key={f.value} value={f.value}>
                          {td(f.label)}
                        </option>
                      ))}
                    </select>
                  </div>
                  {numberField('sizeMm', t('Digit Height (mm)'))}
                </div>
                {choice(
                  t('Color'),
                  settings.color,
                  [
                    { value: 'black', label: t('Black') },
                    { value: 'white', label: t('White') },
                  ],
                  (color) => patch({ color })
                )}
                {checkbox(t('Outline in the opposite color'), settings.outline, (outline) =>
                  patch({ outline })
                )}
              </section>

              <section className="space-y-2">
                {choice(
                  t('Vertical Position'),
                  settings.edge,
                  [
                    { value: 'top', label: t('Top') },
                    { value: 'bottom', label: t('Bottom') },
                  ],
                  (edge) => patch({ edge })
                )}
                {choice(t('Horizontal Position'), settings.place, places, (place) => patch({ place }))}
                <div className="flex gap-2">
                  {settings.place !== 'center' && numberField('marginXMm', t('Distance from Side (mm)'))}
                  {numberField(
                    'marginYMm',
                    settings.edge === 'top' ? t('Distance from Top (mm)') : t('Distance from Bottom (mm)')
                  )}
                </div>
                <p className="text-[10px] text-ui-muted">
                  {project.page.guides
                    ? t('Distances count from the trim edge.')
                    : t('Distances count from the paper edge.')}
                </p>
              </section>

              {!problem && <NumberPreview project={project} numbers={numbers} />}
            </>
          )}
        </div>

        <div className="min-h-12 px-4 py-2 flex items-center justify-between gap-3 bg-ui-header border-t border-ui-subtle shrink-0">
          <span
            className="text-[11px] text-ui-muted flex items-center gap-1.5"
            role={problem && settings.enabled ? 'alert' : undefined}
          >
            {problem && settings.enabled ? (
              <>
                <AlertTriangle className="w-3.5 h-3.5 text-ui-danger shrink-0" />
                {problem}
              </>
            ) : (
              t('The page files stay unchanged. Numbers are drawn on export.')
            )}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              disabled={isSaving}
              className="px-3.5 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default font-medium transition-colors cursor-pointer disabled:opacity-40"
            >
              {t('Cancel')}
            </button>
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={isSaving || (Boolean(problem) && settings.enabled)}
              className="px-4 py-1.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast font-medium transition-opacity hover:opacity-90 cursor-pointer disabled:opacity-40"
            >
              {t('Apply')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

/** The first numbered spread, or a single page, with trim size and inner frame. */
const NumberPreview: React.FC<{ project: ComicProject; numbers: PageNumbers }> = ({
  project,
  numbers,
}) => {
  const { layout, page } = project;
  const { guides } = page;
  const scale = PREVIEW_DPI / page.dpi;
  const size = { width: page.width * scale, height: page.height * scale, dpi: PREVIEW_DPI };

  // First two facing pages with a number, else the row of the first numbered page
  const { pages } = project;
  const { start, firstPage, fontFamily, sizeMm, color, outline, place } = numbers;
  const fontVersion = useTextFont(fontFamily);
  const sheets = useMemo(() => {
    const marks = getPageMarks(numbers, pages, layout);
    const rows = arrangePages(pages, layout);
    const isNumbered = ({ left, right }: PageRow) =>
      [left, right].some((slot) => slot && marks[slot.index].length > 0);
    const isPair = ({ left, right }: PageRow) => Boolean((left && right) || left?.page.spread);
    const row = rows.find((r) => isPair(r) && isNumbered(r)) ?? rows.find(isNumbered);
    return [row?.left, row?.right].flatMap((slot) => {
      if (!slot) return [];
      // The halves of a spread are shown as two pages.
      const halves = slot.page.spread ? (['left', 'right'] as const) : [null];
      return halves.map((half) => {
        const mark = marks[slot.index].find((m) => m.half === half);
        const image = mark && renderNumberImage(mark.text, numbers, PREVIEW_DPI);
        return image ? { image, align: mark.align } : null;
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, layout, start, firstPage, fontFamily, sizeMm, color, outline, place, fontVersion]);

  const guide = (widthMm: number, heightMm: number, stroke: string) => {
    const width = mmToPixels(widthMm, PREVIEW_DPI);
    const height = mmToPixels(heightMm, PREVIEW_DPI);
    return (
      <rect
        x={(size.width - width) / 2}
        y={(size.height - height) / 2}
        width={width}
        height={height}
        fill="none"
        stroke={stroke}
        vectorEffect="non-scaling-stroke"
      />
    );
  };

  return (
    <div data-testid="page-number-preview" aria-hidden="true" className="flex justify-center gap-1">
      {sheets.map((sheet, i) => (
        <svg
          key={i}
          viewBox={`0 0 ${size.width} ${size.height}`}
          className="h-52 max-w-[48%] border border-ui-subtle"
          style={{ background: page.backgroundColor }}
        >
          {guides && guide(guides.trimWidthMm, guides.trimHeightMm, 'rgba(56, 132, 255, 0.95)')}
          {guides && guide(guides.innerWidthMm, guides.innerHeightMm, 'rgba(38, 166, 118, 0.95)')}
          {sheet && (
            <image
              href={sheet.image.url}
              width={sheet.image.width}
              height={sheet.image.height}
              {...placeNumber(numbers, { align: sheet.align, half: null }, size, guides, sheet.image)}
            />
          )}
        </svg>
      ))}
    </div>
  );
};
