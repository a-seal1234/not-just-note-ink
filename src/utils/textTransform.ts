import { TextSettings } from '../types/editor';

/** Shape of a text box: its own units are stretched, then slanted, then turned, around (x, y). */
export type TextTransform = Pick<TextSettings, 'rotation' | 'scaleX' | 'scaleY' | 'skewX'>;

/** Columns (a, b) and (c, d) of a 2D matrix, as in CanvasRenderingContext2D.transform. */
export interface TextMatrix {
  a: number;
  b: number;
  c: number;
  d: number;
}

export interface Vec {
  x: number;
  y: number;
}

export const MIN_TEXT_SCALE = 0.1;
export const MAX_TEXT_SCALE = 20;
export const MAX_TEXT_SKEW = 70;

const rad = (deg: number) => (deg * Math.PI) / 180;
const finite = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

/** Only the values that change the look, so that a plain text stores none of them. */
export function cleanTextTransform(t: TextTransform): TextTransform {
  const out: TextTransform = {};
  const turn = Number((((finite(t.rotation, 0) % 360) + 540) % 360 - 180).toFixed(2));
  const rotation = turn === -180 ? 180 : turn;
  const scaleX = Number(clamp(finite(t.scaleX, 1), MIN_TEXT_SCALE, MAX_TEXT_SCALE).toFixed(3));
  const scaleY = Number(clamp(finite(t.scaleY, 1), MIN_TEXT_SCALE, MAX_TEXT_SCALE).toFixed(3));
  const skewX = Number(clamp(finite(t.skewX, 0), -MAX_TEXT_SKEW, MAX_TEXT_SKEW).toFixed(2));
  if (rotation) out.rotation = rotation;
  if (scaleX !== 1) out.scaleX = scaleX;
  if (scaleY !== 1) out.scaleY = scaleY;
  if (skewX) out.skewX = skewX;
  return out;
}

/** The settings with the given shape in place of their own. */
export function withTextTransform(settings: TextSettings, t: TextTransform): TextSettings {
  const { rotation: _r, scaleX: _x, scaleY: _y, skewX: _k, ...rest } = settings;
  return { ...rest, ...cleanTextTransform(t) };
}

export function textMatrix(t: TextTransform): TextMatrix {
  const cos = Math.cos(rad(t.rotation ?? 0));
  const sin = Math.sin(rad(t.rotation ?? 0));
  const slant = Math.tan(rad(t.skewX ?? 0));
  const sx = t.scaleX ?? 1;
  const sy = t.scaleY ?? 1;
  return { a: cos * sx, b: sin * sx, c: (cos * slant - sin) * sy, d: (sin * slant + cos) * sy };
}

export function applyTextMatrix(m: TextMatrix, x: number, y: number): Vec {
  return { x: m.a * x + m.c * y, y: m.b * x + m.d * y };
}

export function invertTextMatrix(m: TextMatrix, x: number, y: number): Vec {
  const det = m.a * m.d - m.b * m.c;
  return { x: (m.d * x - m.c * y) / det, y: (m.a * y - m.b * x) / det };
}

/** The box around a transformed rectangle, relative to the text origin. */
export function transformedBox(t: TextTransform, x: number, y: number, width: number, height: number) {
  const m = textMatrix(t);
  const points = [
    applyTextMatrix(m, x, y),
    applyTextMatrix(m, x + width, y),
    applyTextMatrix(m, x, y + height),
    applyTextMatrix(m, x + width, y + height),
  ];
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

/** A text box as it was when a handle was picked up. */
export interface TextBox extends TextTransform {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type HandleSide = -1 | 0 | 1;

export interface TextShapeChange {
  x: number;
  y: number;
  transform: TextTransform;
}

/** Puts the box so that its own point (u, v) stays where it was. */
function keepPoint(box: TextBox, transform: TextTransform, u: number, v: number): TextShapeChange {
  const before = applyTextMatrix(textMatrix(box), u, v);
  const after = applyTextMatrix(textMatrix(transform), u, v);
  return {
    x: box.x + before.x - after.x,
    y: box.y + before.y - after.y,
    transform: cleanTextTransform(transform),
  };
}

/** Drags the handle at (hx, hy) by (dx, dy) canvas px; the opposite side stays in place. */
export function stretchText(
  box: TextBox,
  hx: HandleSide,
  hy: HandleSide,
  dx: number,
  dy: number,
  keepRatio = false
): TextShapeChange {
  const local = invertTextMatrix(textMatrix(box), dx, dy);
  // Distance from the fixed side to the handle, in the box's own units
  const spanX = hx * box.width;
  const spanY = hy * box.height;
  let fx = hx ? (spanX + local.x) / spanX : 1;
  let fy = hy ? (spanY + local.y) / spanY : 1;
  if (keepRatio && hx && hy) {
    fx = fy = Math.abs(fx - 1) > Math.abs(fy - 1) ? fx : fy;
  }
  const transform: TextTransform = {
    rotation: box.rotation,
    skewX: box.skewX,
    scaleX: clamp((box.scaleX ?? 1) * fx, MIN_TEXT_SCALE, MAX_TEXT_SCALE),
    scaleY: clamp((box.scaleY ?? 1) * fy, MIN_TEXT_SCALE, MAX_TEXT_SCALE),
  };
  const u = hx === 0 ? box.width / 2 : hx === 1 ? 0 : box.width;
  const v = hy === 0 ? box.height / 2 : hy === 1 ? 0 : box.height;
  return keepPoint(box, transform, u, v);
}

/** Slants the box by dragging its top (hy -1) or bottom (hy 1) side; the other one stays. */
export function slantText(box: TextBox, hy: -1 | 1, dx: number, dy: number): TextShapeChange {
  const turn = rad(box.rotation ?? 0);
  const along = dx * Math.cos(turn) + dy * Math.sin(turn);
  const height = hy * box.height * (box.scaleY ?? 1);
  const slant = Math.tan(rad(box.skewX ?? 0)) + along / height;
  const transform: TextTransform = {
    rotation: box.rotation,
    scaleX: box.scaleX,
    scaleY: box.scaleY,
    skewX: clamp((Math.atan(slant) * 180) / Math.PI, -MAX_TEXT_SKEW, MAX_TEXT_SKEW),
  };
  return keepPoint(box, transform, box.width / 2, hy === 1 ? 0 : box.height);
}

/** Turns the box around its middle as a point at `from` (from the middle) moves by (dx, dy). */
export function turnText(
  box: TextBox,
  from: Vec,
  dx: number,
  dy: number,
  snap = false
): TextShapeChange {
  const delta = Math.atan2(from.y + dy, from.x + dx) - Math.atan2(from.y, from.x);
  let rotation = (box.rotation ?? 0) + (delta * 180) / Math.PI;
  if (snap) rotation = Math.round(rotation / 15) * 15;
  const transform: TextTransform = {
    rotation,
    scaleX: box.scaleX,
    scaleY: box.scaleY,
    skewX: box.skewX,
  };
  return keepPoint(box, transform, box.width / 2, box.height / 2);
}
