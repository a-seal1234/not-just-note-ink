import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bytesToBase64,
  isAndroidTauriRuntime,
  wrapRawBodyForAndroid,
} from '../nativeEngineBridge';

const ORIGINAL_UA = navigator.userAgent;

function setUA(value: string): void {
  Object.defineProperty(navigator, 'userAgent', { value, configurable: true });
}

afterEach(() => {
  setUA(ORIGINAL_UA);
});

describe('wrapRawBodyForAndroid', () => {
  it('passes binary payloads through untouched on desktop', async () => {
    setUA('Mozilla/5.0 (X11; Linux x86_64) Tauri');
    const raw = vi.fn(async () => null);
    const wrapped = wrapRawBodyForAndroid(raw);
    const bytes = new Uint8Array([1, 2, 3]);
    const headers = { 'x-doc-id': 'doc%2F1' };
    await wrapped('cmd', bytes, { headers });
    expect(raw).toHaveBeenCalledWith('cmd', bytes, { headers });
  });

  it('converts binary payloads to a base64 envelope on Android', async () => {
    setUA('Mozilla/5.0 (Linux; Android 16; 25097RP43G) AppleWebKit/537.36');
    const raw = vi.fn(async (_cmd: string, _args?: unknown, _opts?: unknown) => null);
    const wrapped = wrapRawBodyForAndroid(raw);
    const bytes = new Uint8Array([0, 127, 255, 42]);
    const headers = { 'x-doc-id': 'doc%2F1', 'x-layer-id': 'layer%2F2' };
    await wrapped('native_engine_ingest_dirty_rect', bytes, { headers });
    expect(raw).toHaveBeenCalledTimes(1);
    expect(raw.mock.calls[0]).toHaveLength(2);
    const [cmd, envelope] = raw.mock.calls[0] as unknown as [
      string,
      { __rawBodyB64: string; __headers: Record<string, string> }
    ];
    expect(cmd).toBe('native_engine_ingest_dirty_rect');
    expect(envelope.__headers).toEqual(headers);
    const decoded = atob(envelope.__rawBodyB64);
    expect([...decoded].map((c) => c.charCodeAt(0))).toEqual([0, 127, 255, 42]);
  });

  it('leaves JSON payloads alone on Android', async () => {
    setUA('Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36');
    const raw = vi.fn(async () => null);
    const wrapped = wrapRawBodyForAndroid(raw);
    const args = { docId: 'd' };
    await wrapped('native_engine_undo', args);
    expect(raw.mock.calls[0]).toHaveLength(2);
    expect(raw).toHaveBeenCalledWith('native_engine_undo', args);
  });
});

describe('bytesToBase64', () => {
  it('round-trips through atob across chunk boundaries', () => {
    const bytes = new Uint8Array(70000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
    expect([...atob(bytesToBase64(bytes))].map((c) => c.charCodeAt(0))).toEqual([...bytes]);
  });
});

describe('isAndroidTauriRuntime', () => {
  it('detects Android user agents', () => {
    setUA('Mozilla/5.0 (Linux; Android 16; Pad) AppleWebKit/537.36 Chrome WebView');
    expect(isAndroidTauriRuntime()).toBe(true);
    setUA('Mozilla/5.0 (X11; Linux x86_64)');
    expect(isAndroidTauriRuntime()).toBe(false);
  });
});

describe('nativeEngineBridge getTauriInvoke Android raw-body wiring', () => {
  it('wraps @tauri-apps/api/core invoke with wrapRawBodyForAndroid on Android Tauri', async () => {
    setUA('Mozilla/5.0 (Linux; Android 16; Pad) AppleWebKit/537.36 Chrome WebView');
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    const rawInvoke = vi.fn(async () => ({ doc: null, previewDataUrl: null, sourceFormat: 'png', fileSizeBytes: 3 }));
    try {
      vi.resetModules();
      vi.doMock('@tauri-apps/api/core', () => ({ invoke: rawInvoke }));
      vi.doMock('../engineTransport', () => ({
        isEngineBackendActive: () => true,
        isWebEngineEnabled: () => false,
        isWebEngineMode: () => false,
        pushPenSamplesWeb: () => false,
        pushTouchSamplesWeb: () => false,
        waitForWebEngineReady: async () => false,
        webEngineReadyState: async () => false,
        webInvoke: async () => null,
        webListen: async () => () => {},
      }));
      const freshBridge = await import('../nativeEngineBridge');
      await freshBridge.openNativeDocumentBytes('doc-a', 'photo.png', new Uint8Array([9, 8, 7]));
      expect(rawInvoke).toHaveBeenCalledTimes(1);
      const [cmd, envelope] = rawInvoke.mock.calls[0] as unknown as [
        string,
        { __rawBodyB64: string; __headers: Record<string, string> }
      ];
      expect(cmd).toBe('native_engine_open_file_bytes');
      expect(envelope.__rawBodyB64).toBe(bytesToBase64(new Uint8Array([9, 8, 7])));
      expect(envelope.__headers).toBeDefined();
    } finally {
      vi.doUnmock('@tauri-apps/api/core');
      vi.doUnmock('../engineTransport');
      vi.resetModules();
      vi.unstubAllGlobals();
    }
  });
});
