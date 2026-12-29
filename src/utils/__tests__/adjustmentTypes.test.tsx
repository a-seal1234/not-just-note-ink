import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AdjustmentModal } from '../../components/AdjustmentModal';
import { ES_DICTIONARY } from '../../i18n/es';
import { JA_DICTIONARY } from '../../i18n/ja';
import {
  ADJUSTMENT_LABELS,
  ADJUSTMENT_SLIDERS,
  ADJUSTMENT_TYPES,
  sliderAdjustment,
  isAdjustmentType,
  isSliderAdjustmentType,
} from '../adjustmentTypes';
import { sanitizeWireLayer } from '../collabSyncUtils';

describe('adjustment kinds', () => {
  it('has a translation for every text of every kind', () => {
    const texts = ADJUSTMENT_TYPES.flatMap((type) => [
      ADJUSTMENT_LABELS[type],
      `${ADJUSTMENT_LABELS[type]}...`,
      `New ${type.replace('-', ' ')}...`,
      `adjustmentType::${type}`,
      ...(isSliderAdjustmentType(type)
        ? [`${ADJUSTMENT_LABELS[type]} {n}`, ...ADJUSTMENT_SLIDERS[type].map((s) => s.label)]
        : []),
    ]);
    for (const dictionary of [ES_DICTIONARY, JA_DICTIONARY]) {
      expect(texts.filter((text) => !(text in dictionary))).toEqual([]);
    }
  });

  it('starts every kind with settings inside its limits', () => {
    for (const type of ADJUSTMENT_TYPES.filter(isSliderAdjustmentType)) {
      const data = sliderAdjustment(type) as unknown as Record<string, number>;
      expect(data.type).toBe(type);
      for (const s of ADJUSTMENT_SLIDERS[type]) {
        expect(data[s.key]).toBeGreaterThanOrEqual(s.min);
        expect(data[s.key]).toBeLessThanOrEqual(s.max);
      }
    }
  });

  it('reaches collaborators, unknown kinds do not', () => {
    const received = (adjustmentData: unknown) =>
      sanitizeWireLayer({ id: 'a', name: 'A', type: 'adjustment', adjustmentData })?.adjustmentData;
    for (const type of ADJUSTMENT_TYPES) expect(received({ type })).toEqual({ type });
    for (const type of ['unknown', 'toString', '__proto__', 7, null]) {
      expect(isAdjustmentType(type)).toBe(false);
      expect(received({ type })).toBeUndefined();
    }
  });

  it('offers all kinds in the dialog and shows the settings of the chosen one', () => {
    for (const type of ADJUSTMENT_TYPES.filter(isSliderAdjustmentType)) {
      const html = renderToStaticMarkup(
        <AdjustmentModal isOpen onClose={vi.fn()} onApply={vi.fn()} initialType={type} />
      );
      for (const label of Object.values(ADJUSTMENT_LABELS)) expect(html).toContain(`>${label}</button>`);
      expect(html.match(/type="range"/g)?.length ?? 0).toBe(ADJUSTMENT_SLIDERS[type].length);
    }
  });
});
