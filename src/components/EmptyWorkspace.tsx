import React from 'react';
import { FilePlus, FolderOpen } from 'lucide-react';
import { useI18n } from '../i18n';
import { useProjectStore } from '../stores/useProjectStore';
import { PagesPanel } from './PagesPanel';

interface EmptyWorkspaceProps {
  onNewDocument: () => void;
  onOpenFile: () => void;
}

/**
 * Shown in the Workspace view when no document is open: a quiet placeholder
 * in place of the canvas, instead of forcing the New Canvas dialog. Keeps the pages of an open
 * comic project in reach.
 */
export const EmptyWorkspace: React.FC<EmptyWorkspaceProps> = ({ onNewDocument, onOpenFile }) => {
  const { t } = useI18n();
  const hasProject = useProjectStore((s) => s.project !== null);

  const placeholder = (
    <div
      data-testid="empty-workspace"
      className="flex-1 flex flex-col items-center justify-center h-full bg-ui-void text-ui-primary select-none px-6 text-center"
    >
      <h2 className="text-[22px] font-semibold tracking-[-0.015em] text-ui-primary">
        {t('No canvas open')}
      </h2>
      <p className="text-[13px] text-ui-muted mt-2 max-w-sm">
        {t('Start a new canvas or open a file to begin drawing.')}
      </p>
      <div className="flex items-center gap-2 mt-6">
        <button
          type="button"
          data-testid="empty-workspace-new-btn"
          onClick={onNewDocument}
          className="ui-icon-stroke h-8 flex items-center gap-1.5 px-4 rounded-ui-sm bg-ui-accent text-ui-accent-contrast text-[12px] font-medium hover:opacity-90 transition-opacity cursor-pointer"
        >
          <FilePlus className="w-3.5 h-3.5" />
          <span>{t('New Canvas')}</span>
        </button>
        <button
          type="button"
          data-testid="empty-workspace-open-btn"
          onClick={onOpenFile}
          className="ui-icon-stroke h-8 flex items-center gap-1.5 px-4 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default hover:border-ui-strong text-[12px] font-medium text-ui-primary transition-colors cursor-pointer"
        >
          <FolderOpen className="w-3.5 h-3.5 text-ui-icon-muted" />
          <span>{t('Open File')}</span>
        </button>
      </div>
    </div>
  );
  if (!hasProject) return placeholder;
  return (
    <>
      {placeholder}
      <div className="w-[280px] shrink-0 h-full overflow-hidden">
        <PagesPanel onOpenFile={onOpenFile} />
      </div>
    </>
  );
};
