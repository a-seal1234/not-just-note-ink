// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { findHumanoidBones } from '../mannequin3D';
import { createJointHandles, rememberRestPose } from '../jointHandles3D';
import {
  applyBodyShape,
  applyHandCurls,
  axisWeights,
  createDefaultMannequinState,
  HandCurls,
  MannequinBody,
  mannequinJointBones,
  resetMannequinPose,
  setupMannequinBody,
  shapeWeights,
} from '../mannequinBody';

const file = fs.readFileSync('public/models/mannequin.glb');
const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
const FIST: HandCurls = [1, 1, 1, 1, 1];
const OPEN: HandCurls = [0, 0, 0, 0, 0];
const rest = createDefaultMannequinState().shape;

describe('built-in mannequin', () => {
  let scene: THREE.Group;
  let body: MannequinBody;

  beforeEach(async () => {
    scene = await new Promise<THREE.Group>((resolve, reject) =>
      new GLTFLoader().parse(buffer.slice(0), '', (g) => resolve(g.scene), reject)
    );
    body = setupMannequinBody(scene)!;
    rememberRestPose(mannequinJointBones(body));
    scene.updateMatrixWorld(true);
  });

  const world = (name: string) => scene.getObjectByName(name)!.getWorldPosition(new THREE.Vector3());

  it('is recognized with separate bones for every limb', () => {
    expect(body).not.toBeNull();
    const b = findHumanoidBones(scene);
    expect([b.leftUpperArm, b.leftLowerArm, b.leftHand].map((x) => x?.name)).toEqual([
      'upperarm_l',
      'forearm_l',
      'hand_l',
    ]);
    expect([b.rightUpperLeg, b.rightLowerLeg, b.rightFoot].map((x) => x?.name)).toEqual([
      'thigh_r',
      'shin_r',
      'foot_r',
    ]);
  });

  it('blends shapes with weights that sum to 1', () => {
    expect(axisWeights(0.25, 3)).toEqual([0.5, 0.5, 0]);
    const w = shapeWeights({ gender: 0.3, age: 0.8, muscle: 0.1, weight: 0.9 }, body.extras.axes);
    expect([...w.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1);
  });

  it('leaves the model unchanged at the default sliders', () => {
    applyBodyShape(body, rest);
    const now = body.mesh.geometry.attributes.position.array;
    let worst = 0;
    for (let i = 0; i < now.length; i++) worst = Math.max(worst, Math.abs(now[i] - body.restPositions[i]));
    expect(worst).toBeLessThan(1e-5);
  });

  it('moves the joints with the body, so an unposed skin is not distorted', () => {
    applyBodyShape(body, { ...rest, age: 0 });
    scene.updateMatrixWorld(true);
    expect(world('shin_l').y).toBeLessThan(0.42);
    const raw = new THREE.Vector3();
    const skinned = new THREE.Vector3();
    for (let i = 0; i < 13000; i += 500) {
      raw.fromBufferAttribute(body.mesh.geometry.attributes.position as THREE.BufferAttribute, i);
      body.mesh.getVertexPosition(i, skinned);
      expect(skinned.distanceTo(raw)).toBeLessThan(1e-4);
    }
  });

  it('keeps a manual pose when the body changes, and resets it on request', () => {
    const knee = scene.getObjectByName('shin_l')!;
    knee.rotation.x = 1.2;
    const bent = knee.quaternion.clone();
    applyBodyShape(body, { ...rest, age: 0 });
    expect(knee.quaternion.angleTo(bent)).toBeCloseTo(0);
    resetMannequinPose(body);
    expect(knee.quaternion.angleTo(new THREE.Quaternion())).toBeCloseTo(0);
  });

  it('leaves hand-turned finger joints alone when another finger slider moves', () => {
    const ring = scene.getObjectByName('ring_02_l')!;
    ring.rotation.z = -0.7;
    const turned = ring.quaternion.clone();
    applyHandCurls(body, 'left', [0, 0.5, 0, 0, 0], OPEN);
    expect(ring.quaternion.angleTo(turned)).toBeCloseTo(0);
    expect(scene.getObjectByName('index_02_l')!.quaternion.angleTo(new THREE.Quaternion())).toBeGreaterThan(0.5);
  });

  it('closes a fist toward the palm on both hands and opens it again', () => {
    for (const side of ['left', 'right'] as const) {
      const s = side === 'left' ? 'l' : 'r';
      const middleJoint = world(`index_02_${s}`);
      const open = world(`index_03_${s}`);
      applyHandCurls(body, side, FIST);
      const closed = world(`index_03_${s}`);
      const inward = world(`index_02_${s}`).x - middleJoint.x;
      expect(inward * (side === 'left' ? -1 : 1)).toBeGreaterThan(0.015);
      expect(closed.distanceTo(world(`hand_${s}`))).toBeLessThan(open.distanceTo(world(`hand_${s}`)));
      applyHandCurls(body, side, OPEN);
      expect(world(`index_03_${s}`).distanceTo(open)).toBeLessThan(1e-5);
    }
  });

  it('picks the joint under the pointer and hides crowded finger joints until zoomed in', () => {
    const handles = createJointHandles(mannequinJointBones(body));
    const camera = new THREE.PerspectiveCamera(45, 1, 0.05, 500);
    camera.position.set(0, 0.9, 4);
    camera.lookAt(0, 0.9, 0);
    handles.update(camera, 500, 500, 1000, null);
    const knee = world('shin_l').project(camera);
    expect(handles.pick(knee.x, knee.y)).toBe('shin_l');
    expect(handles.pick(0.95, 0.95)).toBeNull();
    const farCount = handles.points.geometry.drawRange.count;
    const hand = world('hand_l');
    camera.position.set(hand.x + 0.5, hand.y, hand.z);
    camera.lookAt(hand);
    handles.update(camera, 500, 500, 1000, null);
    const finger = world('index_02_l').project(camera);
    expect(handles.pick(finger.x, finger.y)).toBe('index_02_l');
    expect(farCount).toBeLessThan(body.bones.length);
    handles.dispose();
  });

  it('ignores models that are not the mannequin', () => {
    expect(setupMannequinBody(new THREE.Group())).toBeNull();
  });
});

describe('separate hands', () => {
  it.each([
    ['hand-left.glb', 'left', 'l'],
    ['hand-right.glb', 'right', 'r'],
  ] as const)('%s has one posable hand with its fingers up', async (name, side, s) => {
    const data = fs.readFileSync(`public/models/${name}`);
    const scene = await new Promise<THREE.Group>((resolve, reject) =>
      new GLTFLoader().parse(
        data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
        '',
        (g) => resolve(g.scene),
        reject
      )
    );
    const hand = setupMannequinBody(scene)!;
    expect(hand.hands).toEqual([side]);
    expect(hand.isFullFigure).toBe(false);
    applyBodyShape(hand, { ...rest, age: 0 });
    scene.updateMatrixWorld(true);
    const at = (bone: string) => scene.getObjectByName(bone)!.getWorldPosition(new THREE.Vector3());
    const tip = at(`middle_03_${s}`);
    expect(tip.y).toBeGreaterThan(at(`hand_${s}`).y + 0.05);
    applyHandCurls(hand, side, FIST);
    expect(at(`middle_03_${s}`).y).toBeLessThan(tip.y);
    // The palm faces the viewer, so the fingers close toward +Z
    expect(at(`middle_02_${s}`).z).toBeGreaterThan(at(`middle_01_${s}`).z);
  });
});
