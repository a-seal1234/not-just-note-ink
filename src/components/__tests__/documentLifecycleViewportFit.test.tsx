/**
 * Regression — adaptive camera fit consumer contract (the "blank document
 * renders completely white" bug, consumer side).
 *
 * handleViewportReady is the one-shot adaptive-fit consumer that the
 * viewport-ready notification (useCompositorViewport → scheduleViewportReady-
 * Notifications) drives. Contract pinned here:
 *  - a 0×0 viewport (home→workspace transition) must NOT run the fit and
 *    must stay armed — this is why the notification has to RE-ARM until the
 *    viewport gains a real size (see viewportReadyRearm.test.ts);
 *  - a real-size viewport runs the fit exactly once with the document
 *    dimensions;
 *  - repeated notifications (re-armed fires) are idempotent.
 *
 * Without this contract the default camera (zoom 1.0 / pan {0,0}) survives
 * document creation and an A4 page at 100% covers the viewport → "all white".
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useDocumentLifecycle } from '../DocumentLifecycleManager';
import type { LayerItem } from '../../types/editor';
import { useDocumentStore } from '../../stores';

function makeRaster(id: string, name: string, locked = false): LayerItem {
  return {
    id,
    name,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked,
    parentId: null,
    thumbnailUrl: '',
    toneFrequency: 60,
    expressionColor: 'color',
    monoThreshold: 128,
    monoExpressBlack: true,
    monoExpressWhite: true,
  } as LayerItem;
}

const A4_300 = { width: 2480, height: 3508, dpi: 300 };

function renderLifecycle(): {
  api: ReturnType<typeof useDocumentLifecycle>;
  resetZoomAndCenter: ReturnType<typeof vi.fn>;
} {
  const initialLayers = [makeRaster('layer-1-test', 'Layer 1')];
  const resetZoomAndCenter = vi.fn();
  const props = {
    layers: initialLayers,
    layersSessionId: null,
    activeLayer: initialLayers[0],
    activeLayerId: initialLayers[0].id,
    getEffectiveOpacity: () => 1,
    isLayerEffectivelyVisible: () => true,
    setActiveLayerId: vi.fn(),
    resetToNewCanvas: vi.fn(() => ({ layers: initialLayers, activeLayerId: 'layer-1-test' })),
    setLayers: vi.fn(),
    setDefaultToneFrequency: vi.fn(),
    clearDocument: vi.fn(),
    loadDocument: vi.fn(),
    switchDocumentSession: vi.fn(),
    resizeCanvas: vi.fn(),
    copyLayer: vi.fn(() => null),
    pasteLayer: vi.fn(async () => ({ success: false })),
    deleteLayer: vi.fn(),
    pasteLayerFromFile: vi.fn(async () => 'layer-x'),
    resetZoomAndCenter,
    resetHistory: vi.fn(),
    pushHistoryStep: vi.fn(),
    showToast: vi.fn(),
  };
  let api: ReturnType<typeof useDocumentLifecycle> | undefined;
  function Probe() {
    api = useDocumentLifecycle(props as unknown as Parameters<typeof useDocumentLifecycle>[0]);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return { api: api!, resetZoomAndCenter };
}

function fakeViewport(w: number, h: number): HTMLDivElement {
  return { clientWidth: w, clientHeight: h } as HTMLDivElement;
}

beforeEach(() => {
  useDocumentStore.reset();
  useDocumentStore.setState({ dimensions: A4_300 });
});

describe('handleViewportReady — adaptive-fit consumer contract', () => {
  it('0×0 viewport drops the fit and stays armed; a real-size viewport fits once', () => {
    const { api, resetZoomAndCenter } = renderLifecycle();

    // 0×0 viewport (workspace mounting during a home→workspace transition):
    // early-return, the fit must NOT run, the flag stays armed.
    api.handleViewportReady(fakeViewport(0, 0));
    expect(resetZoomAndCenter).not.toHaveBeenCalled();

    // Viewport gains a real size (the re-armed notification fires):
    // the adaptive fit runs with the document dimensions.
    api.handleViewportReady(fakeViewport(1280, 720));
    expect(resetZoomAndCenter).toHaveBeenCalledTimes(1);
    expect(resetZoomAndCenter).toHaveBeenCalledWith(A4_300);

    // Idempotent: a further re-armed notification must not re-fit.
    api.handleViewportReady(fakeViewport(1280, 720));
    expect(resetZoomAndCenter).toHaveBeenCalledTimes(1);
  });

  it('a real-size viewport at first notification fits immediately', () => {
    const { api, resetZoomAndCenter } = renderLifecycle();

    api.handleViewportReady(fakeViewport(800, 600));
    expect(resetZoomAndCenter).toHaveBeenCalledTimes(1);
    expect(resetZoomAndCenter).toHaveBeenCalledWith(A4_300);
  });
});