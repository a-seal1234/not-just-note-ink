import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  applyStageObjectSnapshot,
  boundsOf,
  captureStageObject,
  floorPointAt,
  placeBeside,
  StageObject,
} from '../stageObjects3D';

function cube(id: string, x = 0): StageObject {
  const root = new THREE.Group();
  root.add(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2)));
  root.position.x = x;
  root.updateMatrixWorld(true);
  return {
    id,
    name: 'Cube',
    visible: true,
    kind: 'primitive',
    primitiveType: 'cube',
    file: null,
    root,
    bones: null,
    body: null,
    mannequin: null,
    joints: null,
    ikHandles: null,
    ikContainer: null,
  };
}

describe('models on the 3D stage', () => {
  it('puts a new model beside the others without overlap', () => {
    const others = [cube('a'), cube('b', 5)];
    const added = cube('c');
    placeBeside(added, others);
    expect(boundsOf([added]).min.x).toBeCloseTo(boundsOf(others).max.x + 0.25);

    const alone = cube('d');
    placeBeside(alone, []);
    expect(alone.root.position.x).toBe(0);
  });

  it('copies transform, name, and pose from a snapshot but keeps its own id', () => {
    const a = cube('a', 3);
    const bone = new THREE.Bone();
    bone.rotation.x = 1;
    a.bones = { head: bone } as StageObject['bones'];
    a.root.scale.setScalar(2);
    a.name = 'Hero';
    const b = cube('b');
    const own = new THREE.Bone();
    b.bones = { head: own } as StageObject['bones'];
    applyStageObjectSnapshot(b, captureStageObject(a));
    expect([b.id, b.name, b.root.position.x, b.root.scale.x]).toEqual(['b', 'Hero', 3, 2]);
    expect(own.quaternion.angleTo(bone.quaternion)).toBeCloseTo(0);
  });

  it('drops a model on the floor under the pointer, never behind what the camera looks at', () => {
    const camera = new THREE.PerspectiveCamera(45, 1, 0.05, 500);
    const target = new THREE.Vector3(0, 0.85, 0);
    camera.position.set(0, 1.35, 3.8);
    camera.lookAt(target);

    const middle = floorPointAt(camera, target, { x: 0, y: 0 });
    expect(middle.x).toBeCloseTo(0);
    expect(middle.y).toBe(0);
    expect(middle.z).toBeCloseTo(0);
    // Above the horizon there is no floor to hit
    expect(floorPointAt(camera, target, { x: 0.5, y: 0.9 }).z).toBeLessThan(1);
    expect(floorPointAt(camera, target, { x: 0.5, y: 0 }).x).toBeGreaterThan(0.5);
    // The floor in front of the camera is closer than the target
    expect(floorPointAt(camera, target, { x: 0, y: -0.95 }).z).toBeGreaterThan(0.5);
  });
});
