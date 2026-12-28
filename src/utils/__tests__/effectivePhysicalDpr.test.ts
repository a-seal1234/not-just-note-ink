import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const setZoom = vi.fn(async () => {});
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ setZoom }),
}));

let mockWindowScaleFactor: number | null = null;
/** When set, `scaleFactor()` answers only after it resolves (with the value read beforehand). */
let mockScaleFactorGate: Promise<void> | null = null;
let mockScaleChangeHandler: ((event: { payload: { scaleFactor: number } }) => void) | null = null;
const mockUnlistenScale = vi.fn();

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => {
    if (mockWindowScaleFactor === null) {
      throw new Error('window API unavailable');
    }
    return {
      scaleFactor: vi.fn(async () => {
        const answer = mockWindowScaleFactor!;
        await mockScaleFactorGate;
        return answer;
      }),
      onScaleChanged: vi.fn(async (cb: (event: { payload: { scaleFactor: number } }) => void) => {
        mockScaleChangeHandler = cb;
        return mockUnlistenScale;
      }),
    };
  },
}));

let mockHostScaleHandler: ((event: { payload: number }) => void) | null = null;
let mockHostScaleEventName: string | null = null;
const mockUnlistenHostScale = vi.fn();

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, cb: (event: { payload: number }) => void) => {
    mockHostScaleEventName = name;
    mockHostScaleHandler = cb;
    return mockUnlistenHostScale;
  }),
}));

import {
  applyInterfaceScale,
  ensureLinuxDisplayScaleSync,
  EVENT_WINDOW_SCALE_CHANGED,
  getEffectivePhysicalDpr,
  INTERFACE_SCALE_APPLIED_EVENT,
  isWebKitGtkRuntime,
  resetInterfaceScaleState,
} from '../interfaceScale';

const UA = {
  webview2:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  webkitGtk: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)',
  webkitGtkNoLinuxInUa: 'Mozilla/5.0 (X11) AppleWebKit/605.1.15 (KHTML, like Gecko)',
  linuxChrome: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  macWkWebView: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
};

function stubRuntime(opts: { ua: string; platform?: string; dpr?: number; tauri?: boolean }) {
  vi.stubGlobal('navigator', { userAgent: opts.ua, platform: opts.platform ?? '' });
  const dispatchEvent = vi.fn();
  const win: Record<string, unknown> = { devicePixelRatio: opts.dpr, dispatchEvent };
  if (opts.tauri !== false) win.__TAURI_INTERNALS__ = {};
  vi.stubGlobal('window', win);
  return { win, dispatchEvent };
}

describe('getEffectivePhysicalDpr (setZoom vs devicePixelRatio)', () => {
  beforeEach(() => {
    resetInterfaceScaleState();
    setZoom.mockClear();
    mockWindowScaleFactor = null;
    mockScaleChangeHandler = null;
    mockUnlistenScale.mockClear();
    mockScaleFactorGate = null;
    mockHostScaleHandler = null;
    mockHostScaleEventName = null;
    mockUnlistenHostScale.mockClear();
  });

  afterEach(() => {
    resetInterfaceScaleState();
    vi.unstubAllGlobals();
  });

  it('Windows / WebView2: exactly window.devicePixelRatio, zoom never folded in', async () => {
    stubRuntime({ ua: UA.webview2, platform: 'Win32', dpr: 1.5 });
    await applyInterfaceScale(125);
    expect(setZoom).toHaveBeenCalledWith(1.25);
    expect(isWebKitGtkRuntime()).toBe(false);
    // WebView2 already multiplies devicePixelRatio by the zoom itself.
    expect(getEffectivePhysicalDpr()).toBe(1.5);
  });

  it('Windows: falls back to 1 like `devicePixelRatio || 1`', () => {
    stubRuntime({ ua: UA.webview2, platform: 'Win32', dpr: 0 });
    expect(getEffectivePhysicalDpr()).toBe(1);
    stubRuntime({ ua: UA.webview2, platform: 'Win32', dpr: undefined });
    expect(getEffectivePhysicalDpr()).toBe(1);
  });

  it('Linux / legacy WebKitGTK (dpr ignores zoom): devicePixelRatio times the native WebView zoom', async () => {
    stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 2 });
    expect(isWebKitGtkRuntime()).toBe(true);
    expect(getEffectivePhysicalDpr()).toBe(2);

    await applyInterfaceScale(125);
    expect(getEffectivePhysicalDpr()).toBeCloseTo(2.5, 10);

    await applyInterfaceScale(60);
    expect(getEffectivePhysicalDpr()).toBeCloseTo(1.2, 10);

    await applyInterfaceScale(100);
    expect(getEffectivePhysicalDpr()).toBe(2);
  });

  it('Linux / modern WebKitGTK (dpr already includes zoom): never double-multiplies zoom (Wayland Hyprland regression)', async () => {
    // Modern WebKitGTK (2.52+ / Safari 26.4 core) folds pageZoomFactor into window.devicePixelRatio.
    // On a 1x display at 125% scale, window.devicePixelRatio becomes 1.25 — multiplying by 1.25
    // again would produce 1.5625 and shift the Wayland canvas subsurface and occluders by 1.25x.
    mockWindowScaleFactor = 1;
    const { win } = stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 1 });
    expect(getEffectivePhysicalDpr()).toBe(1);

    await applyInterfaceScale(125);
    win.devicePixelRatio = 1.25;
    expect(getEffectivePhysicalDpr()).toBeCloseTo(1.25, 10);

    await applyInterfaceScale(80);
    win.devicePixelRatio = 0.8;
    expect(getEffectivePhysicalDpr()).toBeCloseTo(0.8, 10);

    await applyInterfaceScale(200);
    win.devicePixelRatio = 2.0;
    expect(getEffectivePhysicalDpr()).toBeCloseTo(2.0, 10);

    await applyInterfaceScale(100);
    win.devicePixelRatio = 1.0;
    expect(getEffectivePhysicalDpr()).toBe(1);
  });

  it('Linux / WebKitGTK with Tauri scaleFactor(): exact on both old and new WebKitGTK at 200% on 1x vs 2x monitors', async () => {
    // 1x monitor at 200% with modern WebKitGTK (raw === 2.0) -> must be 2.0, not 4.0
    mockWindowScaleFactor = 1;
    stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 2 });
    await applyInterfaceScale(200);
    expect(getEffectivePhysicalDpr()).toBeCloseTo(2.0, 10);

    // 2x monitor at 200% with legacy WebKitGTK (raw === 2.0) -> must be 4.0
    resetInterfaceScaleState();
    mockWindowScaleFactor = 2;
    stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 2 });
    await applyInterfaceScale(200);
    expect(getEffectivePhysicalDpr()).toBeCloseTo(4.0, 10);
  });

  it('Linux / WebKitGTK updates DPR and dispatches resync event when window moves to a monitor with a different scale', async () => {
    mockWindowScaleFactor = 1;
    const { win, dispatchEvent } = stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 1 });
    await ensureLinuxDisplayScaleSync();
    await applyInterfaceScale(125);
    win.devicePixelRatio = 1.25;
    expect(getEffectivePhysicalDpr()).toBeCloseTo(1.25, 10);

    dispatchEvent.mockClear();
    expect(mockScaleChangeHandler).not.toBeNull();
    mockScaleChangeHandler!({ payload: { scaleFactor: 2 } });
    win.devicePixelRatio = 2.5;

    expect(getEffectivePhysicalDpr()).toBeCloseTo(2.5, 10);
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect((dispatchEvent.mock.calls[0][0] as CustomEvent).type).toBe(INTERFACE_SCALE_APPLIED_EVENT);
  });

  it('Linux / WebKitGTK follows the host scale event when the window starts at 1x and enters a 2x monitor (tao emits no ScaleFactorChanged on GTK)', async () => {
    // A 4K tablet at 200% next to 1x monitors: the toplevel is created at scale 1 and only
    // then enters the 2x output. Without the host event the viewport stayed half-sized.
    mockWindowScaleFactor = 1;
    const { win, dispatchEvent } = stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 1 });
    await ensureLinuxDisplayScaleSync();
    expect(getEffectivePhysicalDpr()).toBe(1);
    expect(mockHostScaleEventName).toBe(EVENT_WINDOW_SCALE_CHANGED);
    expect(mockHostScaleHandler).not.toBeNull();

    win.devicePixelRatio = 2;
    mockHostScaleHandler!({ payload: 2 });
    expect(getEffectivePhysicalDpr()).toBe(2);
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect((dispatchEvent.mock.calls[0][0] as CustomEvent).type).toBe(INTERFACE_SCALE_APPLIED_EVENT);

    // Same scale again: nothing to resync. Garbage payloads are ignored.
    mockHostScaleHandler!({ payload: 2 });
    mockHostScaleHandler!({ payload: 0 });
    mockHostScaleHandler!({ payload: Number.NaN });
    expect(getEffectivePhysicalDpr()).toBe(2);
    expect(dispatchEvent).toHaveBeenCalledTimes(1);

    await applyInterfaceScale(125);
    expect(getEffectivePhysicalDpr()).toBeCloseTo(2.5, 10);
  });

  it('Linux / WebKitGTK: a host scale event that lands during the startup scaleFactor() query wins over its stale answer', async () => {
    mockWindowScaleFactor = 1;
    stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 1 });
    let openGate!: () => void;
    mockScaleFactorGate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const sync = ensureLinuxDisplayScaleSync();
    await vi.waitFor(() => expect(mockHostScaleHandler).not.toBeNull());
    mockHostScaleHandler!({ payload: 2 });
    openGate();
    await sync;
    expect(getEffectivePhysicalDpr()).toBe(2);
  });

  it('resetInterfaceScaleState drops the host scale subscription', async () => {
    mockWindowScaleFactor = 1;
    stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 1 });
    await ensureLinuxDisplayScaleSync();
    const stale = mockHostScaleHandler!;
    resetInterfaceScaleState();
    expect(mockUnlistenHostScale).toHaveBeenCalledTimes(1);
    stale({ payload: 2 });
    expect(getEffectivePhysicalDpr()).toBe(1);
  });

  it('Linux / modern WebKitGTK fallback without window API: detects folded zoom via baseline and fractional ratio', async () => {
    // Baseline observed at 100%, then WebKit updates devicePixelRatio on zoom
    const { win } = stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 1 });
    expect(getEffectivePhysicalDpr()).toBe(1);
    await applyInterfaceScale(125);
    win.devicePixelRatio = 1.25;
    expect(getEffectivePhysicalDpr()).toBeCloseTo(1.25, 10);
    await applyInterfaceScale(200);
    win.devicePixelRatio = 2.0;
    expect(getEffectivePhysicalDpr()).toBeCloseTo(2.0, 10);

    // Reloaded directly at 125% without ever seeing 100% (raw = 1.25 on 1x display)
    resetInterfaceScaleState();
    stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 1.25 });
    await applyInterfaceScale(125);
    expect(getEffectivePhysicalDpr()).toBeCloseTo(1.25, 10);

    // Reloaded directly at 80% on a 2x display (raw = 1.6)
    resetInterfaceScaleState();
    stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 1.6 });
    await applyInterfaceScale(80);
    expect(getEffectivePhysicalDpr()).toBeCloseTo(1.6, 10);
  });

  it('Linux / WebKitGTK at fractional HiDPI: CSS rects map onto whole device pixels', async () => {
    // GTK3 renders 150% desktop scaling at an integer scale of 2; the UI at 150% on top.
    stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 2 });
    await applyInterfaceScale(150);
    const dpr = getEffectivePhysicalDpr();
    expect(dpr).toBeCloseTo(3, 10);
    // A 100 CSS px wide panel at 150% UI covers 300 physical pixels, as the native view sees it.
    expect(Math.round(100 * dpr)).toBe(300);
  });

  it('detects Linux from navigator.platform when the UA omits it', () => {
    stubRuntime({ ua: UA.webkitGtkNoLinuxInUa, platform: 'Linux x86_64', dpr: 1 });
    expect(isWebKitGtkRuntime()).toBe(true);
  });

  it('macOS WKWebView: the UI zoom multiplies the backing scale', async () => {
    stubRuntime({ ua: UA.macWkWebView, platform: 'MacIntel', dpr: 2 });
    await applyInterfaceScale(125);
    expect(getEffectivePhysicalDpr()).toBeCloseTo(2.5, 10);
  });

  it('is never WebKitGTK for Chromium on Linux, macOS WKWebView, or a plain browser', async () => {
    stubRuntime({ ua: UA.linuxChrome, platform: 'Linux x86_64', dpr: 1 });
    expect(isWebKitGtkRuntime()).toBe(false);

    stubRuntime({ ua: UA.macWkWebView, platform: 'MacIntel', dpr: 2 });
    expect(isWebKitGtkRuntime()).toBe(false);
    resetInterfaceScaleState();
    stubRuntime({ ua: UA.webkitGtk, platform: 'Linux x86_64', dpr: 1, tauri: false });
    expect(isWebKitGtkRuntime()).toBe(false);
    expect(getEffectivePhysicalDpr()).toBe(1);
  });
});
