import React, { useEffect, useRef, useState } from 'react';
import { Diamond } from 'lucide-react';
import { isImeComposing, useI18n } from '../i18n';
import type { AnimationEasing } from '../types/editor';
import {
  ANIMATION_EASINGS,
  getEasing,
  hasKeyAt,
  moveKey,
  setEasing,
  type AnimationKey,
  type KeyTrack,
} from '../utils/animationKeys';
import { AUDIO_ROW_HEIGHT } from './AnimationAudioTracks';

export const trackButtonCls = (isOn: boolean) =>
  `p-1 rounded-ui-xs transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
    isOn
      ? 'bg-ui-accent-subtle text-ui-accent'
      : 'text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover'
  }`;

export const trackSelectCls =
  'bg-ui-input border border-ui-subtle rounded-ui-sm px-1 py-0.5 text-[10px] text-ui-primary outline-none cursor-pointer';

/** What part of the timeline is visible, the same for every row */
export interface TrackViewProps {
  currentFrame: number;
  totalFrames: number;
  frameWidth: number;
  firstVisibleFrame: number;
  lastVisibleFrame: number;
  onSeek: (frame: number) => void;
}

interface KeyTrackRowProps<K extends AnimationKey, T extends KeyTrack<K>> extends TrackViewProps {
  /** Start of the test ids of the row and its keys */
  testId: string;
  track: T & KeyTrack<K>;
  keyTitle: string;
  /** Written behind each key */
  getKeyLabel?: (key: K) => string;
  isSelected: boolean;
  onSelect: () => void;
  onChange: (track: T) => void;
}

const isSamePose = <K extends AnimationKey>(a: K, b: K) =>
  (Object.keys(a) as (keyof K)[]).every((k) => k === 'frame' || k === 'easing' || a[k] === b[k]);

/** Keys of a movement: click one to go to its frame, drag it to another frame. */
export function KeyTrackRow<K extends AnimationKey, T extends KeyTrack<K>>({
  testId,
  track: saved,
  keyTitle,
  getKeyLabel,
  isSelected,
  currentFrame,
  totalFrames,
  frameWidth,
  firstVisibleFrame,
  lastVisibleFrame,
  onSelect,
  onChange,
  onSeek,
}: KeyTrackRowProps<K, T>): React.ReactElement {
  const [preview, setPreview] = useState<(T & KeyTrack<K>) | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const endDragRef = useRef<(() => void) | null>(null);
  const latestRef = useRef({ onChange, onSeek, frameWidth });
  latestRef.current = { onChange, onSeek, frameWidth };

  useEffect(() => () => endDragRef.current?.(), []);

  const { keys } = preview ?? saved;
  const center = (frame: number) => `${((frame + 0.5) / totalFrames) * 100}%`;
  // Measured from the row itself, so scrolling during a drag counts too
  const frameAt = (clientX: number) =>
    (clientX - (rowRef.current?.getBoundingClientRect().left ?? 0)) / latestRef.current.frameWidth;

  const startDrag = (e: React.PointerEvent<HTMLDivElement>, key: AnimationKey) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    endDragRef.current?.();
    onSelect();

    const startsAt = frameAt(e.clientX);
    let latest = saved;
    const finish = (save: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      endDragRef.current = null;
      setPreview(null);
      if (!save) return;
      if (latest !== saved) latestRef.current.onChange(latest);
      else latestRef.current.onSeek(key.frame);
    };
    const onMove = (ev: PointerEvent) => {
      const delta = Math.round(frameAt(ev.clientX) - startsAt);
      latest = moveKey(saved, key.frame, key.frame + delta, totalFrames);
      setPreview(latest);
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };
    endDragRef.current = onCancel;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
  };

  return (
    <div
      ref={rowRef}
      data-testid={`${testId}-row`}
      style={{ height: AUDIO_ROW_HEIGHT }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        onSelect();
        onSeek(Math.floor(frameAt(e.clientX)));
      }}
      className={`relative border-t border-ui-subtle cursor-pointer ${
        isSelected ? 'bg-ui-accent-subtle/40' : ''
      }`}
    >
      {keys.map((key, i) => {
        const next = keys[i + 1];
        if (!next || next.frame < firstVisibleFrame || key.frame > lastVisibleFrame) return null;
        return (
          <div
            key={`move-${i}`}
            style={{
              left: center(key.frame),
              right: `${100 - ((next.frame + 0.5) / totalFrames) * 100}%`,
            }}
            className={`absolute top-1/2 border-t pointer-events-none ${
              isSamePose(key, next)
                ? 'border-ui-subtle'
                : `border-ui-accent ${key.easing === 'hold' ? 'border-dashed' : ''}`
            }`}
          />
        );
      })}
      {getKeyLabel &&
        keys.map((key, i) => {
          const end = Math.min(keys[i + 1]?.frame ?? totalFrames, totalFrames);
          if (end <= firstVisibleFrame || key.frame > lastVisibleFrame) return null;
          return (
            <span
              key={`label-${i}`}
              style={{
                left: `calc(${center(key.frame)} + 8px)`,
                right: `calc(${100 - ((end + 0.5) / totalFrames) * 100}% + 8px)`,
              }}
              className="absolute inset-y-0 flex items-center overflow-hidden pointer-events-none text-[9px] text-ui-secondary"
            >
              <span className="truncate bg-ui-input px-0.5">{getKeyLabel(key)}</span>
            </span>
          );
        })}
      {keys.map((key, i) =>
        key.frame < firstVisibleFrame ||
        key.frame > lastVisibleFrame ||
        key.frame >= totalFrames ? null : (
          <div
            // The key under the pointer changes its frame, but not its place in the list
            key={i}
            data-testid={`${testId}-key-${key.frame}`}
            onPointerDown={(e) => startDrag(e, saved.keys[i])}
            title={keyTitle}
            style={{ left: center(key.frame) }}
            className="absolute inset-y-0 w-4 -translate-x-1/2 flex items-center justify-center cursor-ew-resize group"
          >
            <span
              className={`w-2.5 h-2.5 rotate-45 border border-ui-accent group-hover:bg-ui-accent ${
                key.frame === currentFrame ? 'bg-ui-accent' : 'bg-ui-input'
              }`}
            />
          </div>
        )
      )}
    </div>
  );
}

interface KeyToggleProps {
  testId: string;
  track: KeyTrack;
  frame: number;
  addLabel: string;
  removeLabel: string;
  lastKeyLabel: string;
  onAdd: () => void;
  onRemove: () => void;
}

/** Adds a key on the current frame or removes the one that is there. */
export const KeyToggle: React.FC<KeyToggleProps> = ({
  testId,
  track,
  frame,
  addLabel,
  removeLabel,
  lastKeyLabel,
  onAdd,
  onRemove,
}) => {
  const hasKey = hasKeyAt(track, frame);
  const isLastKey = hasKey && track.keys.length === 1;
  const label = hasKey ? removeLabel : addLabel;
  return (
    <button
      type="button"
      data-testid={testId}
      aria-pressed={hasKey}
      aria-label={label}
      title={isLastKey ? lastKeyLabel : label}
      disabled={isLastKey}
      onClick={hasKey ? onRemove : onAdd}
      className={trackButtonCls(hasKey)}
    >
      <Diamond className="w-3 h-3" fill={hasKey ? 'currentColor' : 'none'} />
    </button>
  );
};

interface EasingSelectProps<T extends KeyTrack> {
  testId: string;
  track: T;
  frame: number;
  onChange: (track: T) => void;
}

/** How the movement that the current frame is part of speeds up and slows down */
export function EasingSelect<T extends KeyTrack>({
  testId,
  track,
  frame,
  onChange,
}: EasingSelectProps<T>): React.ReactElement {
  const { t } = useI18n();
  const labels: Record<AnimationEasing, string> = {
    linear: t('Linear'),
    ease: t('Ease in and out'),
    'ease-in': t('Ease in'),
    'ease-out': t('Ease out'),
    hold: t('Hold, then jump'),
  };
  return (
    <select
      data-testid={testId}
      aria-label={t('Movement to the next key')}
      title={t('Movement to the next key')}
      value={getEasing(track, frame)}
      onChange={(e) => onChange(setEasing(track, frame, e.target.value as AnimationEasing))}
      className={trackSelectCls}
    >
      {ANIMATION_EASINGS.map((easing) => (
        <option key={easing} value={easing} className="bg-ui-elevated text-ui-primary">
          {labels[easing]}
        </option>
      ))}
    </select>
  );
}

interface NumberFieldProps {
  label: string;
  testId: string;
  value: number;
  unit?: string;
  min: number;
  max: number;
  decimals?: number;
  onCommit: (value: number) => void;
}

/** Takes over a typed number on Enter or when it loses focus, so that it is one undo step. */
export const NumberField: React.FC<NumberFieldProps> = ({
  label,
  testId,
  value,
  unit,
  min,
  max,
  decimals = 0,
  onCommit,
}) => {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = String(Number(value.toFixed(decimals)));
  const commit = () => {
    setDraft(null);
    const parsed = parseFloat((draft ?? '').replace(',', '.'));
    if (draft === null || draft === shown || !Number.isFinite(parsed)) return;
    onCommit(Math.max(min, Math.min(max, parsed)));
  };
  return (
    <label className="flex items-center gap-1 bg-ui-input border border-ui-subtle rounded-ui-sm px-1 py-0.5 focus-within:border-ui-accent-border">
      <span className="text-ui-muted">{label}</span>
      <input
        type="text"
        inputMode="decimal"
        data-testid={testId}
        value={draft ?? shown}
        onFocus={(e) => e.currentTarget.select?.()}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (isImeComposing(e)) return;
          if (e.key === 'Enter') commit();
          else if (e.key === 'Escape') setDraft(null);
        }}
        className="w-10 bg-transparent font-ui-mono tabular-nums text-[10px] text-ui-primary text-right outline-none"
      />
      {unit && <span className="text-[9px] font-ui-mono text-ui-muted">{unit}</span>}
    </label>
  );
};
