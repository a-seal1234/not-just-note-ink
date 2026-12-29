import React, { useState } from 'react';
import { X, Plus, File } from 'lucide-react';
import { DocumentTab } from '../types/editor';
import { ThemePreset } from '../types/settings';
import { isImeComposing, useI18n } from '../i18n';
import { findPageIndexOfDocument, useProjectStore } from '../stores/useProjectStore';
import { pageNumber } from '../utils/projectLayout';

export interface DocumentTabBarProps {
  documents: DocumentTab[];
  activeDocumentId: string | null;
  onSelectDocument: (id: string) => void;
  onCloseDocument: (id: string) => void;
  onNewDocument: () => void;
  onRenameDocument?: (id: string, newName: string) => void;
  themePreset?: ThemePreset;
}

export const DocumentTabBar: React.FC<DocumentTabBarProps> = React.memo(({
  documents,
  activeDocumentId,
  onSelectDocument,
  onCloseDocument,
  onNewDocument,
  onRenameDocument,
  themePreset: _themePreset = 'modern',
}) => {
  const { t } = useI18n();
  const project = useProjectStore((s) => s.project);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState<string>('');

  const handleStartRename = (e: React.MouseEvent, doc: DocumentTab) => {
    e.stopPropagation();
    setEditingId(doc.id);
    setEditingName(doc.name.replace(/\*+$/, '').trim() || t('Untitled'));
  };

  const handleFinishRename = (id: string) => {
    const cleaned = editingName.replace(/\*+$/, '').trim();
    if (cleaned && onRenameDocument) {
      onRenameDocument(id, cleaned);
    }
    setEditingId(null);
  };

  return (
    <div
      data-testid="document-tab-bar"
      data-chrome-bar="tabs"
      data-theme-preset="modern"
      className="relative h-7 flex items-center px-1.5 select-none z-20 shrink-0 overflow-x-auto no-scrollbar bg-ui-header border-b border-ui-subtle"
    >
      <div className="flex items-center space-x-1 h-full py-0.5">
        {documents.map((doc) => {
          const isActive = doc.id === activeDocumentId;
          const isDirty = Boolean(doc.isDirty);
          const pageIndex = findPageIndexOfDocument(project, doc);
          const displayName =
            pageIndex >= 0
              ? `${project!.title} · ${t('Page {n}', { n: pageNumber(project!.pages, pageIndex) })}`
              : doc.name.replace(/\*+$/, '').trim() || t('Untitled');

          return (
            <div
              key={doc.id}
              onClick={() => onSelectDocument(doc.id)}
              onDoubleClick={(e) => handleStartRename(e, doc)}
              title={`${displayName}${isDirty ? ' *' : ''} (${doc.dimensions.width}×${doc.dimensions.height}px)`}
              className={`group relative h-full flex items-center space-x-1.5 px-2.5 rounded-ui-sm text-[11px] cursor-pointer transition-colors ${
                isActive
                  ? 'bg-ui-control text-ui-primary font-medium border border-ui-default'
                  : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover border border-transparent'
              }`}
            >
              <File
                className={`w-3 h-3 shrink-0 ${
                  isActive ? 'text-ui-accent' : 'text-ui-icon-muted'
                }`}
              />

              {editingId === doc.id ? (
                <input
                  type="text"
                  value={editingName}
                  onChange={(e) => setEditingName(e.target.value)}
                  onBlur={() => handleFinishRename(doc.id)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') handleFinishRename(doc.id);
                    if (e.key === 'Escape') setEditingId(null);
                  }}
                  autoFocus
                  onClick={(e) => e.stopPropagation()}
                  className="bg-ui-input text-ui-primary text-[11px] px-1 py-0.5 rounded-ui-xs outline-none border border-ui-focus w-28"
                />
              ) : (
                <span className="truncate max-w-[160px] tracking-normal">
                  {displayName}
                  {isDirty && (
                    <span
                      data-testid={`dirty-indicator-${doc.id}`}
                      className="ml-0.5 text-ui-accent font-bold"
                      title={t('Unsaved changes')}
                    >
                      *
                    </span>
                  )}
                </span>
              )}

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseDocument(doc.id);
                }}
                aria-label={t('Close {name}', { name: displayName })}
                title={t('Close file')}
                className={`p-0.5 rounded-ui-xs transition-colors cursor-pointer ${
                  isActive
                    ? 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
                    : 'text-transparent group-hover:text-ui-muted hover:!text-ui-primary hover:bg-ui-control-hover'
                }`}
              >
                <X className="w-3 h-3" />
              </button>

              {isActive && (
                <div className="absolute bottom-0 left-2 right-2 h-[2px] bg-ui-accent rounded-full" />
              )}
            </div>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onNewDocument}
        aria-label={t('New Document')}
        title={t('Create New File (Ctrl+N)')}
        className="ml-1 p-1 rounded-ui-sm transition-colors flex items-center justify-center shrink-0 cursor-pointer text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover"
      >
        <Plus className="w-3.5 h-3.5" />
      </button>
    </div>
  );
});

DocumentTabBar.displayName = 'DocumentTabBar';
