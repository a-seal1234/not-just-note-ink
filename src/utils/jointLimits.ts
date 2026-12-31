import * as THREE from 'three';
import type { MannequinBody } from './mannequinBody';

const { clamp, degToRad } = THREE.MathUtils;

/** How far a hinge may bend from straight, and how far the lower limb may turn around itself, in radians */
interface HingeRange {
  /** Direction the hinge turns around while bending, before it is squared to the upper limb */
  axis: [number, number, number];
  maxBend: number;
  maxTwist: number;
}

// The figure looks along +Z: forearms fold forward and shins fold back
const ELBOW: HingeRange = { axis: [-1, 0, 0], maxBend: degToRad(150), maxTwist: degToRad(90) };
const KNEE: HingeRange = { axis: [1, 0, 0], maxBend: degToRad(155), maxTwist: degToRad(30) };

interface Hinge {
  root: THREE.Bone;
  bone: THREE.Bone;
  axis: THREE.Vector3;
  /** Along the lower limb at rest, and its length */
  lower: THREE.Vector3;
  lowerLength: number;
  /** Bend at rest: arms and legs of the model are not quite straight */
  restBend: number;
  minBend: number;
  range: HingeRange;
}

/** The elbow or knee behind a joint name like `forearm_l`. Bones of the model have no rest rotation. */
function findHinge(body: MannequinBody, name: string): Hinge | null {
  const [part, side] = name.split('_');
  const end = part === 'forearm' ? 'hand' : part === 'shin' ? 'foot' : null;
  const joint = (n: string) => body.bones[body.extras.joints.indexOf(n)] as THREE.Bone | undefined;
  const bone = joint(name);
  const tip = end && joint(`${end}_${side}`);
  if (!bone || !tip || !body.isFullFigure) return null;

  const range = part === 'forearm' ? ELBOW : KNEE;
  const upper = bone.position.clone().normalize();
  const axis = new THREE.Vector3(...range.axis);
  axis.addScaledVector(upper, -axis.dot(upper)).normalize();
  const lower = tip.position.clone().normalize();
  const restBend = bendOf(lower, upper, axis);
  return {
    root: bone.parent as THREE.Bone,
    bone,
    axis,
    lower,
    lowerLength: tip.position.length(),
    restBend,
    minBend: Math.min(0, restBend),
    range,
  };
}

/** Angle between the upper and the lower limb around the hinge: 0 is straight, below 0 is backwards */
function bendOf(lower: THREE.Vector3, upper: THREE.Vector3, axis: THREE.Vector3): number {
  return Math.atan2(new THREE.Vector3().crossVectors(upper, lower).dot(axis), upper.dot(lower));
}

const currentBend = (h: Hinge) =>
  bendOf(h.lower.clone().applyQuaternion(h.bone.quaternion), h.bone.position.clone().normalize(), h.axis);

/** Turn of the lower limb around itself that is left once the bend is taken away */
function twistOf(h: Hinge, bend: number): number {
  const q = new THREE.Quaternion()
    .setFromAxisAngle(h.axis, h.restBend - bend)
    .multiply(h.bone.quaternion);
  const angle = 2 * Math.atan2(q.x * h.lower.x + q.y * h.lower.y + q.z * h.lower.z, q.w);
  return Math.atan2(Math.sin(angle), Math.cos(angle));
}

function setHinge(h: Hinge, bend: number, twist: number): void {
  h.bone.quaternion
    .setFromAxisAngle(h.axis, bend - h.restBend)
    .multiply(new THREE.Quaternion().setFromAxisAngle(h.lower, clamp(twist, -h.range.maxTwist, h.range.maxTwist)));
}

/** How far an elbow or knee is bent now, in radians. Null for joints without limits. */
export function jointBend(body: MannequinBody, name: string): number | null {
  const hinge = findHinge(body, name);
  return hinge && currentBend(hinge);
}

/**
 * Keeps a hand-turned elbow or knee within what it can do. `lastBend` is the bend before this step:
 * it tells a joint pushed far backwards from one folded past its end. Returns the bend it ended up with.
 */
export function limitJoint(body: MannequinBody, name: string, lastBend: number | null): number | null {
  const h = findHinge(body, name);
  if (!h) return null;
  const raw = currentBend(h);
  const twist = twistOf(h, raw);
  const turn = 2 * Math.PI;
  const near = raw + turn * Math.round(((lastBend ?? raw) - raw) / turn);
  const bend = clamp(near, h.minBend, h.range.maxBend);
  setHinge(h, bend, twist);
  h.bone.updateMatrixWorld(true);
  return bend;
}

const LIMBS: Record<string, string> = {
  leftHand: 'forearm_l',
  rightHand: 'forearm_r',
  leftFoot: 'shin_l',
  rightFoot: 'shin_r',
};

export interface LimbDrag {
  /** Bends the limb so its end reaches a point in the world, or points at it if it is too far */
  reach(target: THREE.Vector3): void;
}

/**
 * Starts pulling a hand or foot. The elbow or knee only opens and closes, and the whole limb swings from
 * where it was, so the joint keeps facing the way the user had turned it.
 */
export function startLimbDrag(body: MannequinBody, handle: string): LimbDrag | null {
  const h = LIMBS[handle] ? findHinge(body, LIMBS[handle]) : null;
  if (!h) return null;
  const startRotation = h.root.quaternion.clone();
  const bendNow = currentBend(h);
  const twist = twistOf(h, bendNow);
  const upperLength = h.bone.position.length();
  // The part of the lower limb that lies in the plane it bends in
  const across = h.lower.dot(h.axis);
  const inPlane = h.lowerLength * Math.sqrt(1 - across * across);

  return {
    reach(target) {
      const parent = h.root.parent!;
      parent.updateWorldMatrix(true, false);
      const goal = parent.worldToLocal(target.clone()).sub(h.root.position);
      if (goal.lengthSq() < 1e-8) return;
      const cos =
        (goal.lengthSq() - upperLength ** 2 - h.lowerLength ** 2) / (2 * upperLength * inPlane);
      setHinge(h, clamp(Math.acos(clamp(cos, -1, 1)), h.minBend, h.range.maxBend), twist);

      const tip = h.lower
        .clone()
        .multiplyScalar(h.lowerLength)
        .applyQuaternion(h.bone.quaternion)
        .add(h.bone.position)
        .applyQuaternion(startRotation)
        .normalize();
      h.root.quaternion.setFromUnitVectors(tip, goal.normalize()).multiply(startRotation);
      h.root.updateMatrixWorld(true);
    },
  };
}
