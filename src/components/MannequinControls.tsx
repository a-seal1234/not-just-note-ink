import React, { useState } from 'react';
import {
  Baby,
  BicepsFlexed,
  Bone,
  Feather,
  FlipHorizontal2,
  Hand,
  type LucideIcon,
  Mars,
  PersonStanding,
  Scale,
  Smile,
  User,
  Venus,
  Weight,
} from 'lucide-react';
import {
  BodyShape,
  createDefaultMannequinState,
  FigureView,
  HandCurls,
  HandSide,
  MannequinState,
} from '../utils/mannequinBody';
import { JOINT_HANDLE_PREFIX } from '../utils/jointHandles3D';
import { scene3DBridge, store3DActions, use3DStore } from '../stores';
import type { FigureTab } from '../stores/use3DStore';
import { useI18n } from '../i18n';
import { FaceControls } from './FaceControls';
import { FeatureSlider } from './FeatureSlider';
import { SavePreset3D } from './SavePreset3D';

const BUTTON =
  'py-1 px-1.5 rounded-ui-xs border text-[10px] transition-colors cursor-pointer truncate disabled:opacity-40 disabled:cursor-default';
const IDLE =
  'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover';
const ACTIVE = 'bg-ui-accent text-ui-accent-contrast border-transparent font-medium';

/** How the figure is posed on the canvas: dragging limbs or rotating single joints. */
const PoseControls: React.FC = () => {
  const { t } = useI18n();
  const poseMode = use3DStore((s) => s.poseMode);
  const hasLimbHandles = use3DStore((s) => s.hasLimbHandles);
  const activeHandle = use3DStore((s) => s.activeIKHandle);
  // A separate hand has no other side
  const canMirror = use3DStore((s) => Boolean(s.mannequin) && s.mannequinHands.length !== 1);
  const jointSelected = Boolean(activeHandle?.startsWith(JOINT_HANDLE_PREFIX));

  return (
    <div className="space-y-1">
      {hasLimbHandles && (
        <div className="grid grid-cols-2 gap-1">
          <button
            type="button"
            data-testid="pose-mode-limbs"
            onClick={() => store3DActions.setPoseMode('limbs')}
            className={`${BUTTON} ${poseMode === 'limbs' ? ACTIVE : IDLE}`}
          >
            {t('Drag Limbs')}
          </button>
          <button
            type="button"
            data-testid="pose-mode-joints"
            onClick={() => store3DActions.setPoseMode('joints')}
            className={`${BUTTON} ${poseMode === 'joints' ? ACTIVE : IDLE}`}
          >
            {t('Rotate Joints')}
          </button>
        </div>
      )}
      <p className="text-[10px] text-ui-muted leading-snug">
        {poseMode === 'joints'
          ? t('Click a dot on the figure, then turn the rings. Zoom in to see the finger joints.')
          : t('Click a colored sphere on the figure, then drag the arrows.')}
      </p>
      <div className="grid grid-cols-2 gap-1">
        <button
          type="button"
          disabled={!jointSelected}
          onClick={() => scene3DBridge.resetPose?.('joint')}
          className={`${BUTTON} ${IDLE}`}
        >
          {t('Reset Joint')}
        </button>
        <button
          type="button"
          data-testid="pose-reset"
          onClick={() => scene3DBridge.resetPose?.('all')}
          className={`${BUTTON} ${IDLE}`}
        >
          {t('Reset Pose')}
        </button>
      </div>
      {canMirror && (
        <button
          type="button"
          data-testid="pose-mirror"
          title={t('Swap the left and right sides of the pose')}
          onClick={() => scene3DBridge.mirrorPose?.()}
          className={`${BUTTON} ${IDLE} w-full flex items-center justify-center gap-1`}
        >
          <FlipHorizontal2 className="w-3 h-3 shrink-0" />
          {t('Mirror Pose')}
        </button>
      )}
    </div>
  );
};

const commit = () => scene3DBridge.commitHistoryNow?.();

const BodyControls: React.FC<{ mannequin: MannequinState }> = ({ mannequin }) => {
  const { t, tc } = useI18n();
  const setShape = (patch: Partial<BodyShape>) =>
    scene3DBridge.updateMannequin?.({ ...mannequin, shape: { ...mannequin.shape, ...patch } });
  const icon = 'w-3 h-3';
  const sliders: Array<[keyof BodyShape, string, [React.ReactNode, React.ReactNode]]> = [
    [
      'gender',
      t('Gender'),
      [
        <React.Fragment key="low"><Venus className={icon} />{tc('3dBody', 'Female')}</React.Fragment>,
        <React.Fragment key="high">{tc('3dBody', 'Male')}<Mars className={icon} /></React.Fragment>,
      ],
    ],
    [
      'age',
      t('Age'),
      [
        <React.Fragment key="low"><Baby className={icon} />{tc('3dBody', 'Child')}</React.Fragment>,
        tc('3dBody', 'Elderly'),
      ],
    ],
    [
      'muscle',
      t('Muscle'),
      [
        tc('3dBody', 'Soft'),
        <React.Fragment key="high">{tc('3dBody', 'Muscular')}<BicepsFlexed className={icon} /></React.Fragment>,
      ],
    ],
    [
      'weight',
      t('Body Weight'),
      [
        <React.Fragment key="low"><Feather className={icon} />{tc('3dBody', 'Slim')}</React.Fragment>,
        <React.Fragment key="high">{tc('3dBody', 'Heavy')}<Weight className={icon} /></React.Fragment>,
      ],
    ],
  ];
  return (
    <div className="space-y-3">
      {sliders.map(([axis, label, ends]) => (
        <FeatureSlider
          key={axis}
          id={axis}
          label={label}
          origin={0.5}
          ends={ends}
          value={mannequin.shape[axis]}
          onChange={(v) => setShape({ [axis]: v })}
          onCommit={commit}
        />
      ))}
      <button
        type="button"
        onClick={() => {
          setShape(createDefaultMannequinState().shape);
          commit();
        }}
        className={`${BUTTON} ${IDLE} w-full`}
      >
        {t('Reset Body Shape')}
      </button>
    </div>
  );
};

const HandControls: React.FC<{ mannequin: MannequinState; handSides: HandSide[] }> = ({ mannequin, handSides }) => {
  const { t, tc } = useI18n();
  const [chosen, setChosen] = useState<HandSide | 'both'>('both');
  // A separate hand has only its own side to control
  const hand = handSides.length === 1 ? handSides[0] : chosen;
  const curls = mannequin.hands[hand === 'right' ? 'right' : 'left'];
  /** `finger` null bends all of them */
  const setFinger = (finger: number | null, value: number) => {
    const bend = (side: HandSide) =>
      mannequin.hands[side].map((c, i) =>
        (finger === null || i === finger) && (hand === 'both' || hand === side) ? value : c
      ) as HandCurls;
    scene3DBridge.updateMannequin?.({ ...mannequin, hands: { left: bend('left'), right: bend('right') } });
  };
  const fingers = [t('Thumb'), t('Index'), t('Middle Finger'), t('Ring Finger'), t('Pinky')];
  // In the order they are seen from the front
  const sides: Array<[HandSide | 'both', string]> = [
    ['right', t('Right')],
    ['both', tc('3dFace', 'Both')],
    ['left', t('Left')],
  ];

  return (
    <div className="space-y-2">
      {handSides.length > 1 && (
        <div className="flex p-0.5 gap-0.5 rounded-ui-sm bg-ui-input border border-ui-subtle">
          {sides.map(([side, label]) => (
            <button
              key={side}
              type="button"
              data-testid={`hand-side-${side}`}
              aria-pressed={hand === side}
              onClick={() => setChosen(side)}
              className={`flex flex-1 min-w-0 items-center justify-center gap-1 py-1 rounded-ui-xs text-[10px] transition-colors cursor-pointer ${
                hand === side ? 'bg-ui-control-active text-ui-accent font-medium' : 'text-ui-muted hover:text-ui-primary'
              }`}
            >
              {side !== 'left' && <Hand className="w-3 h-3 shrink-0" />}
              {side !== 'right' && <Hand className="w-3 h-3 shrink-0 -scale-x-100" />}
              <span className="truncate">{label}</span>
            </button>
          ))}
        </div>
      )}
      <FeatureSlider
        id="finger-all"
        label={t('All Fingers')}
        ends={[tc('3dBody', 'Open'), tc('3dBody', 'Fist')]}
        value={curls.reduce((sum, c) => sum + c, 0) / curls.length}
        onChange={(v) => setFinger(null, v)}
        onCommit={commit}
      />
      <div className="space-y-1 pt-2 border-t border-ui-subtle">
        {fingers.map((label, f) => (
          <FeatureSlider
            key={label}
            id={`finger-${f}`}
            label={label}
            value={curls[f]}
            onChange={(v) => setFinger(f, v)}
            onCommit={commit}
          />
        ))}
      </div>
    </div>
  );
};

/** The same figure and pose as a body or its skeleton. */
const ViewControls: React.FC<{ mannequin: MannequinState }> = ({ mannequin }) => {
  const { t, tc } = useI18n();
  const views: Array<[FigureView, LucideIcon, string]> = [
    ['skin', User, t('Body')],
    ['bones', Bone, tc('3dView', 'Bones')],
  ];
  return (
    <div role="group" aria-label={t('Figure View')} className="flex p-0.5 gap-0.5 rounded-ui-sm bg-ui-input border border-ui-subtle">
      {views.map(([view, Icon, label]) => (
        <button
          key={view}
          type="button"
          data-testid={`figure-view-${view}`}
          aria-pressed={mannequin.view === view}
          onClick={() => {
            if (mannequin.view === view) return;
            scene3DBridge.updateMannequin?.({ ...mannequin, view });
            commit();
          }}
          className={`flex flex-1 min-w-0 items-center justify-center gap-1 py-1 rounded-ui-xs text-[10px] transition-colors cursor-pointer ${
            mannequin.view === view ? 'bg-ui-control-active text-ui-accent font-medium' : 'text-ui-muted hover:text-ui-primary'
          }`}
        >
          <Icon className="w-3 h-3 shrink-0" />
          <span className="truncate">{label}</span>
        </button>
      ))}
    </div>
  );
};

/** Settings of a posable model in tabs: pose, body, face, and hands, whichever it has. */
export const FigureControls: React.FC<{ poseExtras?: React.ReactNode }> = ({ poseExtras }) => {
  const { t } = useI18n();
  const mannequin = use3DStore((s) => s.mannequin);
  const handSides = use3DStore((s) => s.mannequinHands);
  const hasFace = use3DStore((s) => s.mannequinHasFace);
  const chosen = use3DStore((s) => s.figureTab);

  // The first one is what the model is mostly about
  const order: FigureTab[] = !mannequin
    ? ['pose']
    : hasFace
      ? ['face', 'body', 'pose']
      : handSides.length === 1
        ? ['hands', 'body', 'pose']
        : ['pose', 'body', 'hands'];
  const tab = chosen && order.includes(chosen) ? chosen : order[0];
  const tabs: Record<FigureTab, [LucideIcon, string]> = {
    pose: [PersonStanding, t('Pose')],
    body: [Scale, t('Body')],
    face: [Smile, t('Face')],
    hands: [Hand, t('Hands')],
  };

  return (
    <div className="space-y-2">
      {mannequin && <ViewControls mannequin={mannequin} />}
      {order.length > 1 && (
        <div role="tablist" className="flex border-b border-ui-subtle">
          {order.map((id) => {
            const [TabIcon, label] = tabs[id];
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                data-testid={`figure-tab-${id}`}
                onClick={() => store3DActions.setFigureTab(id)}
                className={`flex flex-1 min-w-0 items-center justify-center gap-1 pb-1.5 pt-0.5 border-b-2 -mb-px text-[11px] transition-colors cursor-pointer ${
                  tab === id
                    ? 'border-ui-accent text-ui-primary font-medium'
                    : 'border-transparent text-ui-muted hover:text-ui-primary'
                }`}
              >
                <TabIcon className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>
      )}
      {tab === 'pose' && (
        <>
          <PoseControls />
          {poseExtras}
        </>
      )}
      {mannequin && tab === 'body' && <BodyControls mannequin={mannequin} />}
      {mannequin && tab === 'face' && (
        <FaceControls
          face={mannequin.face}
          onChange={(face) => scene3DBridge.updateMannequin?.({ ...mannequin, face })}
        />
      )}
      {mannequin && tab === 'hands' && <HandControls mannequin={mannequin} handSides={handSides} />}
      <div className="pt-2 border-t border-ui-subtle">
        <SavePreset3D />
      </div>
    </div>
  );
};
