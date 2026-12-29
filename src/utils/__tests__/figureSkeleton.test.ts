// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { FaceValues } from '../faceShape';
import { parseSkeleton, skeletonFile } from '../figureSkeleton';
import {
  addSkeleton,
  applyBodyShape,
  applyFigureView,
  applyHandCurls,
  cloneMannequinState,
  createDefaultMannequinState,
  setupMannequinBody,
  type BodyShape,
  type MannequinBody,
} from '../mannequinBody';

const read = (name: string): ArrayBuffer => {
  const file = fs.readFileSync(`public/models/${name}`);
  return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
};
const rest = createDefaultMannequinState().shape;

const load = async (name: string) => {
  const { scene } = await new GLTFLoader().parseAsync(read(name), '');
  const body = setupMannequinBody(scene)!;
  scene.updateMatrixWorld(true);
  addSkeleton(body, await parseSkeleton(read(skeletonFile(body))));
  return body;
};
const bonePoints = (body: MannequinBody, face: FaceValues = {}, shape = rest) => {
  applyBodyShape(body, shape, face);
  applyFigureView(body, { view: 'bones', shape, face });
  return Float32Array.from(body.skeleton!.mesh.geometry.attributes.position.array);
};
/** Lowest and highest coordinate on one axis */
const range = (points: ArrayLike<number>, axis: number, from = 0) => {
  let [min, max] = [Infinity, -Infinity];
  for (let i = from * 3 + axis; i < points.length; i += 3) {
    min = Math.min(min, points[i]);
    max = Math.max(max, points[i]);
  }
  return [min, max];
};

describe('bones of separate hands and heads', () => {
  it.each(['left', 'right'])('fit inside the %s hand and bend with it', async (side) => {
    const body = await load(`hand-${side}.glb`);
    expect(skeletonFile(body)).toBe(`skeleton-hand-${side}.glb`);
    for (const age of [0, 0.5, 1])
      for (const weight of [0, 1]) {
        const bones = bonePoints(body, {}, { ...rest, age, weight });
        const skin = body.mesh.geometry.attributes.position.array;
        for (const axis of [0, 1, 2]) {
          const [low, high] = range(skin, axis);
          const [a, b] = range(bones, axis);
          const label = `age ${age}, weight ${weight}, axis ${axis}`;
          expect(a, label).toBeGreaterThan(low - 0.004);
          expect(b, label).toBeLessThan(high + 0.004);
        }
      }
    const { mesh } = body.skeleton!;
    const tip = body.mesh.skeleton.bones.findIndex((b) => b.name === `index_03_${side[0]}`);
    const { skinIndex } = mesh.geometry.attributes;
    const v = Array.from({ length: skinIndex.count }, (_, i) => i).find((i) => skinIndex.getX(i) === tip)!;
    const before = mesh.getVertexPosition(v, new THREE.Vector3());
    applyHandCurls(body, side as 'left' | 'right', [1, 1, 1, 1, 1]);
    expect(mesh.getVertexPosition(v, new THREE.Vector3()).distanceTo(before)).toBeGreaterThan(0.03);
  });

  it('opens only the jaw with the mouth', async () => {
    const body = await load('head.glb');
    const { start } = body.skeleton!.jaw!;
    const closed = bonePoints(body);
    const open = bonePoints(body, { exprMouthOpen: 1 });
    expect(Array.from(open.slice(0, start * 3))).toEqual(Array.from(closed.slice(0, start * 3)));
    expect(range(closed, 1, start)[0] - range(open, 1, start)[0]).toBeGreaterThan(0.01);
  });

  it('follows the shape of the head, but not of the skin', async () => {
    const body = await load('head.glb');
    const plain = bonePoints(body);
    expect(range(bonePoints(body, { headWidth: 1 }), 0)[1]).toBeGreaterThan(range(plain, 0)[1] + 0.002);
    const soft = bonePoints(body, { mouthWidth: 1, noseLength: 1, earSize_l: 1, exprSmile: 1, eyeSize_l: 1 });
    expect(soft.every((x, i) => Math.abs(x - plain[i]) < 1e-4)).toBe(true);
  });
});

describe('bones of the mannequin', () => {
  let model: Awaited<ReturnType<typeof parseSkeleton>>;
  let body: MannequinBody;

  beforeAll(async () => {
    model = await parseSkeleton(read('skeleton.glb'));
  });
  beforeEach(async () => {
    const { scene } = await new GLTFLoader().parseAsync(read('mannequin.glb'), '');
    body = setupMannequinBody(scene)!;
    scene.updateMatrixWorld(true);
  });

  const show = (view: 'skin' | 'bones', shape: BodyShape = rest) => {
    applyBodyShape(body, shape);
    applyFigureView(body, { view, shape, face: {} });
  };
  const box = (mesh: THREE.Mesh) =>
    new THREE.Box3().setFromBufferAttribute(mesh.geometry.attributes.position as THREE.BufferAttribute);

  it('keeps the skin until the bones are there', () => {
    show('bones');
    expect(body.mesh.visible).toBe(true);
    addSkeleton(body, model);
    show('bones');
    const { mesh } = body.skeleton!;
    expect([body.mesh.visible, mesh.visible]).toEqual([false, true]);
    show('skin');
    expect([body.mesh.visible, mesh.visible]).toEqual([true, false]);
  });

  it('stays the size of the body for every slider extreme', () => {
    addSkeleton(body, model);
    for (const gender of [0, 1])
      for (const age of [0, 0.5, 1])
        for (const muscle of [0, 1])
          for (const weight of [0, 1]) {
            const shape = { gender, age, muscle, weight };
            show('bones', shape);
            const skin = box(body.mesh);
            const own = box(body.skeleton!.mesh);
            const height = skin.max.y - skin.min.y;
            const label = JSON.stringify(shape);
            expect(Math.abs(own.max.y - skin.max.y) / height, label).toBeLessThan(0.03);
            expect(Math.abs(own.min.y - skin.min.y) / height, label).toBeLessThan(0.03);
            expect(own.max.x / skin.max.x, label).toBeGreaterThan(0.85);
            expect(own.max.x / skin.max.x, label).toBeLessThan(1.08);
          }
  }, 60000);

  it('moves with the joints of the figure', () => {
    addSkeleton(body, model);
    show('bones');
    const { mesh } = body.skeleton!;
    const forearm = body.extras.joints.indexOf('forearm_l');
    const hand = body.extras.joints.indexOf('hand_l');
    const v = Array.from({ length: mesh.geometry.attributes.position.count }, (_, i) => i).find(
      (i) => mesh.geometry.attributes.skinIndex.getX(i) === hand
    )!;
    const at = () => mesh.getVertexPosition(v, new THREE.Vector3());
    const before = at();
    body.bones[forearm].rotation.x = -1;
    body.bones[0].updateMatrixWorld(true);
    expect(at().distanceTo(before)).toBeGreaterThan(0.1);
  });

  it('leaves clicks and bounds to the skin', () => {
    addSkeleton(body, model);
    show('bones');
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 1.2, 5), new THREE.Vector3(0, 0, -1));
    expect(ray.intersectObject(body.skeleton!.mesh)).toHaveLength(0);
    expect(body.skeleton!.mesh.boundingBox!.isEmpty()).toBe(true);
  });

  it('remembers the view when a figure is copied', () => {
    expect(cloneMannequinState({ ...createDefaultMannequinState(), view: 'bones' }).view).toBe('bones');
  });
});
