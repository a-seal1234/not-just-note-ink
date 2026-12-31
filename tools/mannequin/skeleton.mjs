// Builds the bones inside mannequin.glb, the separate hands, and the head, fitted to their joints and skin:
// skeleton.glb, skeleton-hand-left.glb, skeleton-hand-right.glb, and skeleton-head.glb.
// Usage: node tools/mannequin/skeleton.mjs <folder with the unpacked BodyParts3D 4.0 IS-A .obj files> [output folder]
//
// Source: BodyParts3D, (c) The Database Center for Life Science, CC BY 4.0, https://dbarchive.biosciencedbc.jp/en/bodyparts3d/
//
// Every vertex is tied to a few skin vertices of the mannequin (_BIND, _BINDW), so the app can move it with the body sliders.
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { MeshoptSimplifier } from 'three/examples/jsm/libs/meshopt_simplifier.module.js';

const modelsDir = path.join(import.meta.dirname, '../../public/models');
const [objDir, outDir = modelsDir] = process.argv.slice(2);
if (!objDir) throw new Error('Pass the folder with the BodyParts3D .obj files');
await MeshoptSimplifier.ready;

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const clamp = THREE.MathUtils.clamp;
const smooth = (x, a, b) => THREE.MathUtils.smoothstep(x, a, b);
const at = (a, i) => V(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]);
const meanOf = (list) => list.reduce((s, p) => s.add(p), V()).divideScalar(list.length);

// --- the mannequin ---
function readModel(file) {
  const glb = fs.readFileSync(path.join(modelsDir, file));
  const jsonLength = glb.readUInt32LE(12);
  const gltf = JSON.parse(glb.subarray(20, 20 + jsonLength));
  const accessor = (i) => {
    const a = gltf.accessors[i];
    const view = gltf.bufferViews[a.bufferView];
    const T = { 5121: Uint8Array, 5123: Uint16Array, 5126: Float32Array }[a.componentType];
    const n = a.count * { SCALAR: 1, VEC3: 3, VEC4: 4 }[a.type];
    const start = 28 + jsonLength + (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
    return new T(Uint8Array.from(glb.subarray(start, start + n * T.BYTES_PER_ELEMENT)).buffer);
  };
  const prim = gltf.meshes[0].primitives[0];
  const skin = {
    pos: accessor(prim.attributes.POSITION),
    normal: accessor(prim.attributes.NORMAL),
    joints: accessor(prim.attributes.JOINTS_0),
    weights: accessor(prim.attributes.WEIGHTS_0),
    index: accessor(prim.indices),
  };
  const { joints: jointNames, restJoints } = gltf.scenes[0].extras.mannequin;
  const mainJoint = Array.from({ length: skin.pos.length / 3 }, (_, v) => {
    let best = 0;
    for (let k = 1; k < 4; k++) if (skin.weights[v * 4 + k] > skin.weights[v * 4 + best]) best = k;
    return jointNames[skin.joints[v * 4 + best]];
  });
  const parentOf = {};
  gltf.nodes.forEach((n) => (n.children ?? []).forEach((c) => (parentOf[gltf.nodes[c].name] = n.name)));
  /** How far a stored shape moves one vertex. Face shapes keep only the vertices they move. */
  const shapeAt = (name) => {
    const a = gltf.accessors[prim.targets[gltf.meshes[0].extras.targetNames.indexOf(name)].POSITION];
    const base = 28 + jsonLength;
    const moved = new Map();
    for (let i = 0; i < a.sparse.count; i++) {
      const v = glb.readUInt16LE(base + gltf.bufferViews[a.sparse.indices.bufferView].byteOffset + i * 2);
      const at = base + gltf.bufferViews[a.sparse.values.bufferView].byteOffset + i * 12;
      moved.set(v, V(glb.readFloatLE(at), glb.readFloatLE(at + 4), glb.readFloatLE(at + 8)));
    }
    return moved;
  };
  return { skin, jointNames, restJoints, mainJoint, parentOf, shapeAt };
}
const figure = readModel('mannequin.glb');
const { skin, jointNames, restJoints, mainJoint, parentOf } = figure;
const manJoint = Object.fromEntries(jointNames.map((n, i) => [n, V(...restJoints[i])]));
const skinCount = skin.pos.length / 3;
// --- BodyParts3D, turned to meters, Y up, facing +Z ---
const parts = new Map();
function readObj(id) {
  const text = fs.readFileSync(path.join(objDir, `${id}.obj`), 'utf8');
  const seen = new Map();
  const remap = [];
  const pos = [];
  const index = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('v ')) {
      const key = line.slice(2).trim();
      if (!seen.has(key)) {
        const [x, y, z] = key.split(/\s+/).map(Number);
        seen.set(key, pos.length / 3);
        pos.push(x / 1000, z / 1000, -y / 1000);
      }
      remap.push(seen.get(key));
    } else if (line.startsWith('f ')) {
      const f = line.slice(2).trim().split(/\s+/).map((s) => remap[parseInt(s, 10) - 1]);
      for (let i = 2; i < f.length; i++) if (f[0] !== f[i - 1] && f[i - 1] !== f[i] && f[0] !== f[i]) index.push(f[0], f[i - 1], f[i]);
    }
  }
  return { pos: Float32Array.from(pos), index: Uint32Array.from(index) };
}
function compact({ pos, index }) {
  const map = new Map();
  const out = [];
  const idx = Uint32Array.from(index, (v) => {
    if (!map.has(v)) {
      map.set(v, out.length / 3);
      out.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
    }
    return map.get(v);
  });
  return { pos: Float32Array.from(out), index: idx };
}
function simplify(mesh, triangles, error) {
  if (mesh.index.length / 3 <= triangles) return compact(mesh);
  const [index] = MeshoptSimplifier.simplify(mesh.index, mesh.pos, 3, triangles * 3, error);
  return compact({ pos: mesh.pos, index });
}
for (const file of fs.readdirSync(objDir)) {
  if (!file.endsWith('.obj')) continue;
  const fd = fs.openSync(path.join(objDir, file));
  const head = Buffer.alloc(1200);
  fs.readSync(fd, head);
  fs.closeSync(fd);
  parts.set(file.slice(0, -4), /English name : (.*)/.exec(head.toString())?.[1]?.trim() ?? '');
}

const FINGERS = { thumb: 'thumb', 'index finger': 'index', 'middle finger': 'middle', 'ring finger': 'ring', 'little finger': 'pinky' };
const num = (id) => parseInt(id.slice(2), 10);

/** Joint a bone hangs on. 'column' is decided later by height. Null when it isn't a bone we show. */
function boneJoint(id, name) {
  const n = name.toLowerCase();
  if (/tooth/.test(n)) return 'head';
  if (/intervertebral disk/.test(n)) return 'column';
  if (/costal cartilage/.test(n)) return 'chest';
  if (num(id) < 3152 || num(id) > 3395) return null;
  const s = /\bleft\b/.test(n) ? '_l' : '_r';
  for (const [k, f] of Object.entries(FINGERS)) {
    if (!n.includes('phalanx') || !n.includes(k)) continue;
    if (f === 'thumb') return `thumb_0${n.startsWith('proximal') ? 2 : 3}${s}`;
    return `${f}_0${n.startsWith('proximal') ? 1 : n.startsWith('middle') ? 2 : 3}${s}`;
  }
  if (/phalanx/.test(n)) return `toe${s}`;
  if (/first metacarpal/.test(n)) return `thumb_01${s}`;
  if (/metacarpal|capitate|hamate|lunate|pisiform|scaphoid|trapezium|trapezoid|triquetral/.test(n)) return `hand${s}`;
  if (/metatarsal|calcaneus|cuboid|cuneiform|navicular|talus|sesamoid/.test(n)) return `foot${s}`;
  if (/radius|ulna/.test(n)) return `forearm${s}`;
  if (/humerus/.test(n)) return `upperarm${s}`;
  if (/clavicle|scapula/.test(n)) return `clavicle${s}`;
  if (/femur/.test(n)) return `thigh${s}`;
  if (/tibia|fibula|patella/.test(n)) return `shin${s}`;
  if (/hip bone|sacrum|coccy/.test(n)) return 'hips';
  if (/vertebra|atlas|^axis/.test(n)) return 'column';
  if (/ rib$|sternum|manubrium|xiphoid/.test(n)) return 'chest';
  if (/hyoid/.test(n)) return 'neck';
  return 'head';
}
const DETAIL = { finger: 220, hand: 260, big: 2400, mid: 750 };
function boneBudget(name) {
  const n = name.toLowerCase();
  if (/phalanx|carpal|capitate|hamate|lunate|pisiform|scaphoid|trapez|triquetral|cuneiform|sesamoid|tooth/.test(n)) return DETAIL.finger;
  if (/femur|humerus|scapula|hip bone|sacrum|frontal|occipital|temporal|sphenoid|maxilla|mandible|parietal|tibia/.test(n)) return DETAIL.big;
  if (/disk|cartilage|metatarsal|concha|lacrimal|palatine|vomer|ethmoid/.test(n)) return DETAIL.hand;
  return DETAIL.mid;
}

const bones = [];
const detailed = [];
for (const [id, name] of parts) {
  const joint = boneJoint(id, name);
  if (!joint) continue;
  const full = readObj(id);
  bones.push({ id, name, joint, ...simplify(full, boneBudget(name), 0.02) });
  // The separate hands and the head are seen up close
  if (/^(head|neck|column|forearm|hand|thumb|index|middle|ring|pinky)/.test(joint)) {
    detailed.push({ id, name, joint, ...simplify(full, boneBudget(name) * 2.5, 0.01) });
  }
}
const bpSkin = simplify(readObj('FJ2810'), 60000, 0.01);
console.log(`${bones.length} bones`);

// --- landmarks of the source body ---
const bone = (re) => bones.find((b) => re.test(b.name));
const pointsOf = (mesh) => Array.from({ length: mesh.pos.length / 3 }, (_, i) => at(mesh.pos, i));
/** Middle of the part of a bone within `size` of its end that lies farthest along `dir` */
const endOf = (mesh, dir, size) => {
  const pts = pointsOf(mesh);
  const far = Math.max(...pts.map((p) => p.dot(dir)));
  const box = new THREE.Box3().setFromPoints(pts.filter((p) => p.dot(dir) > far - size));
  return box.getCenter(V());
};
const UP = V(0, 1, 0);
const DOWN = V(0, -1, 0);
const src = {};
for (const [side, s] of [['left', '_l'], ['right', '_r']]) {
  const X = side === 'left' ? 1 : -1;
  const b = (n) => bone(new RegExp(`^${n.replace('%', side)}$`, 'i'));
  const humerus = pointsOf(b('% humerus'));
  const top = Math.max(...humerus.map((p) => p.y));
  const head = humerus.filter((p) => p.y > top - 0.04).sort((a, c) => a.x * X - c.x * X);
  src[`upperarm${s}`] = new THREE.Box3().setFromPoints(head.slice(0, Math.ceil(head.length * 0.7))).getCenter(V());
  src[`forearm${s}`] = endOf(b('% humerus'), DOWN, 0.02);
  src[`hand${s}`] = meanOf([...pointsOf(b('% lunate')), ...pointsOf(b('% scaphoid'))]);
  const femur = pointsOf(b('% femur'));
  const femurTop = Math.max(...femur.map((p) => p.y));
  const ball = femur.filter((p) => p.y > femurTop - 0.045).sort((a, c) => a.x * X - c.x * X);
  src[`thigh${s}`] = new THREE.Box3().setFromPoints(ball.slice(0, Math.ceil(ball.length * 0.6))).getCenter(V());
  src[`shin${s}`] = endOf(b('% femur'), DOWN, 0.03);
  src[`foot${s}`] = endOf(b('% talus'), UP, 0.02);
  src[`toe${s}`] = endOf(b(`proximal phalanx of % second toe`), V(0, 0, -1), 0.008);
  const wristDown = src[`hand${s}`].clone().sub(src[`forearm${s}`]).normalize();
  const near = (mesh) => endOf(mesh, wristDown.clone().negate(), 0.007);
  const far = (mesh) => endOf(mesh, wristDown, 0.004);
  src[`thumb_01${s}`] = near(b('% first metacarpal bone'));
  src[`thumb_02${s}`] = near(b('proximal phalanx of % thumb'));
  src[`thumb_03${s}`] = near(b('distal phalanx of % thumb'));
  src[`thumb_04${s}`] = far(b('distal phalanx of % thumb'));
  for (const [long, f] of Object.entries(FINGERS)) {
    if (f === 'thumb') continue;
    ['proximal', 'middle', 'distal'].forEach((p, i) => (src[`${f}_0${i + 1}${s}`] = near(b(`${p} phalanx of % ${long}`))));
    src[`${f}_04${s}`] = far(b(`distal phalanx of % ${long}`));
  }
}
const man = { ...manJoint };
for (const s of ['_l', '_r'])
  for (const f of Object.values(FINGERS)) {
    const from = man[`${f}_03${s}`];
    const dir = from.clone().sub(man[`${f}_02${s}`]).normalize();
    let reach = 0;
    for (let v = 0; v < skinCount; v++) if (mainJoint[v] === `${f}_03${s}`) reach = Math.max(reach, at(skin.pos, v).sub(from).dot(dir));
    man[`${f}_04${s}`] = from.clone().addScaledVector(dir, reach - 0.004);
  }

// --- which joint each source vertex belongs to, by the closest bones ---
const boneCloud = new Map();
const columnJoint = (y) => {
  const t = manY(y);
  return t > man.neck.y ? 'neck' : t > man.chest.y ? 'chest' : t > man.spine.y ? 'spine' : 'hips';
};
// The right one has a stray piece on the other side, so the middle comes from the left one
const leftEye = new THREE.Box3().setFromArray(readObj('FJ1317').pos).getCenter(V());
const bpEye = [leftEye, leftEye.clone().setX(-leftEye.x)];
/** The mannequin's eyeballs are separate small pieces of its mesh */
const manEye = (() => {
  const root = Int32Array.from({ length: skinCount }, (_, i) => i);
  const find = (a) => {
    while (root[a] !== a) a = root[a] = root[root[a]];
    return a;
  };
  for (let t = 0; t < skin.index.length; t += 3) {
    root[find(skin.index[t])] = find(skin.index[t + 1]);
    root[find(skin.index[t + 1])] = find(skin.index[t + 2]);
  }
  const groups = new Map();
  for (let v = 0; v < skinCount; v++) (groups.get(find(v)) ?? groups.set(find(v), []).get(find(v))).push(at(skin.pos, v));
  const balls = [...groups.values()].sort((a, b) => b.length - a.length).slice(1, 3).map((g) => new THREE.Box3().setFromPoints(g).getCenter(V()));
  return balls.sort((a, b) => b.x - a.x);
})();

/** Bottom of the chin: where the front of the profile falls back toward the neck */
function chinY(pos, eye) {
  const bins = [];
  for (let i = 0; i < pos.length; i += 3) {
    if (Math.abs(pos[i]) > 0.012) continue;
    const b = Math.floor((eye.y - pos[i + 1]) / 0.004);
    if (b >= 12 && b < 45) bins[b] = Math.max(bins[b] ?? -Infinity, pos[i + 2]);
  }
  for (let b = 13; b < 45; b++) if (bins[b] === undefined) bins[b] = bins[b - 1] ?? -Infinity;
  // The first big step back below the lips
  let best = 16;
  while (best < 40 && bins[best] - bins[best + 3] < 0.014) best++;
  return eye.y - (best + 1) * 0.004;
}
const topOf = (pos) => pos.reduce((m, y, i) => (i % 3 === 1 ? Math.max(m, y) : m), -Infinity);
const srcEye = meanOf(bpEye.map((p) => p.clone()));
const dstEye = meanOf(manEye.map((p) => p.clone()));
const pair = (o, n) => meanOf([o[`${n}_l`].clone(), o[`${n}_r`].clone()]);
const Y_KNOTS = [
  [pair(src, 'thigh').y, pair(man, 'thigh').y],
  [pair(src, 'upperarm').y, pair(man, 'upperarm').y],
  [chinY(bpSkin.pos, srcEye), chinY(skin.pos, dstEye)],
  [srcEye.y, dstEye.y],
  [topOf(bpSkin.pos), topOf(skin.pos)],
];
console.log('heights (source, mannequin):', Y_KNOTS.map((k) => k.map((x) => x.toFixed(3)).join(' -> ')).join(', '));
function manY(y) {
  let k = 1;
  while (k < Y_KNOTS.length - 1 && y > Y_KNOTS[k][0]) k++;
  const [[a, A], [b, B]] = [Y_KNOTS[k - 1], Y_KNOTS[k]];
  return A + ((y - a) / (b - a)) * (B - A);
}
for (const b of [...bones, ...detailed]) {
  if (b.joint === 'column') b.joint = columnJoint(new THREE.Box3().setFromArray(b.pos).getCenter(V()).y);
  if (/^(atlas|axis)$/i.test(b.name)) b.joint = 'neck';
  if (detailed.includes(b)) continue;
  const cloud = boneCloud.get(b.joint) ?? boneCloud.set(b.joint, []).get(b.joint);
  for (let i = 0; i < b.pos.length; i += 6) cloud.push(b.pos[i], b.pos[i + 1], b.pos[i + 2]);
}
const cloudBox = new Map([...boneCloud].map(([j, c]) => [j, new THREE.Box3().setFromArray(c)]));

/** Smooth weights of the joints whose bones are closest */
function nearWeights(p, side) {
  const found = [];
  for (const [joint, cloud] of boneCloud) {
    if (side && joint.endsWith(side === '_l' ? '_r' : '_l')) continue;
    if (cloudBox.get(joint).distanceToPoint(p) > 0.09) continue;
    let d = Infinity;
    for (let i = 0; i < cloud.length; i += 3) {
      const [x, y, z] = [cloud[i] - p.x, cloud[i + 1] - p.y, cloud[i + 2] - p.z];
      d = Math.min(d, x * x + y * y + z * z);
    }
    found.push([joint, Math.sqrt(d)]);
  }
  if (!found.length) return new Map([['chest', 1]]);
  const raw = found.map(([j, d]) => [j, (d + 0.004) ** -4]);
  return normalized(new Map(raw));
}
function normalized(map, keep = 4) {
  const top = [...map].sort((a, b) => b[1] - a[1]).slice(0, keep).filter((e) => e[1] > 1e-4 * [...map.values()].reduce((a, b) => Math.max(a, b), 0));
  const sum = top.reduce((a, e) => a + e[1], 0);
  return new Map(top.map(([j, w]) => [j, w / sum]));
}
const neighborsOf = (mesh) => {
  const n = Array.from({ length: mesh.pos.length / 3 }, () => new Set());
  for (let t = 0; t < mesh.index.length; t += 3)
    for (let k = 0; k < 3; k++) {
      n[mesh.index[t + k]].add(mesh.index[t + ((k + 1) % 3)]);
      n[mesh.index[t + ((k + 1) % 3)]].add(mesh.index[t + k]);
    }
  return n;
};
// --- moving the source body into the mannequin ---
const square = (v, axis) => v.clone().addScaledVector(axis, -v.dot(axis)).normalize();
function hinge(body, s) {
  const X = V(s === '_l' ? 1 : -1, 0, 0);
  if (body === src) {
    // Across the two bumps above the elbow
    const elbow = src[`forearm${s}`];
    const pts = pointsOf(bone(new RegExp(`^${s === '_l' ? 'left' : 'right'} humerus$`, 'i'))).filter((p) => p.distanceTo(elbow) < 0.035);
    const axis = elbow.clone().sub(src[`upperarm${s}`]).normalize();
    let best = [0, X];
    for (let a = -60; a <= 60; a += 2) {
      const d = square(X, axis).applyAxisAngle(axis, (a * Math.PI) / 180);
      const along = pts.map((p) => p.dot(d));
      const width = Math.max(...along) - Math.min(...along);
      if (width > best[0]) best = [width, d];
    }
    return best[1];
  }
  const upper = body[`forearm${s}`].clone().sub(body[`upperarm${s}`]);
  const lower = body[`hand${s}`].clone().sub(body[`forearm${s}`]);
  const h = upper.cross(lower).normalize();
  return h.dot(X) < 0 ? h.negate() : h;
}
const palmSide = (body, s) => body[`index_01${s}`].clone().sub(body[`pinky_01${s}`]).normalize();

/** Follows one limb bone: `from` and `to` are its joints, `sides` the direction across it at both ends */
function segment(joint, from, to, sidesOf) {
  const frame = (body) => {
    const a = body[from];
    const axis = body[to].clone().sub(a);
    const length = axis.length();
    axis.normalize();
    const [s0, s1] = sidesOf(body).map((d) => square(d, axis));
    let twist = Math.acos(clamp(s0.dot(s1), -1, 1));
    if (s0.clone().cross(s1).dot(axis) < 0) twist = -twist;
    return { a, axis, length, s0, twist };
  };
  const [f, g] = [frame(src), frame(man)];
  const seg = { joint, f, g, across: () => g.length / f.length };
  seg.local = (p, fr) => {
    const d = p.clone().sub(fr.a);
    const along = d.dot(fr.axis) / fr.length;
    return { along, d: d.addScaledVector(fr.axis, -along * fr.length) };
  };
  seg.map = (p) => {
    const { along, d } = seg.local(p, f);
    const t = clamp(along, 0, 1);
    const sa = f.s0.clone().applyAxisAngle(f.axis, f.twist * t);
    const ga = g.s0.clone().applyAxisAngle(g.axis, g.twist * t);
    const [x, z] = [d.dot(sa), d.dot(f.axis.clone().cross(sa))];
    const k = seg.across(t);
    // Past its ends a bone keeps its thickness proportions
    const past = along < 0 ? along * f.length * k : along > 1 ? g.length + (along - 1) * f.length * k : along * g.length;
    return g.a.clone().addScaledVector(g.axis, past).addScaledVector(ga, x * k).addScaledVector(g.axis.clone().cross(ga), z * k);
  };
  return seg;
}
const segments = new Map();
for (const s of ['_l', '_r']) {
  const X = V(s === '_l' ? 1 : -1, 0, 0);
  const add = (joint, to, sides) => segments.set(joint + s, segment(joint + s, joint + s, to + s, sides));
  add('upperarm', 'forearm', (b) => [hinge(b, s), hinge(b, s)]);
  add('forearm', 'hand', (b) => [hinge(b, s), palmSide(b, s)]);
  add('hand', 'middle_01', (b) => [palmSide(b, s), palmSide(b, s)]);
  add('thigh', 'shin', () => [X, X]);
  add('shin', 'foot', () => [X, X]);
  add('foot', 'toe', () => [X, X]);
  for (const f of Object.values(FINGERS)) for (const j of [1, 2, 3]) add(`${f}_0${j}`, `${f}_0${j + 1}`, (b) => [palmSide(b, s), palmSide(b, s)]);
  // The toes keep going the way the foot does
  const foot = segments.get(`foot${s}`);
  segments.set(`toe${s}`, foot);
}

// Thickness of the limbs, measured on both skins
const bpSkinPoints = pointsOf(bpSkin);
const bpSkinJoint = bpSkinPoints.map((p) => [...nearWeights(p, p.x > 0 ? '_l' : '_r')][0][0]);
for (const [joint, seg] of segments) {
  if (/toe/.test(joint)) continue;
  const BINS = /thigh|shin|arm/.test(joint) ? 8 : 1;
  const radii = (list, fr) => {
    const bins = Array.from({ length: BINS }, () => []);
    for (const p of list) {
      const { along, d } = seg.local(p, fr);
      if (along >= 0.02 && along < 1) bins[Math.min(BINS - 1, Math.floor(along * BINS))].push(d.length());
    }
    return bins.map((b) => (b.length > 4 ? b.sort((x, y) => x - y)[b.length >> 1] : null));
  };
  const a = radii(bpSkinPoints.filter((_, i) => bpSkinJoint[i] === joint), seg.f);
  const b = radii(pointsOf(skin).filter((_, i) => mainJoint[i] === joint), seg.g);
  const plain = seg.g.length / seg.f.length;
  let ratio = a.map((r, i) => (r && b[i] ? clamp(b[i] / r, 0.62, 1.15) : null));
  const known = ratio.filter(Boolean);
  const fallback = known.length ? known.reduce((x, y) => x + y, 0) / known.length : plain;
  ratio = ratio.map((r) => r ?? fallback);
  ratio = ratio.map((r, i) => (r * 2 + (ratio[i - 1] ?? r) + (ratio[i + 1] ?? r)) / 4);
  seg.across = (t) => {
    const x = clamp(t * BINS - 0.5, 0, BINS - 1);
    const i = Math.min(BINS - 1, Math.floor(x));
    return ratio[i] + (ratio[Math.min(BINS - 1, i + 1)] - ratio[i]) * (x - i);
  };
  if (joint.endsWith('_l')) console.log(joint, 'length', plain.toFixed(2), 'thickness', ratio.map((r) => r.toFixed(2)).join(' '));
}

// The trunk and head: width and depth at every height
const isArm = (j) => /upperarm|forearm|hand|thumb|index|middle|ring|pinky/.test(j);
function sections(points, jointOf) {
  const out = [];
  points.forEach((p, i) => {
    if (isArm(jointOf[i])) return;
    const b = Math.floor(p.y / 0.02);
    const o = (out[b] ??= { w: 0, front: -Infinity, back: Infinity });
    o.w = Math.max(o.w, Math.abs(p.x));
    if (Math.abs(p.x) < 0.05) {
      o.front = Math.max(o.front, p.z);
      o.back = Math.min(o.back, p.z);
    }
  });
  return (y) => {
    const list = [-1, 0, 1].map((d) => out[Math.floor(y / 0.02) + d]).filter((o) => o && Number.isFinite(o.front) && o.w > 0);
    if (!list.length) return null;
    const avg = (k) => list.reduce((s, o) => s + o[k], 0) / list.length;
    return { w: avg('w'), front: avg('front'), back: avg('back') };
  };
}
const srcSection = sections(bpSkinPoints, bpSkinJoint);
const dstSection = sections(pointsOf(skin), mainJoint);
const shoulderY = Y_KNOTS[1][0];
const shoulderWide = man.upperarm_l.x / src.upperarm_l.x;
const hipWide = man.thigh_l.x / src.thigh_l.x;
const LEVELS = [];
for (let y = Y_KNOTS[0][0] - 0.12; y < Y_KNOTS[2][0] + 0.02; y += 0.02) {
  const [a, b] = [srcSection(y), dstSection(manY(y))];
  const last = LEVELS[LEVELS.length - 1];
  if (!a || !b) continue;
  let w = clamp(b.w / a.w, 0.6, 1.15);
  w += (shoulderWide - w) * smooth(y, shoulderY - 0.12, shoulderY - 0.03) * (1 - smooth(y, shoulderY + 0.03, shoulderY + 0.09));
  w += (hipWide - w) * (1 - smooth(y, Y_KNOTS[0][0], Y_KNOTS[0][0] + 0.1));
  let depth = clamp((b.front - b.back) / (a.front - a.back), 0.65, 1.15);
  if (y < Y_KNOTS[0][0] && last) depth = last.depth; // between the legs there is no front or back
  LEVELS.push({ y, w, depth, a: a.back, b: b.back });
}
const level = (y) => {
  const x = clamp((y - LEVELS[0].y) / 0.02, 0, LEVELS.length - 1);
  let sum = 0;
  const out = { w: 0, depth: 0, a: 0, b: 0 };
  for (let i = Math.max(0, Math.floor(x) - 3); i <= Math.min(LEVELS.length - 1, Math.floor(x) + 4); i++) {
    const g = Math.exp(-((i - x) ** 2) / 3);
    sum += g;
    for (const k in out) out[k] += g * LEVELS[i][k];
  }
  for (const k in out) out[k] /= sum;
  return out;
};
const trunkRaw = (p) => {
  const l = level(p.y);
  return V(p.x * l.w, manY(p.y), l.b + (p.z - l.a) * l.depth);
};
// Hips and shoulders have to land exactly on the mannequin's joints
const anchors = ['upperarm_l', 'upperarm_r', 'thigh_l', 'thigh_r'].map((j) => ({ p: src[j], d: man[j].clone().sub(trunkRaw(src[j])) }));
const trunkMap = (p) => {
  const q = trunkRaw(p);
  for (const { p: c, d } of anchors) q.addScaledVector(d, Math.exp(-p.distanceToSquared(c) / (2 * 0.07 ** 2)));
  return q;
};
const headBox = (points, chin) => new THREE.Box3().setFromPoints(points.filter((p) => p.y > chin + 0.09));
const [hs, hd] = [headBox(bpSkinPoints, Y_KNOTS[2][0]), headBox(pointsOf(skin), Y_KNOTS[2][1])];
const headWide = (hd.max.x - hd.min.x) / (hs.max.x - hs.min.x);
const headDeep = (dstEye.z - hd.min.z) / (srcEye.z - hs.min.z);
console.log('head width', headWide.toFixed(2), 'depth', headDeep.toFixed(2), 'shoulders', shoulderWide.toFixed(2), 'hips', hipWide.toFixed(2));
const headMap = (p) => V((p.x - srcEye.x) * headWide, manY(p.y), dstEye.z + (p.z - srcEye.z) * headDeep);
const moveBy = (joint, p) => (joint === 'head' ? headMap(p) : (segments.get(joint)?.map(p) ?? trunkMap(p)));

// --- keeping everything under the skin ---
const skullWide = Math.max(...pointsOf(skin).filter((p) => p.y > dstEye.y + 0.05).map((p) => Math.abs(p.x)));
const isEar = (v) => mainJoint[v] === 'head' && Math.abs(skin.pos[v * 3]) > skullWide - 0.002 && skin.pos[v * 3 + 1] < dstEye.y + 0.05;
// Nipples and the navel shouldn't leave marks on what lies under them
const cover = { pos: Float32Array.from(skin.pos), index: skin.index };
{
  const near = neighborsOf(skin);
  for (let r = 0; r < 8; r++) {
    const before = Float32Array.from(cover.pos);
    for (let v = 0; v < skinCount; v++) {
      if (!['chest', 'spine', 'hips'].includes(mainJoint[v]) || !near[v].size) continue;
      const avg = [...near[v]].reduce((a, n) => a.add(at(before, n)), V()).divideScalar(near[v].size);
      at(before, v).lerp(avg, 0.6).toArray(cover.pos, v * 3);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(cover.pos, 3));
  g.setIndex([...skin.index]);
  g.computeVertexNormals();
  cover.normal = g.attributes.normal.array;
}
const CELL = 0.03;
const cellOf = (x, y, z) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)},${Math.floor(z / CELL)}`;
const grid = new Map();
for (let v = 0; v < skinCount; v++) {
  if (isEar(v)) continue;
  const key = cellOf(skin.pos[v * 3], skin.pos[v * 3 + 1], skin.pos[v * 3 + 2]);
  (grid.get(key) ?? grid.set(key, []).get(key)).push(v);
}
const kin = (a, b) => a === b || parentOf[a] === b || parentOf[b] === a || (parentOf[a] && parentOf[a] === parentOf[b] && !/_0[123]_|thigh/.test(a));
function nearestSkin(p, joint) {
  let best = null;
  let bestD = Infinity;
  for (let r = 1; r <= 4 && !best; r++)
    for (let x = -r; x <= r; x++)
      for (let y = -r; y <= r; y++)
        for (let z = -r; z <= r; z++)
          for (const v of grid.get(cellOf(p.x + x * CELL, p.y + y * CELL, p.z + z * CELL)) ?? []) {
            if (joint && /hand|_0[123]_/.test(joint) && !kin(mainJoint[v], joint)) continue;
            // The arm and the ribs face each other in the armpit
            if (joint && isArm(mainJoint[v]) !== isArm(joint) && !/clavicle/.test(joint + mainJoint[v])) continue;
            const d = (skin.pos[v * 3] - p.x) ** 2 + (skin.pos[v * 3 + 1] - p.y) ** 2 + (skin.pos[v * 3 + 2] - p.z) ** 2;
            if (d < bestD) [best, bestD] = [v, d];
          }
  return best;
}
const firstJoint = (w) => [...w].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
let pulled = 0;
let deepest = 0;
let worst = '';
function keepInside(mesh, neighbors, inset, rounds) {
  const n = mesh.pos.length / 3;
  let push = Array.from({ length: n }, (_, i) => {
    const p = at(mesh.pos, i);
    const v = nearestSkin(p, firstJoint(mesh.weights[i]));
    if (v === null) return V();
    const normal = at(cover.normal, v);
    const depth = at(cover.pos, v).sub(p).dot(normal);
    if (depth >= inset) return V();
    pulled++;
    if (inset - depth > deepest) [deepest, worst] = [inset - depth, mesh.name];
    return normal.multiplyScalar(Math.max(depth - inset, -0.03));
  });
  for (let r = 0; r < rounds; r++)
    push = push.map((d, i) => {
      if (!neighbors[i].size) return d;
      const avg = [...neighbors[i]].reduce((s, k) => s.add(push[k]), V()).divideScalar(neighbors[i].size);
      return avg.length() > d.length() ? avg.lerp(d, 0.3) : d;
    });
  push.forEach((d, i) => {
    for (let k = 0; k < 3; k++) mesh.pos[i * 3 + k] += d.getComponent(k);
  });
}

for (const b of [...bones, ...detailed]) {
  for (let i = 0; i < b.pos.length / 3; i++) moveBy(b.joint, at(b.pos, i)).toArray(b.pos, i * 3);
  b.weights = Array.from({ length: b.pos.length / 3 }, () => new Map([[b.joint, 1]]));
}
for (const b of [...bones, ...detailed]) keepInside(b, neighborsOf(b), /tooth/i.test(b.name) ? 0 : 0.0025, 12);
console.log(`bones: ${pulled} vertices pulled under the skin, up to ${(deepest * 1000).toFixed(1)} mm (${worst})`);

// --- ties to the skin ---
/** Triangles of the largest connected piece: eyes, teeth, and the cap of a cut don't move like skin does */
function mainPiece({ pos, index }) {
  const root = Int32Array.from({ length: pos.length / 3 }, (_, i) => i);
  const find = (a) => {
    while (root[a] !== a) a = root[a] = root[root[a]];
    return a;
  };
  for (let t = 0; t < index.length; t += 3) {
    root[find(index[t])] = find(index[t + 1]);
    root[find(index[t + 1])] = find(index[t + 2]);
  }
  const size = new Map();
  for (let v = 0; v < root.length; v++) size.set(find(v), (size.get(find(v)) ?? 0) + 1);
  const largest = [...size].sort((a, b) => b[1] - a[1])[0][0];
  return (v) => find(v) === largest;
}
/** Returns a function that ties a point to eight skin vertices of a model. */
function skinTies({ skin, jointNames, mainJoint, parentOf }, density, most, even) {
  const isSkin = mainPiece(skin);
  const related = (a, b) =>
    a === b || parentOf[a] === b || parentOf[b] === a || (parentOf[a] && parentOf[a] === parentOf[b] && !/_0[123]_|thigh/.test(a));
  const controls = new Map();
  for (const joint of jointNames) {
    const own = mainJoint.flatMap((j, v) => (j === joint && isSkin(v) ? [v] : []));
    if (!own.length) continue;
    const size = new THREE.Box3().setFromPoints(own.map((v) => at(skin.pos, v))).getSize(V()).length();
    const count = Math.min(own.length, clamp(Math.round(size * density), 14, most));
    const picked = [own[0]];
    const d = own.map(() => Infinity);
    while (picked.length < count) {
      const last = at(skin.pos, picked[picked.length - 1]);
      own.forEach((v, i) => (d[i] = Math.min(d[i], at(skin.pos, v).distanceToSquared(last))));
      picked.push(own[d.indexOf(Math.max(...d))]);
    }
    controls.set(joint, picked);
  }
  // Weights fade to zero at the ninth vertex, so neighbors move alike
  return (p, joint) => {
    const near = [];
    for (const [j, list] of controls) if (related(j, joint)) for (const v of list) near.push([v, at(skin.pos, v).distanceTo(p)]);
    near.sort((a, b) => a[1] - b[1]);
    const R = near[8][1] * 1.001;
    const raw = near.slice(0, 8).map(([v, d]) => [v, even ? (1 - (d / R) ** 2) ** 2 : ((R - d) / (R * Math.max(d, 0.004))) ** 2]);
    const sum = raw.reduce((a, e) => a + e[1], 0);
    return raw.map(([v, w]) => [v, w / sum]);
  };
}

// --- files ---
/** Weights as bytes that sum to exactly 255 */
const toBytes = (list) => {
  const out = list.map((w) => Math.round(w * 255));
  out[out.indexOf(Math.max(...out))] += 255 - out.reduce((a, b) => a + b, 0);
  return out;
};
/** `offset` is where the model's origin is on the mannequin */
function writeSkeleton(file, model, list, { offset = V(), density = 260, most = 110, even = false, extras = {} } = {}) {
  const jointId = new Map(model.jointNames.map((n, i) => [n, i]));
  const tie = skinTies(model, density, most, even);
  const pos = [];
  const index = [];
  const [joints, weights, b0, b1, w0, w1] = [[], [], [], [], [], []];
  for (const b of list) {
    if (!jointId.has(b.joint)) throw new Error(`${file}: no joint ${b.joint} for ${b.name}`);
    const start = pos.length / 3;
    for (const i of b.index) index.push(start + i);
    for (const point of pointsOf(b)) {
      const p = point.sub(offset);
      pos.push(...p.toArray());
      joints.push(jointId.get(b.joint), 0, 0, 0);
      weights.push(255, 0, 0, 0);
      const ties = tie(p, b.joint);
      const bytes = toBytes(ties.map((x) => x[1]));
      b0.push(...ties.slice(0, 4).map((x) => x[0]));
      b1.push(...ties.slice(4).map((x) => x[0]));
      w0.push(...bytes.slice(0, 4));
      w1.push(...bytes.slice(4));
    }
  }
  if (pos.some((x) => !Number.isFinite(x))) throw new Error(`${file}: broken position`);

  const chunks = [];
  let size = 0;
  const bufferViews = [];
  const accessors = [];
  const push = (arr, type, componentType, more = {}) => {
    const buf = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    const pad = Buffer.alloc((4 - (buf.length % 4)) % 4);
    bufferViews.push({ buffer: 0, byteOffset: size, byteLength: buf.length });
    chunks.push(buf, pad);
    size += buf.length + pad.length;
    accessors.push({ bufferView: bufferViews.length - 1, componentType, count: arr.length / { SCALAR: 1, VEC3: 3, VEC4: 4 }[type], type, ...more });
    return accessors.length - 1;
  };
  const box = new THREE.Box3().setFromArray(pos);
  const primitive = {
    attributes: {
      POSITION: push(Float32Array.from(pos), 'VEC3', 5126, { min: box.min.toArray(), max: box.max.toArray() }),
      JOINTS_0: push(Uint8Array.from(joints), 'VEC4', 5121),
      WEIGHTS_0: push(Uint8Array.from(weights), 'VEC4', 5121, { normalized: true }),
      _BIND0: push(Uint16Array.from(b0), 'VEC4', 5123),
      _BIND1: push(Uint16Array.from(b1), 'VEC4', 5123),
      _BINDW0: push(Uint8Array.from(w0), 'VEC4', 5121, { normalized: true }),
      _BINDW1: push(Uint8Array.from(w1), 'VEC4', 5121, { normalized: true }),
    },
    indices: push(Uint32Array.from(index), 'SCALAR', 5125),
    material: 0,
  };
  let json = Buffer.from(
    JSON.stringify({
      asset: {
        version: '2.0',
        generator: 'Ink Studio skeleton builder',
        copyright: 'BodyParts3D, (c) The Database Center for Life Science, licensed under CC Attribution 4.0 International. Changed: simplified, fitted to a mannequin.',
      },
      scene: 0,
      scenes: [{ nodes: [0], extras: { skeleton: { skinVertices: model.skin.pos.length / 3, ...extras } } }],
      nodes: [{ name: 'Bones', mesh: 0 }],
      meshes: [{ name: 'Bones', primitives: [primitive] }],
      materials: [{ name: 'Bone', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.74, 0.6, 1], metallicFactor: 0, roughnessFactor: 0.6 } }],
      buffers: [{ byteLength: size }],
      bufferViews,
      accessors,
    })
  );
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const u32 = (...n) => Buffer.from(Uint32Array.from(n).buffer);
  const out = Buffer.concat([u32(0x46546c67, 2, 28 + json.length + size, json.length, 0x4e4f534a), json, u32(size, 0x004e4942), ...chunks]);
  fs.writeFileSync(path.join(outDir, file), out);
  console.log(`${file}: ${pos.length / 3} vertices, ${index.length / 3} triangles, ${(out.length / 1e6).toFixed(1)} MB`);
}
writeSkeleton('skeleton.glb', figure, bones);

/** Keeps the part of a bone below a plane and closes the cut. */
function clipBone(mesh, normal, limit) {
  const above = pointsOf(mesh).map((p) => p.dot(normal) - limit);
  const pos = [...mesh.pos];
  const index = [];
  const rim = [];
  const cuts = new Map();
  const cutAt = (a, b) => {
    const key = a < b ? `${a}-${b}` : `${b}-${a}`;
    if (!cuts.has(key)) {
      cuts.set(key, pos.length / 3);
      pos.push(...at(mesh.pos, a).lerp(at(mesh.pos, b), above[a] / (above[a] - above[b])).toArray());
    }
    return cuts.get(key);
  };
  for (let t = 0; t < mesh.index.length; t += 3) {
    const poly = [];
    const cut = [];
    for (let e = 0; e < 3; e++) {
      const [a, b] = [mesh.index[t + e], mesh.index[t + ((e + 1) % 3)]];
      if (above[a] <= 0) poly.push(a);
      if (above[a] <= 0 !== above[b] <= 0) {
        cut.push(cutAt(a, b));
        poly.push(cut[cut.length - 1]);
      }
    }
    for (let i = 2; i < poly.length; i++) index.push(poly[0], poly[i - 1], poly[i]);
    if (cut.length === 2) rim.push(above[mesh.index[t]] <= 0 ? cut : [cut[1], cut[0]]);
  }
  if (rim.length) {
    const center = pos.length / 3;
    pos.push(...meanOf(rim.map(([v]) => at(pos, v))).toArray());
    for (const [p, q] of rim) {
      // Own vertices, so the flat end keeps a hard edge
      const n = pos.length / 3;
      pos.push(...at(pos, q).toArray(), ...at(pos, p).toArray());
      index.push(n, n + 1, center);
    }
  }
  return { ...mesh, ...compact({ pos: Float32Array.from(pos), index: Uint32Array.from(index) }) };
}
for (const [file, s] of [['hand-left', '_l'], ['hand-right', '_r']]) {
  const model = readModel(`${file}.glb`);
  const wrist = man[`hand${s}`];
  const up = man[`forearm${s}`].clone().sub(wrist).normalize();
  const list = detailed
    .filter((b) => b.joint.endsWith(s))
    // The skin ends 7 cm above the wrist
    .map((b) => (b.joint === `forearm${s}` ? clipBone(b, up, wrist.dot(up) + 0.066) : b));
  writeSkeleton(`skeleton-${file}.glb`, model, list, { offset: wrist, density: 400 });
}
{
  const model = readModel('head.glb');
  const offset = man.head.clone().sub(V(...model.restJoints[model.jointNames.indexOf('head')]));
  const isJaw = (b) => /mandible|\blower\b.*tooth/i.test(b.name);
  const all = detailed.filter((b) => b.joint === 'head' || (b.joint === 'neck' && new THREE.Box3().setFromArray(b.pos).min.y > offset.y));
  // The jaw comes last, so the app knows it by where it starts
  const list = [...all.filter((b) => !isJaw(b)), ...all.filter(isJaw)];
  // The inside of the braincase can't be seen, and shows through the thin bone when the head is reshaped
  const vault = list.filter((b) => /frontal bone|parietal|occipital|temporal bone/i.test(b.name));
  const inside = new THREE.Box3().setFromPoints(vault.flatMap(pointsOf)).getCenter(V());
  let hidden = 0;
  for (const b of vault) {
    const index = [];
    for (let t = 0; t < b.index.length; t += 3) {
      const [p, q, o] = [0, 1, 2].map((k) => at(b.pos, b.index[t + k]));
      const normal = q.clone().sub(p).cross(o.clone().sub(p)).normalize();
      const middle = meanOf([p, q, o]);
      const inward = normal.dot(inside.clone().sub(middle).normalize());
      if (middle.y > dstEye.y + 0.025 && inward > 0.2) hidden++;
      else index.push(b.index[t], b.index[t + 1], b.index[t + 2]);
    }
    Object.assign(b, compact({ pos: b.pos, index: Uint32Array.from(index) }));
  }
  console.log(`head: ${hidden} hidden triangles removed from ${vault.map((b) => b.name).join(', ')}`);
  const jawStart = all.filter((b) => !isJaw(b)).reduce((n, b) => n + b.pos.length / 3, 0);
  const points = list.flatMap(pointsOf).map((p) => p.sub(offset));

  // It turns around its two highest points at the back, by as much as the open mouth lowers the chin
  const mandible = list.find((b) => /mandible/i.test(b.name));
  const first = list.slice(0, list.indexOf(mandible)).reduce((n, b) => n + b.pos.length / 3, 0);
  const ids = Array.from({ length: mandible.pos.length / 3 }, (_, i) => first + i);
  const backZ = new THREE.Box3().setFromArray(mandible.pos).min.z - offset.z;
  const hinge = [1, -1].flatMap((X) =>
    ids.filter((v) => points[v].x * X > 0 && points[v].z < backZ + 0.02).sort((a, b) => points[b].y - points[a].y).slice(0, 12)
  );
  const pivot = meanOf(hinge.map((v) => points[v].clone()));
  const chin = ids.filter((v) => Math.abs(points[v].x) < 0.01).reduce((a, v) => (points[v].z - points[v].y > points[a].z - points[a].y ? v : a), ids[0]);
  const isSkin = mainPiece(model.skin);
  const open = model.shapeAt('face:exprMouthOpen+');
  const near = Array.from({ length: model.skin.pos.length / 3 }, (_, v) => v)
    .filter(isSkin)
    .sort((a, b) => at(model.skin.pos, a).distanceToSquared(points[chin]) - at(model.skin.pos, b).distanceToSquared(points[chin]))
    .slice(0, 12);
  const drop = meanOf(near.map((v) => open.get(v)?.clone() ?? V()));
  const angle = drop.length() / points[chin].distanceTo(pivot);
  console.log('jaw opens by', ((angle * 180) / Math.PI).toFixed(1), 'degrees, chin moves', drop.toArray().map((x) => (x * 1000).toFixed(1)).join(' '), 'mm');
  if (!(angle > 0.02 && angle < 0.7)) throw new Error('The jaw would open by a wrong angle');
  writeSkeleton('skeleton-head.glb', model, list, { offset, density: 400, most: 130, even: true, extras: { jaw: { start: jawStart, hinge, angle } } });
}
