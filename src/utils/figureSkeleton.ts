import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { FigureView, MannequinBody } from './mannequinBody';

/** Bones of a figure, hand, or head, tied to skin vertices of its model by tools/mannequin/skeleton.mjs */
export interface FigureSkeleton {
  mesh: THREE.SkinnedMesh;
  rest: Float32Array;
  /** Eight skin vertices per vertex and how much it follows each */
  ties: Uint16Array;
  tieWeights: Float32Array;
  jaw: Jaw | null;
}

/** The lower jaw of the head: all vertices from `start` on */
interface Jaw {
  start: number;
  /** Vertices around the two joints it turns on */
  hinge: number[];
  /** Turn of a fully open mouth, in radians */
  angle: number;
}

/** Positions of the skin and joints for some body sliders, both as shifts from the rest shape */
export interface FigureShift {
  skin: Float32Array;
  joints: THREE.Vector3[];
}

interface SkeletonModel {
  skinVertices: number;
  bones: THREE.Mesh;
  jaw: Jaw | null;
}

export async function parseSkeleton(data: ArrayBuffer): Promise<SkeletonModel> {
  const { scene } = await new GLTFLoader().parseAsync(data, '');
  return {
    skinVertices: scene.userData.skeleton.skinVertices,
    bones: scene.getObjectByName('Bones') as THREE.Mesh,
    jaw: scene.userData.skeleton.jaw ?? null,
  };
}

const loading = new Map<string, Promise<SkeletonModel>>();

export function skeletonFile(body: MannequinBody): string {
  if (body.isFullFigure) return 'skeleton.glb';
  return body.hasFace ? 'skeleton-head.glb' : `skeleton-hand-${body.hands[0]}.glb`;
}

/** A file is only read when a model first needs it, and then kept for the others. */
export function loadSkeleton(url: string): Promise<SkeletonModel> {
  const started = loading.get(url);
  if (started) return started;
  const next = fetch(url)
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    })
    .then(parseSkeleton)
    .catch((err) => {
      loading.delete(url);
      throw err;
    });
  loading.set(url, next);
  return next;
}

export function createSkeleton(body: MannequinBody, model: SkeletonModel): FigureSkeleton {
  if (model.skinVertices !== body.restPositions.length / 3) {
    throw new Error(`${skeletonFile(body)} was built for another model`);
  }
  const source = model.bones;
  const from = source.geometry.attributes;
  const rest = from.position.array as Float32Array;
  const count = from.position.count;
  const ties = new Uint16Array(count * 8);
  const tieWeights = new Float32Array(count * 8);
  for (let v = 0; v < count; v++) {
    for (let k = 0; k < 4; k++) {
      ties[v * 8 + k] = from._bind0.getComponent(v, k);
      ties[v * 8 + 4 + k] = from._bind1.getComponent(v, k);
      tieWeights[v * 8 + k] = from._bindw0.getComponent(v, k);
      tieWeights[v * 8 + 4 + k] = from._bindw1.getComponent(v, k);
    }
  }

  // Figures on the stage free their own geometry, so nothing in it is shared
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(rest.slice(), 3));
  geometry.setAttribute('skinIndex', from.skinIndex.clone());
  geometry.setAttribute('skinWeight', from.skinWeight.clone());
  geometry.setIndex(source.geometry.index!.clone());

  const material = (source.material as THREE.MeshStandardMaterial).clone();
  // The loader turns this on for files without normals, which are computed here
  material.flatShading = false;
  material.side = THREE.DoubleSide;
  const mesh = new THREE.SkinnedMesh(geometry, material);
  mesh.name = source.name;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.visible = false;
  mesh.userData = { origGeometry: geometry, origMaterial: material, hasCustomMaterial: true, isSkeleton: true };
  // Clicks, bounds, and framing go by the skin, which stays in place when it is hidden
  mesh.raycast = () => {};
  mesh.boundingBox = new THREE.Box3();
  mesh.frustumCulled = false;
  body.mesh.parent!.add(mesh);
  mesh.position.copy(body.mesh.position);
  mesh.quaternion.copy(body.mesh.quaternion);
  mesh.scale.copy(body.mesh.scale);
  mesh.updateMatrixWorld(true);
  mesh.bind(body.mesh.skeleton, body.mesh.bindMatrix);
  return { mesh, rest, ties, tieWeights, jaw: model.jaw };
}

/**
 * Moves the bones with the body. `follow` is the shape it takes, and `target` the one the joints are in:
 * a heavy body shifts the joints but doesn't make the bones thicker. `mouthOpen` is 0..1.
 */
export function shapeSkeleton(skeleton: FigureSkeleton, follow: FigureShift, target: FigureShift, mouthOpen = 0): void {
  const { rest, ties, tieWeights } = skeleton;
  const { position, skinIndex, skinWeight } = skeleton.mesh.geometry.attributes;
  const out = position.array as Float32Array;
  const jointShift = target.joints.map((p, i) => p.clone().sub(follow.joints[i]));
  for (let v = 0; v < position.count; v++) {
    let [x, y, z] = [rest[v * 3], rest[v * 3 + 1], rest[v * 3 + 2]];
    for (let k = v * 8; k < v * 8 + 8; k++) {
      const w = tieWeights[k];
      const s = ties[k] * 3;
      x += w * follow.skin[s];
      y += w * follow.skin[s + 1];
      z += w * follow.skin[s + 2];
    }
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(v, k);
      if (!w) continue;
      const d = jointShift[skinIndex.getComponent(v, k)];
      x += w * d.x;
      y += w * d.y;
      z += w * d.z;
    }
    out[v * 3] = x;
    out[v * 3 + 1] = y;
    out[v * 3 + 2] = z;
  }
  if (skeleton.jaw && mouthOpen) {
    const { start, hinge, angle } = skeleton.jaw;
    const mean = (k: number) => hinge.reduce((sum, v) => sum + out[v * 3 + k], 0) / hinge.length;
    const [py, pz] = [mean(1), mean(2)];
    const [sin, cos] = [Math.sin(angle * mouthOpen), Math.cos(angle * mouthOpen)];
    for (let i = start * 3; i < out.length; i += 3) {
      const [y, z] = [out[i + 1] - py, out[i + 2] - pz];
      out[i + 1] = py + y * cos - z * sin;
      out[i + 2] = pz + y * sin + z * cos;
    }
  }
  position.needsUpdate = true;
  skeleton.mesh.geometry.computeVertexNormals();
}

/** Until the bones are loaded, the skin stays. */
export function showSkinOrBones(body: MannequinBody, view: FigureView): void {
  const { skeleton } = body;
  body.mesh.visible = view === 'skin' || !skeleton;
  if (skeleton) skeleton.mesh.visible = view !== 'skin';
}
