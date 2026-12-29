import React from 'react';
import { Minus, Plus, Square, SquaresIntersect } from 'lucide-react';
import type { SelectionCombineMode } from '../types/editor';
import { SELECTION_MODE_OPTIONS } from '../utils/toolParams';
import { useI18n } from '../i18n';
import { SegmentedControl } from './ui/SegmentedControl';

const SELECTION_MODE_ICONS: Record<SelectionCombineMode, React.ReactNode> = {
  replace: <Square className="w-3 h-3" />,
  add: <Plus className="w-3 h-3" />,
  subtract: <Minus className="w-3 h-3" />,
  intersect: <SquaresIntersect className="w-3 h-3" />,
};

export interface SelectionModeControlProps {
  value: SelectionCombineMode;
  onChange: (mode: SelectionCombineMode) => void;
  fullWidth?: boolean;
  className?: string;
  testIdPrefix?: string;
}

/** Shared Selection Mode segmented icon selector (New / Add / Subtract / Intersect). */
export const SelectionModeControl: React.FC<SelectionModeControlProps> = React.memo(
  ({ value, onChange, fullWidth, className, testIdPrefix }) => {
    const { t } = useI18n();
    return (
      <SegmentedControl<SelectionCombineMode>
        size="xs"
        fullWidth={fullWidth}
        className={className}
        aria-label={t('Selection Mode')}
        data-testid={testIdPrefix}
        value={value}
        onChange={onChange}
        options={SELECTION_MODE_OPTIONS.map((opt) => ({
          value: opt.value,
          icon: SELECTION_MODE_ICONS[opt.value],
          title: t(opt.tooltip),
          'data-testid': testIdPrefix ? `${testIdPrefix}-${opt.value}` : undefined,
        }))}
      />
    );
  }
);
SelectionModeControl.displayName = 'SelectionModeControl';
