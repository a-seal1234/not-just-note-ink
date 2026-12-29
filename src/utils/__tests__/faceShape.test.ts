// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { ES_DICTIONARY } from '../../i18n/es';
import { JA_DICTIONARY } from '../../i18n/ja';
import { FACE_GROUPS, faceGroupAt, faceKeys, FaceValues, isGazeKey, mirrorFace, readFace, resetFaceGroup, writeFace } from '../faceShape';
import {
  applyBodyShape,
  applyGaze,
  createDefaultMannequinState,
  MannequinBody,
  mannequinHandleBones,
  setupMannequinBody,
} from '../mannequinBody';

const controls = FACE_GROUPS.flatMap((g) => g.controls);
const control = (id: string) => controls.find((c) => c.id === id)!;
const rest = createDefaultMannequinState().shape;

describe('face sliders', () => {
  it('move both sides together or one at a time', () => {
    const tilt = control('eyeTilt');
    const both = writeFace({}, tilt, 'both', 0.5);
    expect(both).toEqual({ eyeTilt_l: 0.5, eyeTilt_r: 0.5 });
    const uneven = writeFace(both, tilt, 'left', -0.5);
    expect(readFace(uneven, tilt, 'left')).toBe(-0.5);
    expect(readFace(uneven, tilt, 'both')).toBe(0);
    expect(mirrorFace(uneven, 'right')).toEqual(both);
    expect(writeFace(both, tilt, 'both', 0)).toEqual({});
  });

  it('keep one-way sliders above zero and reset one group only', () => {
    expect(writeFace({}, control('faceOval'), 'both', -1).faceOval).toBe(0);
    const eyes = FACE_GROUPS.find((g) => g.id === 'eyes')!;
    expect(resetFaceGroup({ eyeSize_l: 1, noseWidth: 0.3 }, eyes)).toEqual({ noseWidth: 0.3 });
  });

  it('are named once and translated', () => {
    expect(new Set(controls.map((c) => c.id)).size).toBe(controls.length);
    for (const label of [...FACE_GROUPS, ...controls].map((x) => x.label)) {
      expect(JA_DICTIONARY[label], label).toBeTruthy();
      expect(ES_DICTIONARY[label], label).toBeTruthy();
    }
    const inContext = [...FACE_GROUPS.map((g) => g.short), ...controls.flatMap((c) => c.ends ?? [])];
    for (const word of inContext) {
      expect(JA_DICTIONARY[`3dFace::${word}`], word).toBeTruthy();
      expect(ES_DICTIONARY[`3dFace::${word}`], word).toBeTruthy();
    }
  });

  it('show first only sliders of their own group', () => {
    for (const g of FACE_GROUPS) {
      expect(g.controls.map((c) => c.id)).toEqual(expect.arrayContaining([...g.basic]));
    }
  });
});

describe('head model', () => {
  let scene: THREE.Group;
  let body: MannequinBody;

  beforeAll(async () => {
    const file = fs.readFileSync('public/models/head.glb');
    const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
    scene = await new Promise<THREE.Group>((resolve, reject) =>
      new GLTFLoader().parse(buffer, '', (g) => resolve(g.scene), reject)
    );
    body = setupMannequinBody(scene)!;
  });

  const shaped = (face: FaceValues) => {
    applyBodyShape(body, rest, face);
    return Float32Array.from(body.mesh.geometry.attributes.position.array);
  };
  const eye = (side: 'l' | 'r') => body.extras.restJoints[body.extras.joints.indexOf(`eye_${side}`)];

  it('has a face, no hands, and only the neck and head to turn by hand', () => {
    expect(body).toMatchObject({ hasFace: true, hands: [], isFullFigure: false });
    expect(Object.keys(mannequinHandleBones(body))).toEqual(['neck', 'head']);
  });

  it('has a stored shape for both ends of every slider, and no unused ones', () => {
    const stored = body.shapeDeltas.map((s) => s.name).filter((n) => n.startsWith('face:'));
    const wanted = controls
      .flatMap((c) => faceKeys(c).flatMap((k) => (c.oneWay ? [`face:${k}+`] : [`face:${k}-`, `face:${k}+`])))
      .filter((n) => !isGazeKey(n.slice(5)));
    expect(stored.sort()).toEqual(wanted.sort());
  });

  it('stays on the floor when the neck gets longer', () => {
    const lowest = (p: Float32Array) => p.reduce((m, y, i) => (i % 3 === 1 ? Math.min(m, y) : m), Infinity);
    expect(lowest(shaped({ neckLength: 1 }))).toBeCloseTo(lowest(shaped({})), 3);
  });

  it('tilts the eyes outward side up, and only the chosen eye', () => {
    const before = shaped({});
    const after = shaped({ eyeTilt_l: 1 });
    const [x, y] = eye('l');
    let outer = 0;
    let inner = 0;
    let otherSide = 0;
    for (let i = 0; i < before.length; i += 3) {
      const dy = after[i + 1] - before[i + 1];
      if (before[i] < 0) otherSide = Math.max(otherSide, Math.abs(dy));
      else if (Math.abs(before[i + 1] - y) < 0.02) {
        if (before[i] > x) outer += dy;
        else inner += dy;
      }
    }
    expect(outer).toBeGreaterThan(0.001);
    expect(inner).toBeLessThan(-0.001);
    expect(otherSide).toBeLessThan(1e-4);
  });

  it('closes the lids over eyes of any size', () => {
    // Seen from the front, a closed lid has to be nearer to the viewer than the pupil
    const covered = (face: FaceValues) => {
      applyBodyShape(body, rest, face);
      scene.updateMatrixWorld(true);
      const from = scene.getObjectByName('eye_l')!.getWorldPosition(new THREE.Vector3());
      const ray = new THREE.Raycaster(new THREE.Vector3(from.x, from.y, 1), new THREE.Vector3(0, 0, -1));
      const hit = ray.intersectObject(body.mesh)[0];
      return body.mesh.geometry.attributes.skinIndex.getX(hit.face!.a) !== body.extras.joints.indexOf('eye_l');
    };
    expect(covered({})).toBe(false);
    expect(covered({ exprEyelids_l: 1 })).toBe(true);
    expect(covered({ exprEyelids_l: 1, eyeSize_l: 1, eyeOpenMiddle_l: 1 })).toBe(true);
  });

  it('knows which part of the face was clicked', () => {
    applyBodyShape(body, rest);
    scene.updateMatrixWorld(true);
    const partAt = (x: number, y: number) => {
      const ray = new THREE.Raycaster(new THREE.Vector3(x, y, 1), new THREE.Vector3(0, 0, -1));
      const { face } = ray.intersectObject(body.mesh)[0];
      return faceGroupAt(body.shapeDeltas, [face!.a, face!.b, face!.c]);
    };
    const [x, y] = eye('l');
    expect(partAt(x, y)).toBe('eyes');
    expect(partAt(x, y + 0.02)).toBe('brows');
    expect(partAt(0, y - 0.035)).toBe('nose');
    expect(partAt(0, y - 0.068)).toBe('mouth');
    expect(partAt(0, y - 0.1)).toBe('jaw');
    expect(partAt(x, y + 0.055)).toBe('head');
    expect(partAt(0, y - 0.14)).toBe('neck');
  });

  it('looks sideways and up with the gaze sliders', () => {
    applyBodyShape(body, rest);
    applyGaze(body, { gazeX_l: 1, gazeY_l: 1 });
    const look = new THREE.Vector3(0, 0, 1).applyQuaternion(scene.getObjectByName('eye_l')!.quaternion);
    expect(look.x).toBeGreaterThan(0.4);
    expect(look.y).toBeGreaterThan(0.3);
    applyGaze(body, {});
    expect(scene.getObjectByName('eye_l')!.quaternion.angleTo(new THREE.Quaternion())).toBeCloseTo(0);
  });
});
