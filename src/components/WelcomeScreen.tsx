import React, { useEffect, useMemo, useState } from 'react';
import {
  Bug,
  FilePlus,
  FolderOpen,
  Globe,
  Plus,
  Search,
  Star,
  X,
} from 'lucide-react';
import { uiStoreActions, useUiStore } from '../stores';
import { isImeComposing, useI18n } from '../i18n';
import type { ResolvedLanguage } from '../i18n';
import type { CanvasColorMode, NewCanvasOptions } from '../types/editor';
import type { ChromeStyle, DensityPreset } from '../types/appearance';
import { ThemePreset } from '../types/settings';
import {
  RecentDocument,
  formatFileSize,
  loadRecentDocuments,
  permanentlyDeleteDocument,
  removeRecentDocument,
  toggleStarDocument,
} from '../utils/recentDocumentsManager';
import { DeleteDocumentModal } from './DeleteDocumentModal';
import { COMMUNITY_LINKS } from './SocialIcons';
import { GITHUB_ISSUES_URL, openExternalUrl } from '../utils/externalLinks';
// TASK-210 — web OPFS catalog: list/open/rename/delete saved documents, quota
// warning, and INKB backup export/import straight from the live web app.
import { webDocumentStorage } from '../utils/webStorage/webDocumentStorage';
import { isWebEngineMode } from '../utils/engineTransport';
import { NOTEBOOK_PRESETS } from '../utils/notebookModel';
import type { WebCatalogEntry, StorageEstimateInfo } from '../utils/webStorage/types';

export interface WelcomeQuickPreset {
  id: string;
  label: string;
  width: number;
  height: number;
  dpi: number;
  ratioLabel: string;
  colorMode: CanvasColorMode;
  defaultFrequency?: number;
  tag: string;
}

export const WELCOME_QUICK_PRESETS: readonly WelcomeQuickPreset[] = [
  {
    id: 'illustration-4k',
    label: 'Illustration 4K',
    width: 3840,
    height: 2160,
    dpi: 300,
    ratioLabel: '16:9',
    colorMode: 'color',
    tag: '16:9',
  },
  {
    id: 'manga-b4-600',
    label: 'Manga B4',
    width: 6071,
    height: 8598,
    dpi: 600,
    ratioLabel: 'B4',
    colorMode: 'monochrome',
    defaultFrequency: 60,
    tag: '600 DPI',
  },
  {
    id: 'webtoon-strip',
    label: 'Webtoon',
    width: 800,
    height: 1280,
    dpi: 150,
    ratioLabel: '5:8',
    colorMode: 'color',
    tag: '5:8',
  },
  {
    id: 'square-study',
    label: 'Square Study',
    width: 2048,
    height: 2048,
    dpi: 300,
    ratioLabel: '1:1',
    colorMode: 'color',
    tag: '1:1',
  },
] as const;

export const WELCOME_NOTEBOOK_QUICK_PRESETS: readonly WelcomeQuickPreset[] =
  NOTEBOOK_PRESETS.slice(0, 4).map((p) => ({
    id: p.id,
    label: p.name,
    width: p.width,
    height: p.height,
    dpi: p.defaultDpi,
    ratioLabel: p.ratioLabel,
    colorMode: 'color' as CanvasColorMode,
    tag: p.tag,
  }));

/** Order the language toggle cycles through (English → Spanish → Japanese → …). */
const LANGUAGE_CYCLE: readonly ResolvedLanguage[] = ['en', 'es', 'ja'];

/** Short badge shown on the toggle for each UI language. */
const LANGUAGE_SHORT_LABELS: Record<ResolvedLanguage, string> = {
  en: 'EN',
  es: 'ES',
  ja: '日本語',
};

/** Native name of each UI language. */
const LANGUAGE_NATIVE_LABELS: Record<ResolvedLanguage, string> = {
  en: 'English',
  es: 'Español',
  ja: '日本語',
};

interface WelcomeScreenProps {
  userName: string;
  onNewDocument: () => void;
  onCreateQuickCanvas?: (options: NewCanvasOptions) => void;
  onOpenFile: () => void;
  onSelectRecentDocument?: (doc: RecentDocument) => void;
  /** TASK-210 — open a stored OPFS document by id (web catalog). */
  onOpenSavedDocument?: (docId: string, title: string) => void;
  showToast: (msg: string) => void;
  themePreset?: ThemePreset;
}

/**
 * Home greeting variants. One is picked at random each time the Home screen mounts.
 * `named` is used when the user has set a display name, `plain` otherwise.
 * Every key here must exist in the es/ja workspace dictionaries.
 */
const GREETING_VARIANTS: readonly { named: string; plain: string }[] = [
  { named: 'Welcome back, {name}', plain: 'Welcome back' },
  { named: 'Good to see you, {name}', plain: 'Good to see you' },
  { named: 'Hello again, {name}', plain: 'Hello again' },
  { named: 'Ready to draw, {name}?', plain: 'Ready to draw?' },
  { named: "Let's make something, {name}", plain: "Let's make something" },
  { named: 'The canvas missed you, {name}', plain: 'The canvas missed you' },
];

function formatExtensionTag(doc: RecentDocument): string {
  const raw =
    doc.fileType ||
    (doc.title.includes('.') ? doc.title.slice(doc.title.lastIndexOf('.')) : '');
  const clean = raw.replace(/^\./, '').trim().toUpperCase();
  return clean || 'INK';
}

const DENSITY_LAYOUT: Record<
  DensityPreset,
  {
    containerPad: string;
    sectionGap: string;
    cardPad: string;
    gridGap: string;
  }
> = {
  compact: {
    containerPad: 'px-5 py-6',
    sectionGap: 'space-y-6',
    cardPad: 'p-2',
    gridGap: 'gap-2.5',
  },
  balanced: {
    containerPad: 'px-6 py-7',
    sectionGap: 'space-y-7',
    cardPad: 'p-2.5',
    gridGap: 'gap-3',
  },
  comfortable: {
    containerPad: 'px-8 py-9',
    sectionGap: 'space-y-8',
    cardPad: 'p-3',
    gridGap: 'gap-3.5',
  },
};

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({
  userName,
  onNewDocument,
  onCreateQuickCanvas,
  onOpenFile,
  onSelectRecentDocument,
  onOpenSavedDocument,
  showToast,
}) => {
  const { lang, t, td } = useI18n();
  const appearance = useUiStore((s) => s.appSettings.appearance);
  const density: DensityPreset = appearance.density ?? 'balanced';
  const chromeStyle: ChromeStyle = appearance.chromeStyle ?? 'hairline';
  const layout = DENSITY_LAYOUT[density] ?? DENSITY_LAYOUT.balanced;

  const [documents, setDocuments] = useState<RecentDocument[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [deleteTargetDoc, setDeleteTargetDoc] = useState<RecentDocument | null>(null);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState<boolean>(false);
  // TASK-210 — web OPFS catalog state (saved documents + storage quota).
  const isWebCatalog = isWebEngineMode();
  const [savedDocs, setSavedDocs] = useState<WebCatalogEntry[]>([]);
  const [quotaInfo, setQuotaInfo] = useState<StorageEstimateInfo | null>(null);
  const [greetingIndex] = useState<number>(() =>
    Math.floor(Math.random() * GREETING_VARIANTS.length)
  );
  // TASK-214 Slice 3 — quick-start mode switcher. Default 'canvas' keeps the
  // 1-click blank-note path byte-identical (Invariant 1); switching to
  // 'notebook' only changes the target format of the same 1-click action.
  const [quickMode, setQuickMode] = useState<'canvas' | 'notebook'>('canvas');

  useEffect(() => {
    let isMounted = true;
    loadRecentDocuments().then((docs) => {
      if (isMounted) setDocuments(docs);
    });
    return () => {
      isMounted = false;
    };
  }, []);

  const handleQuickStartPreset = (preset: WelcomeQuickPreset) => {
    if (!onCreateQuickCanvas) {
      onNewDocument();
      return;
    }
    onCreateQuickCanvas({
      name: td(preset.label),
      width: preset.width,
      height: preset.height,
      dpi: preset.dpi,
      aspectRatioPreset: preset.id,
      aspectRatioX: preset.width,
      aspectRatioY: preset.height,
      lockAspectRatio: false,
      backgroundColor: '#ffffff',
      colorMode: preset.colorMode,
      defaultFrequency: preset.defaultFrequency ?? 60,
      // TASK-214 — notebook quick-start stays 1-click (no extra steps).
      ...(quickMode === 'notebook'
        ? { mode: 'notebook' as const, pageTemplate: 'blank' as const }
        : {}),
    });
  };

  const handleToggleStar = async (doc: RecentDocument, e: React.MouseEvent) => {
    e.stopPropagation();
    const newStarred = await toggleStarDocument(doc.id);
    setDocuments((prev) =>
      prev.map((d) => (d.id === doc.id ? { ...d, isStarred: newStarred } : d))
    );
    showToast(
      newStarred
        ? t('Pinned "{title}"', { title: doc.title })
        : t('Unpinned "{title}"', { title: doc.title })
    );
  };

  const handleOpenDelete = (doc: RecentDocument, e: React.MouseEvent) => {
    e.stopPropagation();
    setDeleteTargetDoc(doc);
    setIsDeleteModalOpen(true);
  };

  const handleHideFromApp = async (doc: RecentDocument) => {
    setIsDeleteModalOpen(false);
    await removeRecentDocument(doc.id);
    setDocuments((prev) => prev.filter((d) => d.id !== doc.id));
    setDeleteTargetDoc(null);
    showToast(t('Removed "{title}"', { title: doc.title }));
  };

  const handlePermanentDelete = async (doc: RecentDocument) => {
    setIsDeleteModalOpen(false);
    const result = await permanentlyDeleteDocument(doc);
    setDocuments((prev) => prev.filter((d) => d.id !== doc.id));
    setDeleteTargetDoc(null);
    showToast(
      result.success ? t('Deleted "{title}"', { title: doc.title }) : t('Removed from list')
    );
  };

  // TASK-210 — load the OPFS catalog + storage-quota estimate on web.
  useEffect(() => {
    if (!isWebEngineMode()) return;
    let isMounted = true;
    const load = async () => {
      try {
        const [docs, est] = await Promise.all([
          webDocumentStorage.listDocuments(),
          webDocumentStorage.getEstimate(),
        ]);
        if (!isMounted) return;
        setSavedDocs(docs);
        setQuotaInfo(est);
      } catch {
        // catalog is best-effort; ignore load errors
      }
    };
    void load();
    return () => {
      isMounted = false;
    };
  }, []);

  const reloadSavedDocs = async () => {
    try {
      const [docs, est] = await Promise.all([
        webDocumentStorage.listDocuments(),
        webDocumentStorage.getEstimate(),
      ]);
      setSavedDocs(docs);
      setQuotaInfo(est);
    } catch {
      // best effort
    }
  };

  const handleOpenSaved = (doc: WebCatalogEntry) => {
    if (onOpenSavedDocument) {
      onOpenSavedDocument(doc.docId, doc.title);
    } else {
      showToast(t('Opening saved documents is not available here'));
    }
  };

  const handleRenameSaved = async (doc: WebCatalogEntry) => {
    const next = window.prompt(t('Rename document'), doc.title);
    if (next === null) return;
    const trimmed = next.trim();
    if (!trimmed || trimmed === doc.title) return;
    try {
      await webDocumentStorage.renameDocument(doc.docId, trimmed);
      await reloadSavedDocs();
      showToast(t('Renamed "{title}"', { title: trimmed }));
    } catch {
      showToast(t('Rename failed — the document may be open in another tab'));
    }
  };

  const handleDeleteSaved = async (doc: WebCatalogEntry) => {
    if (!window.confirm(t('Delete "{title}"? This cannot be undone.', { title: doc.title }))) {
      return;
    }
    try {
      await webDocumentStorage.deleteDocument(doc.docId);
      await reloadSavedDocs();
      showToast(t('Deleted "{title}"', { title: doc.title }));
    } catch {
      showToast(t('Delete failed'));
    }
  };

  const handleExportBackup = async (doc: WebCatalogEntry) => {
    try {
      const bytes = await webDocumentStorage.exportBundle(doc.docId);
      const blob = new Blob([bytes as unknown as BlobPart], {
        type: 'application/octet-stream',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${doc.title || doc.docId}.inkb`;
      a.click();
      URL.revokeObjectURL(url);
      showToast(t('Exported backup "{title}"', { title: doc.title }));
    } catch {
      showToast(t('Backup export failed'));
    }
  };

  const handleImportBackupClick = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.inkb,application/octet-stream';
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return;
      void (async () => {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const docId = await webDocumentStorage.importBundle(bytes);
          await reloadSavedDocs();
          showToast(t('Imported backup "{title}"', { title: docId }));
        } catch {
          showToast(t('Backup import failed — the file may be corrupt'));
        }
      })();
    };
    input.click();
  };

  const cleanQuery = searchQuery.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      documents.filter((doc) => {
        if (!cleanQuery) return true;
        return (
          doc.title.toLowerCase().includes(cleanQuery) ||
          doc.path.toLowerCase().includes(cleanQuery)
        );
      }),
    [cleanQuery, documents]
  );

  const starredDocs = useMemo(() => filtered.filter((d) => d.isStarred), [filtered]);
  const trimmedName = userName?.trim() || '';

  const surfaceCardChrome =
    chromeStyle === 'flat'
      ? 'bg-ui-panel border border-ui-subtle hover:border-ui-strong hover:bg-ui-control/55'
      : chromeStyle === 'islands'
        ? 'bg-ui-panel border border-ui-default hover:border-ui-strong hover:bg-ui-control/55 shadow-sm'
        : 'bg-ui-panel border border-ui-subtle hover:border-ui-strong hover:bg-ui-control/55';

  const headerBorderChrome =
    chromeStyle === 'flat' ? 'border-b border-ui-subtle' : 'border-b border-ui-default';

  const primaryBtnChrome =
    chromeStyle === 'islands'
      ? 'rounded-ui-md shadow-xs'
      : 'rounded-ui-sm';

  const secondaryBtnChrome =
    chromeStyle === 'flat'
      ? 'rounded-ui-sm bg-ui-control/85 hover:bg-ui-control-hover border border-ui-subtle hover:border-ui-default'
      : chromeStyle === 'islands'
        ? 'rounded-ui-md bg-ui-panel hover:bg-ui-control-hover border border-ui-default hover:border-ui-strong shadow-xs'
        : 'rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default hover:border-ui-strong';

  const socialGroupChrome =
    chromeStyle === 'flat'
      ? 'inline-flex items-center gap-0.5 pl-2 border-l border-ui-subtle shrink-0'
      : chromeStyle === 'islands'
        ? 'inline-flex items-center gap-1 shrink-0'
        : 'inline-flex items-center rounded-ui-sm bg-ui-panel border border-ui-default divide-x divide-ui-subtle overflow-hidden shrink-0';

  const socialItemChrome =
    chromeStyle === 'flat'
      ? 'ui-icon-stroke h-[var(--ui-control-height)] w-[var(--ui-control-height)] flex items-center justify-center rounded-ui-sm bg-transparent hover:bg-ui-control-hover text-ui-icon-muted hover:text-ui-primary transition-colors cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ui-focus'
      : chromeStyle === 'islands'
        ? 'ui-icon-stroke h-[var(--ui-control-height)] w-[var(--ui-control-height)] flex items-center justify-center rounded-ui-md bg-ui-panel hover:bg-ui-control-hover border border-ui-default hover:border-ui-strong shadow-xs text-ui-secondary hover:text-ui-primary transition-colors cursor-pointer focus:outline-none focus-visible:border-ui-focus'
        : 'ui-icon-stroke h-[calc(var(--ui-control-height)-2px)] w-[calc(var(--ui-control-height)-2px)] flex items-center justify-center bg-transparent hover:bg-ui-control-hover text-ui-secondary hover:text-ui-primary transition-colors cursor-pointer focus:outline-none focus-visible:bg-ui-control-hover focus-visible:text-ui-primary focus-visible:shadow-[inset_0_0_0_1px_var(--ui-border-focus)]';

  const socialIconSize = density === 'comfortable' ? 'w-4 h-4' : 'w-3.5 h-3.5';

  const footerChrome =
    chromeStyle === 'flat'
      ? 'border-t border-ui-subtle pt-3'
      : chromeStyle === 'islands'
        ? 'rounded-ui-md bg-ui-panel/85 border border-ui-default shadow-xs px-3 py-2'
        : 'border-t border-ui-default pt-3';

  const footerLinkChrome =
    chromeStyle === 'flat'
      ? 'ui-icon-stroke inline-flex items-center gap-1.5 px-1.5 py-1 rounded-ui-xs text-[10.5px] text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover/70 transition-colors cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-ui-focus'
      : chromeStyle === 'islands'
        ? 'ui-icon-stroke inline-flex items-center gap-1.5 px-2 py-1 rounded-ui-sm border border-transparent hover:border-ui-default text-[10.5px] text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer focus:outline-none focus-visible:border-ui-focus'
        : 'ui-icon-stroke inline-flex items-center gap-1.5 px-2 py-1 rounded-ui-xs border border-transparent hover:border-ui-subtle text-[10.5px] text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer focus:outline-none focus-visible:border-ui-focus';

  return (
    <div
      data-testid="welcome-atelier-hub"
      data-density={density}
      data-chrome-style={chromeStyle}
      className="flex-1 flex flex-col h-full bg-ui-void ui-drafting-grid text-ui-primary overflow-y-auto select-none"
    >
      {/* Crisp Atelier Top Bar */}
      <header className={`sticky top-0 z-20 bg-ui-header/95 ${headerBorderChrome} backdrop-blur-[4px]`}>
        <div className="max-w-5xl w-full mx-auto px-6 py-3 flex flex-wrap items-center justify-between gap-3">
          {/* Greeting */}
          <h1
            data-testid="welcome-greeting"
            className="min-w-0 text-[20px] font-semibold tracking-[-0.015em] text-ui-primary truncate leading-tight"
          >
            {trimmedName
              ? t(GREETING_VARIANTS[greetingIndex].named, { name: trimmedName })
              : t(GREETING_VARIANTS[greetingIndex].plain)}
          </h1>

          {/* Integrated Search + Primary Actions + Community Links */}
          <div className="flex flex-wrap items-center gap-2 flex-1 sm:flex-initial justify-end min-w-[240px]">
            <div className="relative flex-1 sm:w-52 md:w-60 min-w-[140px]">
              <Search className="w-3.5 h-3.5 text-ui-icon-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Escape' && searchQuery) {
                    setSearchQuery('');
                  }
                }}
                placeholder={t('Search projects...')}
                aria-label={t('Search recent documents')}
                className="w-full h-[var(--ui-control-height)] pl-8 pr-7 text-[11.5px] bg-ui-input border border-ui-subtle hover:border-ui-default focus:border-ui-focus rounded-ui-sm text-ui-primary placeholder:text-ui-muted transition-colors"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label={t('Clear search')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-ui-muted hover:text-ui-primary cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            <button
              type="button"
              data-testid="welcome-new-canvas-btn"
              onClick={onNewDocument}
              className={`ui-icon-stroke h-[var(--ui-control-height)] flex items-center gap-1.5 px-3 bg-ui-accent text-ui-accent-contrast text-[11.5px] font-medium transition-opacity hover:opacity-90 cursor-pointer shrink-0 ${primaryBtnChrome}`}
            >
              <FilePlus className="w-3.5 h-3.5" />
              <span>{t('New Canvas')}</span>
            </button>

            <button
              type="button"
              data-testid="welcome-open-file-btn"
              onClick={onOpenFile}
              className={`ui-icon-stroke h-[var(--ui-control-height)] flex items-center gap-1.5 px-3 text-[11.5px] font-medium text-ui-primary transition-colors cursor-pointer shrink-0 ${secondaryBtnChrome}`}
            >
              <FolderOpen className="w-3.5 h-3.5 text-ui-icon-muted" />
              <span>{t('Open File')}</span>
            </button>

            <button
              type="button"
              data-testid="welcome-language-toggle"
              onClick={() => {
                const next =
                  LANGUAGE_CYCLE[(LANGUAGE_CYCLE.indexOf(lang) + 1) % LANGUAGE_CYCLE.length];
                uiStoreActions.setLanguage(next);
                showToast(
                  t('Language changed to {lang}', { lang: LANGUAGE_NATIVE_LABELS[next] }, next)
                );
              }}
              title={`${LANGUAGE_NATIVE_LABELS[lang]} → ${LANGUAGE_NATIVE_LABELS[
                LANGUAGE_CYCLE[(LANGUAGE_CYCLE.indexOf(lang) + 1) % LANGUAGE_CYCLE.length]
              ]}`}
              aria-label={`${LANGUAGE_NATIVE_LABELS[lang]} → ${LANGUAGE_NATIVE_LABELS[
                LANGUAGE_CYCLE[(LANGUAGE_CYCLE.indexOf(lang) + 1) % LANGUAGE_CYCLE.length]
              ]}`}
              className={`ui-icon-stroke h-[var(--ui-control-height)] flex items-center gap-1 px-2 text-[11px] font-medium text-ui-secondary hover:text-ui-primary transition-colors cursor-pointer shrink-0 ${secondaryBtnChrome}`}
            >
              <Globe className="w-3.5 h-3.5 text-ui-icon-muted" />
              <span>
                {
                  LANGUAGE_SHORT_LABELS[
                    LANGUAGE_CYCLE[(LANGUAGE_CYCLE.indexOf(lang) + 1) % LANGUAGE_CYCLE.length]
                  ]
                }
              </span>
            </button>

            <nav
              aria-label={t('Community and project links')}
              data-testid="welcome-social-links"
              data-chrome-style={chromeStyle}
              className={socialGroupChrome}
            >
              {COMMUNITY_LINKS.map((link) => (
                <a
                  key={link.id}
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid={`welcome-social-${link.id}`}
                  onClick={(e) => {
                    e.preventDefault();
                    void openExternalUrl(link.url);
                  }}
                  title={td(link.title)}
                  aria-label={td(link.title)}
                  className={socialItemChrome}
                >
                  {link.renderIcon(socialIconSize)}
                </a>
              ))}
            </nav>
          </div>
        </div>
      </header>

      {/* Main Atelier Content */}
      <main className={`max-w-5xl w-full mx-auto flex-1 flex flex-col ${layout.containerPad} ${layout.sectionGap}`}>
        {/* 1. Quick-Start Canvas Strip */}
        <section aria-label={t('Quick-Start Canvases')} className="space-y-2.5">
          <div className="flex items-center justify-between border-b border-ui-subtle pb-1.5 gap-2">
            <h2 className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-ui-muted">
              {quickMode === 'notebook'
                ? t('Quick-Start Notebooks')
                : t('Quick-Start Sheets')}
            </h2>
            <div className="flex items-center gap-2">
              {/* TASK-214 Slice 3 — Canvas vs Notebook target for the 1-click
                  strip. Canvas remains the default (Invariant 1). */}
              <div
                className="inline-flex bg-ui-input border border-ui-subtle p-0.5 rounded-ui-sm gap-0.5"
                role="tablist"
                aria-label={t('Quick-start mode')}
                data-testid="welcome-quick-mode-switcher"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={quickMode === 'canvas'}
                  data-testid="welcome-mode-canvas"
                  onClick={() => setQuickMode('canvas')}
                  className={`px-1.5 py-0.5 rounded-ui-xs text-[9.5px] transition-colors cursor-pointer ${
                    quickMode === 'canvas'
                      ? 'bg-ui-control-active text-ui-primary font-medium'
                      : 'text-ui-muted hover:text-ui-primary'
                  }`}
                >
                  {t('Canvas')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={quickMode === 'notebook'}
                  data-testid="welcome-mode-notebook"
                  onClick={() => setQuickMode('notebook')}
                  className={`px-1.5 py-0.5 rounded-ui-xs text-[9.5px] transition-colors cursor-pointer ${
                    quickMode === 'notebook'
                      ? 'bg-ui-control-active text-ui-primary font-medium'
                      : 'text-ui-muted hover:text-ui-primary'
                  }`}
                >
                  {t('Notebook')}
                </button>
              </div>
              <span className="text-[10px] font-ui-mono tabular-nums text-ui-muted">
                {quickMode === 'notebook' ? t('1-click notebook') : t('1-click canvas')}
              </span>
            </div>
          </div>

          <div
            data-testid="welcome-quick-start-strip"
            className={`grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 ${layout.gridGap}`}
          >
            {(quickMode === 'notebook' ? WELCOME_NOTEBOOK_QUICK_PRESETS : WELCOME_QUICK_PRESETS).map((preset) => {
              const isLandscape = preset.width > preset.height;
              const isSquare = preset.width === preset.height;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`welcome-preset-${preset.id}`}
                  onClick={() => handleQuickStartPreset(preset)}
                  className={`group flex flex-col text-left rounded-ui-md transition-colors cursor-pointer ${layout.cardPad} ${surfaceCardChrome}`}
                >
                  {/* Proportional Sheet Schematic */}
                  <div className="w-full h-14 rounded-ui-xs bg-ui-input/80 border border-ui-subtle flex items-center justify-center p-2 mb-2 relative overflow-hidden">
                    <div
                      style={{
                        aspectRatio: `${preset.width} / ${preset.height}`,
                        width: isLandscape ? '66%' : isSquare ? '36px' : 'auto',
                        height: isLandscape ? 'auto' : '38px',
                      }}
                      className="max-w-full max-h-full bg-ui-elevated/90 border border-ui-strong/75 group-hover:border-ui-accent rounded-[1.5px] relative flex items-center justify-center transition-colors"
                    >
                      {preset.colorMode === 'monochrome' && (
                        <span
                          aria-hidden="true"
                          className="absolute inset-[3px] border border-dashed border-ui-muted/60"
                        />
                      )}
                    </div>
                    <span className="absolute bottom-1 right-1.5 text-[8.5px] font-ui-mono tabular-nums text-ui-muted">
                      {preset.tag}
                    </span>
                  </div>

                  {/* Title & Exact Technical Spec */}
                  <div className="text-[11.5px] font-medium text-ui-primary truncate leading-tight">
                    {td(preset.label)}
                  </div>
                  <div className="text-[10px] font-ui-mono tabular-nums text-ui-muted mt-0.5 truncate">
                    {preset.width} × {preset.height} · {preset.dpi}dpi
                  </div>
                </button>
              );
            })}

            {/* Custom Canvas Tile */}
            <button
              type="button"
              data-testid="welcome-preset-custom"
              onClick={onNewDocument}
              className={`group flex flex-col text-left rounded-ui-md transition-colors cursor-pointer ${layout.cardPad} ${surfaceCardChrome}`}
            >
              <div className="w-full h-14 rounded-ui-xs bg-ui-input/60 border border-dashed border-ui-default group-hover:border-ui-accent/70 flex items-center justify-center p-2 mb-2 transition-colors">
                <div className="w-7 h-7 rounded-ui-xs border border-ui-subtle group-hover:border-ui-accent/60 bg-ui-panel flex items-center justify-center text-ui-icon-muted group-hover:text-ui-accent transition-colors">
                  <Plus className="w-3.5 h-3.5" />
                </div>
              </div>
              <div className="text-[11.5px] font-medium text-ui-primary truncate leading-tight">
                {t('Custom...')}
              </div>
              <div className="text-[10px] font-ui-mono tabular-nums text-ui-muted mt-0.5 truncate">
                {t('Size, DPI & mode')}
              </div>
            </button>
          </div>
        </section>

        {/* 2. Pinned / Starred Projects */}
        {starredDocs.length > 0 && (
          <section aria-label={t('Pinned Projects')} className="space-y-2.5">
            <div className="flex items-center justify-between border-b border-ui-subtle pb-1.5">
              <div className="flex items-center gap-1.5">
                <Star className="w-3 h-3 text-ui-warning fill-current" />
                <h2 className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-ui-muted">
                  {t('Pinned')}
                </h2>
              </div>
              <span className="text-[10px] font-ui-mono tabular-nums text-ui-muted">
                {starredDocs.length}
              </span>
            </div>
            <div className={`grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 ${layout.gridGap}`}>
              {starredDocs.map((doc) => (
                <DocCard
                  key={`starred-${doc.id}`}
                  doc={doc}
                  cardPad={layout.cardPad}
                  surfaceClass={surfaceCardChrome}
                  onSelect={() =>
                    onSelectRecentDocument ? onSelectRecentDocument(doc) : onOpenFile()
                  }
                  onToggleStar={(e) => handleToggleStar(doc, e)}
                  onDelete={(e) => handleOpenDelete(doc, e)}
                />
              ))}
            </div>
          </section>
        )}

        {/* 3. Recent Projects Gallery */}
        <section aria-label={t('Recent Projects')} className="space-y-2.5 flex-1 flex flex-col">
          <div className="flex items-center justify-between border-b border-ui-subtle pb-1.5">
            <h2 className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-ui-muted">
              {t('Recent Projects')}
            </h2>
            <span className="text-[10px] font-ui-mono tabular-nums text-ui-muted">
              {filtered.length === 1
                ? t('{n} file', { n: filtered.length })
                : t('{n} files', { n: filtered.length })}
            </span>
          </div>

          {filtered.length === 0 ? (
            <div
              data-testid="welcome-empty-state"
              className="bg-ui-panel/90 border border-ui-subtle rounded-ui-md px-6 py-10 flex flex-col items-center justify-center text-center"
            >
              <div className="w-11 h-12 rounded-ui-xs bg-ui-input border border-ui-default flex flex-col items-center justify-center gap-1 mb-3">
                <span className="w-5 h-px bg-ui-strong" />
                <span className="w-6 h-px bg-ui-default" />
                <span className="w-4 h-px bg-ui-subtle" />
              </div>
              <p className="text-xs font-medium text-ui-primary">
                {cleanQuery
                  ? t('No projects matching "{query}"', { query: searchQuery.trim() })
                  : t('Your drafting table is clear')}
              </p>
              <p className="text-[11px] text-ui-muted mt-1 max-w-sm">
                {cleanQuery
                  ? t('Try a different filename or clear the search filter.')
                  : t('Pick a quick-start sheet above or open an existing .ink, .psd, or image file.')}
              </p>
              <div className="flex items-center gap-2 mt-4">
                {cleanQuery ? (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="h-[var(--ui-control-height)] px-3 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[11px] text-ui-primary transition-colors cursor-pointer"
                  >
                    {t('Clear Filter')}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={onNewDocument}
                      className="h-[var(--ui-control-height)] flex items-center gap-1.5 px-3 rounded-ui-sm bg-ui-accent text-ui-accent-contrast text-[11px] font-medium hover:opacity-90 transition-opacity cursor-pointer"
                    >
                      <FilePlus className="w-3.5 h-3.5" />
                      <span>{t('New Canvas')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={onOpenFile}
                      className="h-[var(--ui-control-height)] flex items-center gap-1.5 px-3 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[11px] text-ui-primary transition-colors cursor-pointer"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-ui-icon-muted" />
                      <span>{t('Open File')}</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : (
            <div className={`grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 ${layout.gridGap}`}>
              {filtered.map((doc) => (
                <DocCard
                  key={`recent-${doc.id}`}
                  doc={doc}
                  cardPad={layout.cardPad}
                  surfaceClass={surfaceCardChrome}
                  onSelect={() =>
                    onSelectRecentDocument ? onSelectRecentDocument(doc) : onOpenFile()
                  }
                  onToggleStar={(e) => handleToggleStar(doc, e)}
                  onDelete={(e) => handleOpenDelete(doc, e)}
                />
              ))}
            </div>
          )}
        </section>

        {/* TASK-210 — 4. Saved Documents (web OPFS catalog) */}
        {isWebCatalog && (
          <section
            aria-label={t('Saved Documents')}
            data-testid="welcome-saved-docs"
            className="space-y-2.5"
          >
            <div className="flex items-center justify-between border-b border-ui-subtle pb-1.5">
              <h2 className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-ui-muted">
                {t('Saved Documents')}
              </h2>
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-ui-mono tabular-nums text-ui-muted">
                  {savedDocs.length === 1
                    ? t('{n} file', { n: savedDocs.length })
                    : t('{n} files', { n: savedDocs.length })}
                </span>
                <button
                  type="button"
                  onClick={handleImportBackupClick}
                  className="h-[var(--ui-control-height)] px-2.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[11px] text-ui-primary transition-colors cursor-pointer"
                >
                  {t('Import Backup')}
                </button>
              </div>
            </div>

            {quotaInfo?.warn && (
              <div
                role="alert"
                data-testid="welcome-quota-warning"
                className="rounded-ui-sm border border-ui-subtle bg-ui-panel/90 px-3 py-2 text-[11px] text-ui-primary"
              >
                {t('Storage is {pct}% full — consider exporting a backup.', {
                  pct: Math.round((quotaInfo.usage / (quotaInfo.quota || 1)) * 100),
                })}
              </div>
            )}

            {savedDocs.length === 0 ? (
              <p className="text-[11px] text-ui-muted px-1">
                {t('No saved documents yet — create or open one and it will be kept here.')}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {savedDocs.map((doc) => (
                  <li
                    key={doc.docId}
                    className="flex items-center gap-1.5 rounded-ui-sm border border-ui-subtle bg-ui-panel/90 px-2.5 py-1.5"
                  >
                    <button
                      type="button"
                      onClick={() => handleOpenSaved(doc)}
                      className="flex-1 min-w-0 text-left cursor-pointer"
                    >
                      <span className="block truncate text-[12px] font-medium text-ui-primary">
                        {doc.title}
                      </span>
                      <span className="block text-[10px] font-ui-mono text-ui-muted">
                        {new Date(doc.updatedAt).toLocaleDateString()}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRenameSaved(doc)}
                      aria-label={t('Rename')}
                      className="h-7 px-2 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-primary transition-colors cursor-pointer"
                    >
                      {t('Rename')}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExportBackup(doc)}
                      aria-label={t('Export Backup')}
                      className="h-7 px-2 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-primary transition-colors cursor-pointer"
                    >
                      {t('Backup')}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteSaved(doc)}
                      aria-label={t('Delete')}
                      className="h-7 px-2 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-primary transition-colors cursor-pointer"
                    >
                      {t('Delete')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {/* Quiet Atelier Community Footer */}
        <footer
          data-testid="welcome-community-footer"
          data-chrome-style={chromeStyle}
          className={`mt-auto flex flex-wrap items-center justify-between gap-2 ${footerChrome}`}
        >
          <span className="text-[10px] font-ui-mono text-ui-muted">
            {t('Ink Studio · Free & Open Source')}
          </span>
          <nav
            aria-label={t('Community and support links')}
            className="flex flex-wrap items-center gap-1"
          >
            {COMMUNITY_LINKS.map((link) => (
              <a
                key={`footer-${link.id}`}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                data-testid={`welcome-footer-${link.id}`}
                onClick={(e) => {
                  e.preventDefault();
                  void openExternalUrl(link.url);
                }}
                title={td(link.title)}
                className={footerLinkChrome}
              >
                {link.renderIcon('w-3 h-3 shrink-0')}
                <span>{td(link.label)}</span>
              </a>
            ))}
            <a
              href={GITHUB_ISSUES_URL}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="welcome-footer-issues"
              onClick={(e) => {
                e.preventDefault();
                void openExternalUrl(GITHUB_ISSUES_URL);
              }}
              title={t('Report a bug or request a feature on GitHub')}
              className={footerLinkChrome}
            >
              <Bug className="w-3 h-3 shrink-0" />
              <span>{t('Issues')}</span>
            </a>
          </nav>
        </footer>
      </main>

      <DeleteDocumentModal
        isOpen={isDeleteModalOpen}
        document={deleteTargetDoc}
        onClose={() => {
          setIsDeleteModalOpen(false);
          setDeleteTargetDoc(null);
        }}
        onHideFromApp={handleHideFromApp}
        onPermanentlyDelete={handlePermanentDelete}
      />
    </div>
  );
};

interface DocCardProps {
  doc: RecentDocument;
  cardPad: string;
  surfaceClass: string;
  onSelect: () => void;
  onToggleStar: (e: React.MouseEvent) => void;
  onDelete: (e: React.MouseEvent) => void;
}

const DocCard: React.FC<DocCardProps> = ({
  doc,
  cardPad,
  surfaceClass,
  onSelect,
  onToggleStar,
  onDelete,
}) => {
  const { t, formatRelativeTime } = useI18n();
  const extTag = formatExtensionTag(doc);
  const dateLabel = formatRelativeTime(doc.lastOpened);
  const hasDimensions =
    typeof doc.width === 'number' &&
    doc.width > 0 &&
    typeof doc.height === 'number' &&
    doc.height > 0;

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      className={`group relative flex flex-col rounded-ui-md cursor-pointer transition-colors focus:outline-none focus-visible:border-ui-focus ${cardPad} ${surfaceClass}`}
      title={doc.path ? `${doc.title} — ${doc.path}` : doc.title}
    >
      {/* Aspect-Aware Framed Thumbnail Stage */}
      <div className="relative aspect-[4/3] bg-ui-void ui-layer-thumb-checker border border-ui-subtle overflow-hidden flex items-center justify-center rounded-ui-sm p-2 mb-2">
        {doc.coverUrl ? (
          <img
            src={doc.coverUrl}
            alt={doc.title}
            draggable={false}
            className="max-w-full max-h-full object-contain rounded-[1.5px] border border-ui-default/70 bg-white select-none pointer-events-none"
          />
        ) : (
          <div
            style={
              hasDimensions
                ? { aspectRatio: `${doc.width} / ${doc.height}` }
                : undefined
            }
            className="h-4/5 max-w-[82%] aspect-[3/4] bg-ui-elevated border border-ui-default rounded-[2px] flex items-center justify-center"
          >
            <span className="text-[9.5px] font-ui-mono tracking-wider text-ui-muted">
              {extTag}
            </span>
          </div>
        )}

        {/* Format Chip bottom-left */}
        <span className="pointer-events-none absolute bottom-1.5 left-1.5 px-1 py-px rounded-ui-xs bg-ui-floating border border-ui-subtle text-[8.5px] font-ui-mono tracking-wider text-ui-secondary">
          {extTag}
        </span>

        {/* Pin & Remove Controls top-right */}
        <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
          <button
            type="button"
            onClick={onToggleStar}
            title={
              doc.isStarred
                ? t('Unpin {title}', { title: doc.title })
                : t('Pin {title}', { title: doc.title })
            }
            aria-label={
              doc.isStarred
                ? t('Unpin {title}', { title: doc.title })
                : t('Pin {title}', { title: doc.title })
            }
            aria-pressed={doc.isStarred}
            className={`w-5 h-5 rounded-ui-xs bg-ui-floating border border-ui-subtle flex items-center justify-center cursor-pointer transition-opacity ${
              doc.isStarred
                ? 'text-ui-warning opacity-100'
                : 'text-ui-muted opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-ui-warning'
            }`}
          >
            <Star className={`w-3 h-3 ${doc.isStarred ? 'fill-current' : ''}`} />
          </button>
          <button
            type="button"
            onClick={onDelete}
            title={t('Remove {title}', { title: doc.title })}
            aria-label={t('Remove {title}', { title: doc.title })}
            className="w-5 h-5 rounded-ui-xs bg-ui-floating border border-ui-subtle text-ui-muted hover:text-ui-danger flex items-center justify-center opacity-0 group-hover:opacity-100 focus:opacity-100 cursor-pointer transition-opacity"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      </div>

      {/* Title & Tabular Metadata Row */}
      <div className="text-[11.5px] font-medium text-ui-primary truncate leading-tight">
        {doc.title}
      </div>
      <div className="flex items-center justify-between gap-2 text-[10px] font-ui-mono tabular-nums text-ui-muted mt-1">
        <span className="truncate">
          {hasDimensions
            ? `${doc.width}×${doc.height} · ${formatFileSize(doc.size)}`
            : formatFileSize(doc.size)}
        </span>
        {dateLabel && <span className="shrink-0">{dateLabel}</span>}
      </div>
    </div>
  );
};
