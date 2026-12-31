import { describe, expect, it } from 'vitest';
import {
  applyTextMatrix,
  cleanTextTransform,
  slantText,
  stretchText,
  TextBox,
  textMatrix,
  turnText,
} from '../textTransform';
import { DEFAULT_TEXT_SETTINGS, normalizeTextSettings } from '../textSettings';
import { getTextLayerBounds, hitTestTextLayer } from '../vectorLayerRenderer';

const box: TextBox = { x: 100, y: 50, width: 200, height: 40 };

/** Where the point (u, v) of the box lies on the canvas. */
const at = (b: TextBox, u: number, v: number) => {
  const p = applyTextMatrix(textMatrix(b), u, v);
  return { x: b.x + p.x, y: b.y + p.y };
};
const after = (b: TextBox, change: ReturnType<typeof stretchText>): TextBox => ({
  width: b.width,
  height: b.height,
  x: change.x,
  y: change.y,
  ...change.transform,
});
const expectAt = (p: { x: number; y: number }, x: number, y: number) => {
  expect(p.x).toBeCloseTo(x, 0);
  expect(p.y).toBeCloseTo(y, 0);
};

describe('text transform', () => {
  it('stores nothing for a plain text', () => {
    expect(cleanTextTransform({ rotation: 360, scaleX: 1, scaleY: 1, skewX: 0 })).toEqual({});
    expect(normalizeTextSettings({ text: 'a' })).not.toHaveProperty('rotation');
    expect(normalizeTextSettings({ text: 'a', rotation: 30, scaleX: 2 })).toMatchObject({
      rotation: 30,
      scaleX: 2,
    });
  });

  it('stretches one side and keeps the other', () => {
    const next = after(box, stretchText(box, -1, 0, -100, 25));
    expect(next.scaleX).toBeCloseTo(1.5);
    expect(next.scaleY).toBeUndefined();
    expectAt(at(next, 200, 0), 300, 50);
  });

  it('stretches a turned text along its own sides', () => {
    const turned = { ...box, rotation: 90 };
    const next = after(turned, stretchText(turned, 1, 0, 0, 200));
    expect(next.scaleX).toBeCloseTo(2);
    expectAt(at(next, 0, 0), 100, 50);
  });

  it('keeps proportions on a corner when asked', () => {
    const next = after(box, stretchText(box, 1, 1, 200, 4, true));
    expect(next.scaleX).toBeCloseTo(2);
    expect(next.scaleY).toBeCloseTo(2);
  });

  it('slants by the top side', () => {
    const next = after(box, slantText(box, -1, 40, 0));
    expect(next.skewX).toBeCloseTo(-45);
    expectAt(at(next, 0, 0), 140, 50);
    expectAt(at(next, 0, 40), 100, 90);
  });

  it('turns around the middle and snaps', () => {
    const change = turnText(box, { x: 0, y: -50 }, 50, 47, true);
    expect(change.transform.rotation).toBe(90);
    expectAt(at(after(box, change), 100, 20), 200, 70);
  });

  it('hits and measures the text where it lies', () => {
    const plain = { ...DEFAULT_TEXT_SETTINGS, text: 'a long line of text', x: 300, y: 300 };
    const flat = getTextLayerBounds(plain);
    const turned = { ...plain, rotation: 90 };
    const upright = getTextLayerBounds(turned);
    expect(upright.width).toBeCloseTo(flat.height);
    expect(upright.height).toBeCloseTo(flat.width);
    const end = { x: 280, y: 300 + flat.width - 5 };
    expect(hitTestTextLayer(turned, end)).toBe(true);
    expect(hitTestTextLayer(plain, end)).toBe(false);
  });
});
