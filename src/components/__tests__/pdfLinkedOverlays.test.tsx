import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  computePdfPageFitBox,
  formatPdfLayerCssTransform,
  mapTextSpanToOverlayRect,
  quantizeZoomTier,
} from '../../services/pdf';
import {
  PdfLinkedOverlay,
  formatPdfTileErrorMessage,
  mapBlendModeToCss,
  partitionPdfLinkedLayersByInkOrder,
} from '../PdfLinkedOverlay';
import {
  PdfTextLayerOverlay,
  isPdfTextLayerPointerEnabled,
} from '../PdfTextLayerOverlay';
import type { LayerItem } from '../../types/editor';

function makeRasterLayer(id: string, visible = true): LayerItem {
  return {
    id,
    name: id,
    type: 'raster',
    visible,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
  };
}

function makePdfLayer(
  id: string,
  overrides: Partial<NonNullable<LayerItem['pdfLinked']>> = {},
  layerOverrides: Partial<LayerItem> = {}
): LayerItem {
  return {
    id,
    name: id,
    type: 'pdf-linked',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
    pdfLinked: {
      sourceId: 'src-1',
      pageIndex: 0,
      cropRect: null,
      transform: null,
      opacity: 1,
      blendMode: 'normal',
      renderBg: 'opaque',
      ...overrides,
    },
    ...layerOverrides,
  };
}

describe('PdfLinked coordinate & crop transform mapping', () => {
  it('quantizes continuous zoom values into stable discrete tiers', () => {
    expect(quantizeZoomTier(0.2)).toBe(0.25);
    expect(quantizeZoomTier(1.0)).toBe(1);
    expect(quantizeZoomTier(1.04)).toBe(1);
    expect(quantizeZoomTier(1.2)).toBe(1.5);
    expect(quantizeZoomTier(10)).toBe(4);
  });

  it('fits a cropped PDF rect cleanly inside document dimensions', () => {
    const fit = computePdfPageFitBox([50, 100, 300, 400], 600, 800, 600, 800);
    expect(fit.crop).toEqual([50, 100, 300, 400]);
    expect(fit.left).toBe(0);
    expect(fit.top).toBe(0);
    expect(fit.width).toBe(600);
    expect(fit.height).toBe(800);
  });

  it('maps text spans accurately with cropRect translation/scaling and drops out-of-crop spans', () => {
    // Cropped to [100, 200, 200, 100] scaled into a 400x200 container (2x scale)
    const inside = mapTextSpanToOverlayRect(
      { text: 'Hello', rect: [110, 220, 50, 20], pageIndex: 0 },
      [100, 200, 200, 100],
      600,
      800,
      400,
      200
    );
    expect(inside).toEqual({
      left: 20,
      top: 40,
      width: 100,
      height: 40,
      fontSize: 34,
      text: 'Hello',
      pageIndex: 0,
    });

    const outside = mapTextSpanToOverlayRect(
      { text: 'Hidden', rect: [10, 10, 40, 12], pageIndex: 0 },
      [100, 200, 200, 100],
      600,
      800,
      400,
      200
    );
    expect(outside).toBeNull();
  });

  it('formats affine transforms to CSS matrix()', () => {
    expect(formatPdfLayerCssTransform(null)).toBe('none');
    expect(formatPdfLayerCssTransform([1, 0, 0, 1, 24, 36])).toBe('matrix(1, 0, 0, 1, 24, 36)');
  });
});

describe('PdfLinkedOverlay & layer ordering', () => {
  it('renders null when document has no PdfLinked layers (Invariant 1)', () => {
    const html = renderToStaticMarkup(
      <PdfLinkedOverlay
        docId="doc-1"
        layers={[makeRasterLayer('ink-1')]}
        dimensions={{ width: 800, height: 600 }}
        pan={{ x: 0, y: 0 }}
        zoom={1}
        rotation={0}
        flipX={false}
        flipY={false}
      />
    );
    expect(html).toBe('');
  });

  it('partitions PdfLinked layers into underlay and overlay relative to ink order (top-first)', () => {
    // App layers array is top-first: index 0 is topmost, Background is last.
    const layers = [
      makePdfLayer('pdf-top'),
      makeRasterLayer('ink-main'),
      makePdfLayer('pdf-bg'),
    ];
    const { underlay, overlay } = partitionPdfLinkedLayersByInkOrder(layers);
    expect(underlay.map((l) => l.id)).toEqual(['pdf-bg']);
    expect(overlay.map((l) => l.id)).toEqual(['pdf-top']);

    // Typical PDF notebook stack: [Layer 1, PDF Page, Background] -> PDF is underlay.
    const notebookLayers = [
      makeRasterLayer('layer-1'),
      makePdfLayer('pdf-page'),
      makeRasterLayer('background'),
    ];
    const nb = partitionPdfLinkedLayersByInkOrder(notebookLayers);
    expect(nb.underlay.map((l) => l.id)).toEqual(['pdf-page']);
    expect(nb.overlay).toEqual([]);
  });

  it('maps blend modes safely to CSS mix-blend-mode', () => {
    expect(mapBlendModeToCss('multiply')).toBe('multiply');
    expect(mapBlendModeToCss('screen')).toBe('screen');
    expect(mapBlendModeToCss(undefined)).toBe('normal');
  });

  it('marks full-page layers engine-eligible: no DOM canvas, transparent container (TASK-214 task 2)', () => {
    // The solid-white-box bug: an opaque DOM <canvas> floated above the
    // WebGPU canvas and occluded ink. Engine-eligible layers (full page, no
    // transform) must render through the engine compositor instead — the DOM
    // container stays transparent and carries no canvas.
    const html = renderToStaticMarkup(
      <PdfLinkedOverlay
        docId="doc-1"
        layers={[makePdfLayer('pdf-bg')]}
        dimensions={{ width: 893, height: 1263 }}
        pan={{ x: 0, y: 0 }}
        zoom={1}
        rotation={0}
        flipX={false}
        flipY={false}
      />
    );
    expect(html).toContain('data-pdf-engine="engine"');
    expect(html).not.toContain('pdf-linked-canvas-pdf-bg');
    expect(html).toContain('background-color:transparent');
    expect(html).not.toContain('background-color:#ffffff');
  });

  it('keeps cropped/transformed snippet layers on the legacy DOM canvas path', () => {
    const html = renderToStaticMarkup(
      <PdfLinkedOverlay
        docId="doc-1"
        layers={[makePdfLayer('pdf-crop', { cropRect: [10, 10, 100, 100] })]}
        dimensions={{ width: 893, height: 1263 }}
        pan={{ x: 0, y: 0 }}
        zoom={1}
        rotation={0}
        flipX={false}
        flipY={false}
      />
    );
    expect(html).toContain('data-pdf-engine="dom"');
    expect(html).toContain('pdf-linked-canvas-pdf-crop');
    // Legacy path keeps the opaque renderBg container.
    expect(html).toContain('background-color:#ffffff');
  });

  it('respects opacity, blendMode, renderBg, and transform on PdfLinked markup', () => {
    const html = renderToStaticMarkup(
      <PdfLinkedOverlay
        docId="doc-1"
        layers={[
          makePdfLayer('pdf-bg', {
            renderBg: 'transparent',
            opacity: 0.5,
            blendMode: 'multiply',
            transform: [1, 0, 0, 1, 12, 24],
          }),
        ]}
        dimensions={{ width: 600, height: 800 }}
        pan={{ x: 0, y: 0 }}
        zoom={1}
        rotation={0}
        flipX={false}
        flipY={false}
      />
    );
    expect(html).toContain('data-pdf-render-bg="transparent"');
    expect(html).toContain('mix-blend-mode:multiply');
    expect(html).toContain('opacity:0.5');
    expect(html).toContain('matrix(1, 0, 0, 1, 12, 24)');
    expect(html).toContain('background-color:transparent');
  });
});

describe('Transparent Text Layer pointer-events gating', () => {
  it('enables pointer-events in text-select mode; explicit toggle wins over drawing tools', () => {
    const drawingTools = [
      'brush',
      'decoration',
      'eraser',
      'retouch',
      'liquify',
      'fill',
      'gradient',
      'shape',
      'pen',
    ];
    for (const tool of drawingTools) {
      // Mode OFF: the layer stays inert regardless of the tool.
      expect(isPdfTextLayerPointerEnabled(false, tool)).toBe(false);
      // Mode ON: the explicit toggle takes precedence over the active
      // drawing tool (TASK-214 S4 UX fix) — selection works immediately.
      expect(isPdfTextLayerPointerEnabled(true, tool)).toBe(true);
    }
    expect(isPdfTextLayerPointerEnabled(true)).toBe(true);
    expect(isPdfTextLayerPointerEnabled(false)).toBe(false);
    expect(isPdfTextLayerPointerEnabled(true, 'object')).toBe(true);
    expect(isPdfTextLayerPointerEnabled(false, 'text-select')).toBe(true);
  });

  it('renders null when document has no PdfLinked layers (Invariant 1)', () => {
    const html = renderToStaticMarkup(
      <PdfTextLayerOverlay
        docId="doc-1"
        layers={[makeRasterLayer('ink-1')]}
        dimensions={{ width: 600, height: 800 }}
        textSelectEnabled={true}
      />
    );
    expect(html).toBe('');
  });

  it('renders transparent aligned spans with pointer-events none vs auto', () => {
    const layers = [
      makePdfLayer('pdf-1', {
        sourceId: 'src-1',
        pageIndex: 0,
        cropRect: [100, 100, 300, 400],
        transform: [1, 0, 0, 1, 10, 20],
      }),
    ];
    const spans = {
      'src-1:0': [
        { text: 'Selectable PDF text', rect: [130, 150, 120, 20] as [number, number, number, number], pageIndex: 0 },
        { text: 'Outside crop', rect: [0, 0, 50, 20] as [number, number, number, number], pageIndex: 0 },
      ],
    };
    const pageSizes = {
      'src-1:0': { widthPt: 600, heightPt: 800 },
    };

    const drawingHtml = renderToStaticMarkup(
      <PdfTextLayerOverlay
        docId="doc-1"
        layers={layers}
        dimensions={{ width: 600, height: 800 }}
        textSelectEnabled={false}
        pageSizes={pageSizes}
        initialSpans={spans}
      />
    );
    expect(drawingHtml).toContain('data-pointer-events="none"');
    expect(drawingHtml).toContain('pointer-events:none');
    expect(drawingHtml).toContain('Selectable PDF text');
    expect(drawingHtml).not.toContain('Outside crop');

    const selectHtml = renderToStaticMarkup(
      <PdfTextLayerOverlay
        docId="doc-1"
        layers={layers}
        dimensions={{ width: 600, height: 800 }}
        textSelectEnabled={true}
        pageSizes={pageSizes}
        initialSpans={spans}
      />
    );
    expect(selectHtml).toContain('data-pointer-events="auto"');
    expect(selectHtml).toContain('pointer-events:auto');
    expect(selectHtml).toContain('user-select:text');
    expect(selectHtml).toContain('color:transparent');
    expect(selectHtml).toContain('matrix(1, 0, 0, 1, 10, 20)');
  });

  it('enforces pointer-events isolation across entire PdfLinkedOverlay and PdfTextLayerOverlay subtrees when textSelectEnabled is false', () => {
    const pdfLayers = [
      makePdfLayer('pdf-engine'),
      makePdfLayer('pdf-dom', { cropRect: [0, 0, 300, 400] }),
    ];
    const spans = {
      'src-1:0': [
        { text: 'Header text', rect: [20, 40, 200, 24] as [number, number, number, number], pageIndex: 0 },
        { text: 'Body text', rect: [20, 100, 260, 18] as [number, number, number, number], pageIndex: 0 },
      ],
    };
    const pageSizes = { 'src-1:0': { widthPt: 600, heightPt: 800 } };

    // 1. PdfLinkedOverlay (both engine-eligible and legacy DOM canvas layers)
    const linkedHtml = renderToStaticMarkup(
      <PdfLinkedOverlay
        docId="doc-1"
        layers={pdfLayers}
        dimensions={{ width: 600, height: 800 }}
        pan={{ x: 0, y: 0 }}
        zoom={1}
        rotation={0}
        flipX={false}
        flipY={false}
        placement="all"
      />
    );
    expect(linkedHtml).toContain('pointer-events-none');
    expect(linkedHtml).toContain('[&amp;_*]:pointer-events-none');
    expect(linkedHtml).not.toContain('pointer-events-auto');
    expect(linkedHtml).not.toContain('pointer-events:auto');

    // 2. PdfTextLayerOverlay with textSelectEnabled=false -> zero pointer-events:auto anywhere
    const textOffHtml = renderToStaticMarkup(
      <PdfTextLayerOverlay
        docId="doc-1"
        layers={pdfLayers}
        dimensions={{ width: 600, height: 800 }}
        textSelectEnabled={false}
        pageSizes={pageSizes}
        initialSpans={spans}
      />
    );
    expect(textOffHtml).toContain('pointer-events-none');
    expect(textOffHtml).toContain('[&amp;_*]:pointer-events-none');
    expect(textOffHtml).not.toContain('pointer-events-auto');
    expect(textOffHtml).not.toContain('pointer-events:auto');
    expect(textOffHtml).not.toContain('data-pointer-events="auto"');
    const offSpanMatches = textOffHtml.match(/data-testid="pdf-text-span"[^>]*style="([^"]*)"/g) ?? [];
    expect(offSpanMatches.length).toBeGreaterThanOrEqual(2);
    for (const m of offSpanMatches) {
      expect(m).toContain('pointer-events:none');
      expect(m).not.toContain('pointer-events:auto');
    }

    // 3. Toggle textSelectEnabled=true -> enables selection on wrapper, layer, and spans
    const textOnHtml = renderToStaticMarkup(
      <PdfTextLayerOverlay
        docId="doc-1"
        layers={pdfLayers}
        dimensions={{ width: 600, height: 800 }}
        textSelectEnabled={true}
        pageSizes={pageSizes}
        initialSpans={spans}
      />
    );
    expect(textOnHtml).toContain('pointer-events-auto');
    expect(textOnHtml).not.toContain('[&amp;_*]:pointer-events-none');
    expect(textOnHtml).toContain('data-pointer-events="auto"');
    expect(textOnHtml).toContain('user-select:text');

    // 4. Toggle back false -> immediately restores inert state
    const textOffAgainHtml = renderToStaticMarkup(
      <PdfTextLayerOverlay
        docId="doc-1"
        layers={pdfLayers}
        dimensions={{ width: 600, height: 800 }}
        textSelectEnabled={false}
        pageSizes={pageSizes}
        initialSpans={spans}
      />
    );
    expect(textOffAgainHtml).toBe(textOffHtml);
  });
});

describe('TASK-214 follow-up — PDF tile render error surfacing', () => {
  // The overlay used to swallow worker/init/render failures into a console.warn
  // and a blank canvas. formatPdfTileErrorMessage normalizes the failure for
  // the on-screen badge + structured console.error (the badge itself renders
  // from React state inside the tile effect; this repo's vitest environment is
  // node-only, so the pure formatting contract is pinned here).
  it('uses the Error message for Error failures', () => {
    expect(formatPdfTileErrorMessage(new Error('Failed to fetch pdfium.wasm (404)'))).toBe(
      'Failed to fetch pdfium.wasm (404)'
    );
  });

  it('stringifies non-Error failures instead of dropping them', () => {
    expect(formatPdfTileErrorMessage('worker crashed')).toBe('worker crashed');
    expect(formatPdfTileErrorMessage({ code: 42 })).toBe('[object Object]');
    expect(formatPdfTileErrorMessage(null)).toBe('null');
  });
});
