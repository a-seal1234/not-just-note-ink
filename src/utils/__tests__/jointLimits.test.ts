// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { jointBend, limitJoint, startLimbDrag } from '../jointLimits';
import { rememberRestPose } from '../jointHandles3D';
import {
  applyBodyShape,
  createDefaultMannequinState,
  MannequinBody,
  mannequinJointBones,
  resetMannequinPose,
  setupMannequinBody,
} from '../mannequinBody';

const deg = THREE.MathUtils.degToRad;
const file = fs.readFileSync('public/models/mannequin.glb');
const root = await new Promise<THREE.Group>((resolve, reject) =>
  new GLTFLoader().parse(
    file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength),
    '',
    (g) => resolve(g.scene),
    reject
  )
);
const body: MannequinBody = setupMannequinBody(root)!;
const bones = mannequinJointBones(body);
rememberRestPose(bones);
const at = (name: string) => bones[name].getWorldPosition(new THREE.Vector3());

beforeEach(() => {
  resetMannequinPose(body);
  root.rotation.set(0, 0, 0);
  root.scale.setScalar(1);
  root.updateMatrixWorld(true);
});

describe('joint limits', () => {
  it('leave the rest pose of every body shape alone', () => {
    for (const age of [0, 0.5, 1]) {
      applyBodyShape(body, { gender: 1, age, muscle: 1, weight: 0 });
      for (const name of ['forearm_l', 'forearm_r', 'shin_l', 'shin_r']) {
        limitJoint(body, name, null);
        expect(bones[name].quaternion.angleTo(new THREE.Quaternion())).toBeLessThan(1e-4);
      }
    }
    applyBodyShape(body, createDefaultMannequinState().shape);
  });

  it('stop elbows and knees when they are straight, but let them fold', () => {
    for (const [name, folding] of [['forearm_l', -1], ['forearm_r', -1], ['shin_l', 1], ['shin_r', 1]] as const) {
      const start = jointBend(body, name)!;
      bones[name].rotation.x = -folding * deg(100);
      expect(limitJoint(body, name, start)).toBeCloseTo(0);
      expect(jointBend(body, name)).toBeCloseTo(0);
      bones[name].rotation.x = folding * deg(60);
      expect(limitJoint(body, name, start)! - start).toBeCloseTo(deg(60), 1);
    }
  });

  it('do not jump from one end to the other when pushed far past it', () => {
    bones.shin_l.rotation.x = deg(-170);
    expect(limitJoint(body, 'shin_l', 0)).toBeCloseTo(0);
    bones.shin_l.rotation.x = deg(190);
    expect(limitJoint(body, 'shin_l', deg(150))).toBeCloseTo(deg(155));
  });

  it('do not bend a knee sideways, but let the forearm turn around itself', () => {
    bones.shin_l.rotation.z = deg(50);
    limitJoint(body, 'shin_l', null);
    expect(bones.shin_l.quaternion.angleTo(new THREE.Quaternion())).toBeLessThan(deg(8));
    const lower = bones.hand_l.position.clone().normalize();
    const turned = new THREE.Quaternion().setFromAxisAngle(lower, deg(60));
    bones.forearm_l.quaternion.copy(turned);
    limitJoint(body, 'forearm_l', null);
    expect(bones.forearm_l.quaternion.angleTo(turned)).toBeLessThan(1e-4);
  });

  it('have nothing to say about other joints', () => {
    bones.thigh_l.rotation.x = 2;
    expect(limitJoint(body, 'thigh_l', null)).toBeNull();
    expect(bones.thigh_l.rotation.x).toBeCloseTo(2);
  });
});

describe('pulling a hand or foot', () => {
  const limbs = [
    ['leftHand', 'upperarm_l', 'forearm_l', 'hand_l'],
    ['rightHand', 'upperarm_r', 'forearm_r', 'hand_r'],
    ['leftFoot', 'thigh_l', 'shin_l', 'foot_l'],
    ['rightFoot', 'thigh_r', 'shin_r', 'foot_r'],
  ] as const;

  it('reaches any point in range on a turned and resized model, never bending backwards', () => {
    root.rotation.set(0.3, 2, 0.2);
    root.scale.setScalar(1.7);
    root.updateMatrixWorld(true);
    for (const [handle, from, joint, tip] of limbs) {
      const drag = startLimbDrag(body, handle)!;
      const reach = at(from).distanceTo(at(joint)) + at(joint).distanceTo(at(tip));
      for (let i = 0; i < 40; i++) {
        const dir = new THREE.Vector3().setFromSphericalCoords(1, Math.acos(1 - (2 * i + 1) / 40), i * 2.4);
        const target = at(from).addScaledVector(dir, reach * (0.45 + 0.5 * ((i * 0.618) % 1)));
        drag.reach(target);
        expect(at(tip).distanceTo(target)).toBeLessThan(1e-3);
        expect(jointBend(body, joint)).toBeGreaterThan(-1e-4);
      }
    }
  });

  it('straightens the limb toward a point out of reach', () => {
    const drag = startLimbDrag(body, 'leftFoot')!;
    drag.reach(at('thigh_l').add(new THREE.Vector3(0, 0, 9)));
    expect(jointBend(body, 'shin_l')).toBeCloseTo(0);
    expect(at('foot_l').sub(at('thigh_l')).normalize().z).toBeCloseTo(1);
  });
});
