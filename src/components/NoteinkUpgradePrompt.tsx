/**
 * TASK-214 Slice 3 — one-way `.ink` → `.noteink` upgrade prompt.
 *
 * DESIGN.md Rev. 2 §1.2: a `.ink` (ink-v2) document stays `.ink` until the
 * user adds page 2 or a `PdfLinked` layer. At that point the save target
 * switches to `.noteink` — but the switch is EXPLICIT and user-prompted;
 * existing `.ink` files are never silently upgraded.
 *
 * The prompt offers two choices:
 *   - "Save as .noteink" → accepts the one-way switch (the document's
 *     container format flips to noteink-v1; actual `.noteink` serialization
 *     lands with the engine slices — TASK-214 Slice 1).
 *   - "Keep .ink" → dismisses; the document keeps saving as `.ink` until the
 *     user adds another notebook-only feature (re-prompt is suppressed for
 *     the current feature set, never nagging twice per document).
 */

import React from 'react';
import { ArrowRight, X } from 'lucide-react';
import { useI18n } from '../i18n';

export interface NoteinkUpgradePromptProps {
  open: boolean;
  /** Why the prompt is shown (page 2 added vs PdfLinked layer added). */
  trigger: 'page-2' | 'pdf-linked-layer' | null;
  documentName?: string;
  onAccept: () => void;
  onDismiss: () => void;
}

export const NoteinkUpgradePrompt: React.FC<NoteinkUpgradePromptProps> = ({
  open,
  trigger,
  documentName,
  onAccept,
  onDismiss,
}) => {
  const { t } = useI18n();

  if (!open) return null;

  const reason =
    trigger === 'pdf-linked-layer'
      ? t('This document now contains a linked PDF page (PdfLinked layer).')
      : t('This document now has more than one page.');

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="noteink-upgrade-title"
      data-testid="noteink-upgrade-prompt"
      data-trigger={trigger ?? undefined}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-ui-overlay p-4"
      onClick={onDismiss}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-ui-panel rounded-ui-lg shadow-ui-popover border border-ui-default w-full max-w-[420px] text-xs text-ui-primary"
      >
        {/* Header */}
        <div className="h-10 px-4 flex items-center justify-between bg-ui-header border-b border-ui-subtle">
          <h2
            id="noteink-upgrade-title"
            className="text-xs font-medium text-ui-primary"
          >
            {t('Switch to notebook format (.noteink)')}
          </h2>
          <button
            type="button"
            onClick={onDismiss}
            className="w-6 h-6 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
            title={t('Close')}
            aria-label={t('Close')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Body */}
        <div className="px-4 py-3 space-y-2">
          <p className="text-[11.5px] leading-snug text-ui-secondary">
            {reason}
            {documentName ? ` "${documentName}"` : ''}{' '}
            {t('Notebook features require the .noteink format.')}
          </p>
          <p className="text-[10.5px] leading-snug text-ui-muted">
            {t(
              'The switch is one-way: .noteink documents save with notebook pages and linked PDF sources. Your current .ink file is never modified in place.'
            )}
          </p>
        </div>

        {/* Footer */}
        <div className="h-12 px-4 flex items-center justify-end gap-2 bg-ui-header border-t border-ui-subtle">
          <button
            type="button"
            data-testid="noteink-upgrade-keep"
            onClick={onDismiss}
            className="px-3 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default text-ui-primary text-[11px] font-medium transition-colors cursor-pointer"
          >
            {t('Keep .ink')}
          </button>
          <button
            type="button"
            data-testid="noteink-upgrade-accept"
            onClick={onAccept}
            className="px-3 py-1.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast text-[11px] font-medium transition-opacity hover:opacity-90 cursor-pointer flex items-center gap-1.5"
          >
            <span>{t('Save as .noteink')}</span>
            <ArrowRight className="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  );
};