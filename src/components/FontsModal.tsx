import React, { useEffect, useRef, useState } from 'react';
import { FolderPlus, Trash2, Type, X } from 'lucide-react';
import { usePrivateFonts } from '../hooks/usePrivateFonts';
import { isImeComposing, t, useI18n } from '../i18n';
import { uiStoreActions } from '../stores/useUiStore';
import {
  addPrivateFontFiles,
  removePrivateFont,
  type AddFontResult,
  type PrivateFont,
  type PrivateFontError,
} from '../utils/privateFonts';

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const familyNames = (font: PrivateFont) => [...new Set(font.faces.map((f) => f.family))].join(', ');

export function describeFontError(error: PrivateFontError | null): string {
  switch (error) {
    case 'invalid':
      return t('Not a usable .ttf, .otf, .ttc or .otc font');
    case 'too-large':
      return t('Larger than 100 MB');
    case 'too-many':
      return t('No more than 1000 font files can be added');
    case 'duplicate':
      return t('Already added');
    case 'installed':
      return t('This font family is installed on this computer already');
    case 'unusable':
      return t('The app cannot draw with this font');
    default:
      return t('The file could not be read or saved');
  }
}

/** Fonts that only Ink Studio uses: add files, see and remove them. */
export const FontsModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { t } = useI18n();
  const fonts = usePrivateFonts();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isAdding, setIsAdding] = useState(false);
  const [failed, setFailed] = useState<AddFontResult[]>([]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isImeComposing(e)) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const handleFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setIsAdding(true);
    const results = await addPrivateFontFiles(files);
    setIsAdding(false);
    setFailed(results.filter((r) => r.error));
    const count = results.filter((r) => r.font).length;
    if (count > 0) uiStoreActions.showToast(t('Font files added: {count}', { count }));
  };

  const handleRemove = async (font: PrivateFont) => {
    const name = familyNames(font);
    const isConfirmed = await uiStoreActions.confirmDialog({
      variant: 'danger',
      title: t('Remove font'),
      message: t('Remove "{name}" from Ink Studio?', { name }),
      detail: t('Text layers keep their look until they are edited.'),
      confirmLabel: t('Remove'),
    });
    if (!isConfirmed) return;
    try {
      await removePrivateFont(font.id);
    } catch (err) {
      console.warn('[Fonts] Removing failed:', err);
      uiStoreActions.showToast(t('The font could not be removed'));
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="fonts-modal-title"
      data-testid="fonts-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-ui-overlay p-4 select-none"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-ui-panel rounded-ui-lg shadow-ui-popover w-full max-w-md max-h-[85vh] flex flex-col overflow-hidden text-xs text-ui-primary border border-ui-default"
      >
        <div className="h-10 px-4 flex items-center justify-between bg-ui-header border-b border-ui-subtle shrink-0">
          <div className="flex items-center gap-2">
            <Type className="w-3.5 h-3.5 text-ui-accent" />
            <span id="fonts-modal-title" className="text-xs font-medium text-ui-primary">
              {t('Fonts in Ink Studio')}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-6 h-6 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
            title={t('Close (Esc)')}
            aria-label={t('Close (Esc)')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="p-4 space-y-3 overflow-y-auto min-h-0">
          <p className="text-[11px] text-ui-secondary leading-relaxed">
            {t('Ink Studio keeps its own copy of these fonts. They are not installed on the computer and other programs do not see them. Check that the license of a font allows this use.')}
          </p>

          {fonts.length === 0 ? (
            <p className="text-[11px] text-ui-muted">{t('No fonts added yet.')}</p>
          ) : (
            <ul className="border border-ui-subtle rounded-ui-sm divide-y divide-ui-subtle">
              {fonts.map((font) => (
                <li key={font.id} data-testid="private-font" className="px-2.5 py-1.5 flex items-center gap-2">
                  <span className="flex-1 min-w-0">
                    <span className="block truncate" title={familyNames(font)}>
                      {familyNames(font)}
                    </span>
                    {font.faces.every((f) => f.installed) && (
                      <span className="block text-[10px] text-ui-muted">
                        {t('Not used: this family is installed on this computer now')}
                      </span>
                    )}
                  </span>
                  <span className="text-[10px] text-ui-muted shrink-0">
                    {font.faces[0].weight.replace(' ', '-')}
                    {font.faces[0].stretch === '100%' ? '' : ` / ${font.faces[0].stretch.replace(' ', '-')}`}
                    {font.faces[0].italic ? ` ${t('Italic')}` : ''} · {formatSize(font.size)}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleRemove(font)}
                    title={t('Remove font')}
                    aria-label={t('Remove font')}
                    className="w-6 h-6 rounded-ui-xs inline-flex items-center justify-center text-ui-muted hover:text-ui-danger hover:bg-ui-control-hover cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {failed.length > 0 && (
            <div role="alert" className="text-[11px] space-y-1">
              <p className="text-ui-secondary">{t('Not added:')}</p>
              <ul className="space-y-0.5 text-ui-muted max-h-40 overflow-y-auto">
                {failed.map((f, i) => (
                  <li key={i} className="break-words">
                    {f.name}: {describeFontError(f.error)}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <div className="px-4 py-2.5 bg-ui-header flex items-center justify-between gap-3 border-t border-ui-subtle">
          <input
            ref={inputRef}
            type="file"
            multiple
            accept=".ttf,.otf,.ttc,.otc"
            className="hidden"
            data-testid="font-files-input"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              // The same file can be chosen again
              e.target.value = '';
              void handleFiles(files);
            }}
          />
          <button
            type="button"
            disabled={isAdding}
            onClick={() => inputRef.current?.click()}
            className="px-3 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default text-ui-primary inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <FolderPlus className="w-3.5 h-3.5" />
            {isAdding ? t('Adding fonts...') : t('Add font files...')}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast hover:opacity-90 font-medium transition-opacity cursor-pointer"
          >
            {t('Close')}
          </button>
        </div>
      </div>
    </div>
  );
};
