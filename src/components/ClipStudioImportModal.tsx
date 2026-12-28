import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Download, X } from 'lucide-react';
import { isImeComposing, useI18n } from '../i18n';
import { loadCustomBrushes } from '../utils/brushStorage';
import { importFontItems, listFontItems, type FontImportReport, type FontItem } from '../utils/clipStudioFonts';
import {
  chooseClipStudioFoldersNative,
  scanClipStudioFontsNative,
  scanClipStudioNative,
  type ClipStudioFont,
  type ClipStudioFontScan,
  type ClipStudioScan,
} from '../utils/nativeBackend';
import {
  countExistingBrushes,
  describeImportFailure,
  importBrushItems,
  listBrushItems,
  type BrushImportReport,
  type ImportFailure,
} from '../utils/clipStudioImport';
import { describeFontError } from './FontsModal';

const BUTTON =
  'px-3 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default text-ui-primary text-xs font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default';
const PRIMARY_BUTTON =
  'px-3.5 py-1.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast text-xs font-medium transition-opacity hover:opacity-90 cursor-pointer disabled:opacity-40 disabled:cursor-default';

const FailureList: React.FC<{ failures: ImportFailure[] }> = ({ failures }) => (
  <ul className="space-y-1 text-ui-warning">
    {failures.map(({ name, reason }, i) => (
      <li key={i} className="break-words">
        {name}: {describeImportFailure(reason)}
      </li>
    ))}
  </ul>
);

const SectionHeader: React.FC<{
  id: string;
  title: string;
  /** Without lines there is nothing to select. */
  keys: string[];
  onSelect: (keys: string[], isSelected: boolean) => void;
}> = ({ id, title, keys, onSelect }) => {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id={id} className="font-medium">
        {title}
      </h3>
      {keys.length > 0 && (
        <div className="flex gap-2">
          {[true, false].map((isSelected) => (
            <button
              key={String(isSelected)}
              type="button"
              className="text-ui-accent cursor-pointer"
              onClick={() => onSelect(keys, isSelected)}
            >
              {isSelected ? t('Select All') : t('Select None')}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

/** What an import did; `null` for a section without a choice. */
interface ImportReport {
  brushes: BrushImportReport | null;
  fonts: FontImportReport | null;
  /** The import started before the fonts were listed. */
  isWithoutFonts: boolean;
}

/** File > Import from Clip Studio. Each kind of content has its own section in the dialog. */
export const ClipStudioImportModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { t, formatRelativeTime } = useI18n();
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** Counts the searches: results of an earlier one come too late. */
  const searchRef = useRef(0);

  const [scan, setScan] = useState<ClipStudioScan | null>(null);
  const [isScanning, setIsScanning] = useState(true);
  const [fontScan, setFontScan] = useState<ClipStudioFontScan | null>(null);
  const [isScanningFonts, setIsScanningFonts] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [isReplacing, setIsReplacing] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; text: string } | null>(
    null
  );
  const [report, setReport] = useState<ImportReport | null>(null);

  // The marks change with every import
  const sections = useMemo(
    () =>
      (scan ? listBrushItems(scan) : []).map((section) => ({
        ...section,
        items: section.items.map((item) => ({ item, existing: countExistingBrushes(item) })),
      })),
    [scan, report]
  );
  const allItems = sections.flatMap((s) => s.items.map(({ item }) => item));
  const fontItems = useMemo(() => listFontItems(fontScan?.fonts ?? []), [fontScan]);

  const searchFonts = useCallback(async (run: number) => {
    setIsScanningFonts(true);
    try {
      const found = await scanClipStudioFontsNative();
      if (run !== searchRef.current) return;
      const newFonts = listFontItems(found?.fonts ?? []).filter((item) =>
        item.files.some((f) => !f.known)
      );
      setSelected((keys) => new Set([...keys, ...newFonts.map((item) => item.key)]));
      setFontScan(found);
    } catch (err) {
      if (run === searchRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (run === searchRef.current) setIsScanningFonts(false);
    }
  }, []);

  const search = useCallback(
    async (pick?: 'folder' | 'file', title?: string) => {
      setIsScanning(true);
      setError(null);
      try {
        if (!(await chooseClipStudioFoldersNative(pick, title))) return;
        const run = ++searchRef.current;
        setScan(null);
        setFontScan(null);
        setSelected(new Set());
        void searchFonts(run);
        const [found] = await Promise.all([scanClipStudioNative(), loadCustomBrushes()]);
        // Preselected: files, and of several installations the one used last
        const all = listBrushItems(found);
        const latest = all.find((s) => s.database && s.items.length > 0);
        const listed = all.filter((s) => s === latest || !s.database);
        const isNew = (item: Parameters<typeof countExistingBrushes>[0]) =>
          item.brushes.length === 0 || countExistingBrushes(item) < item.brushes.length;
        const newBrushes = listed.flatMap((s) => s.items.filter(isNew).map((item) => item.key));
        setSelected((keys) => new Set([...keys, ...newBrushes]));
        setScan(found);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setIsScanning(false);
      }
    },
    [searchFonts]
  );

  useEffect(() => {
    void search();
    return () => {
      abortRef.current?.abort();
      searchRef.current += 1;
    };
  }, [search]);

  const startImport = async () => {
    const abort = new AbortController();
    abortRef.current = abort;
    const { signal } = abort;
    const brushes = allItems.filter((item) => selected.has(item.key));
    const fonts = fontItems.filter((item) => selected.has(item.key));
    const brushFiles = brushes.reduce((sum, item) => sum + item.parts.length, 0);
    const total = brushFiles + fonts.reduce((sum, item) => sum + item.files.length, 0);
    const known = new Map<string, ClipStudioFont['known']>();
    const result: ImportReport = { brushes: null, fonts: null, isWithoutFonts: isScanningFonts };
    setProgress({ done: 0, total, text: '' });
    if (brushes.length > 0) {
      result.brushes = await importBrushItems(brushes, {
        replace: isReplacing,
        signal,
        onProgress: (done, _files, name) =>
          setProgress({ done, total, text: t('Importing Brush: {name}...', { name }) }),
      });
    }
    if (fonts.length > 0) {
      result.fonts = await importFontItems(fonts, {
        signal,
        onProgress: (done, name) =>
          setProgress({
            done: brushFiles + done,
            total,
            text: t('Importing font: {name}...', { name }),
          }),
        onKnown: (path, state) => known.set(path, state),
      });
    }
    // The marks of the list
    setFontScan((found) => {
      if (!found || known.size === 0) return found;
      return { ...found, fonts: found.fonts.map((f) => ({ ...f, known: known.get(f.path) ?? f.known })) };
    });
    setReport(result);
    setProgress(null);
  };

  const isImporting = progress !== null;
  const dismiss = useCallback(() => {
    if (isImporting) abortRef.current?.abort();
    else onClose();
  }, [isImporting, onClose]);

  // The focused button can go away with each step
  const step = isImporting ? 'import' : report ? 'report' : 'list';
  useEffect(() => {
    dialogRef.current?.focus();
  }, [step]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
      } else if (e.key === 'Tab' && dialogRef.current) {
        const stops = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)')
        );
        const isAtEdge =
          document.activeElement === (e.shiftKey ? stops[0] : stops[stops.length - 1]) ||
          (e.shiftKey && document.activeElement === dialogRef.current);
        if (isAtEdge) {
          e.preventDefault();
          (e.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [dismiss]);

  const toggle = (key: string) => {
    const next = new Set(selected);
    if (!next.delete(key)) next.add(key);
    setSelected(next);
  };

  const select = (keys: string[], isSelected: boolean) => {
    const next = new Set(selected);
    for (const key of keys) {
      if (isSelected) next.add(key);
      else next.delete(key);
    }
    setSelected(next);
  };

  const renderBrushes = () => {
    if (isScanning) return <p className="text-ui-muted">{t('Searching...')}</p>;
    if (!scan) return null;
    if (sections.length === 0) {
      return (
        <p className="text-ui-secondary">
          {scan.folders.length > 0
            ? t('No Clip Studio brushes were found in {folders}.', { folders: scan.folders.join(', ') })
            : t(
                'No Clip Studio Paint folder was found on this computer. Choose the CELSYS folder of Clip Studio Paint, or a folder with .sut and .sutg files.'
              )}
        </p>
      );
    }
    return (
      <>
        {sections.map(({ database, items, failures }) => (
          <div key={database?.id ?? 'files'} className="space-y-1.5">
            <div>
              <h4 className="text-ui-primary">
                {database ? t('Tools of Clip Studio Paint') : t('Brush files')}
              </h4>
              {database && (
                <p className="text-[10px] text-ui-muted break-all">
                  {database.path}
                  {database.modified > 0 && ` · ${formatRelativeTime(database.modified)}`}
                </p>
              )}
            </div>
            <FailureList failures={failures} />
            {items.length > 0 && (
              <ul className="bg-ui-header border border-ui-subtle rounded-ui-md p-2">
                {items.map(({ item, existing }) => (
                  <li key={item.key}>
                    <label className="flex flex-wrap items-center gap-x-2 py-1 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={selected.has(item.key)}
                        onChange={() => toggle(item.key)}
                      />
                      <span className="flex-1 min-w-[8rem] break-words">{item.name}</span>
                      {item.brushes.length > 0 && (
                        <span className="text-[10px] text-ui-muted">
                          {t('Brushes: {count}', { count: item.brushes.length })}
                          {existing > 0 &&
                            ` · ${
                              existing === item.brushes.length
                                ? t('Already there')
                                : t('Already there: {count}', { count: existing })
                            }`}
                        </span>
                      )}
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
        {scan.truncated && (
          <p className="text-ui-warning">
            {t('The folder is very large, so the search stopped early. Choose a smaller folder to see all brushes.')}
          </p>
        )}
      </>
    );
  };

  const describeFontItem = ({ files }: FontItem) => {
    const known = files.filter((f) => f.known).length;
    const knownText = () => {
      if (known < files.length) return t('Already there: {count}', { count: known });
      return files.some((f) => f.known === 'duplicate')
        ? t('Already added')
        : t('Installed on this computer');
    };
    return [
      files.length > 1 && t('Files: {count}', { count: files.length }),
      known > 0 && knownText(),
    ]
      .filter(Boolean)
      .join(' · ');
  };

  const renderFonts = () => (
    <>
      {isScanningFonts && <p className="text-ui-muted">{t('Searching...')}</p>}
      {fontScan && fontItems.length === 0 && !fontScan.hasNetworkFolder && (
        <p className="text-ui-secondary">{t('No font files were found.')}</p>
      )}
      {fontScan?.hasNetworkFolder && (
        <p className="text-ui-warning">
          {t('Fonts on network drives cannot be added. Copy them to this computer first, then choose that folder.')}
        </p>
      )}
      {fontItems.length > 0 && (
        <>
          <p className="text-ui-secondary">
            {t('Ink Studio keeps its own copy of these fonts. They are not installed on the computer and other programs do not see them. Check that the license of a font allows this use.')}
          </p>
          <ul className="bg-ui-header border border-ui-subtle rounded-ui-md p-2">
            {fontItems.map((item) => (
              <li key={item.key} title={item.files.map((f) => f.path).join('\n')}>
                <label className="flex flex-wrap items-center gap-x-2 py-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selected.has(item.key)}
                    onChange={() => toggle(item.key)}
                  />
                  <span className="flex-1 min-w-[8rem] break-words">{item.name}</span>
                  <span className="text-[10px] text-ui-muted">{describeFontItem(item)}</span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
      {fontScan?.truncated && (
        <p className="text-ui-warning">
          {t('The search for fonts stopped early. Choose a smaller folder to see all fonts.')}
        </p>
      )}
    </>
  );

  const renderBrushReport = (result: BrushImportReport) => (
    <div className="space-y-1.5">
      <p className="text-ui-primary">{t('Brushes imported: {count}', { count: result.imported })}</p>
      {result.groups.length > 0 && (
        <p className="text-ui-secondary break-words">
          {t('Sub tool groups: {names}', { names: result.groups.join(', ') })}
        </p>
      )}
      <ul className="space-y-1 text-ui-secondary">
        {result.alreadyThere > 0 && (
          <li>{t('Skipped because they are already there: {count}', { count: result.alreadyThere })}</li>
        )}
        {result.otherTools > 0 && (
          <li>{t('Skipped because they are not brushes: {count}', { count: result.otherTools })}</li>
        )}
        {result.unreadable > 0 && (
          <li>{t('Skipped because they could not be read: {count}', { count: result.unreadable })}</li>
        )}
        {result.withoutImages > 0 && (
          <li>
            {t(
              'Imported without a brush tip or paper image that was not found: {count}. These brushes can look different and are marked in the Sub Tool panel.',
              { count: result.withoutImages }
            )}
          </li>
        )}
      </ul>
      <FailureList failures={result.failures} />
    </div>
  );

  const renderFontReport = (result: FontImportReport) => (
    <div className="space-y-1.5">
      <p className="text-ui-primary">{t('Font files added: {count}', { count: result.imported })}</p>
      {result.alreadyThere > 0 && (
        <p className="text-ui-secondary">
          {t('Font files skipped because Ink Studio or this computer has them already: {count}', {
            count: result.alreadyThere,
          })}
        </p>
      )}
      {result.failures.length > 0 && (
        <ul className="space-y-1 text-ui-warning">
          {result.failures.map(({ name, error }, i) => (
            <li key={i} className="break-words">
              {name}: {describeFontError(error)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  const renderReport = ({ brushes, fonts, isWithoutFonts }: ImportReport) => (
    <div role="status" className="space-y-3">
      <p className="font-medium text-ui-primary">
        {brushes?.isCanceled || fonts?.isCanceled ? t('Import canceled.') : t('Import finished.')}
      </p>
      {brushes && renderBrushReport(brushes)}
      {fonts && renderFontReport(fonts)}
      {isWithoutFonts && (
        <p className="text-ui-warning">
          {t('Fonts were still being searched when the import started, so they are not part of it. Go back to choose them.')}
        </p>
      )}
    </div>
  );

  const chosen = [...allItems, ...fontItems].filter((item) => selected.has(item.key)).length;
  const isBusy = isScanning || isImporting;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 select-none bg-ui-overlay">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="clip-studio-import-modal"
        className="w-full max-w-[520px] max-h-[85vh] bg-ui-panel border border-ui-default rounded-ui-lg shadow-ui-popover flex flex-col overflow-hidden text-xs text-ui-primary outline-none"
      >
        <div className="h-10 px-4 bg-ui-header border-b border-ui-subtle flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Download className="w-3.5 h-3.5 text-ui-accent shrink-0" aria-hidden="true" />
            <h2 id={titleId} className="text-xs font-medium truncate">
              {t('Import from Clip Studio')}
            </h2>
          </div>
          <button
            type="button"
            onClick={dismiss}
            aria-label={isImporting ? t('Cancel') : t('Close')}
            className="w-6 h-6 shrink-0 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto min-h-0 space-y-4">
          {step === 'list' && (
            <>
              <p className="text-ui-secondary">
                {t('Close Clip Studio Paint first: it saves changed tools when it closes. Its files are only read, never changed.')}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={BUTTON}
                  disabled={isBusy}
                  onClick={() => void search('folder', t('Choose a folder with Clip Studio brushes or fonts'))}
                >
                  {t('Choose Folder...')}
                </button>
                <button
                  type="button"
                  className={BUTTON}
                  disabled={isBusy}
                  onClick={() => void search('file', t('Choose a Clip Studio brush file'))}
                >
                  {t('Choose File...')}
                </button>
              </div>
              {error && (
                <p role="alert" className="text-ui-warning break-words">
                  {error}
                </p>
              )}
              <section className="space-y-3" aria-labelledby={`${titleId}-brushes`}>
                <SectionHeader
                  id={`${titleId}-brushes`}
                  title={t('Brushes')}
                  keys={isScanning ? [] : allItems.map((item) => item.key)}
                  onSelect={select}
                />
                {renderBrushes()}
                {allItems.length > 0 && !isScanning && (
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isReplacing}
                      onChange={(e) => setIsReplacing(e.target.checked)}
                    />
                    <span>{t('Replace brushes that are already there')}</span>
                  </label>
                )}
              </section>
              {(isScanningFonts || fontScan) && (
                <section className="space-y-3" aria-labelledby={`${titleId}-fonts`}>
                  <SectionHeader
                    id={`${titleId}-fonts`}
                    title={t('Fonts')}
                    keys={fontItems.map((item) => item.key)}
                    onSelect={select}
                  />
                  {renderFonts()}
                </section>
              )}
            </>
          )}
          {progress && (
            <div className="space-y-2">
              <p className="break-words">{progress.text}</p>
              <progress
                className="w-full"
                aria-label={t('Import from Clip Studio')}
                value={progress.done}
                max={progress.total}
              />
            </div>
          )}
          {step === 'report' && report && renderReport(report)}
        </div>

        <div className="px-4 py-2 bg-ui-header border-t border-ui-subtle flex flex-wrap items-center justify-end gap-2 shrink-0">
          {step === 'report' && (
            <button type="button" className={BUTTON} onClick={() => setReport(null)}>
              {t('Back')}
            </button>
          )}
          <button type="button" className={BUTTON} onClick={dismiss}>
            {step === 'report' ? t('Close') : t('Cancel')}
          </button>
          {step === 'list' && (
            <button
              type="button"
              className={PRIMARY_BUTTON}
              disabled={isBusy || chosen === 0}
              onClick={() => void startImport()}
            >
              {t('Import')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
