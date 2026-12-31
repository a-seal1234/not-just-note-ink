// Builds mannequin.glb, the two separate hands, and the head with face sliders from MakeHuman's CC0 source data. No Blender needed.
// Usage: node tools/mannequin/build.mjs <path to makehuman/data> [output folder]
//
// Morph targets are the corners of a gender x age x muscle x weight grid. For a slider position the
// app multiplies the per-axis weights (they sum to 1), so combinations like "old + heavy" stay correct.
// Joints move with the shape: scene extras hold every joint's rest position and its shift per corner.
import fs from 'node:fs';
import path from 'node:path';
import { buildFaceShapes } from './face.mjs';

const [dataDir, outDir = path.join(import.meta.dirname, '../../public/models')] = process.argv.slice(2);
if (!dataDir) throw new Error('Pass the path to makehuman/data');
const read = (p) => fs.readFileSync(path.join(dataDir, p), 'utf8');

const SCALE = 0.1; // MakeHuman works in decimeters
const ARM_ANGLE = 8; // degrees away from straight down
const GENDERS = ['female', 'male'];
const AGES = ['child', 'young', 'old'];
const MUSCLES = ['minmuscle', 'averagemuscle', 'maxmuscle'];
const WEIGHTS = ['minweight', 'averageweight', 'maxweight'];
const RACES = ['african', 'asian', 'caucasian'];

// --- mesh: skin and eyes only, every other group is a helper ---
const base = [];
const faces = [];
const mouthFaces = []; // teeth and tongue, only the head has them
const leftEye = new Set();
const rightEye = new Set();
let group = '';
for (const line of read('3dobjs/base.obj').split(/\r?\n/)) {
  const p = line.trim().split(/\s+/);
  if (p[0] === 'v') base.push(+p[1], +p[2], +p[3]);
  else if (p[0] === 'g') group = p[1];
  else if (p[0] === 'f') {
    const f = p.slice(1).map((s) => parseInt(s, 10) - 1);
    if (['body', 'helper-l-eye', 'helper-r-eye'].includes(group)) faces.push(f);
    if (['helper-upper-teeth', 'helper-lower-teeth', 'helper-tongue'].includes(group)) mouthFaces.push(f);
    if (group === 'helper-l-eye') f.forEach((v) => leftEye.add(v));
    if (group === 'helper-r-eye') f.forEach((v) => rightEye.add(v));
  }
}
const used = [...new Set(faces.flat())].sort((a, b) => a - b);
const newIndex = new Map(used.map((v, i) => [v, i]));
const triangulate = (q) => (q.length === 4 && q[3] !== q[0] ? [q[0], q[1], q[2], q[0], q[2], q[3]] : q.slice(0, 3));
const tris = faces.flatMap((f) => triangulate(f.map((v) => newIndex.get(v))));

// --- skeleton: [name, parent, MakeHuman bone whose head is the joint] ---
const skel = JSON.parse(read('rigs/default.mhskel'));
const bones = [
  ['hips', null, 'spine05'],
  ['spine', 'hips', 'spine04'],
  ['chest', 'spine', 'spine02'],
  ['neck', 'chest', 'neck01'],
  ['head', 'neck', 'head'],
];
const FINGERS = ['thumb', 'index', 'middle', 'ring', 'pinky'];
for (const s of ['l', 'r']) {
  const S = s.toUpperCase();
  bones.push(
    [`clavicle_${s}`, 'chest', `clavicle.${S}`],
    [`upperarm_${s}`, `clavicle_${s}`, `upperarm01.${S}`],
    [`forearm_${s}`, `upperarm_${s}`, `lowerarm01.${S}`],
    [`hand_${s}`, `forearm_${s}`, `wrist.${S}`]
  );
  FINGERS.forEach((f, i) => {
    for (let j = 1; j <= 3; j++)
      bones.push([`${f}_0${j}_${s}`, j === 1 ? `hand_${s}` : `${f}_0${j - 1}_${s}`, `finger${i + 1}-${j}.${S}`]);
  });
  bones.push(
    [`thigh_${s}`, 'hips', `upperleg01.${S}`],
    [`shin_${s}`, `thigh_${s}`, `lowerleg01.${S}`],
    [`foot_${s}`, `shin_${s}`, `foot.${S}`],
    [`toe_${s}`, `foot_${s}`, `toe2-1.${S}`]
  );
}
const boneIndex = new Map(bones.map((b, i) => [b[0], i]));
const parentOf = bones.map((b) => (b[1] === null ? -1 : boneIndex.get(b[1])));
const jointVerts = bones.map((b) => skel.joints[skel.bones[b[2]].head]);

// Every MakeHuman bone hands its weights to the nearest ancestor we keep.
const owner = new Map(bones.map((b, i) => [b[2], i]));
for (const s of ['L', 'R']) {
  for (let i = 1; i <= 5; i++) owner.set(`toe${i}-1.${s}`, boneIndex.get(`toe_${s.toLowerCase()}`));
}
const ownerOf = (name) => {
  for (let n = name; n; n = skel.bones[n]?.parent) if (owner.has(n)) return owner.get(n);
  return 0;
};
const boneWeights = Object.entries(JSON.parse(read('rigs/default_weights.mhw')).weights);
const acc = used.map(() => new Map());
for (const [name, list] of boneWeights) {
  const b = ownerOf(name);
  for (const [v, w] of list) {
    const i = newIndex.get(v);
    if (i !== undefined) acc[i].set(b, (acc[i].get(b) ?? 0) + w);
  }
}
const skinJ = new Uint8Array(used.length * 4);
const skinW = new Float32Array(used.length * 4);
acc.forEach((m, i) => {
  const top = [...m].sort((a, b) => b[1] - a[1]).slice(0, 4);
  const sum = top.reduce((a, t) => a + t[1], 0);
  if (!(sum > 0)) throw new Error(`Vertex ${used[i]} has no bone`);
  top.forEach(([b, w], k) => {
    skinJ[i * 4 + k] = b;
    skinW[i * 4 + k] = w / sum;
  });
});

// --- shapes ---
const loadTarget = (file) =>
  read(`targets/${file}.target`)
    .split(/\r?\n/)
    .filter((line) => line && line[0] !== '#')
    .map((line) => line.trim().split(/\s+/).map(Number));
const addTarget = (out, file, w) => {
  for (const [v, ...d] of loadTarget(`macrodetails/${file}`))
    for (let k = 0; k < 3; k++) out[v * 3 + k] += w * d[k];
};
const fullCorner = (g, a, m, w) => {
  const v = Float64Array.from(base);
  for (const r of RACES) addTarget(v, `${r}-${g}-${a}`, 1 / RACES.length);
  addTarget(v, `universal-${g}-${a}-${m}-${w}`, 1);
  return v;
};
const jointsOf = (v) =>
  jointVerts.map((ids) => [0, 1, 2].map((k) => ids.reduce((s, i) => s + v[i * 3 + k], 0) / ids.length));

const corners = [];
for (const g of GENDERS)
  for (const a of AGES)
    for (const m of MUSCLES)
      for (const w of WEIGHTS)
        corners.push({ name: `${g}-${a}-${m.replace('muscle', '')}-${w.replace('weight', '')}`, v: fullCorner(g, a, m, w) });
const REST = ['female-young-average-average', 'male-young-average-average'];
const mean = (list) => list[0].map((_, i) => list.reduce((s, l) => s + l[i], 0) / list.length);
const restFull = mean(corners.filter((c) => REST.includes(c.name)).map((c) => c.v));

// Lower the arms. The angle is the same for every corner, so shapes still blend linearly.
const restJ = jointsOf(restFull);
const armTurn = {};
for (const [s, sign] of [['l', 1], ['r', -1]]) {
  const a = restJ[boneIndex.get(`upperarm_${s}`)];
  const h = restJ[boneIndex.get(`hand_${s}`)];
  const now = Math.atan2(Math.abs(h[0] - a[0]), a[1] - h[1]);
  armTurn[s] = -sign * (now - (ARM_ANGLE * Math.PI) / 180);
}
const armSide = bones.map((_, i) => {
  for (let b = i; b >= 0; b = parentOf[b]) {
    if (bones[b][0] === 'upperarm_l') return 'l';
    if (bones[b][0] === 'upperarm_r') return 'r';
  }
  return null;
});
const turn = (p, c, ang) => {
  const [x, y] = [p[0] - c[0], p[1] - c[1]];
  return [c[0] + x * Math.cos(ang) - y * Math.sin(ang), c[1] + x * Math.sin(ang) + y * Math.cos(ang), p[2]];
};
const finish = (full) => {
  const joints = jointsOf(full);
  const pivot = { l: joints[boneIndex.get('upperarm_l')], r: joints[boneIndex.get('upperarm_r')] };
  const pos = new Float64Array(used.length * 3);
  used.forEach((v, i) => {
    const p = [full[v * 3], full[v * 3 + 1], full[v * 3 + 2]];
    for (let k = 0; k < 4; k++) {
      const w = skinW[i * 4 + k];
      if (!w) continue;
      const s = armSide[skinJ[i * 4 + k]];
      const q = s ? turn(p, pivot[s], armTurn[s]) : p;
      for (let c = 0; c < 3; c++) pos[i * 3 + c] += w * q[c];
    }
  });
  let floor = Infinity;
  for (let i = 1; i < pos.length; i += 3) floor = Math.min(floor, pos[i]);
  const place = (x, k) => (x - (k === 1 ? floor : 0)) * SCALE;
  return {
    pos: pos.map((x, i) => place(x, i % 3)),
    joints: joints.map((p, i) => (armSide[i] ? turn(p, pivot[armSide[i]], armTurn[armSide[i]]) : p).map(place)),
  };
};
const shaped = corners.map((c) => ({ name: c.name, ...finish(c.v) }));
const restShapes = shaped.filter((c) => REST.includes(c.name));
const restPos = mean(restShapes.map((c) => c.pos));
const restJoints = restShapes[0].joints.map((_, b) => mean(restShapes.map((c) => c.joints[b])));

function writeModel(file, model) {
  const { name, bones, parents, tris, skinJ, skinW, restPos, restJoints, shapes, rootRotation } = model;
  const normals = new Float32Array(restPos.length);
  for (let t = 0; t < tris.length; t += 3) {
    const [a, b, c] = [tris[t] * 3, tris[t + 1] * 3, tris[t + 2] * 3];
    const u = [0, 1, 2].map((k) => restPos[b + k] - restPos[a + k]);
    const v = [0, 1, 2].map((k) => restPos[c + k] - restPos[a + k]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    for (const i of [a, b, c]) for (let k = 0; k < 3; k++) normals[i + k] += n[k];
  }
  for (let i = 0; i < normals.length; i += 3) {
    const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    for (let k = 0; k < 3; k++) normals[i + k] /= l;
  }

  const chunks = [];
  let size = 0;
  const bufferViews = [];
  const accessors = [];
  const pushView = (arr, target) => {
    const buf = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    const pad = Buffer.alloc((4 - (buf.length % 4)) % 4);
    bufferViews.push({ buffer: 0, byteOffset: size, byteLength: buf.length, ...(target ? { target } : {}) });
    chunks.push(buf, pad);
    size += buf.length + pad.length;
    return bufferViews.length - 1;
  };
  const push = (arr, type, componentType, { target, ...rest } = {}) => {
    const bufferView = pushView(arr, target);
    const n = { SCALAR: 1, VEC3: 3, VEC4: 4, MAT4: 16 }[type];
    accessors.push({ bufferView, componentType, count: arr.length / n, type, ...rest });
    return accessors.length - 1;
  };
  const pushVec3 = (a) => {
    const f = Float32Array.from(a);
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    f.forEach((x, i) => {
      min[i % 3] = Math.min(min[i % 3], x);
      max[i % 3] = Math.max(max[i % 3], x);
    });
    return push(f, 'VEC3', 5126, { target: 34962, min, max });
  };
  /** Stores only the vertices that move. */
  const pushSparse = (a) => {
    const moved = [];
    for (let i = 0; i < a.length; i += 3)
      if (Math.max(Math.abs(a[i]), Math.abs(a[i + 1]), Math.abs(a[i + 2])) > 1e-6) moved.push(i / 3);
    if (!moved.length) throw new Error(`${file}: a shape moves nothing`);
    const view = (arr) => ({ bufferView: pushView(arr) });
    const min = [0, 0, 0];
    const max = [0, 0, 0];
    const values = Float32Array.from(moved.flatMap((v) => [a[v * 3], a[v * 3 + 1], a[v * 3 + 2]]));
    values.forEach((x, i) => {
      min[i % 3] = Math.min(min[i % 3], x);
      max[i % 3] = Math.max(max[i % 3], x);
    });
    accessors.push({
      componentType: 5126,
      count: a.length / 3,
      type: 'VEC3',
      min,
      max,
      sparse: { count: moved.length, indices: { ...view(Uint16Array.from(moved)), componentType: 5123 }, values: view(values) },
    });
    return accessors.length - 1;
  };
  const primitive = {
    attributes: {
      POSITION: pushVec3(restPos),
      NORMAL: pushVec3(normals),
      JOINTS_0: push(skinJ, 'VEC4', 5121, { target: 34962 }),
      WEIGHTS_0: push(skinW, 'VEC4', 5126, { target: 34962 }),
    },
    indices: push(Uint16Array.from(tris), 'SCALAR', 5123, { target: 34963 }),
    material: 0,
    targets: shapes.map((c) => ({ POSITION: (c.sparse ? pushSparse : pushVec3)(c.pos.map((x, i) => x - restPos[i])) })),
  };
  // Bones have no rest rotation, so an inverse bind matrix is just a shift.
  const ibm = new Float32Array(bones.length * 16);
  restJoints.forEach((p, b) => ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -p[0], -p[1], -p[2], 1], b * 16));
  const round = (x) => Math.round(x * 1e5) / 1e5;
  const FIRST_BONE = 2;
  const gltf = {
    asset: { version: '2.0', generator: 'Ink Studio mannequin builder', copyright: 'MakeHuman base mesh and targets, CC0 1.0' },
    scene: 0,
    scenes: [
      {
        nodes: [0],
        extras: {
          mannequin: {
            axes: { gender: GENDERS, age: AGES, muscle: ['min', 'average', 'max'], weight: ['min', 'average', 'max'] },
            joints: bones,
            restJoints: restJoints.map((p) => p.map(round)),
            jointShifts: Object.fromEntries(
              shapes.map((c) => [c.name, c.joints.map((p, b) => p.map((x, k) => round(x - restJoints[b][k])))])
            ),
          },
        },
      },
    ],
    nodes: [
      { name: `${name}Root`, children: [1, FIRST_BONE], ...(rootRotation ? { rotation: rootRotation } : {}) },
      { name, mesh: 0, skin: 0 },
      ...bones.map((bone, i) => {
        const children = bones.flatMap((_, j) => (parents[j] === i ? [j + FIRST_BONE] : []));
        const q = parents[i] < 0 ? [0, 0, 0] : restJoints[parents[i]];
        return { name: bone, translation: restJoints[i].map((x, k) => x - q[k]), ...(children.length ? { children } : {}) };
      }),
    ],
    meshes: [{ name, primitives: [primitive], weights: shapes.map(() => 0), extras: { targetNames: shapes.map((c) => c.name) } }],
    skins: [{ joints: bones.map((_, i) => i + FIRST_BONE), skeleton: FIRST_BONE, inverseBindMatrices: push(ibm, 'MAT4', 5126) }],
    materials: [{ name: 'Clay', pbrMetallicRoughness: { baseColorFactor: [0.69, 0.72, 0.77, 1], metallicFactor: 0, roughnessFactor: 0.6 } }],
    buffers: [{ byteLength: size }],
    bufferViews,
    accessors,
  };
  let json = Buffer.from(JSON.stringify(gltf));
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const u32 = (...n) => Buffer.from(Uint32Array.from(n).buffer);
  const out = Buffer.concat([
    u32(0x46546c67, 2, 28 + json.length + size, json.length, 0x4e4f534a),
    json,
    u32(size, 0x004e4942),
    ...chunks,
  ]);
  fs.writeFileSync(path.join(outDir, file), out);
  console.log(`${file}: ${restPos.length / 3} vertices, ${bones.length} bones, ${(out.length / 1e6).toFixed(1)} MB`);
}

const boneNames = bones.map((b) => b[0]);
writeModel('mannequin.glb', {
  name: 'Mannequin',
  bones: boneNames,
  parents: parentOf,
  tris,
  skinJ,
  skinW,
  restPos,
  restJoints,
  shapes: shaped,
});

/** Keeps the part of a mesh where `above` is negative and closes the cut with a flat cap. */
function cutMesh(source, above, keep = () => true) {
  // Every new vertex is a mix of old ones, so all shapes and weights are cut the same way
  const mixes = [];
  const seen = new Map();
  const vertex = (key, mix) => {
    if (!seen.has(key)) {
      seen.set(key, mixes.length);
      mixes.push(mix);
    }
    return seen.get(key);
  };
  const out = [];
  const rim = [];
  for (let t = 0; t < source.length; t += 3) {
    const tri = [source[t], source[t + 1], source[t + 2]];
    if (!keep(tri)) continue;
    const poly = [];
    const cut = [];
    for (let e = 0; e < 3; e++) {
      const [a, b] = [tri[e], tri[(e + 1) % 3]];
      const [da, db] = [above(a), above(b)];
      if (da <= 0) poly.push(vertex(`${a}`, [[a, 1]]));
      if (da <= 0 !== db <= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        const w = above(lo) / (above(lo) - above(hi));
        const v = vertex(`${lo}-${hi}`, [[lo, 1 - w], [hi, w]]);
        poly.push(v);
        cut.push(v);
      }
    }
    for (let i = 2; i < poly.length; i++) out.push(poly[0], poly[i - 1], poly[i]);
    // The cut edge runs from the vertex leaving the kept part to the one coming back in
    if (cut.length === 2) rim.push(above(tri[0]) <= 0 ? cut : [cut[1], cut[0]]);
  }
  const capMix = rim.flatMap(([v]) => mixes[v].map(([i, w]) => [i, w / rim.length]));
  const center = vertex('cap', capMix);
  for (const [p, q] of rim) {
    // Own vertices, so the flat cap keeps a hard edge
    out.push(vertex(`cap${q}`, mixes[q]), vertex(`cap${p}`, mixes[p]), center);
  }
  return { mixes, tris: out, vertex, capMix };
}

// --- separate hands: the same mesh cut through the forearm, wrist at the origin, fingers up ---
const CUT_ABOVE_WRIST = 0.07;
/** Turns a hanging hand upright: forearm straight down, fingers up, palm to the viewer. */
function uprightRotation(forearm, side) {
  const s = side === 'l' ? -1 : 1;
  // Half a turn around (1, 0, s) maps (x, y, z) to (s*z, -y, s*x)
  const [x, y, z] = [s * forearm[2], -forearm[1], s * forearm[0]];
  // Then the shortest turn that brings the forearm to (0, -1, 0)
  const l = Math.hypot(z, x, 1 - y);
  const [ax, az, aw] = [z / l, -x / l, (1 - y) / l];
  const h = Math.SQRT1_2;
  return [aw * h, az * h - ax * s * h, aw * s * h, -(ax * h + az * s * h)];
}
function buildHand(side) {
  const handBones = boneNames.filter((n) => n.endsWith(`_${side}`) && /^(forearm|hand|thumb|index|middle|ring|pinky)_/.test(n));
  const toLocal = new Map(handBones.map((n, i) => [boneIndex.get(n), i]));
  const armWeight = (v) => {
    let w = 0;
    for (let k = 0; k < 4; k++) if (toLocal.has(skinJ[v * 4 + k])) w += skinW[v * 4 + k];
    return w;
  };
  const wrist = restJoints[boneIndex.get(`hand_${side}`)];
  const elbow = restJoints[boneIndex.get(`forearm_${side}`)];
  const armLength = Math.hypot(...elbow.map((x, k) => x - wrist[k]));
  const axis = elbow.map((x, k) => (x - wrist[k]) / armLength);
  const above = (v) => axis.reduce((s, a, k) => s + a * (restPos[v * 3 + k] - wrist[k]), 0) - CUT_ABOVE_WRIST;

  const { mixes, tris: handTris } = cutMesh(tris, above, (tri) => tri.every((v) => armWeight(v) >= 0.5));

  const joints = new Uint8Array(mixes.length * 4);
  const weights = new Float32Array(mixes.length * 4);
  mixes.forEach((mix, i) => {
    const sum = new Map();
    for (const [v, w] of mix)
      for (let k = 0; k < 4; k++) {
        const b = toLocal.get(skinJ[v * 4 + k]) ?? 0;
        sum.set(b, (sum.get(b) ?? 0) + w * skinW[v * 4 + k]);
      }
    const top = [...sum].filter((e) => e[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 4);
    const total = top.reduce((a, e) => a + e[1], 0);
    top.forEach(([b, w], k) => {
      joints[i * 4 + k] = b;
      weights[i * 4 + k] = w / total;
    });
  });
  const cutShape = (pos, allJoints) => {
    const o = allJoints[boneIndex.get(`hand_${side}`)];
    return {
      pos: Float64Array.from(mixes.flatMap((mix) => [0, 1, 2].map((k) => mix.reduce((s, [v, w]) => s + w * pos[v * 3 + k], 0) - o[k]))),
      joints: handBones.map((n) => allJoints[boneIndex.get(n)].map((x, k) => x - o[k])),
    };
  };
  const rest = cutShape(restPos, restJoints);
  return {
    name: side === 'l' ? 'LeftHand' : 'RightHand',
    bones: handBones,
    parents: handBones.map((n) => toLocal.get(parentOf[boneIndex.get(n)]) ?? -1),
    tris: handTris,
    skinJ: joints,
    skinW: weights,
    restPos: rest.pos,
    restJoints: rest.joints,
    shapes: shaped.map((c) => ({ name: c.name, ...cutShape(c.pos, c.joints) })),
    rootRotation: uprightRotation(axis, side),
  };
}
writeModel('hand-left.glb', buildHand('l'));
writeModel('hand-right.glb', buildHand('r'));

// --- separate head: cut through the base of the neck, with sculpted eyes, teeth, and face sliders ---
// Slanted like a bust: lower at the collarbones, higher at the nape. In decimeters
const CUT_HEIGHT = 5.95;
const CUT_SLOPE = 0.3;
const CUT_FADE = 0.9;
function buildHead() {
  const headBones = [
    ['bust', -1, 'spine01'],
    ['neck', 0, 'neck01'],
    ['head', 1, 'head'],
    ['eye_l', 2, 'eye.L'],
    ['eye_r', 2, 'eye.R'],
  ];
  const at = (v, k) => restFull[v * 3 + k];
  const below = (v) => CUT_HEIGHT - CUT_SLOPE * at(v, 2) - at(v, 1);
  const isEye = (v) => leftEye.has(v) || rightEye.has(v);
  const skin = faces.filter((f) => !isEye(f[0]));
  const { mixes, tris: headTris, vertex, capMix } = cutMesh([...skin, ...mouthFaces].flatMap(triangulate), below);

  const weightsOf = new Map();
  const headOwner = new Map(headBones.map((b, i) => [b[2], i]));
  for (const [name, list] of boneWeights) {
    let n = name;
    while (n && !headOwner.has(n)) n = skel.bones[n]?.parent;
    const b = headOwner.get(n) ?? 0;
    for (const [v, w] of list) {
      if (!weightsOf.has(v)) weightsOf.set(v, new Map());
      weightsOf.get(v).set(b, (weightsOf.get(v).get(b) ?? 0) + w);
    }
  }
  // Teeth and tongue are helpers without weights: they belong to the head
  const boneMix = mixes.map((mix) => {
    const sum = new Map();
    for (const [v, w] of mix)
      for (const [b, bw] of weightsOf.get(v) ?? [[2, 1]]) sum.set(b, (sum.get(b) ?? 0) + w * bw);
    return sum;
  });

  for (const [eye, bone] of [[leftEye, 3], [rightEye, 4]]) {
    const ball = sculptEye([...eye]);
    const ids = ball.mixes.map((mix, i) => vertex(`eye${bone}-${i}`, mix));
    ids.forEach(() => boneMix.push(new Map([[bone, 1]])));
    headTris.push(...ball.tris.map((i) => ids[i]));
  }

  const joints = new Uint8Array(mixes.length * 4);
  const weights = new Float32Array(mixes.length * 4);
  boneMix.forEach((sum, i) => {
    const top = [...sum].filter((e) => e[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 4);
    const total = top.reduce((a, e) => a + e[1], 0);
    top.forEach(([b, w], k) => {
      joints[i * 4 + k] = b;
      weights[i * 4 + k] = w / total;
    });
  });

  const headJoints = headBones.map((b) => skel.joints[skel.bones[b[2]].head]);
  /** The middle of the cut stays at the origin in every shape, so the head never leaves the floor. */
  const shapeOf = (full) => {
    const mixed = (mix, k) => mix.reduce((s, [v, w]) => s + w * full[v * 3 + k], 0);
    const o = [0, 1, 2].map((k) => mixed(capMix, k));
    return {
      pos: Float64Array.from(mixes.flatMap((mix) => [0, 1, 2].map((k) => (mixed(mix, k) - o[k]) * SCALE))),
      joints: headJoints.map((ids) =>
        [0, 1, 2].map((k) => (ids.reduce((s, i) => s + full[i * 3 + k], 0) / ids.length - o[k]) * SCALE)
      ),
    };
  };
  const rest = shapeOf(restFull);
  const faceShapes = buildFaceShapes(loadTarget, (v) => restFull[v * 3]).map(({ name, deltas }) => {
    const full = Float64Array.from(restFull);
    for (const [v, d] of deltas) {
      // Fade out toward the cut, so it stays flat on the floor when the neck changes
      const fade = Math.min(1, Math.max(0, -below(v) / CUT_FADE));
      for (let k = 0; k < 3; k++) full[v * 3 + k] += fade * d[k];
    }
    return { name, sparse: true, ...shapeOf(full) };
  });
  return {
    name: 'Head',
    bones: headBones.map((b) => b[0]),
    parents: headBones.map((b) => b[1]),
    tris: headTris,
    skinJ: joints,
    skinW: weights,
    restPos: rest.pos,
    restJoints: rest.joints,
    shapes: [...corners.map((c) => ({ name: c.name, ...shapeOf(c.v) })), ...faceShapes],
  };
}

/**
 * A smooth eyeball with a carved iris and pupil, so the gaze reads without any color. Its vertices are
 * mixes of the original eye's, chosen so that moving, scaling, or stretching that eye does the same here.
 */
function sculptEye(ids) {
  const n = ids.length;
  const c = [0, 1, 2].map((k) => ids.reduce((s, v) => s + restFull[v * 3 + k], 0) / n);
  const off = ids.map((v) => [0, 1, 2].map((k) => restFull[v * 3 + k] - c[k]));
  // The eye is symmetric enough to treat its axes as independent
  const spread = [0, 1, 2].map((k) => off.reduce((s, o) => s + o[k] * o[k], 0));
  const half = [0, 1].map((k) => Math.max(...off.map((o) => Math.abs(o[k]))));
  const r = (half[0] + half[1]) / 2;
  const mixOf = (p) => ids.map((v, i) => [v, 1 / n + [0, 1, 2].reduce((s, k) => s + (off[i][k] * p[k]) / spread[k], 0)]);

  // [angle from the front in degrees, distance from the center]
  const rings = [
    [0, 0.5], [9, 0.5], [11.5, 0.7], [12.5, 0.875], [18, 0.9], [25, 0.925], [28, 0.945], [29.5, 0.99], [31, 1],
    [38, 1], [48, 1], [60, 1], [75, 1], [90, 1], [110, 1], [135, 1], [160, 1], [180, 1],
  ];
  const SEGMENTS = 32;
  const eyeMixes = [];
  const eyeTris = [];
  const ringStart = rings.map(([deg, d], i) => {
    const start = eyeMixes.length;
    const a = (deg * Math.PI) / 180;
    const count = i === 0 || i === rings.length - 1 ? 1 : SEGMENTS;
    for (let s = 0; s < count; s++) {
      const t = (s / SEGMENTS) * 2 * Math.PI;
      eyeMixes.push(mixOf([Math.sin(a) * Math.cos(t) * r * d, Math.sin(a) * Math.sin(t) * r * d, Math.cos(a) * r * d]));
    }
    return start;
  });
  for (let i = 0; i + 1 < rings.length; i++) {
    for (let s = 0; s < SEGMENTS; s++) {
      const next = (s + 1) % SEGMENTS;
      const inner = i === 0 ? [ringStart[0], ringStart[0]] : [ringStart[i] + s, ringStart[i] + next];
      const last = i + 2 === rings.length;
      const outer = last ? [ringStart[i + 1], ringStart[i + 1]] : [ringStart[i + 1] + s, ringStart[i + 1] + next];
      if (i > 0) eyeTris.push(inner[0], outer[0], inner[1]);
      if (!last) eyeTris.push(inner[1], outer[0], outer[1]);
    }
  }
  return { mixes: eyeMixes, tris: eyeTris };
}
writeModel('head.glb', buildHead());
