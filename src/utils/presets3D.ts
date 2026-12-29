import * as THREE from 'three';
import { FACE_GROUPS, faceKeys, type FaceValues } from './faceShape';
import {
  applyBodyShape,
  applyGaze,
  cloneMannequinState,
  FINGER_NAMES,
  type BodyShape,
  type FigureView,
  type HandCurls,
  type HandSide,
} from './mannequinBody';
import type { StageObject } from './stageObjects3D';

/**
 * What a preset changes. `hand` fits either hand, `face` includes the body sliders that shape the head,
 * and `model` brings everything back as a new model.
 */
export type Preset3DKind = 'pose' | 'hand' | 'shape' | 'face' | 'expression' | 'model';

/** Skeleton a preset was made on. Imported models are told apart by their file. */
export type Preset3DRig = 'body' | 'hand-left' | 'hand-right' | 'head' | `file:${string}`;

type Quat = [number, number, number, number];
type Vec3 = [number, number, number];

export interface Preset3DData {
  kind: Preset3DKind;
  rig: Preset3DRig;
  /** Rotation of every joint, by bone name. A hand pose is stored as a left hand, without the `_l`. */
  bones?: Record<string, Quat>;
  /** How far the hips were moved away from their rest position */
  hipsShift?: Vec3;
  hands?: Record<HandSide, HandCurls>;
  curls?: HandCurls;
  shape?: BodyShape;
  face?: FaceValues;
  /** Missing in presets from before the figure could show its bones */
  view?: FigureView;
  /** Rotation and size of the whole model */
  rotation?: Quat;
  scale?: Vec3;
}

export interface Preset3DChoice {
  kind: Preset3DKind;
  side?: HandSide;
}

export const PRESET_RIG_FILES: Partial<Record<Preset3DRig, string>> = {
  body: 'mannequin.glb',
  'hand-left': 'hand-left.glb',
  'hand-right': 'hand-right.glb',
  head: 'head.glb',
};

const EXPRESSION_KEYS = new Set(
  FACE_GROUPS.find((g) => g.id === 'expression')!.controls.flatMap((c) => faceKeys(c))
);
const pickExpression = (face: FaceValues, wanted: boolean): FaceValues =>
  Object.fromEntries(Object.entries(face).filter(([key]) => EXPRESSION_KEYS.has(key) === wanted));

const toQuat = (q: THREE.Quaternion): Quat => [q.x, q.y, q.z, q.w];
/** The figure is symmetric, so a joint turned on one side turns the mirrored way on the other. */
const mirrorQuat = ([x, y, z, w]: Quat): Quat => [x, -y, -z, w];

export function presetRig(obj: Pick<StageObject, 'body' | 'bones' | 'file'>): Preset3DRig | null {
  if (obj.body) {
    if (obj.body.isFullFigure) return 'body';
    return obj.body.hasFace ? 'head' : `hand-${obj.body.hands[0]}`;
  }
  return obj.bones && obj.file ? `file:${obj.file.name}:${obj.file.size}` : null;
}

/** What can be saved from a model with these parts */
export function presetChoices(parts: { isBuiltin: boolean; hands: readonly HandSide[]; hasFace: boolean }): Preset3DChoice[] {
  if (!parts.isBuiltin) return [{ kind: 'pose' }];
  if (parts.hasFace) return [{ kind: 'face' }, { kind: 'expression' }, { kind: 'pose' }, { kind: 'model' }];
  if (parts.hands.length === 1) return [{ kind: 'hand', side: parts.hands[0] }, { kind: 'shape' }, { kind: 'model' }];
  return [
    { kind: 'pose' },
    { kind: 'hand', side: 'left' },
    { kind: 'hand', side: 'right' },
    { kind: 'shape' },
    { kind: 'model' },
  ];
}

/** Whether a preset can change a model that is already on the stage */
export function canApplyPreset({ kind, rig }: Pick<Preset3DData, 'kind' | 'rig'>, target: Preset3DRig | null): boolean {
  if (!target) return false;
  const isBuiltin = !target.startsWith('file:');
  switch (kind) {
    case 'pose':
      // A full figure and a head share the neck
      return rig === target || (['body', 'head'].includes(rig) && ['body', 'head'].includes(target));
    case 'hand':
      return isBuiltin && target !== 'head';
    case 'shape':
      return isBuiltin;
    case 'face':
    case 'expression':
      return target === 'head';
    case 'model':
      return false;
  }
}

/** Joints by the name they are stored under. Eyes belong to the face. */
function poseBones(obj: StageObject): Map<string, THREE.Bone> {
  const entries = obj.body
    ? obj.body.extras.joints.map((name, i) => [name, obj.body!.bones[i]] as const)
    : Object.entries(obj.bones ?? {});
  return new Map(entries.filter((e): e is [string, THREE.Bone] => Boolean(e[1]) && !e[0].startsWith('eye_')));
}

const handJoints = ['hand', ...FINGER_NAMES.flatMap((f) => [1, 2, 3].map((j) => `${f}_0${j}`))];

export function capturePreset(obj: StageObject, { kind, side = 'left' }: Preset3DChoice): Preset3DData | null {
  const rig = presetRig(obj);
  if (!rig) return null;
  const data: Preset3DData = { kind, rig };
  const state = obj.mannequin && cloneMannequinState(obj.mannequin);
  const bones = poseBones(obj);

  if (kind === 'pose' || kind === 'model') {
    data.bones = Object.fromEntries([...bones].map(([name, bone]) => [name, toQuat(bone.quaternion)]));
    const hips = bones.get('hips');
    const home = hips?.userData.restPosition as THREE.Vector3 | undefined;
    if (hips && home) data.hipsShift = hips.position.clone().sub(home).toArray();
    if (state) data.hands = state.hands;
  }
  if (kind === 'hand' && state) {
    const suffix = side === 'left' ? '_l' : '_r';
    data.bones = {};
    for (const name of handJoints) {
      const bone = bones.get(name + suffix);
      if (!bone) continue;
      const q = toQuat(bone.quaternion);
      data.bones[name] = side === 'left' ? q : mirrorQuat(q);
    }
    data.curls = state.hands[side];
  }
  if (state) {
    if (kind === 'shape' || kind === 'face' || kind === 'model') data.shape = state.shape;
    if (kind === 'face') data.face = pickExpression(state.face, false);
    if (kind === 'expression') data.face = pickExpression(state.face, true);
    if (kind === 'model') {
      data.face = state.face;
      data.view = state.view;
    }
  }
  if (kind === 'model') {
    data.rotation = toQuat(obj.root.quaternion);
    data.scale = obj.root.scale.toArray();
  }
  return data;
}

/** Changes a model to match a preset. `side` picks the hand of a full figure; without it both change. */
export function applyPreset(obj: StageObject, data: Preset3DData, side?: HandSide): void {
  const { body } = obj;
  const state = obj.mannequin && cloneMannequinState(obj.mannequin);

  if (body && state) {
    if (data.shape) state.shape = { ...data.shape };
    if (data.view) state.view = data.view;
    if (data.face) {
      // A face keeps the current expression, and an expression keeps the face
      const kept =
        data.kind === 'face'
          ? pickExpression(state.face, true)
          : data.kind === 'expression'
            ? pickExpression(state.face, false)
            : {};
      state.face = { ...kept, ...data.face };
    }
    if (data.shape || data.face) {
      const hips = obj.bones?.hips;
      const home = hips?.userData.restPosition as THREE.Vector3 | undefined;
      const shift = hips && home ? hips.position.clone().sub(home) : null;
      applyBodyShape(body, state.shape, state.face);
      applyGaze(body, state.face);
      // The new shape puts the hips back at rest, the pose had them elsewhere
      if (hips && shift) hips.position.add(shift);
    }
  }

  const bones = poseBones(obj);
  if (data.kind === 'hand') {
    const onlyHand = body && !body.isFullFigure;
    const sides = (side && !onlyHand ? [side] : (body?.hands ?? [])) as HandSide[];
    for (const s of sides) {
      for (const [name, q] of Object.entries(data.bones ?? {})) {
        // On a figure the wrist belongs to the arm's pose
        if (name === 'hand' && !onlyHand) continue;
        bones.get(name + (s === 'left' ? '_l' : '_r'))?.quaternion.set(...(s === 'left' ? q : mirrorQuat(q))).normalize();
      }
      if (state && data.curls) state.hands[s] = [...data.curls];
    }
  } else {
    for (const [name, q] of Object.entries(data.bones ?? {})) bones.get(name)?.quaternion.set(...q).normalize();
    const hips = bones.get('hips');
    const home = hips?.userData.restPosition as THREE.Vector3 | undefined;
    if (hips && home && data.hipsShift) hips.position.copy(home).add(new THREE.Vector3(...data.hipsShift));
    if (state && data.hands && data.rig !== 'head') {
      state.hands = { left: [...data.hands.left], right: [...data.hands.right] };
    }
  }
  if (data.rotation) obj.root.quaternion.set(...data.rotation).normalize();
  if (data.scale) obj.root.scale.set(...data.scale);
  if (state) obj.mannequin = state;
  // Bounds of the old pose would make clicks and drops miss the new one
  if (body) Object.assign(body.mesh, { boundingBox: null, boundingSphere: null });
  obj.root.updateMatrixWorld(true);
}

/** Swaps the left and right sides of a pose, fingers included. The model keeps facing the same way. */
export function mirrorPose(obj: StageObject): void {
  if (!obj.body || !obj.mannequin) return;
  const bones = poseBones(obj);
  const before = new Map([...bones].map(([name, bone]) => [name, toQuat(bone.quaternion)]));
  for (const [name, bone] of bones) {
    const other = name.replace(/_([lr])$/, (_, s: string) => (s === 'l' ? '_r' : '_l'));
    const q = before.get(other);
    if (q) bone.quaternion.set(...mirrorQuat(q));
  }
  const hips = bones.get('hips');
  const home = hips?.userData.restPosition as THREE.Vector3 | undefined;
  if (hips && home) hips.position.x = 2 * home.x - hips.position.x;
  const state = cloneMannequinState(obj.mannequin);
  obj.mannequin = { ...state, hands: { left: state.hands.right, right: state.hands.left } };
  Object.assign(obj.body.mesh, { boundingBox: null, boundingSphere: null });
  obj.root.updateMatrixWorld(true);
}

/** The hand of a full figure that a point in the world is on, if it is on one */
export function handAt(obj: StageObject, point: THREE.Vector3): HandSide | undefined {
  const { body } = obj;
  if (!body?.isFullFigure) return undefined;
  const at = (name: string) =>
    body.bones[body.extras.joints.indexOf(name)].getWorldPosition(new THREE.Vector3());
  return (['left', 'right'] as const).find((side) => {
    const s = side[0];
    const hand = at(`hand_${s}`);
    return hand.distanceTo(point) < hand.distanceTo(at(`forearm_${s}`)) * 0.9;
  });
}

/** The side a selected joint or limb is on, like `joint:index_02_l` or `leftHand` */
export function sideOfHandle(handle: string | null): HandSide | undefined {
  if (!handle) return undefined;
  if (/_l$|^(joint:)?left/.test(handle)) return 'left';
  if (/_r$|^(joint:)?right/.test(handle)) return 'right';
  return undefined;
}
