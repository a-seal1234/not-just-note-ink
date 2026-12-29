/**
 * Face slider positions by slider key, -1..1. Sliders at 0 are left out.
 * Paired features have a key per side: `eyeTilt_l` is the face's own left eye.
 */
export type FaceValues = Record<string, number>;

export interface FaceControl {
  id: string;
  /** English name, translated where it is shown */
  label: string;
  /** One slider per side, moved together unless a side is picked */
  paired?: boolean;
  /** Goes from 0 to 100 instead of -100 to 100 */
  oneWay?: boolean;
  /** What the lowest and highest values look like */
  ends?: Ends;
}

type Ends = readonly [string, string];

export interface FaceGroup {
  id: string;
  label: string;
  /** Name under the icon */
  short: string;
  /** Sliders shown first, in this order. The rest are fine-tuning. */
  basic: readonly string[];
  controls: readonly FaceControl[];
}

const NARROW: Ends = ['Narrow', 'Wide'];
const LOW: Ends = ['Low', 'High'];
const SMALL: Ends = ['Small', 'Large'];
const SHORT: Ends = ['Short', 'Long'];
const THIN: Ends = ['Thin', 'Full'];
const FLAT: Ends = ['Flat', 'Deep'];
const BACK: Ends = ['Back', 'Forward'];
const DOWN: Ends = ['Down', 'Up'];
const CLOSE: Ends = ['Close', 'Apart'];
const SMOOTH: Ends = ['Smooth', 'Strong'];
const OPEN: Ends = ['Narrow', 'Open'];

const one = (id: string, label: string, ends?: Ends): FaceControl => ({ id, label, ends });
const amount = (id: string, label: string): FaceControl => ({ id, label, oneWay: true });
const pair = (id: string, label: string, ends?: Ends): FaceControl => ({ id, label, ends, paired: true });
const pairAmount = (id: string, label: string): FaceControl => ({ id, label, paired: true, oneWay: true });

/** Shapes come from tools/mannequin/face.mjs under the same ids. Gaze turns the eye bones instead. */
export const FACE_GROUPS: readonly FaceGroup[] = [
  {
    id: 'head',
    label: 'Head Shape',
    short: 'Head',
    basic: ['headWidth', 'headHeight', 'faceFullness', 'foreheadHeight'],
    controls: [
      one('headWidth', 'Head Width', NARROW),
      one('headHeight', 'Head Height', SHORT),
      one('headDepth', 'Head Depth', FLAT),
      one('headBack', 'Back of Head', FLAT),
      one('faceFullness', 'Face Fullness', THIN),
      amount('faceOval', 'Oval Face'),
      amount('faceRound', 'Round Face'),
      amount('faceSquare', 'Square Face'),
      amount('faceLong', 'Long Face'),
      amount('faceTriangle', 'Triangular Face'),
      amount('faceHeart', 'Heart-Shaped Face'),
      amount('faceDiamond', 'Diamond Face'),
      one('foreheadHeight', 'Forehead Height', LOW),
      one('foreheadSlope', 'Forehead Slope', BACK),
      one('skullLength', 'Elongated Skull', SHORT),
      one('temples', 'Temples', THIN),
    ],
  },
  {
    id: 'brows',
    label: 'Eyebrows',
    short: 'Brows',
    basic: ['browTilt', 'browHeight', 'browRidge'],
    controls: [
      pair('browTilt', 'Brow Tilt', ['Angry', 'Sad']),
      pair('browHeight', 'Brow Height', LOW),
      pair('browRidge', 'Brow Ridge', SMOOTH),
    ],
  },
  {
    id: 'eyes',
    label: 'Eyes',
    short: 'Eyes',
    basic: ['eyeSize', 'eyeTilt', 'eyeOpenMiddle', 'eyeSpacing', 'eyeHeight'],
    controls: [
      pair('eyeSize', 'Eye Size', SMALL),
      pair('eyeTilt', 'Eye Tilt', DOWN),
      pair('eyeSpacing', 'Eye Spacing', CLOSE),
      pair('eyeHeight', 'Eye Height', LOW),
      pair('eyeOpenMiddle', 'Opening, Middle', OPEN),
      pair('eyeOpenInner', 'Opening, Inner', OPEN),
      pair('eyeOpenOuter', 'Opening, Outer', OPEN),
      pair('eyeCornerInner', 'Inner Corner Height', LOW),
      pair('eyeCornerOuter', 'Outer Corner Height', LOW),
      pair('eyeWidthInner', 'Inner Corner Reach', SHORT),
      pair('eyeWidthOuter', 'Outer Corner Reach', SHORT),
      pair('eyeFoldHeight', 'Eyelid Fold Height', LOW),
      pair('eyeFoldTilt', 'Eyelid Fold Tilt', DOWN),
      pair('eyeFoldVolume', 'Eyelid Volume', THIN),
      pair('eyeEpicanthus', 'Epicanthic Fold'),
      pair('eyeBags', 'Eye Bags', SMOOTH),
    ],
  },
  {
    id: 'nose',
    label: 'Nose',
    short: 'Nose',
    basic: ['noseLength', 'noseWidth', 'noseDepth', 'noseTipHeight', 'noseHump'],
    controls: [
      one('noseLength', 'Nose Length', SHORT),
      one('noseWidth', 'Nose Width', NARROW),
      one('noseDepth', 'Nose Projection', FLAT),
      one('noseHeight', 'Nose Position', LOW),
      one('noseVolume', 'Nose Volume', THIN),
      one('noseHump', 'Nose Hump', SMOOTH),
      one('noseCurve', 'Nose Curve', ['Curved In', 'Curved Out']),
      one('noseBridge', 'Nose Bridge'),
      one('noseWidthTop', 'Bridge Width, Top', NARROW),
      one('noseWidthMiddle', 'Bridge Width, Middle', NARROW),
      one('noseWidthBottom', 'Bridge Width, Bottom', NARROW),
      one('noseTipHeight', 'Nose Tip Height', DOWN),
      one('noseTipWidth', 'Nose Tip Width', NARROW),
      one('noseBase', 'Nose Base Height', DOWN),
      one('nostrilWidth', 'Nostril Width', NARROW),
      one('nostrilAngle', 'Nostril Angle', DOWN),
      one('nostrilFlare', 'Nostril Flare', NARROW),
    ],
  },
  {
    id: 'mouth',
    label: 'Mouth',
    short: 'Mouth',
    basic: ['mouthWidth', 'mouthFullness', 'mouthHeight', 'mouthCorners'],
    controls: [
      one('mouthWidth', 'Mouth Width', NARROW),
      one('mouthFullness', 'Lip Fullness', THIN),
      one('mouthHeight', 'Mouth Position', LOW),
      one('mouthDepth', 'Mouth Projection', BACK),
      one('mouthCorners', 'Mouth Corners', DOWN),
      one('upperLipHeight', 'Upper Lip Height', THIN),
      one('upperLipVolume', 'Upper Lip Volume', THIN),
      one('lowerLipHeight', 'Lower Lip Height', THIN),
      one('lowerLipVolume', 'Lower Lip Volume', THIN),
      one('cupidsBow', "Cupid's Bow", SMOOTH),
      one('philtrum', 'Philtrum', SMOOTH),
      one('laughLines', 'Laugh Lines'),
      one('dimples', 'Dimples'),
    ],
  },
  {
    id: 'jaw',
    label: 'Cheeks and Jaw',
    short: 'Jaw',
    basic: ['cheekVolume', 'cheekbones', 'jawDrop', 'chinWidth', 'chinForward', 'chinPointed'],
    controls: [
      pair('cheekbones', 'Cheekbones', SMOOTH),
      pair('cheekVolume', 'Cheek Volume', THIN),
      pair('cheekInner', 'Inner Cheeks', THIN),
      pair('cheekHeight', 'Cheek Height', LOW),
      one('jawAngles', 'Jaw Angles', SMOOTH),
      one('jawDrop', 'Jaw Length', SHORT),
      one('jawForward', 'Jaw Projection', BACK),
      one('chinWidth', 'Chin Width', NARROW),
      one('chinHeight', 'Chin Height', SHORT),
      one('chinForward', 'Chin Projection', BACK),
      amount('chinPointed', 'Pointed Chin'),
      one('chinCleft', 'Chin Cleft', SMOOTH),
    ],
  },
  {
    id: 'ears',
    label: 'Ears',
    short: 'Ears',
    basic: ['earSize', 'earStickOut', 'earPointed'],
    controls: [
      pair('earSize', 'Ear Size', SMALL),
      pair('earLength', 'Ear Length', SHORT),
      pair('earWidth', 'Ear Width', NARROW),
      pair('earHeight', 'Ear Height', LOW),
      pair('earPosition', 'Ear Position', BACK),
      pair('earTilt', 'Ear Tilt', BACK),
      pair('earStickOut', 'Protruding Ears', ['Pressed', 'Sticking Out']),
      pair('earLobe', 'Earlobe', SMALL),
      pair('earPointed', 'Pointed Ears', ['Round', 'Pointed']),
    ],
  },
  {
    id: 'neck',
    label: 'Neck',
    short: 'Neck',
    basic: ['neckWidth', 'neckLength', 'doubleChin'],
    controls: [
      one('neckWidth', 'Neck Width', NARROW),
      one('neckDepth', 'Neck Depth', THIN),
      one('neckLength', 'Neck Length', SHORT),
      one('doubleChin', 'Double Chin'),
    ],
  },
  {
    id: 'expression',
    label: 'Expression',
    short: 'Mood',
    basic: ['exprSmile', 'exprMouthOpen', 'exprEyelids', 'exprBrow'],
    controls: [
      pair('gazeX', 'Look Sideways', ['Left', 'Right']),
      pair('gazeY', 'Look Up or Down', DOWN),
      pair('exprEyelids', 'Close Eyes', ['Wide Open', 'Closed']),
      pairAmount('exprSquint', 'Squint'),
      pair('exprBrow', 'Raise Brows', DOWN),
      pairAmount('exprBrowInner', 'Raise Inner Brows'),
      pairAmount('exprBrowOuter', 'Raise Outer Brows'),
      pairAmount('exprSneer', 'Sneer'),
      amount('exprMouthOpen', 'Open Mouth'),
      one('exprSmile', 'Smile', ['Frown', 'Smile']),
      amount('exprStretch', 'Stretch Mouth'),
      amount('exprPucker', 'Pucker Lips'),
      amount('exprPout', 'Pout'),
      one('exprLipsPart', 'Part Lips', ['Pressed', 'Parted']),
      amount('exprUpperLip', 'Raise Upper Lip'),
    ],
  },
];

/** Whole-face shapes, offered as pictures */
export const FACE_SHAPE_IDS = FACE_GROUPS[0].controls.filter((c) => c.oneWay).map((c) => c.id);

export type FaceSide = 'both' | 'left' | 'right';

export const faceKeys = (control: FaceControl, side: FaceSide = 'both'): string[] => {
  if (!control.paired) return [control.id];
  return [...(side === 'right' ? [] : [`${control.id}_l`]), ...(side === 'left' ? [] : [`${control.id}_r`])];
};

/** Slider position to show. With both sides picked and set differently, it is the middle of the two. */
export const readFace = (face: FaceValues, control: FaceControl, side: FaceSide): number => {
  const keys = faceKeys(control, side);
  return keys.reduce((sum, key) => sum + (face[key] ?? 0), 0) / keys.length;
};

export function writeFace(face: FaceValues, control: FaceControl, side: FaceSide, value: number): FaceValues {
  const next = { ...face };
  for (const key of faceKeys(control, side)) {
    if (value === 0) delete next[key];
    else next[key] = Math.min(1, Math.max(control.oneWay ? 0 : -1, value));
  }
  return next;
}

export function resetFaceGroup(face: FaceValues, group: FaceGroup): FaceValues {
  const next = { ...face };
  for (const control of group.controls) for (const key of faceKeys(control)) delete next[key];
  return next;
}

/** Copies one half of the face to the other, so an asymmetric face can be evened out. */
export function mirrorFace(face: FaceValues, from: 'left' | 'right'): FaceValues {
  const [src, dst] = from === 'left' ? ['_l', '_r'] : ['_r', '_l'];
  const next: FaceValues = {};
  for (const [key, value] of Object.entries(face)) {
    if (key.endsWith(dst)) continue;
    next[key] = value;
    if (key.endsWith(src)) next[key.slice(0, -2) + dst] = value;
  }
  return next;
}

export const isGazeKey = (key: string): boolean => key.startsWith('gaze');

/** Weight of every stored face shape for the given sliders. */
export function faceShapeWeights(face: FaceValues): Map<string, number> {
  const out = new Map<string, number>();
  for (const [key, value] of Object.entries(face)) {
    if (!value || isGazeKey(key)) continue;
    let weight = Math.abs(value);
    if (value > 0 && key.startsWith('exprEyelids')) {
      // Lids of a larger eye have farther to go before they meet
      const side = key.slice(-2);
      weight *=
        1 + 0.22 * Math.max(0, face[`eyeSize${side}`] ?? 0) + 0.25 * Math.max(0, face[`eyeOpenMiddle${side}`] ?? 0);
    }
    out.set(`face:${key}${value < 0 ? '-' : '+'}`, weight);
  }
  return out;
}

/** Sliders that change the skull and neck bones. The rest only move skin, fat, or cartilage. */
const BONE_SLIDERS =
  /^(head|skull|forehead|temples|browRidge|eyeSpacing|eyeHeight|cheekbones|jaw|chin(Width|Height|Forward|Pointed)|neckLength|face(Oval|Round|Square|Long|Triangle|Heart|Diamond))/;

export const boneFace = (face: FaceValues): FaceValues =>
  Object.fromEntries(Object.entries(face).filter(([key]) => BONE_SLIDERS.test(key)));

/** Shapes that move mostly one part of the face, to tell which part a point belongs to */
const PART_PROBES: Array<[group: string, shapes: string[]]> = [
  ['brows', ['browHeight_l-', 'browHeight_r-']],
  ['eyes', ['eyeSize_l+', 'eyeSize_r+', 'eyeHeight_l+', 'eyeHeight_r+']],
  ['nose', ['noseHeight+', 'noseVolume+']],
  ['mouth', ['mouthHeight+', 'mouthWidth+']],
  ['ears', ['earHeight_l+', 'earHeight_r+']],
  ['jaw', ['chinHeight+', 'chinWidth+', 'cheekVolume_l+', 'cheekVolume_r+', 'jawAngles+']],
  ['neck', ['neckDepth+']],
];

/** Slider group for a spot on the head: the part whose shapes move these vertices the most. */
export function faceGroupAt(
  shapes: ReadonlyArray<{ name: string; deltas: ArrayLike<number> }>,
  vertices: readonly number[]
): string {
  /** How far a shape moves the spot, from 0 to 1 where it moves the most */
  const shareOf = (name: string) => {
    const deltas = shapes.find((s) => s.name === `face:${name}`)?.deltas;
    if (!deltas) return 0;
    const moved = (v: number) => Math.hypot(deltas[v * 3], deltas[v * 3 + 1], deltas[v * 3 + 2]);
    let most = 0;
    for (let v = 0; v < deltas.length / 3; v++) most = Math.max(most, moved(v));
    return Math.max(...vertices.map(moved)) / most;
  };
  // A longer neck lifts the whole head, but not the shoulders
  let best = shareOf('neckLength+') < 0.5 ? 'neck' : 'head';
  let bestShare = 0.45;
  for (const [group, names] of PART_PROBES) {
    for (const name of names) {
      const share = shareOf(name);
      if (share > bestShare) {
        best = group;
        bestShare = share;
      }
    }
  }
  return best;
}
