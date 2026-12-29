import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasAreaProps } from '../canvasArea/types';

vi.mock('../canvasArea/useCompositorViewport', () => ({ useCompositorViewport: vi.fn() }));

import { CanvasArea } from '../CanvasArea';
import { useCompositorViewport } from '../canvasArea/useCompositorViewport';
import { useToolStore } from '../../stores';

describe('CanvasArea text session', () => {
  beforeEach(() => vi.mocked(useCompositorViewport).mockClear());

  it.each([
    ['an edited layer', { editingLayerId: 'speech' }, 'speech'],
    ['a new text', { editingLayerId: null }, null],
    ['no session', null, undefined],
  ])('passes %s to the compositor', (_name, textSession, expected) => {
    const props = {
      viewportRef: { current: null },
      dimensions: { width: 100, height: 100, dpi: 300 },
      brushSettings: useToolStore.getState().brushSettings,
      zoom: 1,
      pan: { x: 0, y: 0 },
      rotation: 0,
      layers: [],
      hasOpenDocument: false,
      textSession,
    } as unknown as CanvasAreaProps;
    renderToStaticMarkup(<CanvasArea {...props} />);
    expect(vi.mocked(useCompositorViewport).mock.lastCall![0].editingTextLayerId).toBe(expected);
  });
});
