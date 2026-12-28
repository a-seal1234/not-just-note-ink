import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type React from 'react';
import type { LayerItem } from '../../../types/editor';

vi.mock('react', async (importOriginal) =>
  (await import('../../../utils/__tests__/hookRunner')).mockReact(await importOriginal())
);
const easyFill = vi.hoisted(() => vi.fn(async () => ({ modified: false })));
const areaPreview = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock('../../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  nativeEasyFillDoc: easyFill,
  nativeEasyFillPreview: areaPreview,
}));

import { toolStoreActions, useToolStore } from '../../../stores';
import { fillAreaPalette } from '../../../components/canvasArea/FillAreaOverlay';
import { decodeEasyFillPreview } from '../../../utils/nativeEngineBridge';
import { renderHook, resetHooks } from '../../../utils/__tests__/hookRunner';
import { startEasyFillPreview } from '../easyFillPreview';
import { useShapeAndFillTools, type UseShapeAndFillToolsParams } from '../useShapeAndFillTools';

type PtEvent = React.PointerEvent<HTMLElement> & { x: number; y: number };
const ev = (x: number, y: number, type = 'pointermove') =>
  ({ x, y, type, pointerId: 1, preventDefault() {}, currentTarget: {} }) as unknown as PtEvent;

const activeLayer = {
  id: 'flats',
  name: 'Flats',
  type: 'raster',
  visible: true,
  locked: false,
  opacity: 1,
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

const mask = { x: 0, y: 0, width: 2, height: 1, cols: 2, rows: 1, data: new Uint8Array([254, 255]) };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function stroke(upType = 'pointerup') {
  render().handleShapeFillPointerDown(ev(10, 10), { x: 10, y: 10 });
  render().handleShapeFillPointerMove(ev(30, 10));
  const preview = render().lassoFillPreview;
  render().handleShapeFillPointerUp(ev(30, 10, upType), { x: 30, y: 10 });
  return preview;
}

describe('Easy Fill Brush', () => {
  const initial = useToolStore.getState();

  beforeEach(() => {
    resetHooks();
    easyFill.mockClear();
    areaPreview.mockReset().mockResolvedValue(null);
    vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
    toolStoreActions.selectTool('easy-fill');
    toolStoreActions.updateFillSettings({ brushSize: 20 });
    useToolStore.setState({ primaryColor: '#ff8800', isTransparentColor: false });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useToolStore.setState(initial);
  });

  it('shows the trail while dragging and fills once on release', () => {
    const preview = stroke();
    expect(preview).toMatchObject({ mode: 'easy-fill', brushSize: 20, color: '#ff8800' });
    expect(preview!.points).toHaveLength(2);
    expect(render().lassoFillPreview).toBeNull();
    expect(easyFill).toHaveBeenCalledTimes(1);
    expect((easyFill.mock.calls[0] as unknown[])[0]).toMatchObject({
      points: [[10, 10], [30, 10]],
      brushRadius: 10,
      color: '#ff8800',
      layerId: 'flats',
      detail: 8,
    });
  });

  it('erases the crossed areas with transparent ink', () => {
    useToolStore.setState({ isTransparentColor: true });
    expect(stroke()!.isTransparentInk).toBe(true);
    expect((easyFill.mock.calls[0] as unknown[])[0]).toMatchObject({ color: '#00000000' });
  });

  it('does nothing when the stroke is canceled', () => {
    stroke('pointercancel');
    expect(easyFill).not.toHaveBeenCalled();
  });

  it('shows the areas while dragging and until they are painted', async () => {
    areaPreview.mockResolvedValue({ serial: 1, partial: false, mask });
    render().handleShapeFillPointerDown(ev(10, 10), { x: 10, y: 10 });
    await flush();
    expect(render().fillAreaPreview).toMatchObject({ mask, color: '#ff8800', phase: 'drag' });
    // Asked with what the fill is going to use
    expect((areaPreview.mock.calls[0] as unknown[])[0]).toMatchObject({
      points: [[10, 10]],
      brushRadius: 10,
      layerId: 'flats',
    });

    let painted = (_: { modified: boolean }) => {};
    easyFill.mockReturnValueOnce(new Promise((resolve) => (painted = resolve)));
    render().handleShapeFillPointerUp(ev(10, 10, 'pointerup'), { x: 10, y: 10 });
    await flush();
    expect(render().fillAreaPreview).toMatchObject({ phase: 'filling' });
    painted({ modified: true });
    await flush();
    expect(render().fillAreaPreview).toMatchObject({ phase: 'done' });
    await new Promise((r) => setTimeout(r, 200));
    expect(render().fillAreaPreview).toBeNull();
  });

  it('hides the areas when the stroke is canceled', async () => {
    areaPreview.mockResolvedValue({ serial: 1, partial: false, mask });
    render().handleShapeFillPointerDown(ev(10, 10), { x: 10, y: 10 });
    await flush();
    render().handleShapeFillPointerUp(ev(10, 10, 'pointercancel'), { x: 10, y: 10 });
    expect(render().fillAreaPreview).toBeNull();
  });
});

describe('startEasyFillPreview', () => {
  it('sends one request at a time and only the latest state after it', async () => {
    const answers: ((v: unknown) => void)[] = [];
    const request = vi.fn(() => new Promise((resolve) => answers.push(resolve)));
    const onChange = vi.fn();
    const session = startEasyFillPreview(request as never, onChange);
    session.update();
    session.update();
    session.update();
    expect(request).toHaveBeenCalledTimes(1);
    answers[0]({ serial: 5, partial: false, mask });
    await flush();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith({ grow: false, knownSerial: 5 });
    answers[1]({ serial: 5, partial: false, mask: null });
    await flush();
    expect(request).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('asks for the rest of a large area until the brush is lifted', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ serial: 1, partial: true, mask })
      .mockResolvedValueOnce({ serial: 2, partial: false, mask });
    const onChange = vi.fn();
    startEasyFillPreview(request, onChange).update();
    await flush();
    expect(request).toHaveBeenLastCalledWith({ grow: true, knownSerial: 1 });
    expect(onChange).toHaveBeenLastCalledWith({ mask, partial: false });

    const lifted = vi.fn().mockResolvedValue({ serial: 1, partial: true, mask });
    const session = startEasyFillPreview(lifted, onChange);
    session.update();
    session.finish();
    await flush();
    expect(lifted).toHaveBeenCalledTimes(1);
  });
});

describe('Easy Fill preview pixels', () => {
  it('decodes the packed answer of the engine', () => {
    const raw = new Uint8Array(32 + 6);
    const view = new DataView(raw.buffer);
    [7, 1, -4, 8, 6, 4, 3, 2].forEach((v, i) => view.setInt32(i * 4, v, true));
    raw.set([0, 254, 255, 1, 2, 3], 32);
    expect(decodeEasyFillPreview(raw.buffer)).toMatchObject({
      serial: 7,
      partial: true,
      mask: { x: -4, y: 8, width: 6, height: 4, cols: 3, rows: 2 },
    });
    expect(decodeEasyFillPreview(raw.slice(0, 33))).toBeNull();
  });

  it('keeps a white fill visible on white paper', () => {
    const palette = fillAreaPalette('#ffffff', 1, false);
    expect(palette[0]).toBe(0);
    // Red channel: tinted inside, far from white at the contour
    expect(palette[254] & 0xff).toBeLessThan(220);
    expect(palette[255] & 0xff).toBeLessThan(60);
    expect(fillAreaPalette('#ff8800', 1, false)[254] & 0xffffff).toBe(0x0088ff);
  });
});
