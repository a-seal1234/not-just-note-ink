import * as THREE from 'three';
import type { Primitive3DType } from './primitives3D';
import type { BonePoseSnapshot, Object3DSnapshot } from './tool3DRules';
import type { HumanoidBones } from './mannequin3D';
import { applyBodyShape, areMannequinStatesEqual, cloneMannequinState, type MannequinBody, type MannequinState } from './mannequinBody';
import type { JointHandles } from './jointHandles3D';

/** One model on the 3D stage, with everything needed to pose, copy, and restore it. */
export interface StageObject {
  id: string;
  name: string;
  visible: boolean;
  kind: 'imported' | 'primitive';
  primitiveType: Primitive3DType | null;
  /** File the model came from, null for primitives */
  file: File | null;
  root: THREE.Group;
  bones: HumanoidBones | null;
  body: MannequinBody | null;
  mannequin: MannequinState | null;
  joints: JointHandles | null;
  ikHandles: Record<string, THREE.Mesh> | null;
  ikContainer: THREE.Group | null;
}

export function captureStageObject(obj: StageObject): Object3DSnapshot {
  const { position: p, quaternion: q, scale: s } = obj.root;
  let bones: Record<string, BonePoseSnapshot> | undefined;
  if (obj.bones) {
    bones = {};
    for (const [key, bone] of Object.entries(obj.bones)) {
      if (!bone) continue;
      bones[key] = {
        q: [bone.quaternion.x, bone.quaternion.y, bone.quaternion.z, bone.quaternion.w],
        ...(key === 'hips'
          ? { p: [bone.position.x, bone.position.y, bone.position.z] as [number, number, number] }
          : {}),
      };
    }
  }
  return {
    id: obj.id,
    name: obj.name,
    visible: obj.visible,
    position: [p.x, p.y, p.z],
    quaternion: [q.x, q.y, q.z, q.w],
    scale: [s.x, s.y, s.z],
    ...(bones ? { bones } : {}),
    ...(obj.mannequin ? { mannequin: cloneMannequinState(obj.mannequin) } : {}),
  };
}

/** Everything except the id, so it also turns a fresh model into a copy of another one. */
export function applyStageObjectSnapshot(obj: StageObject, snap: Object3DSnapshot): void {
  obj.name = snap.name;
  obj.visible = snap.visible;
  obj.root.visible = snap.visible;
  obj.root.position.set(...snap.position);
  obj.root.quaternion.set(...snap.quaternion).normalize();
  obj.root.scale.set(...snap.scale);
  if (snap.mannequin && obj.body) {
    // Before the bones: the shape moves joints, the bone snapshot then restores the pose
    if (!areMannequinStatesEqual(snap.mannequin, obj.mannequin ?? undefined)) {
      applyBodyShape(obj.body, snap.mannequin.shape, snap.mannequin.face);
    }
    obj.mannequin = cloneMannequinState(snap.mannequin);
  }
  for (const [key, pose] of Object.entries(snap.bones ?? {})) {
    const bone = obj.bones?.[key];
    if (!bone) continue;
    bone.quaternion.set(...pose.q).normalize();
    if (pose.p) bone.position.set(...pose.p);
  }
  obj.root.updateMatrixWorld(true);
}

export function boundsOf(objects: readonly StageObject[]): THREE.Box3 {
  const box = new THREE.Box3();
  for (const obj of objects) box.union(new THREE.Box3().setFromObject(obj.root));
  return box;
}

/** Moves a model to the right of the others so that it overlaps none of them. */
export function placeBeside(obj: StageObject, others: readonly StageObject[], gap = 0.25): void {
  const taken = boundsOf(others);
  if (taken.isEmpty()) return;
  const own = boundsOf([obj]);
  obj.root.position.x += taken.max.x + gap - own.min.x;
  obj.root.updateMatrixWorld(true);
}

/** Floor position under a point on screen, never farther away than what the camera looks at. */
export function floorPointAt(
  camera: THREE.PerspectiveCamera,
  target: THREE.Vector3,
  ndc: { x: number; y: number }
): THREE.Vector3 {
  camera.updateMatrixWorld(true);
  const ray = new THREE.Raycaster();
  ray.setFromCamera(new THREE.Vector2(ndc.x, ndc.y), camera);
  const { origin, direction } = ray.ray;
  const forward = camera.getWorldDirection(new THREE.Vector3());
  const depth = target.clone().sub(origin).dot(forward) / Math.max(1e-3, direction.dot(forward));
  const floor = direction.y < -1e-3 ? -origin.y / direction.y : Infinity;
  const distance = floor > 0 ? Math.min(depth, floor) : depth;
  return origin.clone().addScaledVector(direction, distance).setY(0);
}
