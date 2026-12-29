import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bug,
  Download,
  FilePlus,
  FolderOpen,
  Globe,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Star,
  Trash2,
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
// TASK-214 — OPFS Page-1 thumbnails as Recent Projects covers (pure helper;
// keeps the home screen free of capture/PDF deps).
import { bytesToDataUrl } from '../utils/dataUrl';
import { formatAppVersion, formatBuildInfoClipboard } from '../utils/buildInfo';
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

export type ProjectKind = 'notebook' | 'canvas';
export type ProjectFilter = 'all' | 'notebooks' | 'canvases';

export interface UnifiedProjectItem extends RecentDocument {
  source: 'opfs' | 'local';
  kind: ProjectKind;
  opfsEntry?: WebCatalogEntry;
}

function inferProjectKind(
  doc: Pick<RecentDocument, 'title' | 'fileType'>,
  opfsMeta?: Record<string, unknown> | null
): ProjectKind {
  if (opfsMeta && typeof opfsMeta === 'object') {
    if (opfsMeta.mode === 'notebook' || opfsMeta.kind === 'notebook') return 'notebook';
    if (opfsMeta.hasNotebook === true || opfsMeta.isNotebook === true) return 'notebook';
    if (opfsMeta.notebook != null && opfsMeta.notebook !== false) return 'notebook';
    if (typeof opfsMeta.pageCount === 'number' && opfsMeta.pageCount > 1) return 'notebook';
  }
  const ext = (
    doc.fileType ||
    (doc.title && doc.title.includes('.') ? doc.title.slice(doc.title.lastIndexOf('.')) : '')
  )
    .toLowerCase()
    .trim();
  if (ext === '.noteink' || ext === '.pdf') return 'notebook';
  return 'canvas';
}

/**
 * Unify OPFS saved documents and local recent projects into a single list:
 * - On Web (`isWebCatalog = true`), OPFS is the Source of Truth with NO history
 *   truncation (older OPFS files are never dropped).
 * - Deduplicates strictly by `docId` (`doc.id === opfs.docId`). When both sources
 *   contain the same id, OPFS title/updatedAt win while local thumbnail/dimensions/pin
 *   metadata are preserved.
 * - Sorted descending by `lastOpened` (`updatedAt` / `lastModified`).
 */
export function mergeProjectEntries(
  recentDocs: readonly RecentDocument[],
  opfsDocs: readonly WebCatalogEntry[],
  isWebCatalog: boolean
): UnifiedProjectItem[] {
  const recentById = new Map<string, RecentDocument>();
  for (const doc of recentDocs) {
    if (!doc?.id) continue;
    const existing = recentById.get(doc.id);
    if (!existing || (doc.lastOpened ?? 0) > (existing.lastOpened ?? 0)) {
      recentById.set(doc.id, doc);
    }
  }

  const unified = new Map<string, UnifiedProjectItem>();

  if (isWebCatalog) {
    for (const entry of opfsDocs) {
      if (!entry?.docId) continue;
      const recent = recentById.get(entry.docId);
      const meta = entry.meta ?? null;
      const metaWidth =
        typeof meta?.width === 'number' && meta.width > 0 ? meta.width : recent?.width;
      const metaHeight =
        typeof meta?.height === 'number' && meta.height > 0 ? meta.height : recent?.height;
      const metaDpi =
        typeof meta?.dpi === 'number' && meta.dpi > 0 ? meta.dpi : recent?.dpi;
      const metaSize =
        typeof meta?.size === 'number' && meta.size > 0
          ? meta.size
          : recent?.size ?? 0;
      const metaFileType =
        typeof meta?.fileType === 'string' && meta.fileType.trim()
          ? meta.fileType
          : recent?.fileType;
      const resolvedTitle = entry.title || recent?.title || entry.docId;
      const resolvedUpdatedAt = Math.max(entry.updatedAt ?? 0, recent?.lastOpened ?? 0);
      // TASK-214 — cover resolution: the localStorage recent entry wins; when
      // it has no cover (e.g. recent entries were cleared), fall back to the
      // OPFS Page-1 thumbnail stored with the catalog entry.
      const opfsCoverUrl =
        entry.thumbnail && entry.thumbnail.byteLength > 0
          ? bytesToDataUrl(entry.thumbnail, 'image/png')
          : undefined;
      const resolvedCoverUrl = recent?.coverUrl ?? opfsCoverUrl;

      unified.set(entry.docId, {
        id: entry.docId,
        title: resolvedTitle,
        path: recent?.path ?? '',
        size: metaSize,
        coverUrl: resolvedCoverUrl,
        lastOpened: resolvedUpdatedAt,
        isStarred: Boolean(recent?.isStarred),
        fileType: metaFileType,
        width: metaWidth,
        height: metaHeight,
        dpi: metaDpi,
        isSaved: true,
        handle: recent?.handle,
        source: 'opfs',
        kind: inferProjectKind({ title: resolvedTitle, fileType: metaFileType }, meta),
        opfsEntry: entry,
      });
    }
  }

  for (const [docId, doc] of recentById) {
    if (unified.has(docId)) continue;
    unified.set(docId, {
      ...doc,
      source: 'local',
      kind: inferProjectKind(doc),
    });
  }

  return Array.from(unified.values()).sort(
    (a, b) => (b.lastOpened ?? 0) - (a.lastOpened ?? 0)
  );
}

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
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>('all');
  const [openMenuDocId, setOpenMenuDocId] = useState<string | null>(null);
  const [deleteTargetDoc, setDeleteTargetDoc] = useState<RecentDocument | null>(null);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState<boolean>(false);
  // TASK-210 — web OPFS catalog state (merged into Recent Projects as Source of Truth).
  const isWebCatalog = isWebEngineMode();
  const [savedDocs, setSavedDocs] = useState<WebCatalogEntry[]>([]);
  const [quotaInfo, setQuotaInfo] = useState<StorageEstimateInfo | null>(null);
  const [greetingIndex] = useState<number>(() =>
    Math.floor(Math.random() * GREETING_VARIANTS.length)
  );
  // Automatic build version badge (footer corner) — click/tap copies the full
  // build info to the clipboard with a brief "Copied" feedback.
  const [buildInfoCopied, setBuildInfoCopied] = useState<boolean>(false);
  const handleCopyBuildInfo = () => {
    const text = formatBuildInfoClipboard();
    const done = () => {
      setBuildInfoCopied(true);
      window.setTimeout(() => setBuildInfoCopied(false), 1600);
    };
    const legacyCopy = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        // Clipboard unavailable — feedback still shows; copy is best-effort.
      }
    };
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => {
        legacyCopy();
        done();
      });
    } else {
      legacyCopy();
      done();
    }
  };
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

  const handleToggleStar = async (doc: UnifiedProjectItem, e: React.MouseEvent) => {
    e.stopPropagation();
    const newStarred = await toggleStarDocument(doc.id);
    setDocuments((prev) => {
      if (prev.some((d) => d.id === doc.id)) {
        return prev.map((d) => (d.id === doc.id ? { ...d, isStarred: newStarred } : d));
      }
      return [...prev, { ...doc, isStarred: newStarred }];
    });
    showToast(
      newStarred
        ? t('Pinned "{title}"', { title: doc.title })
        : t('Unpinned "{title}"', { title: doc.title })
    );
  };

  const handleHideFromApp = async (doc: RecentDocument) => {
    setIsDeleteModalOpen(false);
    setOpenMenuDocId(null);
    await removeRecentDocument(doc.id);
    setDocuments((prev) => prev.filter((d) => d.id !== doc.id));
    setDeleteTargetDoc(null);
    showToast(t('Removed "{title}" from recent', { title: doc.title }));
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
    setOpenMenuDocId(null);
    if (!window.confirm(t('Delete "{title}"? This cannot be undone.', { title: doc.title }))) {
      return;
    }
    try {
      await webDocumentStorage.deleteDocument(doc.docId);
      await removeRecentDocument(doc.docId).catch(() => undefined);
      setDocuments((prev) => prev.filter((d) => d.id !== doc.docId));
      await reloadSavedDocs();
      showToast(t('Deleted "{title}"', { title: doc.title }));
    } catch {
      showToast(t('Delete failed'));
    }
  };

  const handleOpenProject = (doc: UnifiedProjectItem) => {
    setOpenMenuDocId(null);
    if (doc.source === 'opfs' && doc.opfsEntry) {
      handleOpenSaved(doc.opfsEntry);
      return;
    }
    if (onSelectRecentDocument) {
      onSelectRecentDocument(doc);
    } else {
      onOpenFile();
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

  const unifiedDocs = useMemo(
    () => mergeProjectEntries(documents, savedDocs, isWebCatalog),
    [documents, savedDocs, isWebCatalog]
  );

  const cleanQuery = searchQuery.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      unifiedDocs.filter((doc) => {
        if (projectFilter === 'notebooks' && doc.kind !== 'notebook') return false;
        if (projectFilter === 'canvases' && doc.kind !== 'canvas') return false;
        if (!cleanQuery) return true;
        return (
          doc.title.toLowerCase().includes(cleanQuery) ||
          doc.path.toLowerCase().includes(cleanQuery)
        );
      }),
    [cleanQuery, projectFilter, unifiedDocs]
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
                  isMenuOpen={openMenuDocId === `starred-${doc.id}`}
                  onToggleMenu={(e) => {
                    e.stopPropagation();
                    setOpenMenuDocId((cur) =>
                      cur === `starred-${doc.id}` ? null : `starred-${doc.id}`
                    );
                  }}
                  onCloseMenu={() => setOpenMenuDocId(null)}
                  onSelect={() => handleOpenProject(doc)}
                  onToggleStar={(e) => handleToggleStar(doc, e)}
                  onRename={
                    doc.opfsEntry
                      ? () => {
                          setOpenMenuDocId(null);
                          void handleRenameSaved(doc.opfsEntry!);
                        }
                      : undefined
                  }
                  onExportBackup={
                    doc.opfsEntry
                      ? () => {
                          setOpenMenuDocId(null);
                          void handleExportBackup(doc.opfsEntry!);
                        }
                      : undefined
                  }
                  onDelete={() => {
                    if (doc.source === 'opfs' && doc.opfsEntry) {
                      void handleDeleteSaved(doc.opfsEntry);
                    } else {
                      void handleHideFromApp(doc);
                    }
                  }}
                />
              ))}
            </div>
          </section>
        )}

        {/* 3. Unified Recent Projects Gallery (OPFS is Source of Truth on Web) */}
        <section
          aria-label={t('Recent Projects')}
          data-testid="welcome-recent-projects"
          className="space-y-2.5 flex-1 flex flex-col"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ui-subtle pb-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-ui-muted">
                {t('Recent Projects')}
              </h2>
              <div
                className="inline-flex bg-ui-input border border-ui-subtle p-0.5 rounded-ui-sm gap-0.5"
                role="group"
                aria-label={t('Filter projects')}
                data-testid="welcome-project-filters"
              >
                {(
                  [
                    { id: 'all', label: t('All') },
                    { id: 'notebooks', label: t('Notebooks') },
                    { id: 'canvases', label: t('Canvases') },
                  ] as const
                ).map((chip) => {
                  const active = projectFilter === chip.id;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      data-testid={`welcome-filter-${chip.id}`}
                      aria-pressed={active}
                      onClick={() => setProjectFilter(chip.id)}
                      className={`px-2 py-0.5 rounded-ui-xs text-[10px] transition-colors cursor-pointer ${
                        active
                          ? 'bg-ui-control-active text-ui-primary font-medium'
                          : 'text-ui-muted hover:text-ui-primary'
                      }`}
                    >
                      {chip.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-[10px] font-ui-mono tabular-nums text-ui-muted">
                {filtered.length === 1
                  ? t('{n} file', { n: filtered.length })
                  : t('{n} files', { n: filtered.length })}
              </span>
              {isWebCatalog && (
                <button
                  type="button"
                  data-testid="welcome-import-backup-btn"
                  onClick={handleImportBackupClick}
                  className="h-[var(--ui-control-height)] px-2.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[11px] text-ui-primary transition-colors cursor-pointer"
                >
                  {t('Import Backup')}
                </button>
              )}
            </div>
          </div>

          {isWebCatalog && quotaInfo?.warn && (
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
                  : projectFilter !== 'all'
                    ? t('No matching projects in this view')
                    : t('Your drafting table is clear')}
              </p>
              <p className="text-[11px] text-ui-muted mt-1 max-w-sm">
                {cleanQuery || projectFilter !== 'all'
                  ? t('Try a different filter or clear the search.')
                  : t('Pick a quick-start sheet above or open an existing .ink, .psd, or image file.')}
              </p>
              <div className="flex items-center gap-2 mt-4">
                {cleanQuery || projectFilter !== 'all' ? (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setProjectFilter('all');
                    }}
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
                  isMenuOpen={openMenuDocId === `recent-${doc.id}`}
                  onToggleMenu={(e) => {
                    e.stopPropagation();
                    setOpenMenuDocId((cur) =>
                      cur === `recent-${doc.id}` ? null : `recent-${doc.id}`
                    );
                  }}
                  onCloseMenu={() => setOpenMenuDocId(null)}
                  onSelect={() => handleOpenProject(doc)}
                  onToggleStar={(e) => handleToggleStar(doc, e)}
                  onRename={
                    doc.opfsEntry
                      ? () => {
                          setOpenMenuDocId(null);
                          void handleRenameSaved(doc.opfsEntry!);
                        }
                      : undefined
                  }
                  onExportBackup={
                    doc.opfsEntry
                      ? () => {
                          setOpenMenuDocId(null);
                          void handleExportBackup(doc.opfsEntry!);
                        }
                      : undefined
                  }
                  onDelete={() => {
                    if (doc.source === 'opfs' && doc.opfsEntry) {
                      void handleDeleteSaved(doc.opfsEntry);
                    } else {
                      void handleHideFromApp(doc);
                    }
                  }}
                />
              ))}
            </div>
          )}
        </section>

        {/* Quiet Atelier Community Footer */}
        <footer
          data-testid="welcome-community-footer"
          data-chrome-style={chromeStyle}
          className={`mt-auto flex flex-wrap items-center justify-between gap-2 ${footerChrome}`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-ui-mono text-ui-muted">
              {t('Ink Studio · Free & Open Source')}
            </span>
            <button
              type="button"
              data-testid="app-build-version"
              onClick={handleCopyBuildInfo}
              title={t('Copy build info to clipboard')}
              className="text-[10px] font-ui-mono text-ui-muted hover:text-ui-primary transition-colors cursor-pointer rounded-ui-xs px-1 focus:outline-none focus-visible:ring-1 focus-visible:ring-ui-focus"
            >
              {buildInfoCopied ? t('Copied') : formatAppVersion()}
            </button>
          </div>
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
  doc: UnifiedProjectItem;
  cardPad: string;
  surfaceClass: string;
  isMenuOpen: boolean;
  onToggleMenu: (e: React.MouseEvent) => void;
  onCloseMenu: () => void;
  onSelect: () => void;
  onToggleStar: (e: React.MouseEvent) => void;
  onRename?: () => void;
  onExportBackup?: () => void;
  onDelete: () => void;
}

const DocCard: React.FC<DocCardProps> = ({
  doc,
  cardPad,
  surfaceClass,
  isMenuOpen,
  onToggleMenu,
  onCloseMenu,
  onSelect,
  onToggleStar,
  onRename,
  onExportBackup,
  onDelete,
}) => {
  const { t, formatRelativeTime } = useI18n();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const extTag = formatExtensionTag(doc);
  const dateLabel = formatRelativeTime(doc.lastOpened);
  const hasDimensions =
    typeof doc.width === 'number' &&
    doc.width > 0 &&
    typeof doc.height === 'number' &&
    doc.height > 0;
  const isOpfsBacked = doc.source === 'opfs';

  useEffect(() => {
    if (!isMenuOpen) return;
    const handleOutside = (ev: MouseEvent) => {
      if (menuRef.current?.contains(ev.target as Node)) return;
      onCloseMenu();
    };
    const handleKey = (ev: KeyboardEvent) => {
      if (isImeComposing(ev)) return;
      if (ev.key === 'Escape') onCloseMenu();
    };
    window.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleKey);
    };
  }, [isMenuOpen, onCloseMenu]);

  return (
    <div
      role="button"
      tabIndex={0}
      data-testid={`project-card-${doc.id}`}
      data-project-source={doc.source}
      data-project-kind={doc.kind}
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
          {doc.kind === 'notebook' ? 'NB' : extTag}
        </span>

        {/* Pin & More Actions top-right */}
        <div
          ref={menuRef}
          className="absolute top-1.5 right-1.5 flex items-center gap-1"
          onClick={(e) => e.stopPropagation()}
        >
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
          <div className="relative">
            <button
              type="button"
              data-testid={`project-menu-btn-${doc.id}`}
              onClick={onToggleMenu}
              title={t('More actions')}
              aria-label={t('More actions for {title}', { title: doc.title })}
              aria-haspopup="menu"
              aria-expanded={isMenuOpen}
              className={`w-5 h-5 rounded-ui-xs bg-ui-floating border border-ui-subtle text-ui-muted hover:text-ui-primary flex items-center justify-center cursor-pointer transition-opacity ${
                isMenuOpen
                  ? 'opacity-100 text-ui-primary'
                  : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
              }`}
            >
              <MoreHorizontal className="w-3 h-3" />
            </button>
            {isMenuOpen && (
              <div
                role="menu"
                data-testid={`project-menu-${doc.id}`}
                className="absolute right-0 top-6 z-30 min-w-[148px] rounded-ui-sm border border-ui-default bg-ui-floating shadow-ui-floating py-1 text-[11px] text-ui-primary"
              >
                {onRename && (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid={`project-menu-rename-${doc.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRename();
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left hover:bg-ui-control-hover cursor-pointer"
                  >
                    <Pencil className="w-3 h-3 text-ui-muted shrink-0" />
                    <span>{t('Rename')}</span>
                  </button>
                )}
                {onExportBackup && (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid={`project-menu-backup-${doc.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onExportBackup();
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left hover:bg-ui-control-hover cursor-pointer"
                  >
                    <Download className="w-3 h-3 text-ui-muted shrink-0" />
                    <span>{t('Backup (Export)')}</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  data-testid={`project-menu-delete-${doc.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete();
                  }}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 text-left hover:bg-ui-control-hover cursor-pointer ${
                    isOpfsBacked ? 'text-ui-danger' : 'text-ui-primary'
                  }`}
                >
                  {isOpfsBacked ? (
                    <Trash2 className="w-3 h-3 shrink-0" />
                  ) : (
                    <X className="w-3 h-3 text-ui-muted shrink-0" />
                  )}
                  <span>{isOpfsBacked ? t('Delete') : t('Remove from Recent')}</span>
                </button>
              </div>
            )}
          </div>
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
