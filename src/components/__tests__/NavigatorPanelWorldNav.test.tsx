/**
 * Continuous Scroll — Phase 1 fix + Phase 2A: Canvas Navigator strip mode.
 *
 * Static-markup smoke tests (repo convention: no jsdom): the Navigator panel
 * renders in both single-page mode (worldNav absent → behavior unchanged) and
 * World-Space strip mode (worldNav present → strip stage attribute set), for
 * every Phase 2A arrangement mode (linear / spread / grid / cross). The strip
 * composite itself is canvas-drawn; its geometry is covered by
 * `src/utils/__tests__/notebookNavigator.test.ts`.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CanvasNavigationHandle } from '../../hooks/useCanvasNavigation';
import { computeNotebookWorldLayout } from '../../utils/notebookLayout';
import type { NavigatorWorldNavState } from '../NavigatorPanel';
import { NavigatorPanel } from '../NavigatorPanel';

const A4 = { width: 2480, height: 3508 };

function fakeNavigation(): CanvasNavigationHandle {
  return {
    panRef: { current: { x: 0, y: 0 } },
    zoomRef: { current: 1 },
    rotationRef: { current: 0 },
    flipXRef: { current: false },
    flipYRef: { current: false },
    getCameraState: () => ({
      pan: { x: 0, y: 0 },
      zoom: 1,
      rotation: 0,
      flipX: false,
      flipY: false,
    }),
    subscribeCamera: () => () => {},
    getViewportSize: () => ({ width: 800, height: 600 }),
    setPanLive: () => {},
    commitCameraState: () => {},
  } as unknown as CanvasNavigationHandle;
}

function worldNav(over: Partial<NavigatorWorldNavState> = {}): NavigatorWorldNavState {
  const layout = computeNotebookWorldLayout([
    { id: 'p1', dimensions: A4 },
    { id: 'p2', dimensions: A4 },
    { id: 'p3', dimensions: A4 },
  ]);
  return {
    layout,
    activeRect: layout.rects[1],
    anchorPageIndex: 1,
    activePageIndex: 1,
    loadPagePreview: () => Promise.resolve(null),
    ...over,
  };
}

function render(props: Partial<React.ComponentProps<typeof NavigatorPanel>> = {}): string {
  return renderToStaticMarkup(
    <NavigatorPanel
      viewportRef={{ current: null }}
      navigation={fakeNavigation()}
      dimensions={{ width: 1920, height: 1080 }}
      layers={[]}
      showCheckerboard={false}
      zoom={1}
      rotation={0}
      flipX={false}
      flipY={false}
      onZoomIn={() => {}}
      onZoomOut={() => {}}
      onFitToScreen={() => {}}
      onZoomActualSize={() => {}}
      onRotateLeft={() => {}}
      onRotateRight={() => {}}
      onResetRotation={() => {}}
      onToggleFlipHorizontal={() => {}}
      onToggleFlipVertical={() => {}}
      {...props}
    />
  );
}

describe('NavigatorPanel Continuous Scroll strip mode', () => {
  it('renders the single-page stage when worldNav is absent (unchanged behavior)', () => {
    const html = render();
    expect(html).toContain('data-testid="navigator-preview-stage"');
    expect(html).toContain('data-world-nav="false"');
  });

  it('marks the stage as World-Space strip mode when worldNav is present', () => {
    const html = render({ worldNav: worldNav() });
    expect(html).toContain('data-testid="navigator-preview-stage"');
    expect(html).toContain('data-world-nav="true"');
  });

  it('renders the strip stage for edge anchors (start and end of notebook)', () => {
    const layout = computeNotebookWorldLayout([
      { id: 'p1', dimensions: A4 },
      { id: 'p2', dimensions: A4 },
      { id: 'p3', dimensions: A4 },
    ]);
    const start = render({
      worldNav: worldNav({ anchorPageIndex: 0, activeRect: layout.rects[0] }),
    });
    expect(start).toContain('data-world-nav="true"');
    const end = render({
      worldNav: worldNav({ anchorPageIndex: 2, activeRect: layout.rects[2] }),
    });
    expect(end).toContain('data-world-nav="true"');
  });

  it('does not crash with an empty notebook layout', () => {
    const emptyLayout = computeNotebookWorldLayout([]);
    const html = render({
      worldNav: worldNav({
        layout: emptyLayout,
        activeRect: { x: 0, y: 0, width: 100, height: 100, index: 0, pageId: 'x' },
        anchorPageIndex: 0,
      }),
    });
    expect(html).toContain('data-world-nav="true"');
  });
});

describe('NavigatorPanel Continuous Scroll — Phase 2A arrangement modes', () => {
  const PAGES = Array.from({ length: 12 }, (_, i) => ({ id: `p${i + 1}`, dimensions: A4 }));

  function renderWithArrangement(
    arrangement: 'linear' | 'spread' | 'grid' | 'cross',
    anchorPageIndex: number
  ): string {
    const layout = computeNotebookWorldLayout(PAGES, { arrangement, centerSize: 3 });
    const anchorRect = layout.rects[anchorPageIndex];
    return render({
      worldNav: {
        layout,
        activeRect: anchorRect,
        anchorPageIndex,
        activePageIndex: anchorPageIndex,
        loadPagePreview: () => Promise.resolve(null),
      },
    });
  }

  it('renders the world-nav stage for every arrangement mode', () => {
    for (const arrangement of ['linear', 'spread', 'grid', 'cross'] as const) {
      const html = renderWithArrangement(arrangement, 4);
      expect(html).toContain('data-world-nav="true"');
      expect(html).toContain('data-testid="navigator-preview-stage"');
    }
  });

  it('renders edge anchors in cross mode (first and last page)', () => {
    expect(renderWithArrangement('cross', 0)).toContain('data-world-nav="true"');
    expect(renderWithArrangement('cross', 11)).toContain('data-world-nav="true"');
  });

  it('renders grid mode at every anchor without crashing', () => {
    for (let anchor = 0; anchor < 12; anchor++) {
      expect(renderWithArrangement('grid', anchor)).toContain('data-world-nav="true"');
    }
  });
});