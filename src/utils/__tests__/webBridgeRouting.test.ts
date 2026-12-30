import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  webMode: true,
  backendActive: true,
  webReady: true,
  waitForWebEngineReady: vi.fn(async () => true),
  webEngineReadyState: vi.fn(async () => true),
  webInvoke: vi.fn(async () => null),
  webListen: vi.fn(async () => () => {}),
  pushPenSamplesWeb: vi.fn((..._args: unknown[]) => true),
  pushTouchSamplesWeb: vi.fn((..._args: unknown[]) => true),
  webOpenInkBytes: vi.fn(async () => ({
    doc: { id: 'doc-1', name: 'Test', dimensions: { width: 10, height: 10, dpi: 72 }, colorMode: 'color', layers: [] },
    previewDataUrl: null,
    sourceFormat: 'ink',
    fileSizeBytes: 3,
  })),
  webIngestDirtyRect: vi.fn(async () => ({ id: 'doc-1', layers: [] })),
  webSetLayerQuad: vi.fn(async () => ({ ok: true })),
  webClearLayerQuad: vi.fn(async () => ({ ok: true })),
  webSetWorldLayout: vi.fn(async () => ({ ok: true })),
  webClearWorldLayout: vi.fn(async () => ({ ok: true })),
  webSetNeighborPageSlots: vi.fn(async () => ({ ok: true })),
  webSetNeighborSlotTexture: vi.fn(async () => ({ ok: true })),
  webClearNeighborPageSlots: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../engineTransport', () => ({
  isEngineBackendActive: () => mockState.backendActive,
  isWebEngineEnabled: () => true,
  isWebEngineMode: () => mockState.webMode,
  pushPenSamplesWeb: (...args: unknown[]) => mockState.pushPenSamplesWeb(...args as unknown[]),
  pushTouchSamplesWeb: (...args: unknown[]) => mockState.pushTouchSamplesWeb(...args as unknown[]),
  waitForWebEngineReady: (...args: unknown[]) => (mockState.waitForWebEngineReady as (...a: unknown[]) => Promise<boolean>)(...args),
  webEngineReadyState: () => mockState.webEngineReadyState(),
  webInvoke: (...args: unknown[]) => (mockState.webInvoke as (...a: unknown[]) => Promise<unknown>)(...args),
  webListen: (...args: unknown[]) => (mockState.webListen as (...a: unknown[]) => Promise<() => void>)(...args),
}));

vi.mock('../wasmEngineClient', () => ({
  webOpenInkBytes: (...args: unknown[]) => mockState.webOpenInkBytes(...(args as [])),
  webIngestDirtyRect: (...args: unknown[]) => mockState.webIngestDirtyRect(...(args as [])),
  webSetLayerQuad: (...args: unknown[]) => mockState.webSetLayerQuad(...(args as [])),
  webClearLayerQuad: (...args: unknown[]) => mockState.webClearLayerQuad(...(args as [])),
  webSetWorldLayout: (...args: unknown[]) => mockState.webSetWorldLayout(...(args as [])),
  webClearWorldLayout: (...args: unknown[]) => mockState.webClearWorldLayout(...(args as [])),
  webSetNeighborPageSlots: (...args: unknown[]) => mockState.webSetNeighborPageSlots(...(args as [])),
  webSetNeighborSlotTexture: (...args: unknown[]) => mockState.webSetNeighborSlotTexture(...(args as [])),
  webClearNeighborPageSlots: (...args: unknown[]) => mockState.webClearNeighborPageSlots(...(args as [])),
}));

import * as bridge from '../nativeEngineBridge';

describe('web bridge routing (regression: web wiring dropped in merge cleanup)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.webMode = true;
    mockState.backendActive = true;
  });

  it('routes pen and touch samples into the wasm Float32 paths', async () => {
    const ok = await bridge.pushNativePenSamples([
      { physX: 1, physY: 2, pressure: 0.5, phase: 1 } as never,
    ]);
    expect(ok).toBe(true);
    expect(mockState.pushPenSamplesWeb).toHaveBeenCalledTimes(1);

    const tok = await bridge.pushNativeTouchSamples([
      { physX: 1, physY: 2, pressure: 0.5, phase: 1 } as never,
    ]);
    expect(tok).toBe(true);
    expect(mockState.pushTouchSamplesWeb).toHaveBeenCalledTimes(1);
  });

  it('opens .ink bytes through open_ink_bytes, and non-ink through invoke', async () => {
    const inkRes = await bridge.openNativeDocumentBytes('doc-1', 'page.ink', new Uint8Array([1, 2, 3]));
    expect(inkRes.doc?.id).toBe('doc-1');
    expect(mockState.webOpenInkBytes).toHaveBeenCalledTimes(1);
    expect(mockState.webInvoke).not.toHaveBeenCalled();

    await bridge.openNativeDocumentBytes('doc-2', 'photo.png', new Uint8Array([1, 2, 3]));
    expect(mockState.webOpenInkBytes).toHaveBeenCalledTimes(1);
    expect(mockState.webInvoke).toHaveBeenCalledWith(
      'native_engine_open_file_bytes',
      expect.anything(),
      expect.objectContaining({ headers: expect.anything() })
    );
  });

  it('routes dirty-rect ingest and quad/world/neighbor commands to the wasm bindings', async () => {
    const active = await bridge.initNativeEngineBridge();
    expect(active).toBe(true);
    expect(bridge.isNativeCanvasActive()).toBe(true);

    await bridge.ingestNativeDirtyRect({
      docId: 'doc-1',
      layerId: 'l1',
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      bytes: new Uint8Array([0, 0, 0, 255]),
    });
    expect(mockState.webIngestDirtyRect).toHaveBeenCalledTimes(1);

    const quad = { docId: 'doc-1', layerId: 'l1', slot: 'base' as const, docRect: [0, 0, 1, 1] as [number, number, number, number], width: 1, height: 1, bytes: new Uint8Array(4) };
    await bridge.setNativeLayerQuad(quad);
    await bridge.clearNativeLayerQuad({ docId: 'doc-1', layerId: 'l1', slot: 'base' });
    await bridge.setNativeWorldLayout({ bounds: [0, 0, 1, 1], activeRect: [0, 0, 1, 1] });
    await bridge.clearNativeWorldLayout();
    await bridge.setNativeNeighborPageSlots({ docId: 'doc-1', slots: [] });
    await bridge.setNativeNeighborSlotTexture({ docId: 'doc-1', pageId: 'p2', width: 1, height: 1, bytes: new Uint8Array(4) });
    await bridge.clearNativeNeighborPageSlots('doc-1');

    expect(mockState.webSetLayerQuad).toHaveBeenCalledTimes(1);
    expect(mockState.webClearLayerQuad).toHaveBeenCalledTimes(1);
    expect(mockState.webSetWorldLayout).toHaveBeenCalledTimes(1);
    expect(mockState.webClearWorldLayout).toHaveBeenCalledTimes(1);
    expect(mockState.webSetNeighborPageSlots).toHaveBeenCalledTimes(1);
    expect(mockState.webSetNeighborSlotTexture).toHaveBeenCalledTimes(1);
    expect(mockState.webClearNeighborPageSlots).toHaveBeenCalledTimes(1);
  });

  it('subscribes engine events through webListen', async () => {
    const unsub = bridge.subscribeNativeCamera(() => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(mockState.webListen).toHaveBeenCalledWith('native-engine://camera', expect.any(Function));
    unsub();
  });
});
