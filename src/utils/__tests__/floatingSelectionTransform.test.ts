import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../types/editor';

/** The hook is called outside a renderer; `useState` hands out `stateSeeds` first. */
const stateSeeds = vi.hoisted(() => ({ queue: [] as unknown[] }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const overrides = {
    useCallback: <T>(fn: T) => fn,
    useEffect: () => {},
    useRef: <T>(v: T) => ({ current: v }),
    useMemo: <T>(fn: () => T) => fn(),
    useState: <T>(v: T) => [stateSeeds.queue.length > 0 ? stateSeeds.queue.shift() : v, () => {}],
    useSyncExternalStore: <T>(_s: unknown, get: () => T) => get(),
    useDebugValue: () => {},
  };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

/** Native commands in order; a command is listed as `name:done` once it has resolved. */
const calls = vi.hoisted(() => ({ list: [] as string[], layerIds: [] as unknown[] }));

vi.mock('../nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const out: Record<string, unknown> = { ...actual };
  for (const [name, value] of Object.entries(actual)) {
    if (typeof value === 'function' && /^native[A-Z]/.test(name)) {
      out[name] = async (...args: unknown[]) => {
        calls.list.push(name);
        if (name === 'nativeTransformBegin') calls.layerIds.push(args[1]);
        await Promise.resolve();
        calls.list.push(`${name}:done`);
        return null;
      };
    }
  }
  out.whenNativeVectorRasterIdle = async () => {
    await Promise.resolve();
    calls.list.push('text stored');
  };
  return out;
});

import { useSelectionTools } from '../../hooks/drawing/useSelectionTools';

const LAYER = {
  id: 'ink',
  name: 'ink',
  type: 'raster',
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  parentId: null,
} as unknown as LayerItem;

function tools(floating: boolean, finishOpenText?: () => LayerItem | undefined) {
  const bounds = { x: 0, y: 0, width: 64, height: 64 };
  stateSeeds.queue = [
    { bounds, ...(floating ? { floating: { layerId: 'ink', x: 20, y: 0, width: 64, height: 64 } } : {}) },
  ];
  return useSelectionTools({
    dimensions: { width: 512, height: 512, dpi: 72 },
    layers: [LAYER],
    activeLayer: LAYER,
    activeLayerId: 'ink',
    selectedLayerIds: ['ink'],
    flushPendingHistoryTasks: vi.fn(),
    finishOpenText,
    updateLayerThumbnail: vi.fn(),
    showToast: vi.fn(),
  } as unknown as Parameters<typeof useSelectionTools>[0]);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('transform while a selection floats (issue #26)', () => {
  beforeEach(() => {
    calls.list = [];
    calls.layerIds = [];
  });

  it.each([
    ['handleStartTransform', () => tools(true).handleStartTransform('affine')],
    ['handleStartTransformLayer', () => tools(true).handleStartTransformLayer('ink')],
  ])('%s puts the floating pixels down before it reads the layer', async (_name, start) => {
    start();
    await settle();
    expect(calls.list.slice(0, 3)).toEqual([
      'nativeSelectionCommitFloating',
      'nativeSelectionCommitFloating:done',
      'nativeTransformBegin',
    ]);
  });

  it('begins at once when nothing floats', () => {
    tools(false).handleStartTransform('affine');
    expect(calls.list).toEqual(['nativeTransformBegin']);
  });

  it('stores an open text before it copies the pixels, and transforms a new one', async () => {
    tools(false, () => LAYER).handleStartTransform('affine');
    tools(false, () => ({ ...LAYER, id: 'new-text' })).handleStartTransform('affine');
    tools(false, () => LAYER).handleStartTransformLayer('ink');
    expect(calls.list).toEqual([]);
    await settle();
    expect(calls.list.lastIndexOf('text stored')).toBeLessThan(calls.list.indexOf('nativeTransformBegin'));
    expect(calls.layerIds).toEqual([['ink'], ['new-text'], ['ink']]);
  });
});
