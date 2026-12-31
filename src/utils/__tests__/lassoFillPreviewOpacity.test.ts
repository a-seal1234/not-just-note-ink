import { describe, expect, it } from 'vitest';
import { lassoPreviewOpacity } from '../../hooks/drawing/useShapeAndFillTools';

describe('lasso fill preview opacity', () => {
  it('scales the fill preview by the active layer opacity', () => {
    expect(lassoPreviewOpacity(1, 0.4, false)).toBeCloseTo(0.4);
    expect(lassoPreviewOpacity(0.5, 0.5, false)).toBeCloseTo(0.25);
    expect(lassoPreviewOpacity(undefined, undefined, false)).toBe(1);
  });

  it('keeps the tool opacity for the erase preview', () => {
    expect(lassoPreviewOpacity(0.8, 0.2, true)).toBeCloseTo(0.8);
  });

  it('clamps out-of-range values', () => {
    expect(lassoPreviewOpacity(2, 1.5, false)).toBe(1);
    expect(lassoPreviewOpacity(-1, 0.5, false)).toBe(0);
  });
});
