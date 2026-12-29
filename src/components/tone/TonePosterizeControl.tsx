import React, { useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { TonePosterizeStep } from '../../types/editor';
import { MAX_TONE_POSTERIZE_STEPS, sanitizeTonePosterize } from '../../utils/toneCatalog';
import { useI18n } from '../../i18n';
import { ScrubSlider } from '../ui';

interface TonePosterizeControlProps {
  /** From the darkest to the lightest */
  steps: TonePosterizeStep[];
  onChange: (steps: TonePosterizeStep[]) => void;
}

const paper = (density: number) => {
  const light = Math.round(255 * (1 - density / 100));
  return `rgb(${light}, ${light}, ${light})`;
};

/**
 * The densities of the paint from dark to light, cut into bands that are drawn with one density
 * each. Drag an edge to move it, click a band to choose it, double-click to cut it in two.
 */
export const TonePosterizeControl: React.FC<TonePosterizeControlProps> = ({ steps, onChange }) => {
  const { t } = useI18n();
  const barRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<number | null>(null);
  const [chosen, setChosen] = useState(0);
  const index = Math.min(chosen, steps.length - 1);
  const [from, drawn] = steps[index];

  const densityAt = (clientX: number) => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect?.width) return 0;
    return Math.round(100 * (1 - (clientX - rect.left) / rect.width));
  };
  const setStep = (i: number, step: TonePosterizeStep) =>
    onChange(steps.map((s, k) => (k === i ? step : s)));
  // An edge stays between its neighbors
  const moveEdge = (i: number, to: number) => {
    const low = (steps[i + 1]?.[0] ?? 0) + 1;
    const high = (steps[i - 1]?.[0] ?? 101) - 1;
    const next = Math.max(low, Math.min(high, to));
    if (next !== steps[i][0]) setStep(i, [next, steps[i][1]]);
  };
  const removeStep = (i: number) => {
    if (steps.length > 1) onChange(steps.filter((_, k) => k !== i));
  };
  const cutAt = (density: number) => {
    if (density < 1 || density > 100 || steps.length >= MAX_TONE_POSTERIZE_STEPS) return;
    if (steps.some((s) => s[0] === density)) return;
    const next = sanitizeTonePosterize([...steps, [density, density]]);
    onChange(next);
    setChosen(next.findIndex((s) => s[0] === density));
  };

  return (
    <div className="space-y-1.5" data-testid="tone-posterize">
      <div
        ref={barRef}
        className="relative h-5 rounded-[3px] border border-ui-subtle select-none touch-none"
        style={{ background: '#fff' }}
        title={t('Drag an edge to move it, double-click to add one')}
        onDoubleClick={(e) => cutAt(densityAt(e.clientX))}
      >
        {steps.map(([start, density], i) => {
          const left = 100 - (steps[i - 1]?.[0] ?? 100);
          return (
            <div
              key={`band-${i}`}
              onPointerDown={() => setChosen(i)}
              className={`absolute inset-y-0 flex items-center justify-center overflow-hidden text-[9px] font-ui-mono tabular-nums cursor-pointer ${
                i === index ? 'outline outline-1 -outline-offset-1 outline-ui-accent' : ''
              }`}
              style={{
                left: `${left}%`,
                width: `${100 - start - left}%`,
                background: paper(density),
                color: density > 50 ? '#fff' : '#000',
              }}
            >
              {density}
            </div>
          );
        })}
        {steps.map(([start], i) => (
          <div
            key={`edge-${i}`}
            role="slider"
            tabIndex={0}
            aria-label={t('Edge {n}', { n: i + 1 })}
            aria-valuemin={1}
            aria-valuemax={100}
            aria-valuenow={start}
            onPointerDown={(e) => {
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              dragRef.current = i;
              setChosen(i);
            }}
            onPointerMove={(e) => {
              if (dragRef.current === i) moveEdge(i, densityAt(e.clientX));
            }}
            onLostPointerCapture={() => {
              dragRef.current = null;
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              const isLeft = e.key === 'ArrowLeft' || e.key === 'ArrowDown';
              if (isLeft || e.key === 'ArrowRight' || e.key === 'ArrowUp') {
                moveEdge(i, start + (isLeft ? 1 : -1) * (e.shiftKey ? 10 : 1));
              } else if (e.key === 'Delete' || e.key === 'Backspace') {
                removeStep(i);
              } else {
                return;
              }
              e.preventDefault();
              e.stopPropagation();
            }}
            className="absolute -inset-y-0.5 w-2 -ml-1 cursor-ew-resize flex justify-center focus:outline focus:outline-1 focus:outline-ui-accent"
            style={{ left: `${100 - start}%` }}
          >
            <span className="w-0.5 h-full bg-ui-accent" />
          </div>
        ))}
      </div>
      <div className="flex items-center gap-1">
        <ScrubSlider
          className="flex-1"
          label={t('Density of the band')}
          size="xs"
          min={0}
          max={100}
          step={1}
          defaultValue={from}
          unit="%"
          value={drawn}
          onChange={(v) => setStep(index, [from, Math.round(v)])}
        />
        <button
          type="button"
          disabled={steps.length < 2}
          title={t('Remove the band')}
          aria-label={t('Remove the band')}
          onClick={() => removeStep(index)}
          className="w-5 h-5 shrink-0 flex items-center justify-center rounded-ui-xs text-ui-muted hover:text-ui-danger hover:bg-ui-control-hover cursor-pointer disabled:opacity-40 disabled:cursor-default"
        >
          <X className="w-3 h-3" />
        </button>
      </div>
    </div>
  );
};
