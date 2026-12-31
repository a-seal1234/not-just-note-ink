import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LayerItem, LayerStyles } from '../../../types/editor';

vi.mock('react', async (importOriginal) =>
  (await import('../../../utils/__tests__/hookRunner')).mockReact(await importOriginal())
);
const updates = vi.hoisted(() => [] as Array<{ styles?: unknown; recordHistory?: boolean }>);
vi.mock('../../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  updateNativeLayer: async (_doc: string, _layer: string, patch: (typeof updates)[number]) => {
    updates.push({ styles: patch.styles, recordHistory: patch.recordHistory });
    return null;
  },
}));

import { renderHook, resetHooks } from '../../../utils/__tests__/hookRunner';
import { useLayerPropertiesAndMasks } from '../useLayerPropertiesAndMasks';

const stroke = (size: number): LayerStyles => ({
  stroke: { enabled: true, size, color: '#ff0000', position: 'outside', opacity: 1 },
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function mount(styles?: LayerStyles) {
  resetHooks();
  const layersRef = { current: [{ id: 'a', type: 'raster', styles }, { id: 'b' }] as LayerItem[] };
  const ctx = {
    layersRef,
    activeLayerIdRef: { current: 'a' },
    activeSessionIdRef: { current: 'doc' },
    selectedLayerIdsRef: { current: [] },
    setLayers: () => {},
    setActiveLayerId: () => {},
  } as unknown as Parameters<typeof useLayerPropertiesAndMasks>[0];
  const { previewLayerStyles, updateLayerStyles } = renderHook(() =>
    useLayerPropertiesAndMasks(ctx, { updateLayerThumbnail: () => {} } as never)
  );
  return { layersRef, previewLayerStyles, updateLayerStyles };
}

beforeEach(() => {
  updates.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('shows styles without undo steps and brings the old ones back on Cancel', async () => {
  const old = stroke(1);
  const api = mount(old);
  for (const size of [2, 3, 4]) api.previewLayerStyles('a', stroke(size));
  expect(api.layersRef.current[0].styles).toEqual(stroke(4));
  await settle();
  expect(updates[updates.length - 1]).toEqual({ styles: stroke(4), recordHistory: false });

  // The dialog is already closed and its layer forgotten
  api.previewLayerStyles(undefined, null);
  await settle();
  expect(api.layersRef.current[0].styles).toBe(old);
  expect(updates[updates.length - 1]).toEqual({ styles: old, recordHistory: false });
  expect(updates.some((u) => u.recordHistory)).toBe(false);
});

it('makes one undo step on OK that starts from the styles before the preview', async () => {
  const api = mount();
  api.previewLayerStyles('a', stroke(7));
  api.updateLayerStyles('a', stroke(8));
  api.previewLayerStyles(undefined, null);
  await settle();
  expect(api.layersRef.current[0].styles).toEqual(stroke(8));
  expect(updates.slice(-2)).toEqual([
    { styles: {}, recordHistory: false },
    { styles: stroke(8), recordHistory: true },
  ]);
});
