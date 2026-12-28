import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Music, Trash2, Volume2, VolumeX } from 'lucide-react';
import { useI18n } from '../i18n';
import type { AnimationAudioClip } from '../types/editor';
import { AudioSourceState, getPeak } from '../services/animationAudio';
import {
  MAX_AUDIO_VOLUME,
  getAudioClipEnd,
  getFramesForAudioClip,
  moveAudioClip,
  trimAudioClip,
} from '../utils/animationAudioClips';

export const AUDIO_ROW_HEIGHT = 28;

/** Height of a clip inside its row, px */
const CLIP_HEIGHT = AUDIO_ROW_HEIGHT - 4;

interface WaveformProps {
  source: Extract<AudioSourceState, { status: 'ready' }>;
  clip: AnimationAudioClip;
  fps: number;
  frameWidth: number;
  /** Part of the clip to draw, in timeline frames */
  from: number;
  to: number;
}

const Waveform = React.memo(({ source, clip, fps, frameWidth, from, to }: WaveformProps) => {
  const width = Math.max(1, Math.round((to - from) * frameWidth));
  const path = useMemo(() => {
    const secondsPerPx = 1 / (fps * frameWidth);
    const start = clip.trimStart + (from - clip.startFrame) / fps;
    const middle = CLIP_HEIGHT / 2;
    const y = (sample: number) =>
      (middle - Math.max(-1, Math.min(1, sample * clip.volume)) * (middle - 1)).toFixed(1);
    let top = '';
    let bottom = '';
    for (let x = 0; x <= width; x++) {
      const at = start + x * secondsPerPx;
      const [min, max] = getPeak(source, at, at + secondsPerPx);
      top += `${x ? 'L' : 'M'}${x} ${y(max)}`;
      bottom = `L${x} ${y(min)}${bottom}`;
    }
    return `${top}${bottom}Z`;
  }, [source, clip.trimStart, clip.startFrame, clip.volume, fps, frameWidth, from, width]);

  return (
    <svg
      width={width}
      height={CLIP_HEIGHT}
      style={{ left: `${(from - clip.startFrame) * frameWidth}px` }}
      className="absolute top-0 pointer-events-none"
    >
      <path d={path} fill="currentColor" stroke="currentColor" strokeWidth="0.6" />
    </svg>
  );
});

interface AudioTrackHeadersProps {
  clips: readonly AnimationAudioClip[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onChange: (clip: AnimationAudioClip) => void;
}

/** Names and mute buttons to the left of the scrolling track */
export const AudioTrackHeaders: React.FC<AudioTrackHeadersProps> = ({
  clips,
  selectedId,
  onSelect,
  onChange,
}) => {
  const { t } = useI18n();
  return (
    <>
      {clips.map((clip) => (
        <div
          key={clip.id}
          style={{ height: AUDIO_ROW_HEIGHT }}
          className={`flex items-center gap-1 px-1 border-t border-ui-subtle shrink-0 ${
            clip.id === selectedId ? 'bg-ui-accent-subtle text-ui-accent' : 'text-ui-secondary'
          }`}
        >
          <button
            type="button"
            data-testid={`animation-audio-mute-${clip.id}`}
            aria-pressed={clip.muted === true}
            aria-label={clip.muted ? t('Unmute') : t('Mute')}
            title={clip.muted ? t('Unmute') : t('Mute')}
            onClick={() => onChange({ ...clip, muted: !clip.muted })}
            className={`p-0.5 rounded-ui-xs hover:bg-ui-control-hover transition-colors cursor-pointer shrink-0 ${
              clip.muted ? 'text-ui-danger' : 'text-ui-icon-muted hover:text-ui-primary'
            }`}
          >
            {clip.muted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
          </button>
          <button
            type="button"
            title={clip.name}
            onClick={() => onSelect(clip.id)}
            className="flex-1 min-w-0 h-full text-left text-[10px] truncate cursor-pointer"
          >
            {clip.name}
          </button>
        </div>
      ))}
    </>
  );
};

interface AudioTrackRowsProps {
  clips: readonly AnimationAudioClip[];
  sources: ReadonlyMap<string, AudioSourceState>;
  selectedId: string | null;
  fps: number;
  totalFrames: number;
  frameWidth: number;
  firstVisibleFrame: number;
  lastVisibleFrame: number;
  onSelect: (id: string | null) => void;
  onChange: (clip: AnimationAudioClip) => void;
  /** Click on an empty part of a row */
  onSeek: (clientX: number) => void;
}

/** One row per sound: drag to move it by whole frames, drag its edges to trim it. */
export const AudioTrackRows: React.FC<AudioTrackRowsProps> = ({
  clips,
  sources,
  selectedId,
  fps,
  totalFrames,
  frameWidth,
  firstVisibleFrame,
  lastVisibleFrame,
  onSelect,
  onChange,
  onSeek,
}) => {
  const { t } = useI18n();
  const [preview, setPreview] = useState<AnimationAudioClip | null>(null);
  const rowsRef = useRef<HTMLDivElement | null>(null);
  const endDragRef = useRef<(() => void) | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const frameWidthRef = useRef(frameWidth);
  frameWidthRef.current = frameWidth;

  useEffect(() => () => endDragRef.current?.(), []);

  const startDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    clip: AnimationAudioClip,
    mode: 'move' | 'start' | 'end'
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    endDragRef.current?.();
    onSelect(clip.id);

    // Measured from the track itself, so scrolling during the drag counts too
    const frameAt = (clientX: number) =>
      (clientX - (rowsRef.current?.getBoundingClientRect().left ?? 0)) / frameWidthRef.current;
    const startsAt = frameAt(e.clientX);
    const source = sources.get(clip.sourceId);
    const fileDuration = source?.status === 'ready' ? source.buffer.duration : 0;
    // The end of a sound that is longer than the timeline is dragged from where it is visible
    const base =
      mode === 'end' && getAudioClipEnd(clip, fps) > totalFrames
        ? { ...clip, duration: (totalFrames - clip.startFrame) / fps }
        : clip;
    let latest = clip;

    const finish = (save: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      endDragRef.current = null;
      setPreview(null);
      if (save && latest !== clip) onChangeRef.current(latest);
    };
    const onMove = (ev: PointerEvent) => {
      const delta = Math.round(frameAt(ev.clientX) - startsAt);
      if (delta === 0) latest = clip;
      else if (mode === 'move') latest = moveAudioClip(clip, delta, totalFrames);
      else latest = trimAudioClip(base, mode, delta, fps, fileDuration);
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
    <div ref={rowsRef} data-testid="animation-audio-rows">
      {clips.map((saved) => {
        const clip = preview?.id === saved.id ? preview : saved;
        const source = sources.get(clip.sourceId);
        const end = Math.min(totalFrames, getAudioClipEnd(clip, fps));
        const from = Math.max(clip.startFrame, firstVisibleFrame);
        const to = Math.min(end, lastVisibleFrame);
        const isSelected = clip.id === selectedId;
        return (
          <div
            key={clip.id}
            style={{ height: AUDIO_ROW_HEIGHT }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              e.stopPropagation();
              onSelect(null);
              onSeek(e.clientX);
            }}
            className="relative border-t border-ui-subtle cursor-pointer"
          >
            {to > from && (
              <div
                data-testid={`animation-audio-clip-${clip.id}`}
                data-start-frame={clip.startFrame}
                onPointerDown={(e) => startDrag(e, saved, 'move')}
                style={{
                  left: `${(clip.startFrame / totalFrames) * 100}%`,
                  width: `${((end - clip.startFrame) / totalFrames) * 100}%`,
                  height: CLIP_HEIGHT,
                }}
                title={t('{name} — drag to move, drag the edges to trim', { name: clip.name })}
                className={`absolute top-[1px] rounded-ui-xs border overflow-hidden ${
                  preview?.id === clip.id ? 'cursor-grabbing' : 'cursor-grab'
                } ${
                  isSelected
                    ? 'border-ui-accent bg-ui-accent-subtle text-ui-accent'
                    : 'border-ui-default bg-ui-control text-ui-secondary'
                } ${clip.muted ? 'opacity-40' : ''}`}
              >
                {source?.status === 'ready' ? (
                  <Waveform
                    source={source}
                    clip={clip}
                    fps={fps}
                    frameWidth={frameWidth}
                    from={from}
                    to={to}
                  />
                ) : (
                  <span className="absolute inset-y-0 left-2 flex items-center text-[10px] whitespace-nowrap">
                    {source?.status === 'missing'
                      ? t('The audio file "{name}" is not on this computer', { name: clip.name })
                      : t('Loading...')}
                  </span>
                )}
                {(['start', 'end'] as const).map((edge) => (
                  <div
                    key={edge}
                    data-testid={`animation-audio-trim-${edge}-${clip.id}`}
                    onPointerDown={(e) => startDrag(e, saved, edge)}
                    className={`absolute inset-y-0 w-1.5 cursor-ew-resize hover:bg-ui-accent/40 ${
                      edge === 'start' ? 'left-0' : 'right-0'
                    }`}
                  />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

interface AudioClipControlsProps {
  clip: AnimationAudioClip;
  fps: number;
  totalFrames: number;
  onChange: (clip: AnimationAudioClip) => void;
  onFitTimeline: () => void;
  onDelete: () => void;
}

/** Settings of the selected sound, shown in place of the cel settings */
export const AudioClipControls: React.FC<AudioClipControlsProps> = ({
  clip,
  fps,
  totalFrames,
  onChange,
  onFitTimeline,
  onDelete,
}) => {
  const { t } = useI18n();
  const lastFrame = getFramesForAudioClip(clip, fps);
  // Applied when the slider is released: one undo step, and playback isn't restarted on the way
  const [draftVolume, setDraftVolume] = useState<number | null>(null);
  const volume = draftVolume ?? clip.volume;
  const applyVolume = (next: number | null) => {
    setDraftVolume(null);
    if (next !== null && next !== clip.volume) onChange({ ...clip, volume: next });
  };
  return (
    <>
      <span className="flex items-center gap-1 text-ui-accent font-medium max-w-48">
        <Music className="w-3 h-3 shrink-0" />
        <span className="truncate">{clip.name}</span>
      </span>
      <span className="font-ui-mono tabular-nums text-ui-secondary">
        F{clip.startFrame + 1}–F{lastFrame} · {clip.duration.toFixed(1)}s
      </span>
      <label className="flex items-center gap-1.5">
        <span>{t('Volume')}</span>
        <input
          type="range"
          min="0"
          max={MAX_AUDIO_VOLUME}
          step="0.05"
          data-testid="animation-audio-volume"
          value={volume}
          onChange={(e) => setDraftVolume(parseFloat(e.target.value))}
          onPointerUp={() => applyVolume(draftVolume)}
          onKeyUp={() => applyVolume(draftVolume)}
          onBlur={() => applyVolume(draftVolume)}
          onDoubleClick={() => applyVolume(1)}
          className="w-24"
        />
        <span className="font-ui-mono tabular-nums w-8 text-ui-secondary">
          {Math.round(volume * 100)}%
        </span>
      </label>
      <button
        type="button"
        data-testid="animation-audio-fit-timeline"
        disabled={lastFrame === totalFrames}
        onClick={onFitTimeline}
        title={t('End the animation together with this sound')}
        className="px-1.5 py-0.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-secondary hover:text-ui-primary disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
      >
        {t('Match Length')}
      </button>
      <button
        type="button"
        data-testid="animation-audio-delete"
        aria-label={t('Remove Sound (Delete)')}
        title={t('Remove Sound (Delete)')}
        onClick={onDelete}
        className="p-1 hover:bg-ui-danger/15 text-ui-icon-muted hover:text-ui-danger rounded-ui-xs transition-colors cursor-pointer"
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </>
  );
};
