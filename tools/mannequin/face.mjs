// Face sliders of the head model, as sums of MakeHuman's CC0 face targets.
// Each entry is [id, targets at -100, targets at +100, extra strength of the + side]. An empty side means
// the slider starts at 0. In the eye targets, corner1 and push1 are the outer corner, 2 is the inner one.
// `*` in a file name marks a pair: it becomes one slider per side, `id_l` and `id_r`.
// `split:` cuts a symmetric target down the middle to get the two sides.

const both = (path, minus, plus) => [[`${path}-${minus}`], [`${path}-${plus}`]];
const scale = (path) => both(path, 'decr', 'incr');

export const FACE_CONTROLS = [
  ['headWidth', ...scale('head/head-scale-horiz')],
  ['headHeight', ...scale('head/head-scale-vert')],
  ['headDepth', ...scale('head/head-scale-depth')],
  ['headBack', ...scale('head/head-back-scale-depth')],
  ['faceFullness', ...scale('head/head-fat')],
  ['faceOval', [], ['head/head-oval']],
  ['faceRound', [], ['head/head-round']],
  ['faceSquare', [], ['head/head-square']],
  ['faceLong', [], ['head/head-rectangular']],
  ['faceTriangle', [], ['head/head-triangular']],
  ['faceHeart', [], ['head/head-invertedtriangular']],
  ['faceDiamond', [], ['head/head-diamond']],

  ['foreheadHeight', ...scale('forehead/forehead-scale-vert')],
  ['foreheadSlope', ...both('forehead/forehead-trans', 'backward', 'forward')],
  ['skullLength', ...scale('forehead/forehead-nubian')],
  ['temples', ...scale('forehead/forehead-temple')],

  ['browTilt', ...both('split:eyebrows/eyebrows-angle', 'down', 'up')],
  ['browHeight', ...both('split:eyebrows/eyebrows-trans', 'down', 'up')],
  ['browRidge', ...both('split:eyebrows/eyebrows-trans', 'backward', 'forward')],

  ['eyeSize', ...scale('eyes/*-eye-scale'), 2],
  ['eyeTilt', ['eyes/*-eye-corner1-down', 'eyes/*-eye-corner2-up'], ['eyes/*-eye-corner1-up', 'eyes/*-eye-corner2-down']],
  ['eyeSpacing', ...both('eyes/*-eye-trans', 'in', 'out')],
  ['eyeHeight', ...both('eyes/*-eye-trans', 'down', 'up')],
  ['eyeOpenInner', ...scale('eyes/*-eye-height1')],
  ['eyeOpenMiddle', ...scale('eyes/*-eye-height2')],
  ['eyeOpenOuter', ...scale('eyes/*-eye-height3')],
  ['eyeCornerInner', ...both('eyes/*-eye-corner2', 'down', 'up')],
  ['eyeCornerOuter', ...both('eyes/*-eye-corner1', 'down', 'up')],
  ['eyeWidthInner', ...both('eyes/*-eye-push2', 'in', 'out')],
  ['eyeWidthOuter', ...both('eyes/*-eye-push1', 'in', 'out')],
  ['eyeFoldHeight', ...both('eyes/*-eye-eyefold', 'down', 'up')],
  ['eyeFoldTilt', ...both('eyes/*-eye-eyefold-angle', 'down', 'up')],
  ['eyeFoldVolume', ...both('eyes/*-eye-eyefold', 'concave', 'convex')],
  ['eyeEpicanthus', ...both('eyes/*-eye-epicanthus', 'out', 'in')],
  ['eyeBags', ...scale('eyes/*-eye-bag')],

  ['noseLength', ...scale('nose/nose-scale-vert')],
  ['noseWidth', ...scale('nose/nose-scale-horiz')],
  ['noseDepth', ...scale('nose/nose-scale-depth')],
  ['noseHeight', ...both('nose/nose-trans', 'down', 'up')],
  ['noseVolume', ...scale('nose/nose-volume')],
  ['noseHump', ...scale('nose/nose-hump')],
  ['noseCurve', ...both('nose/nose-curve', 'concave', 'convex')],
  ['noseBridge', ...scale('nose/nose-greek')],
  ['noseWidthTop', ...scale('nose/nose-width1')],
  ['noseWidthMiddle', ...scale('nose/nose-width2')],
  ['noseWidthBottom', ...scale('nose/nose-width3')],
  ['noseTipHeight', ...both('nose/nose-point', 'down', 'up')],
  ['noseTipWidth', ...scale('nose/nose-point-width')],
  ['noseBase', ...both('nose/nose-base', 'down', 'up')],
  ['nostrilWidth', ...scale('nose/nose-nostrils-width')],
  ['nostrilAngle', ...both('nose/nose-nostrils-angle', 'down', 'up')],
  ['nostrilFlare', ...scale('nose/nose-flaring')],

  ['mouthWidth', ...scale('mouth/mouth-scale-horiz')],
  ['mouthFullness', ...scale('mouth/mouth-scale-vert')],
  ['mouthDepth', ...both('mouth/mouth-trans', 'backward', 'forward')],
  ['mouthHeight', ...both('mouth/mouth-trans', 'down', 'up')],
  ['mouthCorners', ...both('mouth/mouth-angles', 'down', 'up')],
  ['upperLipHeight', ...scale('mouth/mouth-upperlip-height')],
  ['upperLipVolume', ...scale('mouth/mouth-upperlip-volume')],
  ['lowerLipHeight', ...scale('mouth/mouth-lowerlip-height')],
  ['lowerLipVolume', ...scale('mouth/mouth-lowerlip-volume')],
  ['cupidsBow', ...scale('mouth/mouth-cupidsbow')],
  ['philtrum', ...scale('mouth/mouth-philtrum-volume')],
  ['laughLines', ...both('mouth/mouth-laugh-lines', 'out', 'in')],
  ['dimples', ...both('mouth/mouth-dimples', 'out', 'in')],

  ['cheekbones', ...scale('cheek/*-cheek-bones')],
  ['cheekVolume', ...scale('cheek/*-cheek-volume')],
  ['cheekInner', ...scale('cheek/*-cheek-inner')],
  ['cheekHeight', ...both('cheek/*-cheek-trans', 'down', 'up')],

  ['jawAngles', ...scale('chin/chin-bones')],
  ['jawDrop', ...scale('chin/chin-jaw-drop')],
  ['jawForward', ...scale('chin/chin-prognathism')],
  ['chinWidth', ...scale('chin/chin-width')],
  ['chinHeight', ...scale('chin/chin-height')],
  ['chinForward', ...scale('chin/chin-prominent')],
  ['chinPointed', [], ['chin/chin-triangle']],
  ['chinCleft', ...scale('chin/chin-cleft')],

  ['earSize', ...scale('ears/*-ear-scale')],
  ['earLength', ...scale('ears/*-ear-scale-vert')],
  ['earWidth', ...scale('ears/*-ear-scale-depth')],
  ['earHeight', ...both('ears/*-ear-trans', 'down', 'up')],
  ['earPosition', ...both('ears/*-ear-trans', 'backward', 'forward')],
  ['earTilt', ...both('ears/*-ear-rot', 'backward', 'forward')],
  ['earStickOut', ...scale('ears/*-ear-wing')],
  ['earLobe', ...scale('ears/*-ear-lobe')],
  ['earPointed', ['ears/*-ear-shape-round'], ['ears/*-ear-shape-pointed']],

  ['neckWidth', ...scale('neck/neck-scale-horiz')],
  ['neckDepth', ...scale('neck/neck-scale-depth')],
  ['neckLength', ...scale('neck/neck-scale-vert')],
  ['doubleChin', ...scale('neck/neck-double')],

  ['exprEyelids', ['unit:eye-*-opened-up'], ['unit:eye-*-closure']],
  ['exprSquint', [], ['unit:eye-*-slit']],
  ['exprBrow', ['unit:eyebrows-*-down'], ['unit:eyebrows-*-up']],
  ['exprBrowInner', [], ['unit:eyebrows-*-inner-up']],
  ['exprBrowOuter', [], ['unit:eyebrows-*-extern-up']],
  ['exprSneer', [], ['unit:nose-*-elevation']],
  ['exprMouthOpen', [], ['unit:mouth-open']],
  ['exprSmile', ['unit:mouth-depression'], ['unit:mouth-corner-puller']],
  ['exprStretch', [], ['unit:mouth-retraction']],
  ['exprPucker', [], ['unit:mouth-pursing']],
  ['exprPout', [], ['unit:mouth-protusion']],
  ['exprLipsPart', ['unit:mouth-compression'], ['unit:mouth-part-later']],
  ['exprUpperLip', [], ['unit:mouth-elevation']],
];

const UNIT_RACES = ['african', 'asian', 'caucasian'];
/** Width of the soft seam where a symmetric target is split, in decimeters */
const SEAM = 0.16;

/**
 * Turns the table into morph shapes. `load(file)` returns [vertex, dx, dy, dz] rows, `x(vertex)` its
 * sideways position. Names are `face:<id>+` and `face:<id>-`; deltas are Maps of vertex to [x, y, z].
 */
export function buildFaceShapes(load, x) {
  const sum = (files, side, gain = 1) => {
    const out = new Map();
    const add = (file, w, mask) => {
      for (const [v, ...d] of load(file)) {
        const k = gain * w * (mask ? mask(v) : 1);
        if (!k) continue;
        const at = out.get(v) ?? [0, 0, 0];
        out.set(v, at.map((a, i) => a + k * d[i]));
      }
    };
    for (const file of files) {
      if (file.startsWith('unit:')) {
        const unit = file.slice(5).replace('*', side === 'l' ? 'left' : 'right');
        for (const race of UNIT_RACES) add(`expression/units/${race}/${unit}`, 1 / UNIT_RACES.length);
      } else if (file.startsWith('split:')) {
        const sign = side === 'l' ? 1 : -1;
        add(file.slice(6), 1, (v) => Math.min(1, Math.max(0, 0.5 + (sign * x(v)) / SEAM)));
      } else {
        add(file.replace('*', side), 1);
      }
    }
    return out;
  };
  return FACE_CONTROLS.flatMap(([id, minus, plus, gain]) => {
    const paired = /\*|^split:/.test(plus[0]);
    return (paired ? ['l', 'r'] : ['']).flatMap((side) =>
      [['-', minus], ['+', plus, gain]]
        .filter(([, files]) => files.length)
        .map(([sign, files, strength]) => ({ name: `face:${id}${side && `_${side}`}${sign}`, deltas: sum(files, side, strength) }))
    );
  });
}
