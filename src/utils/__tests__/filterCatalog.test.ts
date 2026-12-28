import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  preview: vi.fn(),
  apply: vi.fn(),
  clear: vi.fn(),
}));
vi.mock('../nativeEngineBridge', () => ({
  nativeImageOpPreview: native.preview,
  nativeImageOpApply: native.apply,
  nativeClearToolPreview: native.clear,
}));

import { ES_DICTIONARY } from '../../i18n/es';
import { JA_DICTIONARY } from '../../i18n/ja';
import type { FilterType } from '../../types/editor';
import {
  FILTER_CONTROLS,
  FILTER_LABELS,
  getDefaultFilterParams,
  isAdjustmentFilter,
  type ControlFilterType,
} from '../filterDefinitions';
import { applyImageOp, clearImageOpPreview, requestImageOpPreview } from '../imageOpPreview';
import type { NativeImageOpSpec } from '../nativeEngineBridge';
import { toNativeFilterSpec, toNativeImageOp, toNativeTonalSpec } from '../toolConfigs';

const ALL_TYPES = Object.keys(FILTER_LABELS) as FilterType[];
const CONTROL_TYPES = Object.keys(FILTER_CONTROLS) as ControlFilterType[];

describe('filter catalog', () => {
  it('translates every filter name, control label and option', () => {
    const texts = [
      ...Object.values(FILTER_LABELS),
      ...CONTROL_TYPES.flatMap((type) =>
        FILTER_CONTROLS[type].flatMap((c) => [
          c.label,
          ...(c.kind === 'select' ? c.options.map((o) => o.label) : []),
        ])
      ),
    ];
    for (const dict of [ES_DICTIONARY, JA_DICTIONARY]) {
      expect(texts.filter((text) => dict[text] === undefined)).toEqual([]);
    }
  });

  it('sends each filter to the engine under its own kind, with its dialog defaults intact', () => {
    for (const type of CONTROL_TYPES) {
      const defaults = getDefaultFilterParams(type);
      const spec = toNativeFilterSpec(type, defaults) as Record<string, unknown>;
      expect(spec.kind).toBe(type);
      for (const control of FILTER_CONTROLS[type]) {
        if (control.kind === 'hue-ranges' || !(control.key in spec)) continue;
        const expected =
          type === 'unsharp-mask' && control.key === 'amount' ? 150 : defaults[control.key];
        expect(spec[control.key], `${type}.${control.key}`).toBe(expected);
      }
    }
    expect(ALL_TYPES.filter(isAdjustmentFilter)).toEqual([
      'tone-curve',
      'gradient-map',
      'color-balance',
    ]);
  });

  it('keeps recorded actions with broken values inside the range the engine accepts', () => {
    expect(toNativeFilterSpec('pixelize', { size: 'abc' })).toEqual({ kind: 'pixelize', size: 12 });
    expect(toNativeFilterSpec('reduce-colors', { colors: 9999 })).toMatchObject({ colors: 64 });
    expect(toNativeFilterSpec('halftone', { mode: 'nope', inkColor: 'red' })).toMatchObject({
      mode: 'mono',
      inkColor: '#000000',
    });
    expect(toNativeFilterSpec('hsl-adjust', {})).toMatchObject({
      master: { hue: 0, saturation: 0, lightness: 0 },
    });
  });

  it('orders the hue ranges the way the engine reads them', () => {
    const params = getDefaultFilterParams('hsl-adjust') as {
      ranges: Record<string, { hue: number }>;
    };
    ['master', 'reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas'].forEach((id, i) => {
      params.ranges[id].hue = i;
    });
    const spec = toNativeFilterSpec('hsl-adjust', params);
    if (spec.kind !== 'hsl-adjust') throw new Error('wrong kind');
    expect(spec.master.hue).toBe(0);
    expect(spec.ranges.map((r) => r.hue)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('converts adjustment settings to pixel operations', () => {
    expect(
      toNativeImageOp('tone-curve', {
        type: 'curves',
        curves: { rgb: [[0, 0], [255, 51]], r: [], g: [], b: [] },
      })
    ).toMatchObject({ category: 'tonal', tonal: { kind: 'curves', rgb: [{ x: 0, y: 0 }, { x: 1, y: 0.2 }] } });
    const stops = [{ position: 0, color: '#102030' }];
    expect(toNativeImageOp('gradient-map', { stops, interpolation: 'smooth' })).toEqual({
      category: 'tonal',
      tonal: { kind: 'gradient-map', stops, smooth: true },
    });
    expect(toNativeImageOp('color-balance', { shadows: [1, 2, 3] })).toMatchObject({
      tonal: { shadows: [1, 2, 3], midtones: [0, 0, 0], preserveLuminosity: true },
    });
  });

  it('sends the chosen channel with a level correction', () => {
    expect(toNativeTonalSpec('level-correction', { channel: 'b' })).toMatchObject({ channel: 'b' });
  });
});

describe('image op preview', () => {
  const op = (size: number): NativeImageOpSpec => ({
    category: 'filter',
    filter: { kind: 'pixelize', size },
  });
  let finishPreview: Array<() => void>;
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  beforeEach(() => {
    finishPreview = [];
    native.preview.mockReset().mockImplementation(
      () => new Promise<null>((resolve) => finishPreview.push(() => resolve(null)))
    );
    native.apply.mockReset().mockResolvedValue({ modified: true });
    native.clear.mockReset();
  });

  it('skips the values in between while a preview is being computed', async () => {
    [2, 3, 4, 5].forEach((size) => requestImageOpPreview(op(size), 'l1', 'd1'));
    expect(native.preview).toHaveBeenCalledTimes(1);
    finishPreview[0]();
    await settle();
    expect(native.preview.mock.calls.map(([o]) => o)).toEqual([op(2), op(5)]);
    finishPreview[1]();
    await settle();
  });

  it('clears a preview that arrives after the dialog was cancelled', async () => {
    requestImageOpPreview(op(2), 'l1', 'd1');
    clearImageOpPreview();
    expect(native.clear).not.toHaveBeenCalled();
    finishPreview[0]();
    await settle();
    expect(native.clear).toHaveBeenCalledTimes(1);
  });

  it('applies after the running preview and does not flash the unfiltered layer', async () => {
    requestImageOpPreview(op(2), 'l1', 'd1');
    const applied = applyImageOp(op(3), 'l1', 'd1');
    clearImageOpPreview(); // the dialog closing
    expect(native.apply).not.toHaveBeenCalled();
    finishPreview[0]();
    await expect(applied).resolves.toEqual({ modified: true });
    expect(native.clear).not.toHaveBeenCalled();
  });

  it('removes the preview when applying fails', async () => {
    native.apply.mockRejectedValue(new Error('locked'));
    await expect(applyImageOp(op(3), 'l1', 'd1')).rejects.toThrow('locked');
    expect(native.clear).toHaveBeenCalledTimes(1);
  });
});
