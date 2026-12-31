// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { rememberRestPose } from '../jointHandles3D';
import {
  applyBodyShape,
  applyHandCurls,
  createDefaultMannequinState,
  mannequinJointBones,
  setupMannequinBody,
} from '../mannequinBody';
import { applyPreset, canApplyPreset, capturePreset, mirrorPose, presetChoices, presetRig, sideOfHandle } from '../presets3D';
import type { StageObject } from '../stageObjects3D';

async function load(name: string): Promise<StageObject> {
  const file = fs.readFileSync(`public/models/${name}`);
  const root = await new Promise<THREE.Group>((resolve, reject) =>
    new GLTFLoader().parse(
      file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength),
      '',
      (g) => resolve(g.scene),
      reject
    )
  );
  const body = setupMannequinBody(root)!;
  const bones = mannequinJointBones(body);
  rememberRestPose(bones);
  root.updateMatrixWorld(true);
  return {
    id: name,
    name,
    visible: true,
    kind: 'imported',
    primitiveType: null,
    file: null,
    root,
    bones,
    body,
    mannequin: createDefaultMannequinState(),
    joints: null,
    ikHandles: null,
    ikContainer: null,
  };
}

const at = (obj: StageObject, name: string) => obj.root.getObjectByName(name)!.getWorldPosition(new THREE.Vector3());
/** As it comes back from storage */
const stored = <T>(value: T): T => structuredClone(value);

describe('3D presets', () => {
  it('bring a pose back on a figure of another shape, moved hips included', async () => {
    const [from, to] = await Promise.all([load('mannequin.glb'), load('mannequin.glb')]);
    from.bones!.shin_l!.rotation.x = 1.1;
    from.bones!.hips!.position.y -= 0.3;
    const pose = stored(capturePreset(from, { kind: 'pose' })!);
    to.mannequin!.shape.age = 0;
    applyBodyShape(to.body!, to.mannequin!.shape);
    const home = to.bones!.hips!.position.y;
    applyPreset(to, pose);
    expect(to.bones!.shin_l!.rotation.x).toBeCloseTo(1.1);
    expect(to.bones!.hips!.position.y).toBeCloseTo(home - 0.3);
    expect(to.mannequin!.shape.age).toBe(0);
  });

  it('change the body shape without losing the pose', async () => {
    const [from, to] = await Promise.all([load('mannequin.glb'), load('mannequin.glb')]);
    from.mannequin!.shape.weight = 1;
    to.bones!.hips!.position.y -= 0.3;
    to.bones!.shin_l!.rotation.x = 1.1;
    applyPreset(to, stored(capturePreset(from, { kind: 'shape' })!));
    const rest = to.bones!.hips!.userData.restPosition as THREE.Vector3;
    expect(to.mannequin!.shape.weight).toBe(1);
    expect(to.bones!.hips!.position.y).toBeCloseTo(rest.y - 0.3);
    expect(to.bones!.shin_l!.rotation.x).toBeCloseTo(1.1);
  });

  it('put a hand pose on the other hand as its mirror image', async () => {
    const figure = await load('mannequin.glb');
    applyHandCurls(figure.body!, 'left', [0.4, 0.1, 1, 0.6, 0.8]);
    figure.mannequin!.hands.left = [0.4, 0.1, 1, 0.6, 0.8];
    applyPreset(figure, stored(capturePreset(figure, { kind: 'hand', side: 'left' })!), 'right');
    for (const joint of ['thumb_03', 'index_03', 'middle_03', 'pinky_03']) {
      const l = at(figure, `${joint}_l`);
      const r = at(figure, `${joint}_r`);
      expect(r.distanceTo(new THREE.Vector3(-l.x, l.y, l.z)), joint).toBeLessThan(2e-3);
    }
    expect(figure.mannequin!.hands.right).toEqual([0.4, 0.1, 1, 0.6, 0.8]);
  });

  it('move a pose between a separate hand and a figure, but leave the figure its wrist', async () => {
    const [hand, figure] = await Promise.all([load('hand-right.glb'), load('mannequin.glb')]);
    hand.bones!.index_02_r!.rotation.z = -0.9;
    hand.bones!.hand_r!.rotation.x = 0.5;
    applyPreset(figure, stored(capturePreset(hand, { kind: 'hand', side: 'right' })!), 'right');
    expect(figure.bones!.index_02_r!.rotation.z).toBeCloseTo(-0.9);
    expect(figure.bones!.index_02_l!.rotation.z).toBeCloseTo(0);
    expect(figure.bones!.hand_r!.rotation.x).toBeCloseTo(0);
  });

  it('keep a face and its expression apart', async () => {
    const [from, to] = await Promise.all([load('head.glb'), load('head.glb')]);
    from.mannequin!.face = { noseWidth: 0.5, exprSmile: 1 };
    to.mannequin!.face = { chinWidth: -1, exprMouthOpen: 1 };
    applyPreset(to, stored(capturePreset(from, { kind: 'face' })!));
    expect(to.mannequin!.face).toEqual({ noseWidth: 0.5, exprMouthOpen: 1 });
    applyPreset(to, stored(capturePreset(from, { kind: 'expression' })!));
    expect(to.mannequin!.face).toEqual({ noseWidth: 0.5, exprSmile: 1 });
  });

  it('only go onto models they fit', () => {
    expect(canApplyPreset({ kind: 'pose', rig: 'body' }, 'body')).toBe(true);
    expect(canApplyPreset({ kind: 'pose', rig: 'body' }, 'hand-left')).toBe(false);
    expect(canApplyPreset({ kind: 'hand', rig: 'hand-left' }, 'hand-right')).toBe(true);
    expect(canApplyPreset({ kind: 'face', rig: 'head' }, 'body')).toBe(false);
    expect(canApplyPreset({ kind: 'model', rig: 'head' }, 'head')).toBe(false);
    expect(canApplyPreset({ kind: 'pose', rig: 'file:a.glb:1' }, 'file:b.glb:1')).toBe(false);
  });

  it('offer what a model has', async () => {
    expect(presetRig(await load('head.glb'))).toBe('head');
    expect(presetChoices({ isBuiltin: false, hands: [], hasFace: false })).toEqual([{ kind: 'pose' }]);
    expect(presetChoices({ isBuiltin: true, hands: ['left', 'right'], hasFace: false })).toHaveLength(5);
    expect(sideOfHandle('joint:index_02_l')).toBe('left');
    expect(sideOfHandle('rightHand')).toBe('right');
    expect(sideOfHandle('joint:chest')).toBeUndefined();
  });
});

describe('mirroring a pose', () => {
  it('swaps the sides, and twice brings the pose back', async () => {
    const obj = await load('mannequin.glb');
    const b = obj.bones!;
    b.upperarm_l!.rotation.set(0.2, 0.4, 1.2);
    b.shin_r!.rotation.x = 0.9;
    b.spine!.rotation.set(0.1, 0.3, 0.2);
    b.hips!.position.x += 0.2;
    obj.mannequin!.hands.left = [1, 1, 1, 1, 1];
    applyHandCurls(obj.body!, 'left', obj.mannequin!.hands.left);
    obj.root.updateMatrixWorld(true);
    const names = obj.body!.extras.joints;
    const before = names.map((n) => at(obj, n));
    mirrorPose(obj);
    names.forEach((n, i) => {
      const other = n.replace(/_([lr])$/, (_, s) => (s === 'l' ? '_r' : '_l'));
      const p = at(obj, other);
      expect(p.distanceTo(before[i].clone().setX(-before[i].x)), n).toBeLessThan(2e-3);
    });
    expect(obj.mannequin!.hands).toEqual({ left: [0, 0, 0, 0, 0], right: [1, 1, 1, 1, 1] });
    mirrorPose(obj);
    names.forEach((n, i) => expect(at(obj, n).distanceTo(before[i]), n).toBeLessThan(1e-5));
  });
});
