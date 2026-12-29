import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockTauriInvoke = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockTauriInvoke(...args),
}));

type FontWindow = {
  queryLocalFonts?: () => Promise<Array<{ family?: string }>>;
  __TAURI_INTERNALS__?: unknown;
};

const g = globalThis as unknown as { window?: FontWindow };

async function loadQuery() {
  vi.resetModules();
  const mod = await import('../textSettings');
  return mod.queryInstalledSystemFonts;
}

describe('queryInstalledSystemFonts', () => {
  let prevWindow: FontWindow | undefined;
  let w: FontWindow;

  beforeEach(() => {
    mockTauriInvoke.mockReset();
    prevWindow = g.window;
    w = {};
    g.window = w;
  });

  afterEach(() => {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  });

  it('uses the Local Font Access API in a plain browser and never calls Rust', async () => {
    w.queryLocalFonts = async () => [{ family: 'Segoe UI' }, { family: 'Arial' }, { family: 'Arial' }];
    const query = await loadQuery();
    expect(await query()).toEqual(['Arial', 'Segoe UI']);
    expect(mockTauriInvoke).not.toHaveBeenCalled();
  });

  it('asks list_system_fonts in Tauri, even when the WebView has queryLocalFonts (WebView2)', async () => {
    w.__TAURI_INTERNALS__ = {};
    w.queryLocalFonts = async () => [];
    mockTauriInvoke.mockResolvedValue(['Cantarell', 'DejaVu Sans', '', 42]);
    const query = await loadQuery();
    expect(await query()).toEqual(['Cantarell', 'DejaVu Sans']);
    expect(mockTauriInvoke).toHaveBeenCalledWith('list_system_fonts');
    // Cached for the rest of the session.
    expect(await query()).toEqual(['Cantarell', 'DejaVu Sans']);
    expect(mockTauriInvoke).toHaveBeenCalledTimes(1);
  });

  it('falls back to queryLocalFonts when the Rust command finds nothing', async () => {
    w.__TAURI_INTERNALS__ = {};
    w.queryLocalFonts = async () => [{ family: 'Arial' }];
    mockTauriInvoke.mockResolvedValue([]);
    const query = await loadQuery();
    expect(await query()).toEqual(['Arial']);
  });

  it('returns an empty list in a plain browser without the API', async () => {
    const query = await loadQuery();
    expect(await query()).toEqual([]);
    expect(mockTauriInvoke).not.toHaveBeenCalled();
  });

  it('returns an empty list when the Rust command fails', async () => {
    w.__TAURI_INTERNALS__ = {};
    mockTauriInvoke.mockRejectedValue(new Error('no such command'));
    const query = await loadQuery();
    expect(await query()).toEqual([]);
  });
});
