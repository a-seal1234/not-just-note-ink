import React from 'react';
import type { TateChuYokoMax } from '../types/editor';
import { TATE_CHU_YOKO_OPTIONS } from '../utils/textSettings';
import { useI18n } from '../i18n';
import { SegmentedControl } from './ui/SegmentedControl';

export const TATE_CHU_YOKO_HINT =
  'Sets short runs of half-width digits, letters, or !? side by side in vertical text';

/** Picks the longest half-width run that vertical text combines into one cell (縦中横). */
export const TateChuYokoControl: React.FC<{
  value: TateChuYokoMax | undefined;
  onChange: (value: TateChuYokoMax) => void;
  fullWidth?: boolean;
}> = ({ value, onChange, fullWidth }) => {
  const { t } = useI18n();
  return (
    <SegmentedControl
      size="xs"
      fullWidth={fullWidth}
      aria-label={t('Tate-chu-yoko')}
      data-testid="tate-chu-yoko-control"
      value={String(value ?? 0)}
      onChange={(next) => onChange(Number(next) as TateChuYokoMax)}
      options={TATE_CHU_YOKO_OPTIONS.map((max) => ({
        value: String(max),
        label: max === 0 ? t('Off') : String(max),
        title:
          max === 0
            ? t('Stack every character')
            : t('Combine runs of up to {count} characters', { count: max }),
      }))}
    />
  );
};
