/**
 * The user's own 3D models for the 3D Materials panel.
 *
 * Files are kept in IndexedDB apart from their metadata, so listing the library never loads the
 * models themselves. Importing the same file twice keeps one entry.
 */
import { useSyncExternalStore } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { handleIndexedDbError } from '../utils/safeStorage';
import { createSafeWebGLRenderer, disposeThreeResources } from './bake3DService';

export interface Model3DEntry {
  id: string;
  name: string;
  fileName: string;
  size: number;
  /** Data URL, empty if no preview could be rendered */
  thumbnail: string;
  addedAt: number;
}

export const MODEL_3D_ACCEPT = '.glb,.gltf,.obj';
const DB_NAME = 'InkStudioModels3DDB';
const META = 'meta';
const FILES = 'files';
const THUMB = 160;

let entries: Model3DEntry[] = [];
let dbPromise: Promise<IDBDatabase> | null = null;
let loadPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();
/** Files that came out of a library, so putting them on the stage doesn't import them again */
const libraryFiles = new WeakSet<File>();

const publish = (next: Model3DEntry[]) => {
  entries = [...next].sort((a, b) => b.addedAt - a.addedAt);
  listeners.forEach((l) => l());
};

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(META, { keyPath: 'id' });
      req.result.createObjectStore(FILES);
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => {
        req.result.close();
        dbPromise = null;
      };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  }).catch((err) => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

async function transact<T>(
  mode: IDBTransactionMode,
  run: (meta: IDBObjectStore, files: IDBObjectStore) => IDBRequest<T> | void
): Promise<T | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([META, FILES], mode);
    const req = run(tx.objectStore(META), tx.objectStore(FILES));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function loadLibrary(): Promise<void> {
  loadPromise ??= transact<Model3DEntry[]>('readonly', (meta) => meta.getAll())
    .then((list) => publish(list ?? []))
    .catch((err) => {
      loadPromise = null;
      handleIndexedDbError(err, '3D models');
    });
  return loadPromise;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  void loadLibrary();
  return () => listeners.delete(listener);
};

export const useModel3DLibrary = (): Model3DEntry[] =>
  useSyncExternalStore(
    subscribe,
    () => entries,
    () => entries
  );

export const markLibraryFile = (file: File): File => {
  libraryFiles.add(file);
  return file;
};
export const isLibraryFile = (file: File): boolean => libraryFiles.has(file);

async function parseModel(fileName: string, data: ArrayBuffer): Promise<THREE.Object3D> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.obj')) return new OBJLoader().parse(new TextDecoder().decode(data));
  const source = lower.endsWith('.gltf') ? new TextDecoder().decode(data) : data;
  return new Promise((resolve, reject) =>
    new GLTFLoader().parse(source, '', (gltf) => resolve(gltf.scene), reject)
  );
}

export interface ThumbnailView {
  center: THREE.Vector3;
  radius: number;
  /** From the model toward the camera */
  direction: THREE.Vector3;
  up: THREE.Vector3;
}

/** Moves the model into a scene of its own. Without a view, all of it is shown. */
export function renderThumbnail(model: THREE.Object3D, view?: ThumbnailView): string {
  let renderer: THREE.WebGLRenderer | null = null;
  try {
    model.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(model);
    if (box.isEmpty()) return '';
    const sphere = view
      ? new THREE.Sphere(view.center, view.radius)
      : box.getBoundingSphere(new THREE.Sphere());
    const scene = new THREE.Scene();
    scene.add(model, new THREE.HemisphereLight(0xffffff, 0x475569, 1.6));
    const light = new THREE.DirectionalLight(0xffffff, 2);
    light.target.position.copy(sphere.center);
    scene.add(light, light.target);
    const camera = new THREE.PerspectiveCamera(30, 1, sphere.radius * 0.1, sphere.radius * 10);
    if (view) camera.up.copy(view.up);
    camera.position
      .copy(view?.direction ?? new THREE.Vector3(0.45, 0.2, 1))
      .normalize()
      .multiplyScalar(sphere.radius * 3.9)
      .add(sphere.center);
    camera.lookAt(sphere.center);
    if (view) light.position.set(-0.6, 0.7, 1).applyQuaternion(camera.quaternion).add(sphere.center);
    else light.position.set(-0.5, 0.9, 1).add(sphere.center);
    renderer = createSafeWebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(THUMB, THUMB, false);
    renderer.setClearColor(0x000000, 0);
    renderer.render(scene, camera);
    return renderer.domElement.toDataURL('image/png');
  } catch (err) {
    console.warn('[3D] No thumbnail for this model:', err);
    return '';
  } finally {
    renderer?.dispose();
    renderer?.forceContextLoss();
  }
}

async function contentId(data: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Adds a model file. Rejects if the file can't be read as a model or can't be stored. */
export async function addModel3D(file: File): Promise<Model3DEntry> {
  await loadLibrary();
  const data = await file.arrayBuffer();
  const id = await contentId(data);
  const known = entries.find((e) => e.id === id);
  if (known) return known;

  const model = await parseModel(file.name, data);
  const thumbnail = renderThumbnail(model);
  disposeThreeResources(model, null);
  const entry: Model3DEntry = {
    id,
    name: file.name.replace(/\.[^/.]+$/, ''),
    fileName: file.name,
    size: file.size,
    thumbnail,
    addedAt: Date.now(),
  };
  await transact('readwrite', (meta, files) => {
    meta.put(entry);
    files.put(data, id);
  });
  if (!entries.some((e) => e.id === id)) publish([...entries, entry]);
  return entry;
}

export async function getModel3DFile(entry: Model3DEntry): Promise<File> {
  const data = await transact<ArrayBuffer>('readonly', (_meta, files) => files.get(entry.id));
  if (!data) throw new Error('The model file is missing from the library.');
  return markLibraryFile(new File([data], entry.fileName));
}

export async function deleteModel3D(id: string): Promise<void> {
  await transact('readwrite', (meta, files) => {
    meta.delete(id);
    files.delete(id);
  });
  publish(entries.filter((e) => e.id !== id));
}
