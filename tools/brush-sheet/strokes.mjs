// Hand-traced copies of the strokes in the Clip Studio Paint reference screenshot. Positions are in
// screenshot pixels from the canvas corner; the canvas was shown at 81.2 %. The pen pressure isn't
// known: it is a guess from how each stroke thins and fades.
export const VIEW = { width: 547, height: 770, zoom: 0.812 };

const top = (x, y) => [x / 3, y / 3 + 10];
const bottom = (x, y) => [x / 3, y / 3 + 410];
const trace = (map, flat) => flat.map(([x, y]) => map(x, y));

export const REFERENCE_STROKES = [
  {
    path: trace(top, [
      [400, 195], [235, 350], [410, 240], [205, 415], [405, 292], [200, 485], [400, 335], [170, 555],
      [380, 385], [165, 600], [365, 430], [140, 660], [345, 490], [132, 722], [312, 572], [127, 782],
      [262, 678], [107, 865], [212, 797], [85, 980], [170, 935], [92, 1058], [180, 1005], [75, 1195],
    ]),
    pressure: [0.8, 1, 1, 0.85, 0.7, 0.55, 0.42, 0.33, 0.28, 0.24, 0.2],
  },
  {
    path: trace(top, [
      [650, 240], [585, 330], [670, 270], [570, 420], [650, 400], [550, 500], [630, 520], [560, 620],
      [605, 640], [540, 760], [575, 780], [530, 880], [560, 900], [530, 1010], [545, 1130],
    ]),
    pressure: [0.6, 0.6, 0.55, 0.48, 0.42, 0.38, 0.33, 0.28, 0.12],
  },
  {
    path: trace(top, [
      [1080, 190], [890, 370], [1100, 340], [860, 500], [1060, 500], [910, 640], [1040, 640], [920, 760],
      [1010, 770], [925, 880], [1000, 910], [935, 1020], [975, 1040], [940, 1130],
    ]),
    pressure: [1, 1, 0.95, 0.85, 0.75, 0.65, 0.55, 0.45, 0.35],
    // This brush turns with the pen; the lean is read from the slant of the stroke's ends.
    tilt: [23, -33],
  },
  {
    path: trace(top, [
      [1500, 150], [1400, 240], [1325, 340], [1320, 420], [1400, 420], [1500, 395], [1545, 430],
      [1520, 500], [1430, 610], [1340, 700], [1310, 750], [1350, 790], [1450, 795], [1500, 810],
      [1490, 870], [1430, 970], [1370, 1080],
    ]),
    pressure: [0.4, 0.4, 0.38, 0.36, 0.34, 0.32, 0.3, 0.28, 0.24],
    smooth: true,
  },
  {
    path: trace(bottom, [
      [380, 210], [240, 320], [360, 330], [190, 450], [350, 460], [180, 570], [320, 590], [200, 680],
      [270, 720], [205, 820], [250, 840], [205, 930],
    ]),
    pressure: [1, 1, 1, 0.95, 0.85, 0.75, 0.65, 0.55],
  },
  {
    path: trace(bottom, [
      [870, 260], [760, 340], [880, 330], [740, 420], [850, 460], [760, 540], [800, 610], [770, 650],
      [820, 720], [750, 750], [785, 840], [760, 870], [755, 950],
    ]),
    pressure: [1, 1, 1, 0.9, 0.75, 0.65, 0.6, 0.5, 0.45],
  },
  {
    path: trace(bottom, [
      [1385, 115], [1165, 310], [1365, 215], [1180, 390], [1355, 290], [1195, 470], [1360, 350],
      [1220, 560], [1360, 440], [1215, 680], [1320, 570], [1210, 755], [1295, 715], [1215, 845],
    ]),
    pressure: [1, 0.95, 0.85, 0.75, 0.6, 0.4, 0.3, 0.2, 0.15],
  },
];

/** Same three strokes for every brush: light to full to light, full pressure, and a crossing. */
export const TEST_VIEW = { width: 640, height: 200, zoom: 1 };
export const TEST_STROKES = [
  {
    path: [[50, 60], [130, 45], [210, 70], [290, 60], [370, 45]],
    pressure: [0.05, 0.35, 0.7, 1, 1, 0.7, 0.35, 0.05],
    smooth: true,
  },
  { path: [[50, 145], [370, 145]], pressure: [1, 1] },
  { path: [[460, 40], [600, 160]], pressure: [0.6, 0.6] },
  { path: [[600, 40], [460, 160]], pressure: [0.6, 0.6] },
];

const catmull = (a, b, c, d, t) =>
  0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t ** 3);

/** Pen samples 4 ms and about 4 document pixels apart, as a tablet would send them. */
export function toStrokeInput(stroke, zoom, color, seed) {
  const pts = stroke.path.map(([x, y]) => [x / zoom, y / zoom]);
  const dense = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const at = (k) => pts[Math.max(0, Math.min(pts.length - 1, k))];
    const steps = Math.max(2, Math.round(Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) / 4));
    for (let s = i ? 1 : 0; s <= steps; s++) {
      const t = s / steps;
      // Zigzags round their turns a little, like a hand does.
      const round = (axis) => catmull(at(i - 1)[axis], at(i)[axis], at(i + 1)[axis], at(i + 2)[axis], t);
      const line = (axis) => pts[i][axis] + (pts[i + 1][axis] - pts[i][axis]) * t;
      const mix = stroke.smooth ? 1 : 0.35;
      dense.push([0, 1].map((axis) => line(axis) + (round(axis) - line(axis)) * mix));
    }
  }
  const curve = stroke.pressure;
  const [tiltX, tiltY] = stroke.tilt ?? [0, 0];
  return {
    color,
    seed,
    points: dense.map(([x, y], i) => {
      const at = (i / (dense.length - 1)) * (curve.length - 1);
      const k = Math.min(curve.length - 2, Math.floor(at));
      return { x, y, tiltX, tiltY, pressure: curve[k] + (curve[k + 1] - curve[k]) * (at - k), timestampMs: 1000 + i * 4 };
    }),
  };
}
