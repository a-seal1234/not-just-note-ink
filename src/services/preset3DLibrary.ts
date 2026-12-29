/** The user's own poses, hands, bodies, faces, and models for the 3D Materials panel, kept in IndexedDB. */
import { useSyncExternalStore } from 'react';
import * as THREE from 'three';
import type { HandSide } from '../utils/mannequinBody';
import { showSkinOrBones } from '../utils/figureSkeleton';
import type { Preset3DChoice, Preset3DData } from '../utils/presets3D';
import type { StageObject } from '../utils/stageObjects3D';
import { handleIndexedDbError } from '../utils/safeStorage';
import { renderThumbnail, type ThumbnailView } from './model3DLibrary';

export interface Preset3DEntry {
  id: string;
  name: string;
  thumbnail: string;
  addedAt: number;
  data: Preset3DData;
}

const DB_NAME = 'InkStudioPresets3DDB';
const STORE = 'presets';

let entries: Preset3DEntry[] = [];
let loadPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

const publish = (next: Preset3DEntry[]) => {
  entries = [...next].sort((a, b) => b.addedAt - a.addedAt);
  listeners.forEach((l) => l());
};

async function transact<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function loadPresets(): Promise<void> {
  loadPromise ??= transact<Preset3DEntry[]>('readonly', (store) => store.getAll())
    .then(publish)
    .catch((err) => {
      loadPromise = null;
      handleIndexedDbError(err, '3D presets');
    });
  return loadPromise;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  void loadPresets();
  return () => listeners.delete(listener);
};

export const usePreset3DLibrary = (): Preset3DEntry[] =>
  useSyncExternalStore(
    subscribe,
    () => entries,
    () => entries
  );

export async function addPreset3D(name: string, data: Preset3DData, thumbnail: string): Promise<void> {
  await loadPresets();
  const entry: Preset3DEntry = { id: crypto.randomUUID(), name, thumbnail, addedAt: Date.now(), data };
  await transact('readwrite', (store) => store.put(entry));
  publish([...entries, entry]);
}

export async function deletePreset3D(id: string): Promise<void> {
  await transact('readwrite', (store) => store.delete(id));
  publish(entries.filter((e) => e.id !== id));
}

/** The same vertices in a geometry of its own, which can be disposed without touching the stage's. */
function shareGeometry(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  const shared = new THREE.BufferGeometry();
  for (const [name, attribute] of Object.entries(geometry.attributes)) shared.setAttribute(name, attribute);
  shared.setIndex(geometry.index);
  return shared;
}

/** Leaves only the triangles of one hand, so the body doesn't stand in front of it. */
function onlyHand(geometry: THREE.BufferGeometry, handBones: Set<number>): THREE.BufferGeometry {
  const { skinIndex, skinWeight } = geometry.attributes;
  const part = shareGeometry(geometry);
  const inHand = (v: number) => {
    let w = 0;
    for (let k = 0; k < 4; k++) if (handBones.has(skinIndex.getComponent(v, k))) w += skinWeight.getComponent(v, k);
    return w > 0.5;
  };
  const source = geometry.index!.array;
  const index: number[] = [];
  for (let t = 0; t < source.length; t += 3) {
    if (inHand(source[t]) && inHand(source[t + 1]) && inHand(source[t + 2])) {
      index.push(source[t], source[t + 1], source[t + 2]);
    }
  }
  part.setIndex(index);
  return part;
}

function handView(obj: StageObject, side: HandSide): ThumbnailView | undefined {
  const { body } = obj;
  if (!body) return undefined;
  const s = side === 'left' ? 'l' : 'r';
  const bone = (name: string) => body.bones[body.extras.joints.indexOf(`${name}_${s}`)];
  const hand = bone('hand');
  const at = (name: string) => bone(name).getWorldPosition(new THREE.Vector3());
  const points = ['hand', ...['thumb', 'index', 'middle', 'ring', 'pinky'].flatMap((f) => [`${f}_01`, `${f}_02`, `${f}_03`])];
  const sphere = new THREE.Box3().setFromPoints(points.map(at)).getBoundingSphere(new THREE.Sphere());
  const palm = side === 'left' ? -1 : 1;
  const turn = hand.getWorldQuaternion(new THREE.Quaternion());
  return {
    center: sphere.center,
    radius: sphere.radius * 1.35,
    direction: new THREE.Vector3(palm, 0, 0.35).applyQuaternion(turn),
    up: at('middle_01').sub(at('hand')).normalize(),
  };
}

/**
 * Small picture of a model on the stage as it stands now. The model itself is borrowed for it, because
 * a copy would also copy the original geometry the stage keeps in `userData`.
 */
export function presetThumbnail(obj: StageObject, { kind, side = 'left' }: Preset3DChoice): string {
  const { root } = obj;
  const { parent, visible } = root;
  const material = new THREE.MeshStandardMaterial({ color: 0xb0b8c4, roughness: 0.6, side: THREE.DoubleSide });
  const putBack: Array<() => void> = [];
  try {
    root.visible = true;
    const { body, mannequin } = obj;
    if (body && mannequin && kind !== 'model') {
      // Only whole-model presets keep the bones view
      showSkinOrBones(body, 'skin');
      putBack.push(() => showSkinOrBones(body, mannequin.view));
    }
    root.traverse((o) => {
      if (o.userData.is3DOutline || o.userData.is3DHelper) {
        const shown = o.visible;
        o.visible = false;
        putBack.push(() => (o.visible = shown));
        return;
      }
      const mesh = o as THREE.SkinnedMesh;
      if (!mesh.isMesh) return;
      const { geometry, material: own } = mesh;
      let part = shareGeometry(geometry);
      if (mesh.isSkinnedMesh) {
        // Measured again in the current pose
        if (!mesh.userData.isSkeleton) Object.assign(mesh, { boundingBox: null, boundingSphere: null });
        if (kind === 'hand') {
          const inHand = new RegExp(`^(hand|thumb|index|middle|ring|pinky)_.*${side === 'left' ? 'l' : 'r'}$`);
          part = onlyHand(geometry, new Set(mesh.skeleton.bones.flatMap((b, i) => (inHand.test(b.name) ? [i] : []))));
        }
      }
      mesh.geometry = part;
      mesh.material = material;
      putBack.push(() => {
        mesh.geometry = geometry;
        mesh.material = own;
        part.dispose();
      });
    });
    return renderThumbnail(root, kind === 'hand' ? handView(obj, side) : undefined);
  } finally {
    putBack.forEach((restore) => restore());
    root.visible = visible;
    if (parent) parent.add(root);
    else root.removeFromParent();
    root.updateMatrixWorld(true);
    material.dispose();
  }
}
