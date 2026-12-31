import React from 'react';
import { Move, Pencil, Shapes, Trash2 } from 'lucide-react';
import { useI18n } from '../i18n';
import type { LayerItem, LayerMotion, LayerMotionPose, LayerSymbol } from '../types/editor';
import { useLayerMotionStore } from '../stores/useLayerMotionStore';
import { removeKey } from '../utils/animationKeys';
import {
  MAX_MOTION_OFFSET,
  MAX_MOTION_SCALE,
  MIN_MOTION_SCALE,
  getMotionPose,
  setMotionKey,
} from '../utils/layerMotion';
import { AUDIO_ROW_HEIGHT } from './AnimationAudioTracks';
import {
  EasingSelect,
  KeyToggle,
  KeyTrackRow,
  NumberField,
  trackButtonCls,
  type TrackViewProps,
} from './AnimationKeyTrack';

/** A row of the timeline that belongs to a layer: how it moves, or which drawing a symbol shows */
export type LayerTrack = { layerId: string; depth: number } & (
  | { kind: 'motion'; track: LayerMotion }
  | { kind: 'symbol'; track: LayerSymbol }
);

/** The rows in the order of the Layers panel. `depth` counts the folders around with rows. */
export function getLayerTracks(
  layers: readonly LayerItem[],
  motions: readonly LayerMotion[],
  symbols: readonly LayerSymbol[]
): LayerTrack[] {
  const parents = new Map(layers.map((l) => [l.id, l.parentId]));
  const motionById = new Map(motions.map((m) => [m.layerId, m]));
  const symbolById = new Map(symbols.map((s) => [s.layerId, s]));
  const getDepth = (layerId: string) => {
    const around = new Set<string>();
    let id = parents.get(layerId);
    while (id && !around.has(id)) {
      around.add(id);
      id = parents.get(id);
    }
    return [...around].filter((folder) => motionById.has(folder) || symbolById.has(folder)).length;
  };
  return layers.flatMap(({ id: layerId }) => {
    const motion = motionById.get(layerId);
    const symbol = symbolById.get(layerId);
    if (!motion && !symbol) return [];
    const depth = getDepth(layerId);
    return [
      ...(motion ? [{ kind: 'motion' as const, layerId, depth, track: motion }] : []),
      ...(symbol ? [{ kind: 'symbol' as const, layerId, depth, track: symbol }] : []),
    ];
  });
}

const MAX_INDENT = 4;

interface LayerTracksProps {
  tracks: readonly LayerTrack[];
  isSelected: (track: LayerTrack) => boolean;
  onSelect: (track: LayerTrack) => void;
}

interface LayerTrackHeadersProps extends LayerTracksProps {
  layerNames: ReadonlyMap<string, string>;
  /** Shown where they were drawn, because one is drawing on them */
  restingLayerIds: ReadonlySet<string>;
  /** Symbols that show the drawing one is drawing on instead of the one of the frame */
  editedSymbolIds: ReadonlySet<string>;
}

/** Names of the moving layers and symbols, to the left of the scrolling tracks */
export const LayerTrackHeaders: React.FC<LayerTrackHeadersProps> = ({
  tracks,
  layerNames,
  restingLayerIds,
  editedSymbolIds,
  isSelected,
  onSelect,
}) => {
  const { t } = useI18n();
  return (
    <>
      {tracks.map((track) => {
        const { kind, layerId, depth } = track;
        const name = layerNames.get(layerId);
        const isMotion = kind === 'motion';
        const isEdited = (isMotion ? restingLayerIds : editedSymbolIds).has(layerId);
        const Icon = isEdited ? Pencil : isMotion ? Move : Shapes;
        const hint = !isEdited
          ? null
          : isMotion
            ? t('Shown where it was drawn while you draw on it. Click to see it move')
            : t('Shows the drawing of the active layer, not the one of this frame');
        return (
          <button
            key={`${kind}-${layerId}`}
            type="button"
            data-testid={`animation-${kind}-header-${layerId}`}
            aria-pressed={isSelected(track)}
            title={hint ? `${name}\n${hint}` : name}
            onClick={() => onSelect(track)}
            style={{ height: AUDIO_ROW_HEIGHT, paddingLeft: 8 + Math.min(depth, MAX_INDENT) * 8 }}
            className={`flex items-center gap-1.5 pr-2 border-t border-ui-subtle shrink-0 text-left text-[10px] cursor-pointer ${
              isSelected(track)
                ? 'bg-ui-accent-subtle text-ui-accent'
                : 'text-ui-secondary hover:text-ui-primary'
            }`}
          >
            <Icon className="w-3 h-3 shrink-0" />
            <span className="truncate">{name}</span>
          </button>
        );
      })}
    </>
  );
};

interface LayerTrackRowsProps extends LayerTracksProps, TrackViewProps {
  layerNames: ReadonlyMap<string, string>;
  onChangeMotion: (motion: LayerMotion) => void;
  onChangeSymbol: (symbol: LayerSymbol) => void;
}

/** A row of keys for every moving layer and symbol */
export const LayerTrackRows: React.FC<LayerTrackRowsProps> = ({
  tracks,
  layerNames,
  isSelected,
  onSelect,
  onChangeMotion,
  onChangeSymbol,
  ...view
}) => {
  const { t } = useI18n();
  return (
    <>
      {tracks.map((track) => {
        const shared = {
          testId: `animation-${track.kind}-${track.layerId}`,
          isSelected: isSelected(track),
          onSelect: () => onSelect(track),
          ...view,
        };
        return track.kind === 'motion' ? (
          <KeyTrackRow
            key={`motion-${track.layerId}`}
            track={track.track}
            keyTitle={t('Motion key — drag to another frame')}
            onChange={onChangeMotion}
            {...shared}
          />
        ) : (
          <KeyTrackRow
            key={`symbol-${track.layerId}`}
            track={track.track}
            keyTitle={t('Drawing — drag to another frame')}
            getKeyLabel={({ drawing }) =>
              drawing === null ? t('Nothing') : (layerNames.get(drawing) ?? t('Deleted drawing'))
            }
            onChange={onChangeSymbol}
            {...shared}
          />
        );
      })}
    </>
  );
};

interface MotionControlsProps {
  motion: LayerMotion;
  layerName: string;
  frame: number;
  onChange: (motion: LayerMotion) => void;
  onDelete: () => void;
}

/** Settings of a moving layer on the current frame, shown in place of the cel settings */
export const MotionControls: React.FC<MotionControlsProps> = ({
  motion: saved,
  layerName,
  frame,
  onChange,
  onDelete,
}) => {
  const { t } = useI18n();
  const motion = useLayerMotionStore((s) => s.draft) ?? saved;
  const pose = getMotionPose(motion, frame);
  const change = (patch: Partial<LayerMotionPose>) => onChange(setMotionKey(motion, frame, patch));

  return (
    <>
      <span className="flex items-center gap-1 text-ui-accent font-medium">
        <Move className="w-3 h-3 shrink-0" />
        <span className="max-w-32 truncate">{layerName}</span>
      </span>
      <KeyToggle
        testId="animation-motion-key-toggle"
        track={motion}
        frame={frame}
        addLabel={t('Add a motion key on this frame')}
        removeLabel={t('Remove Motion Key (Delete)')}
        lastKeyLabel={t('The motion needs at least one key')}
        onAdd={() => change({})}
        onRemove={() => onChange(removeKey(motion, frame))}
      />
      <NumberField
        label="X"
        testId="animation-motion-x"
        value={pose.x}
        min={-MAX_MOTION_OFFSET}
        max={MAX_MOTION_OFFSET}
        decimals={1}
        onCommit={(x) => change({ x })}
      />
      <NumberField
        label="Y"
        testId="animation-motion-y"
        value={pose.y}
        min={-MAX_MOTION_OFFSET}
        max={MAX_MOTION_OFFSET}
        decimals={1}
        onCommit={(y) => change({ y })}
      />
      <NumberField
        label={t('Scale')}
        testId="animation-motion-scale"
        value={pose.scale * 100}
        unit="%"
        min={MIN_MOTION_SCALE * 100}
        max={MAX_MOTION_SCALE * 100}
        decimals={1}
        onCommit={(percent) => change({ scale: percent / 100 })}
      />
      <NumberField
        label={t('Rotation')}
        testId="animation-motion-rotation"
        value={pose.rotation}
        unit="°"
        min={-3600}
        max={3600}
        decimals={1}
        onCommit={(rotation) => change({ rotation })}
      />
      <EasingSelect
        testId="animation-motion-easing"
        track={motion}
        frame={frame}
        onChange={onChange}
      />
      <button
        type="button"
        data-testid="animation-motion-delete"
        aria-label={t('Remove the motion of this layer')}
        title={t('Remove the motion of this layer')}
        onClick={onDelete}
        className={trackButtonCls(false)}
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </>
  );
};
