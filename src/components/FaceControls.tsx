import React, { useState } from 'react';
import { ChevronDown, ChevronRight, FlipHorizontal2, RotateCcw } from 'lucide-react';
import { scene3DBridge, store3DActions, use3DStore } from '../stores';
import {
  FACE_GROUPS,
  FACE_SHAPE_IDS,
  faceKeys,
  isGazeKey,
  type FaceControl,
  type FaceSide,
  type FaceValues,
  mirrorFace,
  readFace,
  resetFaceGroup,
  writeFace,
} from '../utils/faceShape';
import { useI18n } from '../i18n';
import { FeatureSlider } from './FeatureSlider';
import { FaceGroupIcon, FaceShapeIcon, FaceSideIcon } from './FigureIcons';

const commit = () => scene3DBridge.commitHistoryNow?.();
const ALL_CONTROLS = new Map(FACE_GROUPS.flatMap((g) => g.controls.map((c) => [c.id, c] as const)));

/** Drag the pupil to turn the eyes. Left and right are the viewer's, like on the canvas. */
const GazePad: React.FC<{ x: number; y: number; onChange: (x: number, y: number) => void }> = ({ x, y, onChange }) => {
  const { t } = useI18n();
  const move = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const at = (v: number) => {
      const clamped = Math.min(1, Math.max(-1, v));
      return Math.abs(clamped) < 0.06 ? 0 : Math.round(clamped * 100) / 100;
    };
    onChange(at(((e.clientX - r.left) / r.width - 0.5) / 0.38), at((0.5 - (e.clientY - r.top) / r.height) / 0.34));
  };
  return (
    <div className="space-y-1">
      <span className="text-[11px] text-ui-secondary">{t('Gaze')}</span>
      <div
        data-testid="face-gaze-pad"
        title={t('Drag to choose where the eyes look. Double-click to look straight ahead.')}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          move(e);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e);
        }}
        onPointerUp={commit}
        onDoubleClick={() => {
          onChange(0, 0);
          commit();
        }}
        className="relative h-20 rounded-ui-sm border border-ui-subtle bg-ui-input overflow-hidden touch-none cursor-crosshair"
      >
        <svg viewBox="0 0 160 80" preserveAspectRatio="none" className="absolute inset-0 w-full h-full text-ui-icon-muted" aria-hidden="true">
          <path d="M6 40Q80-26 154 40Q80 106 6 40Z" fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        </svg>
        <span
          className="absolute w-7 h-7 -ml-3.5 -mt-3.5 rounded-full border-[6px] border-ui-accent bg-ui-void pointer-events-none"
          style={{ left: `${50 + x * 38}%`, top: `${50 - y * 34}%` }}
        />
      </div>
    </div>
  );
};

/** One click for a basic face shape, and how strong it is */
const FaceShapes: React.FC<{ face: FaceValues; onChange: (face: FaceValues) => void }> = ({ face, onChange }) => {
  const { t, td } = useI18n();
  const active = FACE_SHAPE_IDS.filter((id) => face[id]);
  const pick = (id: string) => {
    const next = { ...face };
    for (const other of FACE_SHAPE_IDS) delete next[other];
    if (!(active.length === 1 && active[0] === id)) next[id] = 1;
    onChange(next);
    commit();
  };
  return (
    <div className="space-y-1.5">
      <span className="text-[11px] text-ui-secondary">{t('Face Shape')}</span>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(32px,1fr))] gap-1">
        {FACE_SHAPE_IDS.map((id) => {
          const label = td(ALL_CONTROLS.get(id)!.label);
          return (
            <button
              key={id}
              type="button"
              data-testid={`face-shape-${id}`}
              title={label}
              aria-label={label}
              aria-pressed={active.includes(id)}
              onClick={() => pick(id)}
              className={`h-8 flex items-center justify-center rounded-ui-sm border transition-colors cursor-pointer ${
                active.includes(id)
                  ? 'bg-ui-accent-subtle border-ui-accent-border text-ui-accent'
                  : 'bg-ui-input border-ui-subtle text-ui-icon hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
            >
              <FaceShapeIcon shape={id} className="w-5 h-5" />
            </button>
          );
        })}
      </div>
      {active.map((id) => (
        <FeatureSlider
          key={id}
          id={`face-${id}`}
          label={td(ALL_CONTROLS.get(id)!.label)}
          value={face[id]}
          onChange={(v) => onChange(writeFace(face, ALL_CONTROLS.get(id)!, 'both', v))}
          onCommit={commit}
        />
      ))}
    </div>
  );
};

/** Face sliders by part of the face. Clicking the head on the canvas picks the part too. */
export const FaceControls: React.FC<{ face: FaceValues; onChange: (face: FaceValues) => void }> = ({
  face,
  onChange,
}) => {
  const { t, tc, td } = useI18n();
  const groupId = use3DStore((s) => s.faceGroup);
  const [side, setSide] = useState<FaceSide>('both');
  const [showAll, setShowAll] = useState(false);
  const group = FACE_GROUPS.find((g) => g.id === groupId) ?? FACE_GROUPS[0];
  const isChanged = (controls: readonly FaceControl[]) => controls.some((c) => faceKeys(c).some((k) => face[k]));
  const changeAtOnce = (next: FaceValues) => {
    onChange(next);
    commit();
  };

  const basic = group.basic.map((id) => ALL_CONTROLS.get(id)!);
  // Face shapes and gaze have controls of their own
  const rest = group.controls.filter(
    (c) => !group.basic.includes(c.id) && !FACE_SHAPE_IDS.includes(c.id) && !isGazeKey(c.id)
  );
  const paired = group.controls.some((c) => c.paired);
  const activeSide = paired ? side : 'both';
  const read = (id: string) => readFace(face, ALL_CONTROLS.get(id)!, activeSide);

  const slider = (control: FaceControl) => (
    <FeatureSlider
      key={control.id}
      id={`face-${control.id}`}
      label={td(control.label)}
      min={control.oneWay ? 0 : -1}
      ends={control.ends && [td(control.ends[0], '3dFace'), td(control.ends[1], '3dFace')]}
      value={readFace(face, control, activeSide)}
      onChange={(v) => onChange(writeFace(face, control, activeSide, v))}
      onCommit={commit}
    />
  );

  // In the order they are seen from the front: the face's own right is on the left
  const sides: Array<[FaceSide, 'left' | 'right' | 'both', string]> = [
    ['right', 'left', t('Right')],
    ['both', 'both', tc('3dFace', 'Both')],
    ['left', 'right', t('Left')],
  ];

  return (
    <div data-testid="face-controls" className="space-y-2">
      <div className="grid grid-cols-[repeat(auto-fill,minmax(48px,1fr))] gap-1">
        {FACE_GROUPS.map((g) => {
          const active = g === group;
          return (
            <button
              key={g.id}
              type="button"
              data-testid={`face-group-${g.id}`}
              title={td(g.label)}
              aria-pressed={active}
              onClick={() => store3DActions.setFaceGroup(g.id)}
              className={`relative flex flex-col items-center gap-0.5 py-1.5 px-0.5 rounded-ui-sm border transition-colors cursor-pointer ${
                active
                  ? 'bg-ui-accent-subtle border-ui-accent-border text-ui-accent'
                  : 'bg-ui-input border-ui-subtle text-ui-icon hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
            >
              <FaceGroupIcon group={g.id} className="w-5 h-5" />
              <span className="w-full truncate text-center text-[9px] leading-tight">{td(g.short, '3dFace')}</span>
              {isChanged(g.controls) && (
                <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-ui-accent" />
              )}
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-1 pt-0.5">
        <span className="min-w-0 truncate text-[12px] font-medium text-ui-primary">{td(group.label)}</span>
        {isChanged(group.controls) && (
          <button
            type="button"
            data-testid="face-group-reset"
            onClick={() => changeAtOnce(resetFaceGroup(face, group))}
            className="flex items-center gap-1 text-[10px] text-ui-muted hover:text-ui-primary cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            {t('Reset')}
          </button>
        )}
      </div>

      {paired && (
        <div className="flex gap-1">
          <div className="flex flex-1 min-w-0 p-0.5 gap-0.5 rounded-ui-sm bg-ui-input border border-ui-subtle">
            {sides.map(([id, half, label]) => (
              <button
                key={id}
                type="button"
                data-testid={`face-side-${id}`}
                title={label}
                aria-pressed={side === id}
                onClick={() => setSide(id)}
                className={`flex flex-1 min-w-0 items-center justify-center gap-1 py-1 rounded-ui-xs text-[10px] transition-colors cursor-pointer ${
                  side === id
                    ? 'bg-ui-control-active text-ui-accent font-medium'
                    : 'text-ui-muted hover:text-ui-primary'
                }`}
              >
                <FaceSideIcon half={half} className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{label}</span>
              </button>
            ))}
          </div>
          {side !== 'both' && (
            <button
              type="button"
              data-testid="face-mirror"
              title={t('Copy to the Other Side')}
              aria-label={t('Copy to the Other Side')}
              onClick={() => changeAtOnce(mirrorFace(face, side))}
              className="px-2 rounded-ui-sm border border-ui-subtle bg-ui-input text-ui-icon hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
            >
              <FlipHorizontal2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {group.id === 'head' && <FaceShapes face={face} onChange={onChange} />}
      {group.id === 'expression' && (
        <GazePad
          x={read('gazeX')}
          y={read('gazeY')}
          onChange={(x, y) =>
            onChange(
              writeFace(
                writeFace(face, ALL_CONTROLS.get('gazeX')!, activeSide, x),
                ALL_CONTROLS.get('gazeY')!,
                activeSide,
                y
              )
            )
          }
        />
      )}

      <div className="space-y-2">{basic.map(slider)}</div>

      {rest.length > 0 && (
        <>
          <button
            type="button"
            data-testid="face-more"
            aria-expanded={showAll}
            onClick={() => setShowAll(!showAll)}
            className="w-full flex items-center justify-center gap-1 py-1 rounded-ui-sm text-[10px] text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
          >
            {showAll ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            {t('Fine-Tuning')}
            {!showAll && isChanged(rest) && <span className="w-1.5 h-1.5 rounded-full bg-ui-accent" />}
          </button>
          {showAll && <div className="space-y-2">{rest.map(slider)}</div>}
        </>
      )}

      {Object.keys(face).length > 0 && (
        <button
          type="button"
          data-testid="face-reset"
          onClick={() => changeAtOnce({})}
          className="w-full py-1 rounded-ui-sm border border-ui-subtle bg-ui-input text-[10px] text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
        >
          {t('Reset Whole Face')}
        </button>
      )}
    </div>
  );
};
