// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
// @ts-expect-error node built-in available in vitest runtime without @types/node
import path from 'node:path';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_STUDIO_3D_MODELS,
  clampFinite,
  createDefaultLighting,
  createDefaultMaterial,
  fovToFocalLengthMm,
  parseStudio3DSceneBundle,
  sanitizeLightingState,
  sanitizeSceneItem,
  STUDIO_3D_LIGHTING_PRESETS,
  STUDIO_3D_MATERIAL_PRESETS,
  studioLightCartesianToSpherical,
  studioLightSphericalToCartesian,
} from '../studio3DTypes';
import {
  clearAllTemplateCache,
  detect3DModelFormat,
  importCustom3DModelFile,
  instantiateStudio3DModel,
  loadStudio3DTemplate,
  parse3DArrayBuffer,
} from '../studio3DModelStorage';
import {
  createNormalDepthOverrideMaterial,
  createStudio3DPostMaterial,
  createStudio3DSurfaceMaterial,
  createStudio3DSurfaceUniforms,
  syncStudio3DSurfaceMaterial,
} from '../studio3DShaders';
import {
  STUDIO_3D_STORAGE_KEY,
  studio3DStoreActions,
  useStudio3DStore,
} from '../../stores/useStudio3DStore';
import { ALL_DOCK_PANEL_IDS, DOCK_PANEL_META } from '../../types/workspace';
import {
  findPanelLocation,
  loadWorkspaceState,
  WORKSPACE_STORAGE_KEY,
} from '../workspacePresets';
import * as bake3DService from '../../services/bake3DService';
import { Studio3DLightSpherePad, Studio3DPanel, Studio3DViewport } from '../../components/studio3d';
import { registerJaDictionary, setLanguagePreference } from '../../i18n';
import { JA_DICTIONARY } from '../../i18n/ja';

registerJaDictionary(JA_DICTIONARY);

const REPO_ROOT = path.resolve(
  (globalThis as unknown as { process?: { cwd?: () => string } }).process?.cwd?.() ?? '.'
);

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

// Lightweight DOM harness matching other React component tests in this repository
class MiniText {
  nodeType = 3;
  nodeName = '#text';
  parentNode: MiniEl | null = null;
  constructor(public nodeValue: string, public ownerDocument: MiniDoc) {}
}

class MiniComment {
  nodeType = 8;
  nodeName = '#comment';
  parentNode: MiniEl | null = null;
  constructor(public nodeValue: string, public ownerDocument: MiniDoc) {}
}

class MiniEl extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: MiniEl | null = null;
  childNodes: Array<MiniEl | MiniText | MiniComment> = [];
  style: Record<string, string> = {};
  className = '';
  disabled = false;
  checked = false;
  multiple = false;
  type = '';
  value = '';
  attrs = new Map<string, string>();
  width = 300;
  height = 300;
  rectOverride: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    x: number;
    y: number;
  } | null = null;
  private capturedPointers = new Set<number>();

  constructor(tag: string, public ownerDocument: MiniDoc) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  get options(): MiniEl[] {
    const out: MiniEl[] = [];
    const walk = (el: MiniEl) => {
      for (const c of el.childNodes) {
        if (c instanceof MiniEl) {
          if (c.tagName === 'OPTION') out.push(c);
          else walk(c);
        }
      }
    };
    walk(this);
    return out;
  }

  selected = false;

  get textContent(): string {
    return this.childNodes
      .map((c) => (c instanceof MiniText ? c.nodeValue : c instanceof MiniEl ? c.textContent : ''))
      .join('');
  }

  set textContent(val: string) {
    this.childNodes = val ? [new MiniText(val, this.ownerDocument)] : [];
  }

  appendChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  insertBefore<T extends MiniEl | MiniText | MiniComment>(
    node: T,
    ref: MiniEl | MiniText | MiniComment | null
  ): T {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, node);
    else this.childNodes.push(node);
    return node;
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'class') this.className = String(v);
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string) {
    this.attrs.delete(k);
  }

  getBoundingClientRect() {
    return (
      this.rectOverride ?? {
        left: 0,
        top: 0,
        right: 320,
        bottom: 320,
        width: 320,
        height: 320,
        x: 0,
        y: 0,
      }
    );
  }

  setPointerCapture(pointerId: number) {
    this.capturedPointers.add(pointerId);
  }

  hasPointerCapture(pointerId: number) {
    return this.capturedPointers.has(pointerId);
  }

  releasePointerCapture(pointerId: number) {
    this.capturedPointers.delete(pointerId);
  }

  focus() {}

  blur() {}

  getContext() {
    return null;
  }

  findAll(predicate: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = [];
    if (predicate(this)) out.push(this);
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        out.push(...c.findAll(predicate));
      }
    }
    return out;
  }

  findByTestId(id: string): MiniEl | null {
    if (this.getAttribute('data-testid') === id) return this;
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        const hit = c.findByTestId(id);
        if (hit) return hit;
      }
    }
    return null;
  }

  getReactProps(): Record<string, (...args: unknown[]) => void> {
    const key = Object.keys(this).find((k) => k.startsWith('__reactProps'));
    return key ? ((this as unknown as Record<string, Record<string, (...args: unknown[]) => void>>)[key] ?? {}) : {};
  }
}

class MiniDoc extends EventTarget {
  nodeType = 9;
  documentElement: MiniEl;
  head: MiniEl;
  body: MiniEl;
  defaultView: unknown;

  constructor() {
    super();
    this.documentElement = new MiniEl('html', this);
    this.head = new MiniEl('head', this);
    this.body = new MiniEl('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string) {
    return new MiniEl(tag, this);
  }

  createElementNS(_ns: string, tag: string) {
    return new MiniEl(tag, this);
  }

  createTextNode(text: string) {
    return new MiniText(text, this);
  }

  createComment(text: string) {
    return new MiniComment(text, this);
  }
}

function createFakeFile(name: string, content: string | ArrayBuffer): File {
  const bytes =
    typeof content === 'string'
      ? new TextEncoder().encode(content)
      : new Uint8Array(content);
  return {
    name,
    size: bytes.byteLength,
    type: '',
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    text: async () => new TextDecoder().decode(bytes),
  } as unknown as File;
}

describe('3D Reference & Lighting Studio', () => {
  let prevStorage: unknown;

  beforeEach(() => {
    prevStorage = (globalThis as unknown as Record<string, unknown>).localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    clearAllTemplateCache();
    useStudio3DStore.reset();
  });

  afterEach(() => {
    clearAllTemplateCache();
    if (prevStorage === undefined) {
      delete (globalThis as unknown as Record<string, unknown>).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', {
        value: prevStorage,
        configurable: true,
        writable: true,
      });
    }
  });

  describe('Built-in Asaro GLB Models (Real Asset Files & Normalization)', () => {
    it('bundles and parses the Asaro GLB models cleanly with shared normalized geometry', async () => {
      expect(BUILTIN_STUDIO_3D_MODELS.map((m) => m.name)).toEqual([
        'Asaro Male',
        'Female',
      ]);

      for (const model of BUILTIN_STUDIO_3D_MODELS) {
        const diskPath = path.join(REPO_ROOT, 'public', 'models', 'studio3d', model.fileName);
        expect(fs.existsSync(diskPath), `Missing bundled model: ${diskPath}`).toBe(true);

        const raw = fs.readFileSync(diskPath);
        const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
        const parsed = await parse3DArrayBuffer(ab, 'glb');

        parsed.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(parsed);
        const size = new THREE.Vector3();
        const center = new THREE.Vector3();
        box.getSize(size);
        box.getCenter(center);

        expect(Math.max(size.x, size.y, size.z)).toBeCloseTo(1.9, 1);
        expect(Math.abs(center.x)).toBeLessThan(0.05);
        expect(Math.abs(center.y)).toBeLessThan(0.05);
        expect(Math.abs(center.z)).toBeLessThan(0.05);

        // Two instantiated models share GPU BufferGeometry without duplicating vertex buffers
        const inst1 = instantiateStudio3DModel(parsed, 'item-a');
        const inst2 = instantiateStudio3DModel(parsed, 'item-b');
        let geo1: THREE.BufferGeometry | null = null;
        let geo2: THREE.BufferGeometry | null = null;
        inst1.traverse((o) => {
          if ((o as THREE.Mesh).isMesh) geo1 = (o as THREE.Mesh).geometry;
        });
        inst2.traverse((o) => {
          if ((o as THREE.Mesh).isMesh) geo2 = (o as THREE.Mesh).geometry;
        });
        expect(geo1).not.toBeNull();
        expect(geo1).toBe(geo2);
      }
    });
  });

  describe('Custom 3D Model Upload, Auto-Normalization & Validation Edge Cases', () => {
    it('imports, auto-normalizes, and registers a custom .obj model and rejects invalid uploads', async () => {
      expect(detect3DModelFormat('hero.GLB')).toBe('glb');
      expect(detect3DModelFormat('bust.gltf')).toBe('gltf');
      expect(detect3DModelFormat('prop.obj')).toBe('obj');
      expect(detect3DModelFormat('photo.png')).toBeNull();

      // Wildly off-center & scaled cube in OBJ format (500 units offset, 200 units wide)
      const objText = [
        'v 500 -200 100',
        'v 700 -200 100',
        'v 700 0 100',
        'v 500 0 100',
        'v 500 -200 300',
        'v 700 -200 300',
        'v 700 0 300',
        'v 500 0 300',
        'f 1 2 3 4',
        'f 5 6 7 8',
        'f 1 2 6 5',
        'f 2 3 7 6',
        'f 3 4 8 7',
        'f 4 1 5 8',
      ].join('\n');

      const meta = await importCustom3DModelFile(createFakeFile('CustomCube.obj', objText));
      expect(meta.name).toBe('CustomCube');
      expect(meta.format).toBe('obj');
      expect(meta.sizeBytes).toBeGreaterThan(0);

      const added = studio3DStoreActions.registerCustomModel(meta, true);
      expect(added).not.toBeNull();
      expect(useStudio3DStore.getState().customModels).toHaveLength(1);
      expect(useStudio3DStore.getState().items.some((i) => i.sourceId === meta.id)).toBe(true);

      // Removing custom model cleans both library and scene items safely
      await studio3DStoreActions.removeCustomModel(meta.id);
      expect(useStudio3DStore.getState().customModels).toHaveLength(0);
      expect(useStudio3DStore.getState().items.some((i) => i.sourceId === meta.id)).toBe(false);
      expect(useStudio3DStore.getState().items.length).toBeGreaterThanOrEqual(1);

      // Edge cases: bad extension, empty file, mesh-less OBJ
      await expect(importCustom3DModelFile(createFakeFile('bad.png', '123'))).rejects.toThrow(
        /Unsupported 3D format/
      );
      await expect(importCustom3DModelFile(createFakeFile('empty.obj', ''))).rejects.toThrow(
        /empty/
      );
      await expect(
        importCustom3DModelFile(createFakeFile('nomesh.obj', '# comment only\nv 0 0 0\n'))
      ).rejects.toThrow(/no renderable mesh/i);
    });
  });

  describe('Multi-Model Scene Composition, Independent Transforms & Undo/Redo', () => {
    it('supports adding multiple models, moving each independently, locking, duplicating, and undo/redo', () => {
      const initial = useStudio3DStore.getState();
      expect(initial.items).toHaveLength(1);
      expect(initial.items[0].sourceId).toBe('asaro-male');

      // Add Female head alongside Asaro Male
      const second = studio3DStoreActions.addModelToScene('builtin', 'asaro-female');
      expect(useStudio3DStore.getState().items).toHaveLength(2);
      expect(second.transform.position[0]).not.toBe(0);
      // Multi-model scene auto-activates translate gizmo for immediate movement
      expect(useStudio3DStore.getState().gizmoMode).toBe('translate');

      // Move second model independently without affecting first model
      studio3DStoreActions.updateItemTransform(
        second.id,
        { position: [2.25, 0.5, -1.1], rotation: [10, -45, 0], scale: [1.3, 1.3, 1.3] },
        true
      );
      const afterMove = useStudio3DStore.getState();
      expect(afterMove.items[0].transform.position).toEqual([0, 0, 0]);
      expect(afterMove.items[1].transform.position).toEqual([2.25, 0.5, -1.1]);
      expect(afterMove.items[1].transform.rotation).toEqual([10, -45, 0]);

      // Locking prevents accidental transforms
      studio3DStoreActions.toggleItemLocked(second.id);
      studio3DStoreActions.updateItemTransform(second.id, { position: [9, 9, 9] }, true);
      expect(useStudio3DStore.getState().items[1].transform.position).toEqual([2.25, 0.5, -1.1]);
      studio3DStoreActions.toggleItemLocked(second.id);

      // Duplicate & verify Undo / Redo restores cleanly
      const dup = studio3DStoreActions.duplicateItem(second.id);
      expect(dup).not.toBeNull();
      expect(useStudio3DStore.getState().items).toHaveLength(3);

      expect(studio3DStoreActions.undo()).toBe(true);
      expect(useStudio3DStore.getState().items).toHaveLength(2);
      expect(studio3DStoreActions.redo()).toBe(true);
      expect(useStudio3DStore.getState().items).toHaveLength(3);
    });

    it('restores exact pre-drag values on Undo/Redo for batched slider, sphere, and per-model override drags', () => {
      const initialIntensity = useStudio3DStore.getState().lighting.lights[0].intensity;
      const lightId = useStudio3DStore.getState().lighting.lights[0].id;

      // Simulate dragging Intensity slider continuously: beginHistoryBatch -> multiple updates -> endHistoryBatch
      studio3DStoreActions.beginHistoryBatch();
      studio3DStoreActions.updateLight(lightId, { intensity: 4.0 });
      studio3DStoreActions.updateLight(lightId, { intensity: 5.5 });
      studio3DStoreActions.updateLight(lightId, { intensity: 6.2 });
      studio3DStoreActions.endHistoryBatch();

      expect(useStudio3DStore.getState().lighting.lights[0].intensity).toBe(6.2);
      expect(useStudio3DStore.getState().canUndo).toBe(true);

      // Single Undo must revert all the way to initialIntensity, NOT to 6.2!
      expect(studio3DStoreActions.undo()).toBe(true);
      expect(useStudio3DStore.getState().lighting.lights[0].intensity).toBe(initialIntensity);

      // Redo restores 6.2
      expect(studio3DStoreActions.redo()).toBe(true);
      expect(useStudio3DStore.getState().lighting.lights[0].intensity).toBe(6.2);

      // Per-model material override also participates in undo/redo cleanly
      const itemId = useStudio3DStore.getState().items[0].id;
      studio3DStoreActions.updateItemMaterialOverride(itemId, { color: '#ff3366' }, true);
      expect(useStudio3DStore.getState().items[0].materialOverride?.color).toBe('#ff3366');
      expect(studio3DStoreActions.undo()).toBe(true);
      expect(useStudio3DStore.getState().items[0].materialOverride).toBeNull();
    });

    it('isolates StrictMode/caller AbortSignal so aborting mount #1 never poisons concurrent load #2', async () => {
      const objText = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n';
      const meta = await importCustom3DModelFile(createFakeFile('ConcurrentTri.obj', objText));
      // Clear parsed cache so loadStudio3DTemplate must re-load asynchronously from blob storage
      clearAllTemplateCache();

      const c1 = new AbortController();
      const c2 = new AbortController();

      const p1 = loadStudio3DTemplate('custom', meta.id, { signal: c1.signal });
      const p2 = loadStudio3DTemplate('custom', meta.id, { signal: c2.signal });

      // Simulate React StrictMode cleanup aborting caller #1 mid-flight
      c1.abort();

      await expect(p1).rejects.toThrow(/cancelled/i);
      const group = await p2;
      expect(group).toBeInstanceOf(THREE.Group);
      expect(c2.signal.aborted).toBe(false);
    });
  });

  describe('Complete Multi-Light System, Light Sphere Math & Shaders', () => {
    it('round-trips spherical light coordinates across front, side, and rear hemispheres accurately', () => {
      const testAngles = [
        { az: 0, el: 0 },
        { az: -38, el: 42 },
        { az: 90, el: -35 },
        { az: 148, el: 24 },
        { az: -155, el: -50 },
      ];
      for (const { az, el } of testAngles) {
        const [x, y, z] = studioLightSphericalToCartesian(az, el, 4.5);
        const back = studioLightCartesianToSpherical(x, y, z);
        expect(back.azimuth).toBeCloseTo(az, 0);
        expect(back.elevation).toBeCloseTo(el, 0);
        expect(back.distance).toBeCloseTo(4.5, 1);
      }
      expect(fovToFocalLengthMm(38)).toBeGreaterThan(30);
      expect(fovToFocalLengthMm(38)).toBeLessThan(40);
    });

    it('manages up to 8 lights (directional, spot, point), presets, soloing, custom lighting saves, and shader uniforms', () => {
      // Apply every built-in lighting preset cleanly
      for (const preset of STUDIO_3D_LIGHTING_PRESETS) {
        studio3DStoreActions.applyLightingPreset(preset.id);
        expect(useStudio3DStore.getState().lighting.activePresetId).toBe(preset.id);
        expect(useStudio3DStore.getState().lighting.lights.length).toBeGreaterThan(0);
      }

      // Cel Ink Study enables cel shading + outlines; Warm Skin Study enables SSS
      studio3DStoreActions.applyLightingPreset('cel-ink-study');
      expect(useStudio3DStore.getState().material.celEnabled).toBe(true);
      expect(useStudio3DStore.getState().material.outlineEnabled).toBe(true);

      studio3DStoreActions.applyLightingPreset('warm-skin-sculpture');
      expect(useStudio3DStore.getState().material.subsurface).toBeGreaterThan(0.7);
      expect(useStudio3DStore.getState().material.celEnabled).toBe(false);

      // Add lights up to 8 max cap (directional, spot, point)
      while (useStudio3DStore.getState().lighting.lights.length < 8) {
        const type =
          useStudio3DStore.getState().lighting.lights.length % 2 === 0 ? 'spot' : 'point';
        expect(studio3DStoreActions.addLight(type)).not.toBeNull();
      }
      expect(useStudio3DStore.getState().lighting.lights).toHaveLength(8);
      // 9th light cleanly blocked by cap
      expect(studio3DStoreActions.addLight('directional')).toBeNull();

      // Solo toggles only target light on, then second solo restores all
      const firstId = useStudio3DStore.getState().lighting.lights[0].id;
      studio3DStoreActions.soloLight(firstId);
      expect(useStudio3DStore.getState().lighting.lights.filter((l) => l.enabled)).toHaveLength(1);
      studio3DStoreActions.soloLight(firstId);
      expect(useStudio3DStore.getState().lighting.lights.filter((l) => l.enabled)).toHaveLength(8);

      // Save custom lighting preset & reload from localStorage
      const saved = studio3DStoreActions.saveLightingPreset('My Rim Study');
      useStudio3DStore.reset();
      expect(
        useStudio3DStore.getState().savedLightingPresets.some((p) => p.id === saved.id)
      ).toBe(true);

      // Material & Post-FX Shader builders sync cleanly
      const uniforms = createStudio3DSurfaceUniforms();
      const mat = createStudio3DSurfaceMaterial(uniforms);
      for (const mp of STUDIO_3D_MATERIAL_PRESETS) {
        studio3DStoreActions.applyMaterialPreset(mp.id);
        const s = useStudio3DStore.getState();
        syncStudio3DSurfaceMaterial(mat, uniforms, s.material, s.lighting, null);
        expect(uniforms.uCelEnabled.value).toBe(s.material.celEnabled ? 1 : 0);
      }
      const post = createStudio3DPostMaterial();
      const ndMat = createNormalDepthOverrideMaterial();
      expect(post.material.fragmentShader).toContain('uOutlineEnabled');
      expect(post.material.fragmentShader).toContain('float outA = edgeAlpha + finalAlpha');
      expect(ndMat.fragmentShader).toContain('vViewNormal');
      mat.dispose();
      post.material.dispose();
      ndMat.dispose();
    });

    it('exports and imports 3D scene JSON bundles and survives corrupt storage safely', () => {
      studio3DStoreActions.addModelToScene('builtin', 'asaro-female');
      studio3DStoreActions.applyLightingPreset('neon-dual');
      const json = studio3DStoreActions.exportCurrentSceneJson('Neon Duo');

      const parsed = parseStudio3DSceneBundle(json);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.scene.name).toBe('Neon Duo');
        expect(parsed.scene.items).toHaveLength(2);
      }

      // Invalid bundles fail gracefully
      expect(parseStudio3DSceneBundle('').ok).toBe(false);
      expect(parseStudio3DSceneBundle('{not json').ok).toBe(false);
      expect(parseStudio3DSceneBundle('{"format":"wrong"}').ok).toBe(false);

      // Corrupt localStorage recovers cleanly
      localStorage.setItem(STUDIO_3D_STORAGE_KEY, '{corrupt');
      useStudio3DStore.reset();
      expect(useStudio3DStore.getState().items).toHaveLength(1);
    });

    it('preserves and clamps per-model specular and reflection overrides in sanitizeSceneItem, Scene JSON, and reload', () => {
      const sanitized = sanitizeSceneItem({
        id: 'item-spec-1',
        name: 'Glossy Bust',
        sourceType: 'builtin',
        sourceId: 'asaro-female',
        materialOverride: {
          color: '#e6c4a8',
          roughness: 0.22,
          metalness: 0.15,
          specular: 1.25,
          reflection: 0.72,
          subsurface: 0.4,
          scatterColor: '#b85b3f',
        },
      });
      expect(sanitized).not.toBeNull();
      expect(sanitized?.materialOverride?.specular).toBe(1.25);
      expect(sanitized?.materialOverride?.reflection).toBe(0.72);

      // Out-of-range specular/reflection values clamp cleanly to 0..1.5 and 0..1
      const clamped = sanitizeSceneItem({
        id: 'item-spec-clamp',
        sourceType: 'builtin',
        sourceId: 'asaro-male',
        materialOverride: {
          specular: 9.9,
          reflection: -0.5,
        },
      });
      expect(clamped?.materialOverride?.specular).toBe(1.5);
      expect(clamped?.materialOverride?.reflection).toBe(0);

      // Empty override collapses to null so custom embedded textures aren't accidentally suppressed
      const emptyOverride = sanitizeSceneItem({
        id: 'item-empty-ovr',
        sourceType: 'builtin',
        sourceId: 'asaro-male',
        materialOverride: {},
      });
      expect(emptyOverride?.materialOverride).toBeNull();

      // Null, NaN (JSON-serialized to null), empty string, boolean, and array overrides must NOT coerce to 0
      expect(clampFinite(null, 0, 1.5, 0.4)).toBe(0.4);
      expect(clampFinite('', 0, 1.5, 0.4)).toBe(0.4);
      expect(clampFinite(false, 0, 1.5, 0.4)).toBe(0.4);
      expect(clampFinite([], 0, 1.5, 0.4)).toBe(0.4);
      expect(sanitizeLightingState({ grading: { exposure: null as unknown as number } }).grading.exposure).toBe(1.0);

      const nullOverride = sanitizeSceneItem({
        id: 'item-null-ovr',
        sourceType: 'builtin',
        sourceId: 'asaro-male',
        materialOverride: JSON.parse(
          JSON.stringify({ specular: Number.NaN, reflection: Number.NaN, roughness: null, color: 'bad' })
        ),
      });
      expect(nullOverride?.materialOverride).toBeNull();

      const arrayOverride = sanitizeSceneItem({
        id: 'item-arr-ovr',
        sourceType: 'builtin',
        sourceId: 'asaro-male',
        materialOverride: [] as unknown as Record<string, unknown>,
      });
      expect(arrayOverride?.materialOverride).toBeNull();

      // Full round-trip through store -> localStorage reload -> Scene JSON export & import
      const itemId = useStudio3DStore.getState().items[0].id;
      studio3DStoreActions.updateItemMaterialOverride(
        itemId,
        { specular: 1.18, reflection: 0.64 },
        true
      );
      useStudio3DStore.reset();
      expect(useStudio3DStore.getState().items[0].materialOverride?.specular).toBe(1.18);
      expect(useStudio3DStore.getState().items[0].materialOverride?.reflection).toBe(0.64);

      const exported = studio3DStoreActions.exportCurrentSceneJson('Glossy Study');
      const imported = studio3DStoreActions.importSceneJson(exported);
      expect(imported.ok).toBe(true);
      expect(useStudio3DStore.getState().items[0].materialOverride?.specular).toBe(1.18);
      expect(useStudio3DStore.getState().items[0].materialOverride?.reflection).toBe(0.64);
    });
  });

  describe('Workspace Docking, Auto-Migration & Live React UI', () => {
    it('registers studio-3d in workspace panels and auto-migrates legacy layouts', () => {
      expect(ALL_DOCK_PANEL_IDS).toContain('studio-3d');
      expect(DOCK_PANEL_META['studio-3d'].title).toBe('3D Studio');

      // Simulate legacy workspace without studio-3d in migratedPanels
      const legacy = loadWorkspaceState();
      const strippedLayout = {
        ...legacy.layout,
        rightDocks: legacy.layout.rightDocks.map((col) => ({
          ...col,
          groups: col.groups.map((g) => ({
            ...g,
            panelIds: g.panelIds.filter((p) => p !== 'studio-3d'),
          })),
        })),
      };
      localStorage.setItem(
        WORKSPACE_STORAGE_KEY,
        JSON.stringify({
          ...legacy,
          layout: strippedLayout,
          migratedPanels: ['info'],
        })
      );

      const migrated = loadWorkspaceState();
      expect(findPanelLocation(migrated.layout, 'studio-3d')).not.toBeNull();
      expect(migrated.migratedPanels).toContain('studio-3d');
    });

    it('renders Studio3DPanel, switches models/tabs, adds lights, toggles shading, and translates to JA', () => {
      const prevDoc = globalThis.document;
      const prevWin = globalThis.window;
      const prevHTMLEl = (globalThis as unknown as Record<string, unknown>).HTMLElement;
      const prevEl = (globalThis as unknown as Record<string, unknown>).Element;
      const prevNode = (globalThis as unknown as Record<string, unknown>).Node;
      const prevRO = (globalThis as unknown as Record<string, unknown>).ResizeObserver;
      const prevAct = (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean })
        .IS_REACT_ACT_ENVIRONMENT;

      (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
        true;
      const miniDoc = new MiniDoc();
      class MockIFrame extends MiniEl {}
      const fakeWin = Object.assign(new EventTarget(), {
        document: miniDoc,
        HTMLElement: MiniEl,
        HTMLIFrameElement: MockIFrame,
        Element: MiniEl,
        Node: MiniEl,
        devicePixelRatio: 1,
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
      });
      miniDoc.defaultView = fakeWin;
      (globalThis as unknown as { document: unknown }).document = miniDoc;
      (globalThis as unknown as { window: unknown }).window = fakeWin;
      (globalThis as unknown as Record<string, unknown>).HTMLElement = MiniEl;
      (globalThis as unknown as Record<string, unknown>).Element = MiniEl;
      (globalThis as unknown as Record<string, unknown>).Node = MiniEl;
      (globalThis as unknown as Record<string, unknown>).ResizeObserver = class {
        observe() {}
        disconnect() {}
      };

      const host = miniDoc.createElement('div');
      miniDoc.body.appendChild(host);
      let root: Root | null = null;
      const toastSpy = vi.fn();

      try {
        setLanguagePreference('en');
        act(() => {
          root = createRoot(host as unknown as Element);
          root.render(<Studio3DPanel colorMode="color" hasOpenDocument showToast={toastSpy} />);
        });

        expect(host.findByTestId('studio3d-panel')).not.toBeNull();
        expect(host.findByTestId('studio3d-tab-lights')).not.toBeNull();
        expect(host.findByTestId('studio3d-light-sphere-pad')).not.toBeNull();

        // Switch to Stage tab and verify every Asaro model card renders
        const stageBtn = host.findByTestId('studio3d-tab-btn-stage')!;
        act(() => {
          stageBtn.getReactProps().onClick?.();
        });
        expect(host.findByTestId('studio3d-tab-stage')).not.toBeNull();
        for (const m of BUILTIN_STUDIO_3D_MODELS) {
          expect(host.findByTestId(`studio3d-model-card-${m.id}`)).not.toBeNull();
        }

        // Click '+' on the Female head card to add second model to scene
        const addFullFemale = host.findByTestId('studio3d-add-model-asaro-female')!;
        act(() => {
          addFullFemale.getReactProps().onClick?.({ stopPropagation: () => {} });
        });
        expect(useStudio3DStore.getState().items).toHaveLength(2);

        // Quick shade Ink button activates Cel + Ink
        const inkBtn = host.findByTestId('studio3d-quick-shade-ink')!;
        act(() => {
          inkBtn.getReactProps().onClick?.();
        });
        expect(useStudio3DStore.getState().material.celEnabled).toBe(true);
        expect(useStudio3DStore.getState().material.outlineEnabled).toBe(true);

        // Switch to Surface & Lens tabs cleanly
        act(() => {
          host.findByTestId('studio3d-tab-btn-material')!.getReactProps().onClick?.();
        });
        expect(host.findByTestId('studio3d-tab-material')).not.toBeNull();

        act(() => {
          host.findByTestId('studio3d-tab-btn-camera')!.getReactProps().onClick?.();
        });
        expect(host.findByTestId('studio3d-tab-camera')).not.toBeNull();

        // Toggle Theater Modal open & close
        act(() => {
          host.findByTestId('studio3d-theater-toggle')!.getReactProps().onClick?.();
        });
        expect(miniDoc.body.findByTestId('studio3d-theater-modal')).not.toBeNull();
        act(() => {
          miniDoc.body.findByTestId('studio3d-theater-close')!.getReactProps().onClick?.();
        });
        expect(miniDoc.body.findByTestId('studio3d-theater-modal')).toBeNull();

        // Verify live Japanese i18n rendering inside Studio3DPanel
        act(() => {
          setLanguagePreference('ja');
          studio3DStoreActions.setActiveTab('stage');
        });
        expect(host.textContent).toContain('アサロ（男性頭部）');
        expect(host.textContent).toContain('女性頭部');
      } finally {
        if (root) {
          act(() => {
            root?.unmount();
          });
        }
        setLanguagePreference('en');
        (globalThis as unknown as { document: unknown }).document = prevDoc;
        (globalThis as unknown as { window: unknown }).window = prevWin;
        (globalThis as unknown as Record<string, unknown>).HTMLElement = prevHTMLEl;
        (globalThis as unknown as Record<string, unknown>).Element = prevEl;
        (globalThis as unknown as Record<string, unknown>).Node = prevNode;
        (globalThis as unknown as Record<string, unknown>).ResizeObserver = prevRO;
        (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
          prevAct;
      }
    });

    it('Studio3DLightSpherePad clicks dots to select without jumping light, aligns radial scale, and moves only past drag threshold', () => {
      const prevDoc = globalThis.document;
      const prevWin = globalThis.window;
      const prevHTMLEl = (globalThis as unknown as Record<string, unknown>).HTMLElement;
      const prevEl = (globalThis as unknown as Record<string, unknown>).Element;
      const prevNode = (globalThis as unknown as Record<string, unknown>).Node;
      const prevAct = (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean })
        .IS_REACT_ACT_ENVIRONMENT;

      (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
        true;
      const miniDoc = new MiniDoc();
      class MockIFrame extends MiniEl {}
      const fakeWin = Object.assign(new EventTarget(), {
        document: miniDoc,
        HTMLElement: MiniEl,
        HTMLIFrameElement: MockIFrame,
        Element: MiniEl,
        Node: MiniEl,
        devicePixelRatio: 1,
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
      });
      miniDoc.defaultView = fakeWin;
      (globalThis as unknown as { document: unknown }).document = miniDoc;
      (globalThis as unknown as { window: unknown }).window = fakeWin;
      (globalThis as unknown as Record<string, unknown>).HTMLElement = MiniEl;
      (globalThis as unknown as Record<string, unknown>).Element = MiniEl;
      (globalThis as unknown as Record<string, unknown>).Node = MiniEl;

      const host = miniDoc.createElement('div');
      miniDoc.body.appendChild(host);
      let root: Root | null = null;

      try {
        const size = 100;
        const lighting = createDefaultLighting('studio-three-point');
        const material = createDefaultMaterial('plaster');
        const fillLight = lighting.lights[1]; // unselected 'Fill' light (az=62, el=10)
        const [fx, fy] = studioLightSphericalToCartesian(fillLight.azimuth, fillLight.elevation, 1);
        const proj = 0.41 * 0.88;
        const fillScreenX = size * (0.5 + fx * proj);
        const fillScreenY = size * (0.5 - fy * proj);

        const onSelectLight = vi.fn();
        const onMoveLight = vi.fn();
        const onBeginDrag = vi.fn();
        const onEndDrag = vi.fn();

        act(() => {
          root = createRoot(host as unknown as Element);
          root.render(
            <Studio3DLightSpherePad
              lighting={lighting}
              material={material}
              size={size}
              onSelectLight={onSelectLight}
              onMoveLight={onMoveLight}
              onBeginDrag={onBeginDrag}
              onEndDrag={onEndDrag}
            />
          );
        });

        const pad = host.findByTestId('studio3d-light-sphere-pad')!;
        pad.rectOverride = {
          left: 0,
          top: 0,
          right: size,
          bottom: size,
          width: size,
          height: size,
          x: 0,
          y: 0,
        };

        const makePtr = (clientX: number, clientY: number) => ({
          button: 0,
          pointerId: 1,
          clientX,
          clientY,
          altKey: false,
          currentTarget: pad,
          preventDefault: () => {},
          stopPropagation: () => {},
        });

        // 1. Plain click on Fill light dot (plus tiny 2px jitter <= 3px threshold):
        //    must ONLY select it — NO onBeginDrag, NO onMoveLight, NO onEndDrag!
        act(() => {
          pad.getReactProps().onPointerDown?.(makePtr(fillScreenX, fillScreenY));
          pad.getReactProps().onPointerMove?.(makePtr(fillScreenX + 1.5, fillScreenY + 1.5));
          pad.getReactProps().onPointerUp?.(makePtr(fillScreenX + 1.5, fillScreenY + 1.5));
        });
        expect(onSelectLight).toHaveBeenCalledTimes(1);
        expect(onSelectLight).toHaveBeenCalledWith(fillLight.id);
        expect(onBeginDrag).not.toHaveBeenCalled();
        expect(onMoveLight).not.toHaveBeenCalled();
        expect(onEndDrag).not.toHaveBeenCalled();

        // 2. Click on Fill dot and drag > 3px to a new known spherical angle:
        //    must start history batch once, map angle with zero radial scale drift, and end drag once!
        const targetAz = -30;
        const targetEl = 25;
        const [tx, ty] = studioLightSphericalToCartesian(targetAz, targetEl, 1);
        const targetScreenX = size * (0.5 + tx * proj);
        const targetScreenY = size * (0.5 - ty * proj);

        act(() => {
          pad.getReactProps().onPointerDown?.(makePtr(fillScreenX, fillScreenY));
          pad.getReactProps().onPointerMove?.(makePtr(targetScreenX, targetScreenY));
          pad.getReactProps().onPointerUp?.(makePtr(targetScreenX, targetScreenY));
        });
        expect(onBeginDrag).toHaveBeenCalledTimes(1);
        expect(onEndDrag).toHaveBeenCalledTimes(1);
        expect(onMoveLight).toHaveBeenCalled();
        const lastMoveCall = onMoveLight.mock.calls[onMoveLight.mock.calls.length - 1];
        expect(lastMoveCall[0]).toBe(fillLight.id);
        expect(lastMoveCall[1]).toBeCloseTo(targetAz, 0);
        expect(lastMoveCall[2]).toBeCloseTo(targetEl, 0);

        // 3. Clicking empty orb space immediately aims the active light without waiting for drag threshold
        onBeginDrag.mockClear();
        onMoveLight.mockClear();
        onEndDrag.mockClear();
        const emptyAz = 0;
        const emptyEl = -35;
        const [ex, ey] = studioLightSphericalToCartesian(emptyAz, emptyEl, 1);
        const emptyX = size * (0.5 + ex * proj);
        const emptyY = size * (0.5 - ey * proj);

        act(() => {
          pad.getReactProps().onPointerDown?.(makePtr(emptyX, emptyY));
          pad.getReactProps().onPointerUp?.(makePtr(emptyX, emptyY));
        });
        expect(onBeginDrag).toHaveBeenCalledTimes(1);
        expect(onEndDrag).toHaveBeenCalledTimes(1);
        expect(onMoveLight).toHaveBeenCalled();
        const emptyMove = onMoveLight.mock.calls[0];
        expect(emptyMove[1]).toBeCloseTo(emptyAz, 0);
        expect(emptyMove[2]).toBeCloseTo(emptyEl, 0);

        // 4. lostpointercapture cleanly ends an in-progress drag so subsequent pointer moves do NOT keep moving
        onBeginDrag.mockClear();
        onMoveLight.mockClear();
        onEndDrag.mockClear();
        act(() => {
          pad.getReactProps().onPointerDown?.(makePtr(emptyX, emptyY));
          pad.getReactProps().onLostPointerCapture?.(makePtr(emptyX + 20, emptyY));
          pad.getReactProps().onPointerMove?.(makePtr(emptyX + 35, emptyY));
        });
        expect(onBeginDrag).toHaveBeenCalledTimes(1);
        expect(onEndDrag).toHaveBeenCalledTimes(1);
        expect(onMoveLight).toHaveBeenCalledTimes(1); // Only initial empty-space pointerDown, NOT after capture loss

        // 5. Light type badge translates cleanly to Japanese instead of raw English 'directional'
        act(() => {
          setLanguagePreference('ja');
          root!.render(
            <Studio3DLightSpherePad
              lighting={lighting}
              material={material}
              size={size}
              onSelectLight={onSelectLight}
              onMoveLight={onMoveLight}
              onBeginDrag={onBeginDrag}
              onEndDrag={onEndDrag}
            />
          );
        });
        expect(host.findByTestId('studio3d-light-sphere-type-badge')?.textContent).toBe('平行');
      } finally {
        if (root) {
          act(() => {
            root?.unmount();
          });
        }
        setLanguagePreference('en');
        (globalThis as unknown as { document: unknown }).document = prevDoc;
        (globalThis as unknown as { window: unknown }).window = prevWin;
        (globalThis as unknown as Record<string, unknown>).HTMLElement = prevHTMLEl;
        (globalThis as unknown as Record<string, unknown>).Element = prevEl;
        (globalThis as unknown as Record<string, unknown>).Node = prevNode;
        (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
          prevAct;
      }
    });

    it('supports deleting saved lighting presets, batched FOV/Ortho undo, Falloff/Floor Opacity sliders, inline renames, main-section Keep Uploaded Textures, and multi-file upload', async () => {
      const prevDoc = globalThis.document;
      const prevWin = globalThis.window;
      const prevHTMLEl = (globalThis as unknown as Record<string, unknown>).HTMLElement;
      const prevEl = (globalThis as unknown as Record<string, unknown>).Element;
      const prevNode = (globalThis as unknown as Record<string, unknown>).Node;
      const prevRO = (globalThis as unknown as Record<string, unknown>).ResizeObserver;
      const prevAct = (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean })
        .IS_REACT_ACT_ENVIRONMENT;

      (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
        true;
      const miniDoc = new MiniDoc();
      class MockIFrame extends MiniEl {}
      const fakeWin = Object.assign(new EventTarget(), {
        document: miniDoc,
        HTMLElement: MiniEl,
        HTMLIFrameElement: MockIFrame,
        Element: MiniEl,
        Node: MiniEl,
        devicePixelRatio: 1,
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
      });
      miniDoc.defaultView = fakeWin;
      (globalThis as unknown as { document: unknown }).document = miniDoc;
      (globalThis as unknown as { window: unknown }).window = fakeWin;
      (globalThis as unknown as Record<string, unknown>).HTMLElement = MiniEl;
      (globalThis as unknown as Record<string, unknown>).Element = MiniEl;
      (globalThis as unknown as Record<string, unknown>).Node = MiniEl;
      (globalThis as unknown as Record<string, unknown>).ResizeObserver = class {
        observe() {}
        disconnect() {}
      };

      const host = miniDoc.createElement('div');
      miniDoc.body.appendChild(host);
      let root: Root | null = null;
      const toastSpy = vi.fn();

      try {
        setLanguagePreference('en');
        act(() => {
          root = createRoot(host as unknown as Element);
          root.render(<Studio3DPanel colorMode="color" hasOpenDocument showToast={toastSpy} />);
        });

        // 0. Plain click on Fill dot inside live Studio3DPanel switches selectedLightId
        //    WITHOUT moving Fill light, dirtying activePresetId, or pushing an undo step
        const livePad = host.findByTestId('studio3d-light-sphere-pad')!;
        livePad.rectOverride = {
          left: 0,
          top: 0,
          right: 92,
          bottom: 92,
          width: 92,
          height: 92,
          x: 0,
          y: 0,
        };
        const initialFill = { ...useStudio3DStore.getState().lighting.lights[1] };
        const [lfx, lfy] = studioLightSphericalToCartesian(
          initialFill.azimuth,
          initialFill.elevation,
          1
        );
        const lfxPx = 92 * (0.5 + lfx * 0.41 * 0.88);
        const lfyPx = 92 * (0.5 - lfy * 0.41 * 0.88);
        act(() => {
          livePad.getReactProps().onPointerDown?.({
            button: 0,
            pointerId: 7,
            clientX: lfxPx,
            clientY: lfyPx,
            altKey: false,
            currentTarget: livePad,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
          livePad.getReactProps().onPointerUp?.({
            button: 0,
            pointerId: 7,
            clientX: lfxPx,
            clientY: lfyPx,
            altKey: false,
            currentTarget: livePad,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
        });
        expect(useStudio3DStore.getState().lighting.selectedLightId).toBe(initialFill.id);
        expect(useStudio3DStore.getState().lighting.activePresetId).toBe('studio-three-point');
        expect(useStudio3DStore.getState().lighting.lights[1].azimuth).toBe(initialFill.azimuth);
        expect(useStudio3DStore.getState().lighting.lights[1].elevation).toBe(
          initialFill.elevation
        );
        expect(useStudio3DStore.getState().canUndo).toBe(false);
        // Select Key light back for subsequent assertions
        act(() => {
          studio3DStoreActions.selectLight(useStudio3DStore.getState().lighting.lights[0].id);
        });

        // 1. Saved lighting preset Delete button appears only when a saved preset is active
        expect(host.findByTestId('studio3d-delete-lighting-preset-btn')).toBeNull();
        let savedId = '';
        act(() => {
          const saved = studio3DStoreActions.saveLightingPreset('Dramatic Backlight');
          savedId = saved.id;
        });
        expect(useStudio3DStore.getState().lighting.activePresetId).toBe(savedId);
        const deletePresetBtn = host.findByTestId('studio3d-delete-lighting-preset-btn');
        expect(deletePresetBtn).not.toBeNull();

        act(() => {
          deletePresetBtn!.getReactProps().onClick?.();
        });
        expect(useStudio3DStore.getState().savedLightingPresets).toHaveLength(0);
        expect(useStudio3DStore.getState().lighting.activePresetId).toBe('custom');
        expect(host.findByTestId('studio3d-delete-lighting-preset-btn')).toBeNull();

        // 2. Inline rename of selected Light commits with Undo support
        const lightRenameBtn = host.findByTestId('studio3d-rename-light-btn');
        expect(lightRenameBtn).not.toBeNull();
        act(() => {
          lightRenameBtn!.getReactProps().onClick?.();
        });
        const lightRenameInput = host.findByTestId('studio3d-rename-light-input')!;
        expect(lightRenameInput).not.toBeNull();
        act(() => {
          lightRenameInput.getReactProps().onChange?.({ target: { value: 'Hero Key' } });
        });
        act(() => {
          lightRenameInput.getReactProps().onKeyDown?.({
            key: 'Enter',
            isComposing: false,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
        });
        expect(useStudio3DStore.getState().lighting.lights[0].name).toBe('Hero Key');
        act(() => {
          expect(studio3DStoreActions.undo()).toBe(true);
        });
        expect(useStudio3DStore.getState().lighting.lights[0].name).toBe('Key');

        // 3. Falloff (decay) slider renders for Spot & Point lights, hidden for Directional
        expect(host.findByTestId('studio3d-light-decay-slider')).toBeNull();
        act(() => {
          studio3DStoreActions.addLight('spot');
        });
        expect(host.findByTestId('studio3d-light-decay-slider')).not.toBeNull();

        // 4. Floor Opacity slider appears in Shadow section when Floor Shadow is enabled
        const shadowDisclosureBtn = host
          .findAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Shadow'))
          .find((el) => el.getAttribute('aria-expanded') !== null);
        expect(shadowDisclosureBtn).toBeDefined();
        act(() => {
          shadowDisclosureBtn!.getReactProps().onClick?.();
        });
        expect(host.findByTestId('studio3d-floor-shadow-opacity-slider')).not.toBeNull();
        act(() => {
          studio3DStoreActions.updateShadow({ groundShadow: false }, true);
        });
        expect(host.findByTestId('studio3d-floor-shadow-opacity-slider')).toBeNull();

        // 5. Inline rename of Scene Object in Stage tab (and Escape+Blur must NOT commit cancelled text)
        act(() => {
          studio3DStoreActions.setActiveTab('stage');
        });
        const firstItemId = useStudio3DStore.getState().items[0].id;
        const renameItemBtn = host.findByTestId(`studio3d-rename-item-btn-${firstItemId}`)!;
        expect(renameItemBtn).not.toBeNull();
        act(() => {
          renameItemBtn.getReactProps().onClick?.({ stopPropagation: () => {} });
        });
        const cancelItemInput = host.findByTestId(`studio3d-rename-item-input-${firstItemId}`)!;
        act(() => {
          cancelItemInput.getReactProps().onChange?.({ target: { value: 'Aborted Name' } });
        });
        act(() => {
          cancelItemInput.getReactProps().onKeyDown?.({
            key: 'Escape',
            isComposing: false,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
          cancelItemInput.getReactProps().onBlur?.();
        });
        expect(useStudio3DStore.getState().items[0].name).toBe('Asaro Male');

        act(() => {
          host
            .findByTestId(`studio3d-rename-item-btn-${firstItemId}`)!
            .getReactProps()
            .onClick?.({ stopPropagation: () => {} });
        });
        const renameItemInput = host.findByTestId(`studio3d-rename-item-input-${firstItemId}`)!;
        expect(renameItemInput).not.toBeNull();
        act(() => {
          renameItemInput.getReactProps().onChange?.({ target: { value: 'Main Asaro Bust' } });
        });
        act(() => {
          renameItemInput.getReactProps().onKeyDown?.({
            key: 'Enter',
            isComposing: false,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
          renameItemInput.getReactProps().onBlur?.();
        });
        expect(useStudio3DStore.getState().items[0].name).toBe('Main Asaro Bust');

        // 6. Keep Uploaded Textures lives in main Surface section (visible even when Cel/Ink is collapsed)
        act(() => {
          studio3DStoreActions.setActiveTab('material');
        });
        const celDisclosureBtn = host
          .findAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Cel Shading & Ink Outline'))
          .find((el) => el.getAttribute('aria-expanded') !== null);
        expect(celDisclosureBtn).toBeDefined();
        act(() => {
          celDisclosureBtn!.getReactProps().onClick?.(); // collapse Cel/Ink
        });
        expect(host.findByTestId('studio3d-keep-textures-toggle')).not.toBeNull();

        // 7. Batched Lens FOV & Ortho Zoom edits support Undo/Redo cleanly
        act(() => {
          studio3DStoreActions.setActiveTab('camera');
        });
        const initialFov = useStudio3DStore.getState().camera.fov;
        const fovSlider = host.findByTestId('studio3d-camera-fov-slider')!;
        expect(fovSlider).not.toBeNull();
        // Trigger keyboard step on ScrubSlider (fires onChange wrapped in runBatched + onCommit)
        act(() => {
          fovSlider.getReactProps().onKeyDown?.({
            key: 'ArrowUp',
            shiftKey: false,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
        });
        const steppedFov = useStudio3DStore.getState().camera.fov;
        expect(steppedFov).toBe(initialFov + 1);
        act(() => {
          expect(studio3DStoreActions.undo()).toBe(true);
        });
        expect(useStudio3DStore.getState().camera.fov).toBe(initialFov);
        act(() => {
          expect(studio3DStoreActions.redo()).toBe(true);
        });
        expect(useStudio3DStore.getState().camera.fov).toBe(steppedFov);

        // Ortho Zoom slider also supports batched Undo/Redo
        act(() => {
          studio3DStoreActions.setProjection('orthographic');
        });
        const initialOrtho = useStudio3DStore.getState().camera.orthoZoom;
        const orthoSlider = host.findByTestId('studio3d-camera-ortho-zoom-slider')!;
        expect(orthoSlider).not.toBeNull();
        act(() => {
          orthoSlider.getReactProps().onKeyDown?.({
            key: 'ArrowUp',
            shiftKey: false,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
        });
        expect(useStudio3DStore.getState().camera.orthoZoom).toBeGreaterThan(initialOrtho);
        act(() => {
          expect(studio3DStoreActions.undo()).toBe(true);
        });
        expect(useStudio3DStore.getState().camera.orthoZoom).toBe(initialOrtho);

        // 8. Multi-file upload via hidden file input imports all selected 3D files
        const fileInput = host.findByTestId('studio3d-file-input')!;
        expect(fileInput.multiple).toBe(true);
        const triObj = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n';
        const beforeCount = useStudio3DStore.getState().items.length;
        await act(async () => {
          await fileInput.getReactProps().onChange?.({
            target: {
              files: [createFakeFile('MeshA.obj', triObj), createFakeFile('MeshB.obj', triObj)],
              value: 'C:\\fakepath\\MeshA.obj',
            },
          });
        });
        expect(useStudio3DStore.getState().items.length).toBe(beforeCount + 2);
        expect(useStudio3DStore.getState().customModels.map((m) => m.name)).toContain('MeshA');
        expect(useStudio3DStore.getState().customModels.map((m) => m.name)).toContain('MeshB');

        // 9. Multi-file drag-and-drop onto viewport imports all valid 3D files and skips invalid ones
        const viewport = host.findByTestId('studio3d-viewport')!;
        const beforeDropCount = useStudio3DStore.getState().items.length;
        await act(async () => {
          await viewport.getReactProps().onDrop?.({
            preventDefault: () => {},
            dataTransfer: {
              files: [
                createFakeFile('notes.txt', 'ignore me'),
                createFakeFile('DropOne.obj', triObj),
                createFakeFile('DropTwo.obj', triObj),
              ],
            },
          });
        });
        expect(useStudio3DStore.getState().items.length).toBe(beforeDropCount + 2);
        expect(useStudio3DStore.getState().customModels.map((m) => m.name)).toContain('DropOne');
        expect(useStudio3DStore.getState().customModels.map((m) => m.name)).toContain('DropTwo');

        // 10. Inline rename safety: Enter+Blur pushes ONLY 1 undo step, Escape+Blur never commits,
        //     and switching lights via LightSpherePad dot clears stale rename state cleanly
        act(() => {
          studio3DStoreActions.setActiveTab('lights');
          studio3DStoreActions.applyLightingPreset('studio-three-point');
        });
        // Whitespace-only or unchanged light name is a no-op (keeps preset & doesn't push undo)
        const presetBefore = useStudio3DStore.getState().lighting.activePresetId;
        studio3DStoreActions.updateLight(useStudio3DStore.getState().lighting.lights[0].id, { name: '   ' }, true);
        expect(useStudio3DStore.getState().lighting.activePresetId).toBe(presetBefore);

        // Enter + immediate blur must only push ONE undo step so a single undo reverts cleanly
        act(() => {
          host.findByTestId('studio3d-rename-light-btn')!.getReactProps().onClick?.();
        });
        const renameLightEl = host.findByTestId('studio3d-rename-light-input')!;
        act(() => {
          renameLightEl.getReactProps().onChange?.({ target: { value: 'Rim Accent' } });
        });
        act(() => {
          renameLightEl.getReactProps().onKeyDown?.({
            key: 'Enter',
            isComposing: false,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
          // Simulate browser firing blur right after Enter before unmount
          renameLightEl.getReactProps().onBlur?.();
        });
        expect(useStudio3DStore.getState().lighting.lights[0].name).toBe('Rim Accent');
        act(() => {
          expect(studio3DStoreActions.undo()).toBe(true);
        });
        expect(useStudio3DStore.getState().lighting.lights[0].name).toBe('Key');

        // Escape + immediate blur must NOT commit cancelled text
        act(() => {
          host.findByTestId('studio3d-rename-light-btn')!.getReactProps().onClick?.();
        });
        const cancelLightEl = host.findByTestId('studio3d-rename-light-input')!;
        act(() => {
          cancelLightEl.getReactProps().onChange?.({ target: { value: 'Should Cancel' } });
        });
        act(() => {
          cancelLightEl.getReactProps().onKeyDown?.({
            key: 'Escape',
            isComposing: false,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
          cancelLightEl.getReactProps().onBlur?.();
        });
        expect(useStudio3DStore.getState().lighting.lights[0].name).toBe('Key');

        // Switching selected light via LightSpherePad dot while renaming clears rename mode cleanly
        act(() => {
          host.findByTestId('studio3d-rename-light-btn')!.getReactProps().onClick?.();
        });
        expect(host.findByTestId('studio3d-rename-light-input')).not.toBeNull();
        act(() => {
          studio3DStoreActions.selectLight(useStudio3DStore.getState().lighting.lights[1].id);
        });
        act(() => {
          studio3DStoreActions.selectLight(useStudio3DStore.getState().lighting.lights[0].id);
        });
        // Re-selecting original light must NOT reopen the abandoned rename input
        expect(host.findByTestId('studio3d-rename-light-input')).toBeNull();

        // 11. No-op ScrubSlider reset at default value does not push a phantom undo entry, and setCamera clamps
        act(() => {
          useStudio3DStore.reset();
        });
        expect(useStudio3DStore.getState().canUndo).toBe(false);
        act(() => {
          studio3DStoreActions.beginHistoryBatch();
          studio3DStoreActions.setCamera({ fov: useStudio3DStore.getState().camera.fov });
          studio3DStoreActions.endHistoryBatch();
        });
        expect(useStudio3DStore.getState().canUndo).toBe(false);
        act(() => {
          studio3DStoreActions.setCamera({ fov: 999, orthoZoom: -5 });
        });
        expect(useStudio3DStore.getState().camera.fov).toBe(95);
        expect(useStudio3DStore.getState().camera.orthoZoom).toBe(0.25);

        // 12. Exposure & Tone B&W summary translates cleanly in JA
        act(() => {
          setLanguagePreference('ja');
          studio3DStoreActions.setActiveTab('lights');
          studio3DStoreActions.updateGrading({ bwMode: true }, true);
        });
        expect(host.textContent).toContain('白黒');
      } finally {
        if (root) {
          act(() => {
            root?.unmount();
          });
        }
        setLanguagePreference('en');
        (globalThis as unknown as { document: unknown }).document = prevDoc;
        (globalThis as unknown as { window: unknown }).window = prevWin;
        (globalThis as unknown as Record<string, unknown>).HTMLElement = prevHTMLEl;
        (globalThis as unknown as Record<string, unknown>).Element = prevEl;
        (globalThis as unknown as Record<string, unknown>).Node = prevNode;
        (globalThis as unknown as Record<string, unknown>).ResizeObserver = prevRO;
        (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
          prevAct;
      }
    });

    it('Studio3DViewport enforces >3px drag threshold on viewport light handles, clamps eyedropper loupe on narrow docks, and preserves partial-failure drop errors', async () => {
      const prevDoc = globalThis.document;
      const prevWin = globalThis.window;
      const prevHTMLEl = (globalThis as unknown as Record<string, unknown>).HTMLElement;
      const prevEl = (globalThis as unknown as Record<string, unknown>).Element;
      const prevNode = (globalThis as unknown as Record<string, unknown>).Node;
      const prevRO = (globalThis as unknown as Record<string, unknown>).ResizeObserver;
      const prevRAF = globalThis.requestAnimationFrame;
      const prevCAF = globalThis.cancelAnimationFrame;
      const prevAct = (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean })
        .IS_REACT_ACT_ENVIRONMENT;

      (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
        true;
      const miniDoc = new MiniDoc();
      class MockIFrame extends MiniEl {}
      const rafQueue: Array<() => void> = [];
      const scheduleRaf = (cb: FrameRequestCallback) => {
        rafQueue.push(() => cb(0));
        return rafQueue.length;
      };
      const flushRafs = () => {
        while (rafQueue.length > 0) {
          const fn = rafQueue.shift()!;
          fn();
        }
      };
      const fakeWin = Object.assign(new EventTarget(), {
        document: miniDoc,
        HTMLElement: MiniEl,
        HTMLIFrameElement: MockIFrame,
        Element: MiniEl,
        Node: MiniEl,
        devicePixelRatio: 1,
        requestAnimationFrame: scheduleRaf,
        cancelAnimationFrame: () => {},
      });
      miniDoc.defaultView = fakeWin;
      (globalThis as unknown as { document: unknown }).document = miniDoc;
      (globalThis as unknown as { window: unknown }).window = fakeWin;
      (globalThis as unknown as Record<string, unknown>).HTMLElement = MiniEl;
      (globalThis as unknown as Record<string, unknown>).Element = MiniEl;
      (globalThis as unknown as Record<string, unknown>).Node = MiniEl;
      globalThis.requestAnimationFrame = scheduleRaf;
      globalThis.cancelAnimationFrame = () => {};

      let resizeCb: ((entries: Array<{ contentRect: { width: number; height: number } }>) => void) | null =
        null;
      (globalThis as unknown as Record<string, unknown>).ResizeObserver = class {
        constructor(cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {
          resizeCb = cb;
        }
        observe() {}
        disconnect() {}
      };

      const fakeGl = {
        drawingBufferWidth: 100,
        drawingBufferHeight: 100,
        RGBA: 0x1908,
        UNSIGNED_BYTE: 0x1401,
        readPixels: (
          _x: number,
          _y: number,
          _w: number,
          _h: number,
          _fmt: number,
          _type: number,
          buf: Uint8Array
        ) => {
          buf[0] = 0xd4;
          buf[1] = 0x8a;
          buf[2] = 0x62;
          buf[3] = 0xff;
        },
      };

      const fakeRenderer = {
        autoClear: false,
        shadowMap: { enabled: false, type: THREE.PCFShadowMap },
        toneMapping: THREE.NoToneMapping,
        outputColorSpace: THREE.LinearSRGBColorSpace,
        capabilities: { isWebGL2: false },
        setPixelRatio: vi.fn(),
        setSize: vi.fn(),
        setRenderTarget: vi.fn(),
        setClearColor: vi.fn(),
        clear: vi.fn(),
        clearDepth: vi.fn(),
        render: vi.fn(),
        getContext: () => fakeGl,
        dispose: vi.fn(),
      };

      const rendererSpy = vi
        .spyOn(bake3DService, 'createSafeWebGLRenderer')
        .mockReturnValue(fakeRenderer as unknown as THREE.WebGLRenderer);

      const host = miniDoc.createElement('div');
      miniDoc.body.appendChild(host);
      let root: Root | null = null;
      const notifySpy = vi.fn();

      try {
        setLanguagePreference('en');
        // Avoid triggering network fetches for builtin GLB during mount
        useStudio3DStore.setState({ items: [], selectedItemId: null });

        act(() => {
          root = createRoot(host as unknown as Element);
          root.render(<Studio3DViewport colorMode="color" onNotify={notifySpy} />);
        });
        act(() => {
          flushRafs();
        });

        const fillLight = useStudio3DStore.getState().lighting.lights[1];
        const origAz = fillLight.azimuth;
        const origEl = fillLight.elevation;
        const fillHandle = host.findByTestId(`studio3d-viewport-light-handle-${fillLight.id}`);
        expect(fillHandle).not.toBeNull();

        const makeHandlePtr = (clientX: number, clientY: number, pointerId = 11) => ({
          button: 0,
          pointerId,
          clientX,
          clientY,
          altKey: false,
          currentTarget: fillHandle!,
          preventDefault: () => {},
          stopPropagation: () => {},
        });

        // 1. Plain click + <= 3px jitter on unselected viewport light handle MUST only select it:
        //    no angle jump, preset remains intact, no undo step pushed
        act(() => {
          fillHandle!.getReactProps().onPointerDown?.(makeHandlePtr(200, 120));
          fillHandle!.getReactProps().onPointerMove?.(makeHandlePtr(202, 121));
          fillHandle!.getReactProps().onPointerUp?.(makeHandlePtr(202, 121));
        });
        expect(useStudio3DStore.getState().lighting.selectedLightId).toBe(fillLight.id);
        expect(useStudio3DStore.getState().lighting.activePresetId).toBe('studio-three-point');
        expect(useStudio3DStore.getState().lighting.lights[1].azimuth).toBe(origAz);
        expect(useStudio3DStore.getState().lighting.lights[1].elevation).toBe(origEl);
        expect(useStudio3DStore.getState().canUndo).toBe(false);

        // 2. Dragging > 3px moves light smoothly and commits ONE undo step on pointerup
        act(() => {
          fillHandle!.getReactProps().onPointerDown?.(makeHandlePtr(200, 120, 12));
          fillHandle!.getReactProps().onPointerMove?.(makeHandlePtr(100, 90, 12));
          fillHandle!.getReactProps().onPointerUp?.(makeHandlePtr(100, 90, 12));
        });
        const movedFill = useStudio3DStore.getState().lighting.lights[1];
        expect(movedFill.azimuth !== origAz || movedFill.elevation !== origEl).toBe(true);
        expect(useStudio3DStore.getState().canUndo).toBe(true);
        act(() => {
          expect(studio3DStoreActions.undo()).toBe(true);
        });
        expect(useStudio3DStore.getState().lighting.lights[1].azimuth).toBe(origAz);
        expect(useStudio3DStore.getState().lighting.lights[1].elevation).toBe(origEl);

        // 3. lostpointercapture safely cancels active viewport orb drag so later moves do not keep dragging
        act(() => {
          fillHandle!.getReactProps().onPointerDown?.(makeHandlePtr(200, 120, 13));
          fillHandle!.getReactProps().onPointerMove?.(makeHandlePtr(140, 100, 13));
          fillHandle!.getReactProps().onLostPointerCapture?.(makeHandlePtr(140, 100, 13));
        });
        const azAfterCancel = useStudio3DStore.getState().lighting.lights[1].azimuth;
        act(() => {
          fillHandle!.getReactProps().onPointerMove?.(makeHandlePtr(40, 220, 13));
        });
        expect(useStudio3DStore.getState().lighting.lights[1].azimuth).toBe(azAfterCancel);

        // 4. Eyedropper loupe clamps left >= 4 on ultra-narrow dock (w=60) and clears when toggled off
        const viewportEl = host.findByTestId('studio3d-viewport')!;
        const canvasEl = host.findByTestId('studio3d-canvas')!;
        canvasEl.rectOverride = {
          left: 0,
          top: 0,
          right: 60,
          bottom: 60,
          width: 60,
          height: 60,
          x: 0,
          y: 0,
        };
        act(() => {
          resizeCb?.([{ contentRect: { width: 60, height: 60 } }]);
          studio3DStoreActions.setEyedropperActive(true);
        });
        act(() => {
          flushRafs();
        });
        act(() => {
          viewportEl.getReactProps().onPointerMove?.({
            clientX: 10,
            clientY: 10,
            currentTarget: viewportEl,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
        });
        const loupe = host.findByTestId('studio3d-eyedropper-loupe');
        expect(loupe).not.toBeNull();
        expect(loupe!.style.left).toBe('4px');
        expect(loupe!.style.top).toBe('4px');

        // On a 180px dock near right/bottom edge, loupe clamps within [4, w-78] and [4, h-28]
        canvasEl.rectOverride = {
          left: 0,
          top: 0,
          right: 180,
          bottom: 150,
          width: 180,
          height: 150,
          x: 0,
          y: 0,
        };
        act(() => {
          resizeCb?.([{ contentRect: { width: 180, height: 150 } }]);
        });
        act(() => {
          flushRafs();
        });
        act(() => {
          viewportEl.getReactProps().onPointerMove?.({
            clientX: 175,
            clientY: 148,
            currentTarget: viewportEl,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
        });
        const rightEdgeLoupe = host.findByTestId('studio3d-eyedropper-loupe')!;
        expect(rightEdgeLoupe.style.left).toBe('102px');
        expect(rightEdgeLoupe.style.top).toBe('122px');

        // PointerCancel in eyedropper mode must NOT commit a pick toast
        notifySpy.mockClear();
        act(() => {
          viewportEl.getReactProps().onPointerDown?.({
            button: 0,
            pointerId: 33,
            clientX: 50,
            clientY: 50,
            currentTarget: viewportEl,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
          viewportEl.getReactProps().onPointerCancel?.({
            button: 0,
            pointerId: 33,
            clientX: 50,
            clientY: 50,
            currentTarget: viewportEl,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
        });
        expect(notifySpy).not.toHaveBeenCalled();

        // Toggling eyedropper off & back on clears stale loupe preview
        act(() => {
          studio3DStoreActions.setEyedropperActive(false);
        });
        act(() => {
          studio3DStoreActions.setEyedropperActive(true);
        });
        expect(host.findByTestId('studio3d-eyedropper-loupe')).toBeNull();

        // 5. Multi-file drop [broken.obj, good.obj] imports good.obj AND preserves broken.obj error in onNotify
        notifySpy.mockClear();
        const triObj = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n';
        await act(async () => {
          await viewportEl.getReactProps().onDrop?.({
            preventDefault: () => {},
            dataTransfer: {
              files: [
                createFakeFile('BrokenMesh.obj', '# empty mesh\nv 0 0 0\n'),
                createFakeFile('ValidMesh.obj', triObj),
              ],
            },
          });
          flushRafs();
        });
        expect(useStudio3DStore.getState().customModels.map((m) => m.name)).toContain('ValidMesh');
        expect(notifySpy).toHaveBeenCalledWith(expect.stringContaining('ValidMesh'));
        expect(notifySpy).toHaveBeenCalledWith(expect.stringContaining('BrokenMesh.obj'));

        // Dropping only unsupported files notifies cleanly instead of failing silently
        notifySpy.mockClear();
        await act(async () => {
          await viewportEl.getReactProps().onDrop?.({
            preventDefault: () => {},
            dataTransfer: {
              files: [createFakeFile('photo.png', 'binary')],
            },
          });
        });
        expect(notifySpy).toHaveBeenCalledWith(expect.stringMatching(/Unsupported 3D format/i));
      } finally {
        rendererSpy.mockRestore();
        if (root) {
          act(() => {
            root?.unmount();
          });
        }
        setLanguagePreference('en');
        globalThis.requestAnimationFrame = prevRAF;
        globalThis.cancelAnimationFrame = prevCAF;
        (globalThis as unknown as { document: unknown }).document = prevDoc;
        (globalThis as unknown as { window: unknown }).window = prevWin;
        (globalThis as unknown as Record<string, unknown>).HTMLElement = prevHTMLEl;
        (globalThis as unknown as Record<string, unknown>).Element = prevEl;
        (globalThis as unknown as Record<string, unknown>).Node = prevNode;
        (globalThis as unknown as Record<string, unknown>).ResizeObserver = prevRO;
        (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
          prevAct;
      }
    });
  });
});
