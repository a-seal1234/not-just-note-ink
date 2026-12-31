import React, { useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useI18n } from '../i18n';

interface FeatureSliderProps {
  id: string;
  label: string;
  value: number;
  onChange: (value: number) => void;
  /** Once the user is done with one change */
  onCommit: () => void;
  /** Lowest value: 0, or -1 for sliders that go both ways */
  min?: number;
  /** Where the slider starts. The track is filled from here. */
  origin?: number;
  /** What the two ends mean */
  ends?: readonly [React.ReactNode, React.ReactNode];
}

/** Values this close to the origin snap to it while dragging, in percent */
const SNAP = 4;

/** Slider with a name, an editable value, the meaning of both ends, and a way back to where it started. */
export const FeatureSlider: React.FC<FeatureSliderProps> = ({
  id,
  label,
  value,
  onChange,
  onCommit,
  min = 0,
  origin = 0,
  ends,
}) => {
  const { t } = useI18n();
  const dragging = useRef(false);
  const [draft, setDraft] = useState<string | null>(null);
  const skipBlur = useRef(false);
  const percent = Math.round(value * 100);
  const start = Math.round(origin * 100);
  const place = (v: number) => ((v - min) / (1 - min)) * 100;
  const changed = percent !== start;
  useEffect(() => setDraft(null), [id]);

  const set = (next: number) => {
    onChange(Math.min(1, Math.max(min, next / 100)));
  };
  const reset = () => {
    set(start);
    onCommit();
  };
  const commitDraft = () => {
    const typed = Number(draft?.replace(',', '.'));
    if (draft !== null && draft.trim() && Number.isFinite(typed) && !skipBlur.current) {
      set(Math.round(typed));
      onCommit();
    }
    skipBlur.current = false;
    setDraft(null);
  };

  return (
    <div className="space-y-0.5">
      <div className="flex items-center gap-1 h-5">
        <span
          className={`flex-1 min-w-0 truncate text-[11px] ${changed ? 'text-ui-primary' : 'text-ui-secondary'}`}
          title={label}
        >
          {label}
        </span>
        {changed && (
          <button
            type="button"
            onClick={reset}
            title={t('Reset')}
            aria-label={`${t('Reset')}: ${label}`}
            className="p-0.5 rounded-ui-xs text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
          </button>
        )}
        <input
          type="text"
          inputMode="numeric"
          aria-label={label}
          value={draft ?? percent}
          onFocus={(e) => {
            setDraft(String(percent));
            e.target.select();
          }}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitDraft}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape') skipBlur.current = true;
            if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
          }}
          className="w-8 shrink-0 px-0.5 rounded-ui-xs bg-transparent text-right text-[10px] font-ui-mono tabular-nums text-ui-muted hover:bg-ui-input focus:bg-ui-input focus:text-ui-primary outline-none"
        />
      </div>
      <input
        type="range"
        min={min * 100}
        max={100}
        value={percent}
        aria-label={label}
        data-testid={`mannequin-${id}`}
        onPointerDown={() => (dragging.current = true)}
        onChange={(e) => {
          const next = Number(e.target.value);
          set(dragging.current && Math.abs(next - start) < SNAP ? start : next);
        }}
        onPointerUp={() => {
          dragging.current = false;
          onCommit();
        }}
        onPointerCancel={() => (dragging.current = false)}
        onKeyUp={onCommit}
        onDoubleClick={reset}
        className="feature-slider block w-full"
        style={
          {
            '--from': place(Math.min(value, origin)),
            '--to': place(Math.max(value, origin)),
            '--origin': place(origin),
          } as React.CSSProperties
        }
      />
      {ends && (
        <div className="flex justify-between text-[9px] leading-none text-ui-muted">
          <span className="flex items-center gap-0.5">{ends[0]}</span>
          <span className="flex items-center gap-0.5">{ends[1]}</span>
        </div>
      )}
    </div>
  );
};
