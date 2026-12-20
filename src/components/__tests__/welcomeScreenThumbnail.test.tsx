/**
 * TASK-214 — Recent Projects cover resolution from OPFS Page-1 thumbnails.
 *
 * `mergeProjectEntries` must surface the OPFS `thumbnail.png` bytes as the
 * card `coverUrl` even when the localStorage recent entries are empty (or
 * carry no cover) — thumbnails live in OPFS, never localStorage.
 */
import { describe, expect, it, vi } from 'vitest';
import type { RecentDocument } from '../../utils/recentDocumentsManager';
import type { WebCatalogEntry } from '../../utils/webStorage/types';

vi.mock('../../utils/engineTransport', () => ({
  isWebEngineMode: () => true,
}));

vi.mock('../../utils/recentDocumentsManager', () => ({
  loadRecentDocuments: vi.fn(async () => []),
  removeRecentDocument: vi.fn(async () => undefined),
  toggleStarDocument: vi.fn(async () => true),
  permanentlyDeleteDocument: vi.fn(async () => ({ success: true })),
  formatFileSize: (bytes: number) => `${Math.round(bytes / 1024)} KB`,
}));

vi.mock('../../utils/webStorage/webDocumentStorage', () => ({
  webDocumentStorage: {
    listDocuments: vi.fn(async () => []),
    getEstimate: vi.fn(async () => ({ usage: 10, quota: 100, warn: false })),
    deleteDocument: vi.fn(async () => undefined),
    exportBundle: vi.fn(async () => new Uint8Array([1, 2, 3])),
    renameDocument: vi.fn(async () => undefined),
    importBundle: vi.fn(async () => 'imported-1'),
  },
}));

vi.mock('../../utils/externalLinks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/externalLinks')>();
  return {
    ...actual,
    openExternalUrl: vi.fn(async () => undefined),
  };
});

import { mergeProjectEntries } from '../WelcomeScreen';

/** Tiny valid PNG (1x1 red pixel) — enough for the data-URL assertion. */
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
  0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
  0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0xf8,
  0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x1c, 0x57, 0x35, 0x81, 0x00, 0x00, 0x00,
  0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

describe('mergeProjectEntries — OPFS thumbnail cover resolution', () => {
  it('uses the OPFS thumbnail as coverUrl when recent entries are empty', () => {
    const opfsDocs: WebCatalogEntry[] = [
      {
        docId: 'doc-nb-1',
        title: 'Notebook One',
        updatedAt: 1_700_000_002_000,
        schemaVersion: 1,
        thumbnail: TINY_PNG,
        meta: { mode: 'notebook', pageCount: 3, fileType: '.noteink' },
      },
    ];
    const merged = mergeProjectEntries([], opfsDocs, true);
    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe('doc-nb-1');
    expect(merged[0].coverUrl).toBeDefined();
    expect(merged[0].coverUrl!.startsWith('data:image/png;base64,')).toBe(true);
    // Notebook classification survives (NB chip).
    expect(merged[0].kind).toBe('notebook');
  });

  it('local recent coverUrl wins over the OPFS thumbnail', () => {
    const recent: RecentDocument = {
      id: 'doc-nb-1',
      title: 'Local Title',
      path: '/tmp/x.ink',
      size: 1024,
      coverUrl: 'data:image/png;base64,LOCAL',
      lastOpened: 1_700_000_001_000,
      isStarred: false,
    };
    const opfsDocs: WebCatalogEntry[] = [
      {
        docId: 'doc-nb-1',
        title: 'OPFS Title',
        updatedAt: 1_700_000_002_000,
        schemaVersion: 1,
        thumbnail: TINY_PNG,
        meta: null,
      },
    ];
    const merged = mergeProjectEntries([recent], opfsDocs, true);
    expect(merged).toHaveLength(1);
    expect(merged[0].coverUrl).toBe('data:image/png;base64,LOCAL');
    // OPFS title still wins for the card label (source of truth).
    expect(merged[0].title).toBe('OPFS Title');
  });

  it('entries without a thumbnail fall back to the placeholder (undefined coverUrl)', () => {
    const opfsDocs: WebCatalogEntry[] = [
      {
        docId: 'doc-plain',
        title: 'Plain',
        updatedAt: 1_700_000_003_000,
        schemaVersion: 1,
        thumbnail: null,
        meta: null,
      },
    ];
    const merged = mergeProjectEntries([], opfsDocs, true);
    expect(merged).toHaveLength(1);
    expect(merged[0].coverUrl).toBeUndefined();
  });
});