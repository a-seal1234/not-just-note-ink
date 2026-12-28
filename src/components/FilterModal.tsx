import React, { useEffect, useState } from 'react';
import { SlidersHorizontal, X } from 'lucide-react';
import { AnyFilterParams } from '../hooks/useTonalAndFilterActions';
import { useDraggableDialog } from '../hooks/useDraggableDialog';
import { isImeComposing, useI18n } from '../i18n';
import {
  ControlFilterType,
  FILTER_CONTROLS,
  FILTER_LABELS,
  FilterParams,
  HUE_RANGE_IDS,
  HueRangeId,
  HueRanges,
  HueRangeValues,
  getDefaultFilterParams,
} from '../utils/filterDefinitions';
import { SegmentedControl } from './ui/SegmentedControl';

export interface FilterModalProps {
  isOpen: boolean;
  type: ControlFilterType;
  onClose: () => void;
  onApply: (type: ControlFilterType, params: AnyFilterParams) => void;
  onPreviewChange?: (type: ControlFilterType, params: AnyFilterParams, enabled: boolean) => void;
}

interface SliderFieldProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}

const SliderField: React.FC<SliderFieldProps> = ({ id, label, value, min, max, step, onChange }) => {
  // Text being typed; it may be out of range (or empty) until the field is left.
  const [draft, setDraft] = useState<string | null>(null);
  const clamp = (v: number) => Math.max(min, Math.min(max, v));

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <label htmlFor={id} className="text-[11px] text-ui-muted">
          {label}
        </label>
        <input
          id={id}
          type="number"
          min={min}
          max={max}
          step={step}
          value={draft ?? value}
          onChange={(e) => {
            setDraft(e.target.value);
            const typed = Number(e.target.value);
            if (e.target.value !== '' && Number.isFinite(typed)) onChange(clamp(typed));
          }}
          onBlur={() => setDraft(null)}
          className="w-16 bg-ui-input border border-ui-default rounded-ui-sm px-2 py-0.5 text-right font-ui-mono tabular-nums text-xs text-ui-primary"
        />
      </div>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => {
          setDraft(null);
          onChange(Number(e.target.value));
        }}
        className="w-full"
      />
    </div>
  );
};

const HueRangesField: React.FC<{
  ranges: HueRanges;
  /** Tints the whole layer: only the master values apply. */
  colorize: boolean;
  onChange: (ranges: HueRanges) => void;
}> = ({ ranges, colorize, onChange }) => {
  const { t, tc } = useI18n();
  const [selected, setSelected] = useState<HueRangeId>('master');
  const active = colorize ? 'master' : selected;
  const values = ranges[active];
  const set = (patch: Partial<HueRangeValues>) =>
    onChange({ ...ranges, [active]: { ...values, ...patch } });

  const isEdited = (id: HueRangeId) =>
    ranges[id].hue !== 0 || ranges[id].saturation !== 0 || ranges[id].lightness !== 0;
  const rangeLabels: Record<HueRangeId, string> = {
    master: tc('hueRange', 'All'),
    reds: t('Reds'),
    yellows: t('Yellows'),
    greens: t('Greens'),
    cyans: t('Cyans'),
    blues: t('Blues'),
    magentas: t('Magentas'),
  };

  return (
    <div className="space-y-4">
      {!colorize && (
        <SegmentedControl<HueRangeId>
          value={active}
          onChange={setSelected}
          options={HUE_RANGE_IDS.map((id) => ({
            value: id,
            // The dot marks ranges that already have changes
            label: isEdited(id) ? `${rangeLabels[id]} •` : rangeLabels[id],
          }))}
          fullWidth
          wrap
          aria-label={t('Color Range')}
        />
      )}
      <SliderField
        id="filter-hsl-hue"
        label={t('Hue')}
        min={-180}
        max={180}
        step={1}
        value={values.hue}
        onChange={(hue) => set({ hue })}
      />
      <SliderField
        id="filter-hsl-saturation"
        label={t('Saturation')}
        min={-100}
        max={100}
        step={1}
        value={values.saturation}
        onChange={(saturation) => set({ saturation })}
      />
      <SliderField
        id="filter-hsl-lightness"
        label={t('Lightness')}
        min={-100}
        max={100}
        step={1}
        value={values.lightness}
        onChange={(lightness) => set({ lightness })}
      />
    </div>
  );
};

/** Filter settings with live preview. Mount it with `key={type}`: settings start at the defaults. */
export const FilterModal: React.FC<FilterModalProps> = ({
  isOpen,
  type,
  onClose,
  onApply,
  onPreviewChange,
}) => {
  const { t, tc, td } = useI18n();
  const [params, setParams] = useState<FilterParams>(() => getDefaultFilterParams(type));
  const [preview, setPreview] = useState(true);
  const { handleProps, dialogStyle } = useDraggableDialog();

  const setParam = (key: string, value: unknown) =>
    setParams((prev) => ({ ...prev, [key]: value }));

  const handleConfirm = () => {
    onApply(type, params);
    onClose();
  };

  useEffect(() => {
    if (isOpen) onPreviewChange?.(type, params, preview);
  }, [isOpen, type, params, preview, onPreviewChange]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (
        e.key === 'Enter' &&
        // Enter on Cancel, Reset or the close button must press that button
        !(e.target as Element | null)?.closest?.('[data-dialog-action]')
      ) {
        e.preventDefault();
        e.stopPropagation();
        onApply(type, params);
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, type, params, onApply, onClose]);

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="filter-modal-title"
      data-testid="filter-modal"
      // No tint: it would falsify the colors of the preview behind the dialog
      className="fixed inset-0 z-50 flex items-center justify-center p-4 select-none"
    >
      <div
        style={dialogStyle}
        className="w-[360px] max-w-[95vw] bg-ui-panel border border-ui-default rounded-ui-lg shadow-ui-popover flex flex-col overflow-hidden text-xs text-ui-primary"
      >
        {/* Title Bar */}
        <div
          {...handleProps}
          className="h-10 px-4 bg-ui-header border-b border-ui-subtle flex items-center justify-between cursor-move"
        >
          <div className="flex items-center gap-2 min-w-0">
            <SlidersHorizontal className="w-3.5 h-3.5 text-ui-accent shrink-0" />
            <span id="filter-modal-title" className="text-xs font-medium text-ui-primary truncate">
              {td(FILTER_LABELS[type])}
            </span>
          </div>
          <button
            type="button"
            data-dialog-action
            onClick={onClose}
            aria-label={tc('action', 'Close')}
            title={t('Cancel (Esc)')}
            className="w-6 h-6 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 space-y-4 max-h-[75vh] overflow-y-auto">
          {FILTER_CONTROLS[type].map((control) => {
            if (control.visibleWhen && !control.visibleWhen(params)) return null;
            const id = `filter-${type}-${control.key}`;
            const label = td(control.label);
            const value = params[control.key];
            switch (control.kind) {
              case 'slider':
                return (
                  <SliderField
                    key={id}
                    id={id}
                    label={label}
                    min={control.min}
                    max={control.max}
                    step={control.step}
                    value={value as number}
                    onChange={(v) => setParam(control.key, v)}
                  />
                );
              case 'toggle':
                return (
                  <label
                    key={id}
                    className="flex items-center justify-between bg-ui-header border border-ui-subtle rounded-ui-sm px-3 py-2 cursor-pointer"
                  >
                    <span className="text-[11px] text-ui-primary">{label}</span>
                    <input
                      type="checkbox"
                      checked={value === true}
                      onChange={(e) => setParam(control.key, e.target.checked)}
                      className="cursor-pointer"
                    />
                  </label>
                );
              case 'color':
                return (
                  <div key={id} className="flex items-center justify-between">
                    <label htmlFor={id} className="text-[11px] text-ui-muted">
                      {label}
                    </label>
                    <input
                      id={id}
                      type="color"
                      value={value as string}
                      onChange={(e) => setParam(control.key, e.target.value)}
                      className="w-16 h-7 rounded-ui-xs border border-ui-default bg-transparent cursor-pointer p-0"
                    />
                  </div>
                );
              case 'select':
                return (
                  <div key={id} className="space-y-1.5">
                    <span className="block text-[11px] text-ui-muted">{label}</span>
                    <SegmentedControl<string>
                      value={value as string}
                      onChange={(v) => setParam(control.key, v)}
                      options={control.options.map((o) => ({ value: o.value, label: td(o.label) }))}
                      fullWidth
                      wrap={control.options.length > 3}
                      aria-label={label}
                    />
                  </div>
                );
              case 'hue-ranges':
                return (
                  <HueRangesField
                    key={id}
                    ranges={value as HueRanges}
                    colorize={params.colorize === true}
                    onChange={(ranges) => setParam(control.key, ranges)}
                  />
                );
            }
          })}
        </div>

        {/* Footer */}
        <div className="px-4 py-2.5 bg-ui-header border-t border-ui-subtle flex items-center justify-between">
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5 cursor-pointer text-[11px] text-ui-secondary hover:text-ui-primary">
              <input
                type="checkbox"
                checked={preview}
                onChange={(e) => setPreview(e.target.checked)}
              />
              <span>{t('Preview')}</span>
            </label>
            <button
              type="button"
              data-dialog-action
              onClick={() => setParams(getDefaultFilterParams(type))}
              className="text-[11px] text-ui-muted hover:text-ui-primary transition-colors cursor-pointer"
            >
              {t('Reset')}
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-dialog-action
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default text-xs font-medium text-ui-primary transition-colors cursor-pointer"
            >
              {t('Cancel')}
            </button>
            <button
              type="button"
              autoFocus
              onClick={handleConfirm}
              className="px-4 py-1.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast hover:opacity-90 text-xs font-medium transition-opacity cursor-pointer"
            >
              {t('Apply')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
