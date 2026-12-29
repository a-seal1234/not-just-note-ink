import React, { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Download, X } from 'lucide-react';
import { isImeComposing, useI18n } from '../i18n';
import { projectManager } from '../services/projectManager';
import { useProjectStore } from '../stores/useProjectStore';
import { useUiStore } from '../stores/useUiStore';
import type { ComicProject, ExportContainer, ExportCrop, PageExportOptions } from '../types/project';
import { lastPageNumber, pageNumber, parsePageRange } from '../utils/projectLayout';
import { ScrubSlider, SegmentedControl, SegmentedOption } from './ui';

export interface ExportPagesModalProps {
  onClose: () => void;
}

type PageSource = 'all' | 'selected' | 'range';

const DEFAULT_JPEG_QUALITY = 90;
const LABEL = 'text-[11px] font-medium text-ui-muted block';

export const ExportPagesModal: React.FC<ExportPagesModalProps> = ({ onClose }) => {
  const project = useProjectStore((s) => s.project);
  return project && <ExportPagesDialog project={project} onClose={onClose} />;
};

const ExportPagesDialog: React.FC<ExportPagesModalProps & { project: ComicProject }> = ({
  project,
  onClose,
}) => {
  const { t } = useI18n();
  const titleId = useId();
  const rangeId = useId();
  const selectedPageIds = useProjectStore((s) => s.selectedPageIds);
  const progress = useProjectStore((s) => s.exportProgress);
  const { pages } = project;

  // Opening a page selects it, so only a larger selection is taken as the wish to export it.
  const [source, setSource] = useState<PageSource>(selectedPageIds.length > 1 ? 'selected' : 'all');
  const [range, setRange] = useState(`1-${lastPageNumber(pages)}`);
  const [container, setContainer] = useState<ExportContainer>('images');
  const [image, setImage] = useState<PageExportOptions['image']>('png');
  const [quality, setQuality] = useState(DEFAULT_JPEG_QUALITY);
  const [crop, setCrop] = useState<ExportCrop>('paper');
  const [withNumbers, setWithNumbers] = useState(true);
  const [isExporting, setIsExporting] = useState(false);
  const [isCanceling, setIsCanceling] = useState(false);

  // Pages to export, in reading order
  const selected = new Set(selectedPageIds);
  const rangeIndexes = source === 'range' ? parsePageRange(range, pages) : null;
  const chosen =
    source === 'all'
      ? pages
      : source === 'selected'
        ? pages.filter((p) => selected.has(p.id))
        : (rangeIndexes ?? []).map((i) => pages[i]);
  const missing = chosen.find((p) => p.missing);

  const problem =
    source === 'range' && !rangeIndexes
      ? t('Enter pages from 1 to {max}, for example 1-4, 7.', { max: lastPageNumber(pages) })
      : missing
        ? t('The file of page {n} is missing.', { n: pageNumber(pages, pages.indexOf(missing)) })
        : null;

  const handleExport = async () => {
    if (problem || isExporting || chosen.length === 0) return;
    setIsExporting(true);
    setIsCanceling(false);
    const exported = await projectManager.exportPages(
      chosen.map((p) => p.id),
      { container, image, quality: quality / 100, crop },
      withNumbers
    );
    if (exported) onClose();
    else setIsExporting(false);
  };

  const handlersRef = useRef({ handleExport, onClose, isExporting });
  handlersRef.current = { handleExport, onClose, isExporting };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // The save dialog, or a message on top, owns the keyboard.
      if (isImeComposing(e) || handlersRef.current.isExporting) return;
      if (useUiStore.getState().appDialog.isOpen) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        handlersRef.current.onClose();
      } else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        void handlersRef.current.handleExport();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const choice = <T extends string>(
    label: string,
    value: T,
    options: Array<SegmentedOption<T>>,
    onChange: (next: T) => void
  ) => (
    <div className="space-y-1">
      <span className={LABEL}>{label}</span>
      <SegmentedControl
        aria-label={label}
        value={value}
        options={options}
        onChange={onChange}
        disabled={isExporting}
        size="md"
        fullWidth
      />
    </div>
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ui-overlay p-4 select-none"
      onClick={isExporting ? undefined : onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-ui-panel rounded-ui-lg shadow-ui-popover border border-ui-default w-full max-w-[440px] max-h-[88vh] flex flex-col overflow-hidden text-xs text-ui-primary"
      >
        <div className="h-10 px-4 flex items-center justify-between bg-ui-header border-b border-ui-subtle shrink-0">
          <div className="flex items-center gap-2">
            <Download className="w-3.5 h-3.5 text-ui-accent" />
            <h2 id={titleId} className="text-xs font-medium">
              {t('Export Pages')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isExporting}
            className="w-6 h-6 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer disabled:opacity-40"
            title={t('Close (Esc)')}
            aria-label={t('Close (Esc)')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          <section className="space-y-2">
            {choice<PageSource>(
              t('Pages'),
              source,
              [
                { value: 'all', label: t('All ({count})', { count: pages.length }) },
                {
                  value: 'selected',
                  label: t('Selected ({count})', { count: selectedPageIds.length }),
                  disabled: selectedPageIds.length === 0,
                },
                { value: 'range', label: t('Range') },
              ],
              setSource
            )}
            {source === 'range' && (
              <div className="space-y-1">
                <label htmlFor={rangeId} className={LABEL}>
                  {t('Page Range')}
                </label>
                <input
                  id={rangeId}
                  type="text"
                  autoFocus
                  value={range}
                  disabled={isExporting}
                  onChange={(e) => setRange(e.target.value)}
                  className="w-full px-2 py-1.5 text-xs bg-ui-input border border-ui-default rounded-ui-sm text-ui-primary font-ui-mono tabular-nums"
                />
              </div>
            )}
          </section>

          <section className="space-y-2">
            {choice<ExportContainer>(
              t('Export As'),
              container,
              [
                { value: 'images', label: t('Image Files') },
                { value: 'cbz', label: 'CBZ' },
                { value: 'pdf', label: 'PDF' },
              ],
              setContainer
            )}
            {choice<PageExportOptions['image']>(
              t('Image Type'),
              image,
              [
                { value: 'png', label: container === 'pdf' ? t('Lossless') : t('PNG (lossless)') },
                { value: 'jpeg', label: 'JPEG' },
              ],
              setImage
            )}
            {image === 'jpeg' && (
              <ScrubSlider
                label={t('Quality')}
                value={quality}
                min={10}
                max={100}
                step={1}
                defaultValue={DEFAULT_JPEG_QUALITY}
                unit="%"
                disabled={isExporting}
                onChange={setQuality}
              />
            )}
          </section>

          {project.page.guides &&
            choice<ExportCrop>(
              t('Crop'),
              crop,
              [
                { value: 'paper', label: t('Whole Paper') },
                { value: 'bleed', label: t('Trim and Bleed') },
                { value: 'trim', label: t('Trim Size') },
              ],
              setCrop
            )}

          {project.pageNumbers?.enabled && (
            <label className="flex items-center gap-2 text-[11px] cursor-pointer">
              <input
                type="checkbox"
                checked={withNumbers}
                disabled={isExporting}
                onChange={(e) => setWithNumbers(e.target.checked)}
              />
              {t('Page Numbers')}
            </label>
          )}

          {progress && (
            <div className="space-y-1" aria-live="polite">
              <div className="text-[11px] text-ui-muted">
                {isCanceling
                  ? t('Canceling...')
                  : t('Exported {done} of {total} pages', { ...progress })}
              </div>
              <progress value={progress.done} max={progress.total} className="w-full h-1.5" />
            </div>
          )}
        </div>

        <div className="min-h-12 px-4 py-2 flex items-center justify-between gap-3 bg-ui-header border-t border-ui-subtle shrink-0">
          <span
            className="text-[11px] text-ui-muted flex items-center gap-1.5"
            role={problem ? 'alert' : undefined}
          >
            {problem && <AlertTriangle className="w-3.5 h-3.5 text-ui-danger shrink-0" />}
            {problem ??
              (container === 'images'
                ? t('You choose the name next. The images go into a new folder with that name.')
                : null)}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                if (!isExporting) return onClose();
                setIsCanceling(true);
                projectManager.cancelExport();
              }}
              disabled={isExporting && (!progress || isCanceling)}
              className="px-3.5 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default font-medium transition-colors cursor-pointer disabled:opacity-40"
            >
              {t('Cancel')}
            </button>
            <button
              type="button"
              onClick={() => void handleExport()}
              disabled={Boolean(problem) || isExporting || chosen.length === 0}
              className="px-4 py-1.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast font-medium transition-opacity hover:opacity-90 cursor-pointer disabled:opacity-40"
            >
              {t('Export...')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
