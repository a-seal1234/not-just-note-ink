/**
 * TASK-214 (Slice 2) — recovery checkpoint PDF-skip tests: the web recovery
 * branch must pass `includeSources: false` on EVERY saveDocument call (both
 * the initSession bootstrap save and the periodic/idle checkpoint), so a
 * large embedded PDF is never re-packed per checkpoint. The storage facade
 * and the engine serialize binding are mocked; the service logic under test
 * is the real recoveryService web branch.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentManifest } from '../recoveryService';
import type { VectorStroke } from '../../types/editor';

const mocks = vi.hoisted(() => ({
  saveDocument: vi.fn(async (..._args: unknown[]) => undefined),
  appendWalEntry: vi.fn(async (..._args: unknown[]) => undefined),
  getDocument: vi.fn(async (..._args: unknown[]) => null),
  closeDocument: vi.fn(async (..._args: unknown[]) => undefined),
  webSerializeInk: vi.fn(async (..._args: unknown[]) => new Uint8Array([1, 2, 3, 4])),
}));

vi.mock('../../utils/webStorage/webDocumentStorage', () => ({
  webDocumentStorage: {
    isSupported: () => true,
    getDocument: mocks.getDocument,
    saveDocument: mocks.saveDocument,
    appendWalEntry: mocks.appendWalEntry,
    closeDocument: mocks.closeDocument,
  },
}));

vi.mock('../../utils/wasmEngineClient', () => ({
  webSerializeInk: mocks.webSerializeInk,
}));

// Imported AFTER the mocks are registered so the service picks up the fakes.
const { recoveryService } = await import('../recoveryService');

function makeManifest(sessionId: string): DocumentManifest {
  return {
    sessionId,
    documentName: 'PDF Notebook',
    width: 1920,
    height: 1080,
    dpi: 300,
    colorMode: 'color',
    layers: [],
    activeLayerId: '',
    timestamp: 1_700_000_000_000,
  };
}

function makeStroke(): VectorStroke {
  return {
    id: 'stroke-1',
    layerId: 'layer-1',
    tool: 'pen',
    knots: [],
    color: '#000000',
  } as unknown as VectorStroke;
}

afterEach(async () => {
  vi.useRealTimers();
  mocks.saveDocument.mockClear();
  mocks.appendWalEntry.mockClear();
  mocks.getDocument.mockClear();
  // Reset the singleton so the 30s idle timer / dirty state never leak.
  const sid = recoveryService.getCurrentSessionId();
  if (sid) await recoveryService.markCleanSaved(sid);
  recoveryService.setDrawingActive(false);
});

describe('recoveryService — web checkpoints skip PDF sources (TASK-214 §4.2)', () => {
  it('initSession bootstrap save passes includeSources: false', async () => {
    const sid = 'doc-recovery-init';
    mocks.getDocument.mockResolvedValueOnce(null); // fresh doc → bootstrap save

    await recoveryService.initSession(sid, () => makeManifest(sid));

    expect(mocks.saveDocument).toHaveBeenCalledTimes(1);
    const [savedSid, payload, opts] = mocks.saveDocument.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
      Record<string, unknown>
    ];
    expect(savedSid).toBe(sid);
    expect(opts).toMatchObject({ includeSources: false });
    // The bootstrap payload carries no PDF bytes either.
    expect(payload.pdf).toBeUndefined();
    expect(payload.pdfSources).toBeUndefined();
  });

  it('the periodic/idle checkpoint passes truncateWal + includeSources: false', async () => {
    const sid = 'doc-recovery-ckpt';
    mocks.getDocument.mockResolvedValueOnce(null);
    await recoveryService.initSession(sid, () => makeManifest(sid));
    mocks.saveDocument.mockClear();

    // Mark the session dirty the way a stroke would (WAL task + dirty flag).
    recoveryService.logStrokeDelta(sid, undefined, {
      before: [],
      after: [makeStroke()],
    });

    await recoveryService.triggerCheckpoint(sid);

    expect(mocks.saveDocument).toHaveBeenCalledTimes(1);
    const [savedSid, payload, opts] = mocks.saveDocument.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
      Record<string, unknown>
    ];
    expect(savedSid).toBe(sid);
    expect(opts).toMatchObject({ truncateWal: true, includeSources: false });
    // Checkpoints never re-pack embedded PDFs.
    expect(payload.pdf).toBeUndefined();
    expect(payload.pdfSources).toBeUndefined();
    // The raster snapshot binding was used (checkpoint is real, not skipped).
    expect(mocks.webSerializeInk).toHaveBeenCalledWith(sid);
  });

  it('repeated checkpoints keep skipping sources (no per-save PDF re-pack)', async () => {
    const sid = 'doc-recovery-repeat';
    mocks.getDocument.mockResolvedValueOnce(null);
    await recoveryService.initSession(sid, () => makeManifest(sid));
    mocks.saveDocument.mockClear();

    for (let round = 0; round < 3; round++) {
      recoveryService.logStrokeDelta(sid, undefined, {
        before: [],
        after: [makeStroke()],
      });
      await recoveryService.triggerCheckpoint(sid);
    }

    expect(mocks.saveDocument).toHaveBeenCalledTimes(3);
    for (const call of mocks.saveDocument.mock.calls) {
      const opts = call[2] as Record<string, unknown>;
      expect(opts.includeSources).toBe(false);
      const payload = call[1] as Record<string, unknown>;
      expect(payload.pdf).toBeUndefined();
      expect(payload.pdfSources).toBeUndefined();
    }
  });
});