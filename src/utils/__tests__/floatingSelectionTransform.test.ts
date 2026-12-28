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
const calls = vi.hoisted(() => ({ list: [] as string[] }));

vi.mock('../nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const out: Record<string, unknown> = { ...actual };
  for (const [name, value] of Object.entries(actual)) {
    if (typeof value === 'function' && /^native[A-Z]/.test(name)) {
      out[name] = async () => {
        calls.list.push(name);
        await Promise.resolve();
        calls.list.push(`${name}:done`);
        return null;
      };
    }
  }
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

function tools(floating: boolean) {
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
    updateLayerThumbnail: vi.fn(),
    showToast: vi.fn(),
  } as unknown as Parameters<typeof useSelectionTools>[0]);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('transform while a selection floats (issue #26)', () => {
  beforeEach(() => {
    calls.list = [];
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
});
