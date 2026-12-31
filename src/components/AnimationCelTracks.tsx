import React from 'react';
import { useI18n } from '../i18n';
import type { AnimationCelTrack, AnimationTimeline } from '../types/editor';
import { getCelSpans } from '../utils/animationEngine';
import { AUDIO_ROW_HEIGHT } from './AnimationAudioTracks';

/** Name of a row of cels that isn't selected, to the left of the tracks */
export const CelTrackHeader: React.FC<{
  name: string;
  trackId: string;
  onSelect: (trackId: string) => void;
}> = ({ name, trackId, onSelect }) => (
  <button
    type="button"
    data-testid={`animation-cel-row-header-${trackId}`}
    title={name}
    onClick={() => onSelect(trackId)}
    style={{ height: AUDIO_ROW_HEIGHT }}
    className="px-2 border-b border-ui-subtle shrink-0 text-left text-[10px] truncate cursor-pointer text-ui-secondary hover:text-ui-primary"
  >
    {name}
  </button>
);

interface CelTrackRowProps {
  track: AnimationCelTrack;
  timeline: AnimationTimeline;
  layerNames: ReadonlyMap<string, string>;
  validLayerIds: ReadonlySet<string>;
  frameWidth: number;
  /** Selects the row and moves the playhead to the frame under the pointer */
  onSelect: (trackId: string, clientX: number) => void;
}

/** The cels of a row that isn't selected. A click selects the row, which then can be edited. */
export const CelTrackRow: React.FC<CelTrackRowProps> = ({
  track,
  timeline,
  layerNames,
  validLayerIds,
  frameWidth,
  onSelect,
}) => {
  const { t } = useI18n();
  const spans = getCelSpans({ ...timeline, cels: track.cels }, validLayerIds);
  return (
    <div
      data-testid={`animation-cel-row-${track.id}`}
      title={t('Click to edit this track')}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        onSelect(track.id, e.clientX);
      }}
      style={{ height: AUDIO_ROW_HEIGHT }}
      className="relative shrink-0 border-b border-ui-subtle cursor-pointer hover:bg-ui-control-hover"
    >
      {spans.map((span) => (
        <div
          key={span.startFrame}
          style={{
            left: `${(span.startFrame / timeline.totalFrames) * 100}%`,
            width: `${(span.duration / timeline.totalFrames) * 100}%`,
          }}
          className="absolute top-0.5 bottom-0.5 px-0.5"
        >
          <div className="w-full h-full rounded-ui-xs border border-ui-default bg-ui-control text-ui-secondary text-[9px] leading-none flex items-center overflow-hidden">
            {span.duration * frameWidth >= 40 && (
              <span className="truncate px-1">{layerNames.get(span.layerId)}</span>
            )}
          </div>
        </div>
      ))}
    </div>
  );
};
