import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';

vi.mock('react', async (importOriginal) =>
  (await import('../../../utils/__tests__/hookRunner')).mockReact(await importOriginal())
);
vi.mock('../../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getNativeDiagnostics: vi.fn().mockResolvedValue(null),
  subscribeNativeDiagnostics: () => () => {},
  subscribeNativeDeviceRecovered: () => () => {},
  setNativeDisplayConfig: vi.fn().mockResolvedValue(undefined),
}));

import { setNativeDisplayConfig } from '../../../utils/nativeEngineBridge';
import { renderHook, resetHooks } from '../../../utils/__tests__/hookRunner';
import { useCompositorViewport, type UseCompositorViewportParams } from '../useCompositorViewport';

// Frozen: hiding must not touch the stored layer, or a save during the edit would store it hidden
const layer = (id: string, type: LayerItem['type']) =>
  Object.freeze({ id, name: id, type, visible: true, opacity: 1 }) as LayerItem;

const layers = [layer('speech', 'text'), layer('cel-1', 'raster'), layer('cel-2', 'raster')];
const dimensions = { width: 100, height: 100, dpi: 300 } as UseCompositorViewportParams['dimensions'];

function render(editingTextLayerId?: string | null, animationTimeline: AnimationTimeline | null = null) {
  renderHook(() =>
    useCompositorViewport({
      viewportRef: { current: null },
      layers,
      dimensions,
      animationTimeline,
      nativeCanvasActive: true,
      showCheckerboard: true,
      editingTextLayerId,
    } as UseCompositorViewportParams)
  );
}

const pushed = () => vi.mocked(setNativeDisplayConfig).mock.lastCall![0].celVisibilityOverrides;

describe('hiding the text layer that is being edited', () => {
  beforeEach(() => {
    resetHooks();
    vi.mocked(setNativeDisplayConfig).mockClear();
  });

  it('hides the layer on the canvas during the edit and shows it again afterwards', () => {
    render();
    expect(pushed()).toEqual({});
    render('speech');
    expect(pushed()).toEqual({ speech: false });
    render(null);
    expect(pushed()).toEqual({});
    expect(setNativeDisplayConfig).toHaveBeenCalledTimes(3);
  });

  it('keeps the animation cel overrides', () => {
    const timeline = {
      currentFrame: 0,
      cels: { 0: 'cel-1', 1: 'cel-2' },
      isPlaying: false,
      onionSkin: { enabled: false },
    } as unknown as AnimationTimeline;
    render(null, timeline);
    const cels = pushed();
    expect(cels).toMatchObject({ 'cel-2': false });
    render('speech', timeline);
    expect(pushed()).toEqual({ ...cels, speech: false });
  });
});
