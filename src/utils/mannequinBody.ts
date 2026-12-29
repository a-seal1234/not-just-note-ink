import * as THREE from 'three';
import { createSkeleton, shapeSkeleton, showSkinOrBones, type FigureShift, type FigureSkeleton } from './figureSkeleton';
import { boneFace, faceShapeWeights, type FaceValues } from './faceShape';
import { resetJoint } from './jointHandles3D';

/** Body sliders, each 0..1. 0.5 everywhere is the model's rest shape. */
export interface BodyShape {
  gender: number; // female .. male
  age: number; // child .. young adult .. old
  muscle: number;
  weight: number;
}

/** Finger bend 0..1 in FINGER_NAMES order. 0 is the open rest hand. */
export type HandCurls = [number, number, number, number, number];
export type HandSide = 'left' | 'right';

/** What a figure, hand, or head shows: its skin or only the bones */
export type FigureView = 'skin' | 'bones';

export interface MannequinState {
  view: FigureView;
  shape: BodyShape;
  hands: Record<HandSide, HandCurls>;
  /** Only the head model has a face to change */
  face: FaceValues;
}

export const FINGER_NAMES = ['thumb', 'index', 'middle', 'ring', 'pinky'] as const;

export const createDefaultMannequinState = (): MannequinState => ({
  view: 'skin',
  shape: { gender: 0.5, age: 0.5, muscle: 0.5, weight: 0.5 },
  hands: { left: [0, 0, 0, 0, 0], right: [0, 0, 0, 0, 0] },
  face: {},
});

export const cloneMannequinState = (s: MannequinState): MannequinState => ({
  view: s.view,
  shape: { ...s.shape },
  hands: { left: [...s.hands.left], right: [...s.hands.right] },
  face: { ...s.face },
});

export const areMannequinStatesEqual = (
  a: MannequinState | undefined,
  b: MannequinState | undefined
): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

type Vec3 = [number, number, number];

/** Written into the glb's scene extras by tools/mannequin/build.mjs */
interface MannequinExtras {
  axes: Record<keyof BodyShape, string[]>;
  joints: string[];
  restJoints: Vec3[];
  jointShifts: Record<string, Vec3[]>;
}

export interface MannequinBody {
  mesh: THREE.SkinnedMesh;
  bones: THREE.Bone[];
  parents: number[];
  extras: MannequinExtras;
  restPositions: Float32Array;
  shapeDeltas: Array<{ name: string; deltas: ArrayLike<number> }>;
  /** Which hands this model has: both for a full figure, one for a separate hand */
  hands: HandSide[];
  isFullFigure: boolean;
  hasFace: boolean;
  /** Added by `addSkeleton` the first time the bones are shown */
  skeleton: FigureSkeleton | null;
}

const AXIS_ORDER: Array<keyof BodyShape> = ['gender', 'age', 'muscle', 'weight'];

/** Spreads a 0..1 slider over evenly spaced stops; the weights always sum to 1. */
export function axisWeights(value: number, stops: number): number[] {
  const at = THREE.MathUtils.clamp(value, 0, 1) * (stops - 1);
  return Array.from({ length: stops }, (_, i) => Math.max(0, 1 - Math.abs(at - i)));
}

/** Blend weight of every stored body shape for the given sliders. */
export function shapeWeights(shape: BodyShape, axes: MannequinExtras['axes']): Map<string, number> {
  let out = new Map<string, number>([['', 1]]);
  for (const axis of AXIS_ORDER) {
    const weights = axisWeights(shape[axis], axes[axis].length);
    const next = new Map<string, number>();
    for (const [name, w] of out) {
      weights.forEach((aw, i) => {
        if (aw > 0) next.set(name ? `${name}-${axes[axis][i]}` : axes[axis][i], w * aw);
      });
    }
    out = next;
  }
  return out;
}

/**
 * Recognizes the built-in mannequin and takes its body shapes off the GPU: they are blended on the
 * CPU when a slider moves, because normals and joints have to be rebuilt with them anyway.
 * Call before the first render.
 */
export function setupMannequinBody(root: THREE.Object3D): MannequinBody | null {
  let extras: MannequinExtras | undefined;
  let mesh: THREE.SkinnedMesh | undefined;
  root.traverse((o) => {
    if (o.userData?.mannequin) extras = o.userData.mannequin as MannequinExtras;
    if ((o as THREE.SkinnedMesh).isSkinnedMesh) mesh = o as THREE.SkinnedMesh;
  });
  if (!extras?.axes || !extras.joints || !extras.restJoints || !extras.jointShifts || !mesh) return null;

  const targets = mesh.geometry.morphAttributes.position;
  const dictionary = mesh.morphTargetDictionary;
  const all = mesh.skeleton.bones;
  const bones = extras.joints.map((name) => all.find((b) => b.name === name));
  if (!targets || !dictionary || bones.length !== all.length || bones.some((b) => !b)) return null;

  const shapeDeltas = Object.entries(dictionary).map(([name, i]) => ({ name, deltas: targets[i].array }));
  mesh.geometry.morphAttributes = {};
  mesh.morphTargetInfluences = undefined;
  mesh.morphTargetDictionary = undefined;

  const found = bones as THREE.Bone[];
  const body: MannequinBody = {
    mesh,
    bones: found,
    parents: found.map((b) => found.indexOf(b.parent as THREE.Bone)),
    extras,
    restPositions: Float32Array.from(mesh.geometry.attributes.position.array),
    shapeDeltas,
    hands: (['left', 'right'] as const).filter((s) => extras!.joints.includes(`hand_${s[0]}`)),
    isFullFigure: extras.joints.includes('hips'),
    hasFace: extras.joints.includes('eye_l'),
    skeleton: null,
  };
  found[0].userData.restPosition = found[0].position.clone();
  return body;
}

/** Reshapes skin and skeleton together, so elbows and knees stay where the body bends. Keeps the pose. */
export function applyBodyShape(body: MannequinBody, shape: BodyShape, face: FaceValues = {}): void {
  const { mesh, bones, parents, extras } = body;
  const weights = new Map([...shapeWeights(shape, extras.axes), ...faceShapeWeights(face)]);

  const position = mesh.geometry.attributes.position as THREE.BufferAttribute;
  const out = position.array as Float32Array;
  out.set(body.restPositions);
  for (const { name, deltas } of body.shapeDeltas) {
    const w = weights.get(name);
    if (!w) continue;
    for (let i = 0; i < out.length; i++) out[i] += w * deltas[i];
  }
  position.needsUpdate = true;
  mesh.geometry.computeVertexNormals();
  mesh.geometry.computeBoundingBox();
  mesh.geometry.computeBoundingSphere();

  const joints = extras.restJoints.map((rest, b) => {
    const p = new THREE.Vector3(...rest);
    for (const [name, w] of weights) {
      const d = extras.jointShifts[name]?.[b];
      if (d) p.add(new THREE.Vector3(...d).multiplyScalar(w));
    }
    return p;
  });

  bones.forEach((bone, b) => {
    if (parents[b] >= 0) {
      bone.position.copy(joints[b]).sub(joints[parents[b]]);
    } else {
      bone.position.copy(joints[b]);
      bone.userData.restPosition = joints[b].clone();
    }
    mesh.skeleton.boneInverses[mesh.skeleton.bones.indexOf(bone)].makeTranslation(
      -joints[b].x,
      -joints[b].y,
      -joints[b].z
    );
  });
  bones[0].updateMatrixWorld(true);
  // three rebuilds these lazily from null, its types just don't say so
  Object.assign(mesh, { boundingBox: null, boundingSphere: null });
}

/** How far the skin and joints are from the rest shape */
function figureShift(body: MannequinBody, shape: BodyShape, face: FaceValues): FigureShift {
  const { extras, restPositions, shapeDeltas } = body;
  const weights = new Map([...shapeWeights(shape, extras.axes), ...faceShapeWeights(face)]);
  const skin = new Float32Array(restPositions.length);
  for (const { name, deltas } of shapeDeltas) {
    const w = weights.get(name);
    if (!w) continue;
    for (let i = 0; i < skin.length; i++) skin[i] += w * deltas[i];
  }
  // In the order of the skeleton, which the skin weights use
  const joints = body.mesh.skeleton.bones.map((bone) => {
    const b = body.bones.indexOf(bone);
    const shift = new THREE.Vector3();
    for (const [name, w] of weights) {
      const d = extras.jointShifts[name]?.[b];
      if (d) shift.addScaledVector(new THREE.Vector3(...d), w);
    }
    return shift;
  });
  return { skin, joints };
}

/** Shows the skin or the bones, and fits the bones to the body sliders. Hidden ones wait until they are shown. */
export function applyFigureView(
  body: MannequinBody,
  { view, shape, face }: Pick<MannequinState, 'view' | 'shape' | 'face'>
): void {
  showSkinOrBones(body, view);
  if (!body.skeleton || view === 'skin') return;
  const follow = figureShift(body, { ...shape, muscle: 0.5, weight: 0.5 }, boneFace(face));
  shapeSkeleton(body.skeleton, follow, figureShift(body, shape, face), face.exprMouthOpen ?? 0);
}

export function addSkeleton(body: MannequinBody, model: Parameters<typeof createSkeleton>[1]): void {
  body.skeleton ??= createSkeleton(body, model);
}

const fingerBone = (body: MannequinBody, finger: string, joint: number, side: HandSide) =>
  body.bones[body.extras.joints.indexOf(`${finger}_0${joint}_${side === 'left' ? 'l' : 'r'}`)];

/** Every bone by its own name, for joint handles and undo snapshots. */
export const mannequinJointBones = (body: MannequinBody): Record<string, THREE.Bone> =>
  Object.fromEntries(body.extras.joints.map((name, i) => [name, body.bones[i]]));

/** The joints worth turning by hand: eyes follow the gaze sliders, and the bust is the whole model. */
export const mannequinHandleBones = (body: MannequinBody): Record<string, THREE.Bone> =>
  Object.fromEntries(Object.entries(mannequinJointBones(body)).filter(([name]) => !/^(eye_|bust$)/.test(name)));

const GAZE_X = 38;
const GAZE_Y = 28;

/** Turns the eyes. Positive values look to the right side of the screen, seen from the front, and up. */
export function applyGaze(body: MannequinBody, face: FaceValues): void {
  if (!body.hasFace) return;
  for (const side of ['l', 'r']) {
    const eye = body.bones[body.extras.joints.indexOf(`eye_${side}`)];
    const yaw = THREE.MathUtils.degToRad(GAZE_X * (face[`gazeX_${side}`] ?? 0));
    const pitch = THREE.MathUtils.degToRad(-GAZE_Y * (face[`gazeY_${side}`] ?? 0));
    eye.quaternion.setFromEuler(new THREE.Euler(pitch, yaw, 0, 'YXZ'));
    eye.updateMatrixWorld(true);
  }
}

export function resetMannequinPose(body: MannequinBody): void {
  body.bones.forEach(resetJoint);
}

const FINGER_BEND = [78, 92, 42];
const THUMB_BEND = [38, 34, 48];

/**
 * Bends the fingers of one hand. Bones have no rest rotation, so everything is in the hand's own axes.
 * Fingers whose value equals `previous` are left alone, so joints turned by hand survive other sliders.
 */
export function applyHandCurls(
  body: MannequinBody,
  side: HandSide,
  curls: HandCurls,
  previous?: HandCurls
): void {
  if (!body.hands.includes(side)) return;
  // Palms face the thighs at rest, so fingers bend toward the body
  const palm = new THREE.Vector3(side === 'left' ? -1 : 1, 0, 0);
  const across = fingerBone(body, 'index', 1, side)
    .position.clone()
    .sub(fingerBone(body, 'pinky', 1, side).position);
  const along = fingerBone(body, 'middle', 2, side).position.clone().normalize();
  // The knuckle line is slanted; square it to the fingers or they twist while bending
  across.addScaledVector(along, -across.dot(along)).normalize();

  FINGER_NAMES.forEach((finger, f) => {
    if (previous && previous[f] === curls[f]) return;
    const curl = THREE.MathUtils.clamp(curls[f], 0, 1);
    const isThumb = finger === 'thumb';
    const dir = fingerBone(body, finger, 2, side).position.clone().normalize();
    // The thumb folds over the palm toward the pinky, the others roll straight in
    const goal = isThumb
      ? palm.clone().multiplyScalar(0.3).addScaledVector(across, -1).addScaledVector(along, 0.45)
      : palm;
    const axis = isThumb
      ? new THREE.Vector3().crossVectors(dir, goal).normalize()
      : across.clone().multiplyScalar(side === 'left' ? -1 : 1);
    const bend = isThumb ? THUMB_BEND : FINGER_BEND;

    for (let j = 1; j <= 3; j++) {
      const bone = fingerBone(body, finger, j, side);
      bone.quaternion.setFromAxisAngle(axis, THREE.MathUtils.degToRad(bend[j - 1] * curl));
      if (j === 1 && !isThumb) {
        // Spread fingers close up as they bend
        const close = new THREE.Quaternion().setFromUnitVectors(dir, along);
        bone.quaternion.multiply(new THREE.Quaternion().slerp(close, curl));
      }
    }
  });
  body.bones[0].updateMatrixWorld(true);
}
