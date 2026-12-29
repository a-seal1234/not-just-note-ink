import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type React from 'react';
import type { LayerItem } from '../../../types/editor';

vi.mock('react', async (importOriginal) =>
  (await import('../../../utils/__tests__/hookRunner')).mockReact(await importOriginal())
);

import { useToolStore } from '../../../stores';
import { renderHook, resetHooks } from '../../../utils/__tests__/hookRunner';
import { useShapeAndFillTools, type UseShapeAndFillToolsParams } from '../useShapeAndFillTools';

type PtEvent = React.PointerEvent<HTMLElement> & { x: number; y: number };
const ev = (x: number, y: number) =>
  ({ x, y, pointerId: 1, preventDefault() {}, currentTarget: {} }) as unknown as PtEvent;

const activeLayer = {
  id: 'art',
  name: 'Art',
  type: 'raster',
  visible: true,
  locked: false,
  opacity: 0.4,
} as LayerItem;

const render = () =>
  renderHook(() =>
    useShapeAndFillTools({
      dimensions: { width: 100, height: 100, dpi: 300 },
      colorMode: 'color',
      layers: [activeLayer],
      activeLayer,
      activeLayerId: activeLayer.id,
      selection: null,
      isLayerEffectivelyVisible: () => true,
      getCanvasCoords: (e: PtEvent) => ({ x: e.x, y: e.y }),
    } as unknown as UseShapeAndFillToolsParams)
  );

function setFill(method: string, isTransparentColor = false) {
  useToolStore.setState((s) => ({
    tool: 'fill',
    isTransparentColor,
    fillSettings: { ...s.fillSettings, method, opacity: 0.5 } as typeof s.fillSettings,
  }));
}

/** Preview after pressing at (10, 10), then after dragging to (30, 10). */
function drag() {
  render().handleShapeFillPointerDown(ev(10, 10), { x: 10, y: 10 });
  const pressed = render();
  pressed.handleShapeFillPointerMove(ev(30, 10));
  return [pressed.lassoFillPreview, render().lassoFillPreview];
}

describe('lasso fill preview on a layer with 40% opacity', () => {
  const initial = useToolStore.getState();

  beforeEach(() => {
    resetHooks();
    vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useToolStore.setState(initial);
  });

  it('uses the layer opacity from the first point and while dragging', () => {
    setFill('lasso');
    const [first, dragged] = drag();
    expect(first!.points).toHaveLength(1);
    expect(first!.opacity).toBeCloseTo(0.2);
    expect(dragged!.points).toHaveLength(2);
    expect(dragged!.opacity).toBeCloseTo(0.2);
  });

  it.each([
    ['the erase lasso', 'lasso-erase', false],
    ['transparent ink', 'lasso', true],
  ])('keeps the tool opacity for %s', (_name, method, transparent) => {
    setFill(method, transparent);
    for (const preview of drag()) {
      expect(preview!.isTransparentInk).toBe(true);
      expect(preview!.opacity).toBeCloseTo(0.5);
    }
  });
});
