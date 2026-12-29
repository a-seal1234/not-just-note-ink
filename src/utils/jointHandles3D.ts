import * as THREE from 'three';

/** `activeIKHandle` value of a selected joint; limb handles use plain names like `leftHand`. */
export const JOINT_HANDLE_PREFIX = 'joint:';

const FINGER_JOINT = /^(thumb|index|middle|ring|pinky)_/;
const DOT_PX = 11;
const PICK_PX = 12;
/** Finger joints show up once a finger bone is at least this long on screen, otherwise they pile up. */
const MIN_FINGER_BONE_PX = 7;
const IDLE = new THREE.Color(0x38bdf8);
const ACTIVE = new THREE.Color(0xf59e0b);

export interface JointHandles {
  points: THREE.Points;
  /** Repositions the dots. `width`/`height` are the on-screen size of the stage in CSS pixels. */
  update(camera: THREE.PerspectiveCamera, width: number, height: number, bufferWidth: number, active: string | null): void;
  /** Key of the joint nearest to a point in NDC, if one is close enough to be meant. */
  pick(ndcX: number, ndcY: number): string | null;
  dispose(): void;
}

function createDotTexture(): THREE.DataTexture {
  const n = 32;
  const data = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const r = Math.hypot(x - 15.5, y - 15.5);
      const o = (y * n + x) * 4;
      // Dark rim keeps the dot readable on a light body
      const shade = r > 10.5 ? 40 : 255;
      data[o] = data[o + 1] = data[o + 2] = shade;
      data[o + 3] = 255 * THREE.MathUtils.clamp(15 - r, 0, 1);
    }
  }
  const tex = new THREE.DataTexture(data, n, n, THREE.RGBAFormat);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** Constant-size dots on every bone that can be rotated by hand. */
export function createJointHandles(bones: Record<string, THREE.Bone | undefined>): JointHandles {
  const joints = Object.entries(bones).filter((e): e is [string, THREE.Bone] => Boolean(e[1]));
  const geometry = new THREE.BufferGeometry();
  const position = new THREE.BufferAttribute(new Float32Array(joints.length * 3), 3);
  const color = new THREE.BufferAttribute(new Float32Array(joints.length * 3), 3);
  geometry.setAttribute('position', position);
  geometry.setAttribute('color', color);
  const material = new THREE.PointsMaterial({
    size: DOT_PX,
    sizeAttenuation: false,
    vertexColors: true,
    map: createDotTexture(),
    transparent: true,
    depthTest: false,
    toneMapped: false,
  });
  const points = new THREE.Points(geometry, material);
  points.name = 'JointHandles';
  points.frustumCulled = false;
  points.renderOrder = 998;
  points.userData.is3DHelper = true;

  let shown: Array<{ key: string; x: number; y: number }> = [];
  let size = { width: 1, height: 1 };
  const world = new THREE.Vector3();
  const ndc = new THREE.Vector3();
  const other = new THREE.Vector3();

  return {
    points,
    update(camera, width, height, bufferWidth, active) {
      size = { width, height };
      material.size = (DOT_PX * bufferWidth) / Math.max(1, width);
      camera.updateMatrixWorld();
      shown = [];
      for (const [key, bone] of joints) {
        world.setFromMatrixPosition(bone.matrixWorld);
        ndc.copy(world).project(camera);
        if (ndc.z > 1) continue;
        const next = bone.children.find((c) => (c as THREE.Bone).isBone) ?? bone.parent;
        if (FINGER_JOINT.test(key) && next) {
          other.setFromMatrixPosition(next.matrixWorld).project(camera);
          const px = Math.hypot(((other.x - ndc.x) * width) / 2, ((other.y - ndc.y) * height) / 2);
          // A bone pointing at the viewer looks short too, so compare its real length as well
          const pxPerUnit = height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.position.distanceTo(world));
          const real = other.setFromMatrixPosition(next.matrixWorld).distanceTo(world) * pxPerUnit;
          if (Math.max(px, real) < MIN_FINGER_BONE_PX) continue;
        }
        const i = shown.length;
        position.setXYZ(i, world.x, world.y, world.z);
        const c = active === JOINT_HANDLE_PREFIX + key ? ACTIVE : IDLE;
        color.setXYZ(i, c.r, c.g, c.b);
        shown.push({ key, x: ndc.x, y: ndc.y });
      }
      geometry.setDrawRange(0, shown.length);
      position.needsUpdate = true;
      color.needsUpdate = true;
    },
    pick(x, y) {
      let best: string | null = null;
      let bestPx = PICK_PX;
      for (const s of shown) {
        const px = Math.hypot(((s.x - x) * size.width) / 2, ((s.y - y) * size.height) / 2);
        if (px <= bestPx) {
          best = s.key;
          bestPx = px;
        }
      }
      return best;
    },
    dispose() {
      geometry.dispose();
      material.map?.dispose();
      material.dispose();
    },
  };
}

/** Remembers how a rig came in, so a joint or the whole pose can be reset later. */
export function rememberRestPose(bones: Record<string, THREE.Bone | undefined>): void {
  for (const bone of Object.values(bones)) {
    if (!bone) continue;
    bone.userData.restQuaternion = bone.quaternion.clone();
    bone.userData.restPosition ??= bone.position.clone();
  }
}

export function resetJoint(bone: THREE.Bone): void {
  if (bone.userData.restQuaternion) bone.quaternion.copy(bone.userData.restQuaternion);
  bone.updateMatrixWorld(true);
}
