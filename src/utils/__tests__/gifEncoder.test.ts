import { describe, expect, it } from 'vitest';
import { GifWriter } from '../gifEncoder';

interface DecodedFrame {
  delay: number;
  rect: number[];
  /** What is on the screen while this frame is shown, as [r, g, b, a] per pixel */
  pixels: Uint8Array;
}

/** Decodes the whole file the way a browser does. */
async function decode(blob: Blob) {
  const file = new Uint8Array(await blob.arrayBuffer());
  const u16 = (at: number) => file[at] | (file[at + 1] << 8);
  expect(String.fromCharCode(...file.subarray(0, 6))).toBe('GIF89a');
  const width = u16(6);
  const height = u16(8);
  const screen = new Uint8Array(width * height * 4);
  const frames: DecodedFrame[] = [];
  let loops = false;
  let control = { disposal: 0, delay: 0, gap: -1 };
  let pos = 13;
  const readBlocks = () => {
    const bytes: number[] = [];
    while (file[pos] > 0) {
      bytes.push(...file.subarray(pos + 1, pos + 1 + file[pos]));
      pos += 1 + file[pos];
    }
    pos++;
    return bytes;
  };

  while (file[pos] !== 0x3b) {
    if (file[pos] === 0x21) {
      const label = file[pos + 1];
      if (label === 0xf9) {
        const flags = file[pos + 3];
        control = { disposal: flags >> 2, delay: u16(pos + 4), gap: flags & 1 ? file[pos + 6] : -1 };
      } else if (label === 0xff) {
        loops = true;
      }
      pos += 2;
      readBlocks();
      continue;
    }
    expect(file[pos]).toBe(0x2c);
    const rect = [1, 3, 5, 7].map((k) => u16(pos + k));
    const [left, top, w, h] = rect;
    const colorCount = 2 << (file[pos + 9] & 7);
    const table = file.subarray(pos + 10, pos + 10 + colorCount * 3);
    pos += 10 + colorCount * 3;
    const codeBits = file[pos++];
    const indices = unpack(readBlocks(), codeBits);
    expect(indices).toHaveLength(w * h);
    indices.forEach((index, i) => {
      if (index === control.gap) return;
      const at = ((top + Math.floor(i / w)) * width + left + (i % w)) * 4;
      screen.set([...table.subarray(index * 3, index * 3 + 3), 255], at);
    });
    frames.push({ delay: control.delay, rect, pixels: screen.slice() });
    if (control.disposal === 2) {
      for (let y = top; y < top + h; y++) {
        screen.fill(0, (y * width + left) * 4, (y * width + left + w) * 4);
      }
    }
  }
  expect(pos).toBe(file.length - 1);
  return { width, height, loops, frames };
}

function unpack(bytes: number[], codeBits: number): number[] {
  const clear = 1 << codeBits;
  const out: number[] = [];
  let table: number[][] = [];
  let size = 0;
  const reset = () => {
    table = Array.from({ length: clear + 2 }, (_, i) => [i]);
    size = codeBits + 1;
  };
  reset();
  let previous: number[] | null = null;
  let bit = 0;
  for (;;) {
    let code = 0;
    for (let i = 0; i < size; i++, bit++) code |= ((bytes[bit >> 3] >> (bit & 7)) & 1) << i;
    if (code === clear) {
      reset();
      previous = null;
      continue;
    }
    if (code === clear + 1) break;
    if (previous && table.length < 4096) {
      const next: number[] = code < table.length ? table[code] : previous;
      table.push([...previous, next[0]]);
      if (table.length === 1 << size && size < 12) size++;
    }
    expect(code).toBeLessThan(table.length);
    previous = table[code];
    for (const index of previous) out.push(index);
  }
  // Nothing may follow the end code but the rest of its byte
  expect(Math.ceil(bit / 8)).toBe(bytes.length);
  return out;
}

type Pixel = [number, number, number, number];
const WHITE: Pixel = [255, 255, 255, 255];
const RED: Pixel = [200, 60, 30, 255];
const NONE: Pixel = [0, 0, 0, 0];

function picture(width: number, height: number, at: (x: number, y: number) => Pixel) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgba.set(at(x, y), (y * width + x) * 4);
  }
  return rgba;
}

/** Repeatable noise */
function random(seed: number) {
  let state = seed;
  return () => ((state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 8) & 0xff;
}

describe('GIF encoder', () => {
  it('keeps the exact colors and compresses flat areas', async () => {
    const drawing = picture(300, 200, (x, y) => (x > 50 && x < 120 && y > 40 && y < 90 ? RED : WHITE));
    const gif = new GifWriter(300, 200, true);
    gif.addFrame(drawing, 8);
    const blob = gif.finish();
    const { width, height, loops, frames } = await decode(blob);
    expect([width, height, loops, frames.length]).toEqual([300, 200, true, 1]);
    expect(frames[0].pixels).toEqual(drawing);
    expect(blob.size).toBeLessThan(2000);
  });

  it('keeps up to 256 colors exactly, also through many table resets', async () => {
    const next = random(1);
    const noise = picture(200, 150, () => {
      const v = next();
      return [v, 255 - v, (v * 7) & 0xff, 255];
    });
    const gif = new GifWriter(200, 150, false);
    gif.addFrame(noise, 8);
    const { loops, frames } = await decode(gif.finish());
    expect(loops).toBe(false);
    expect(frames[0].pixels).toEqual(noise);
  });

  it('stays close to a picture with more colors and keeps its paper white', async () => {
    const painting = picture(256, 128, (x, y) => (x < 64 ? WHITE : [x, y * 2, 255 - x, 255]));
    const gif = new GifWriter(256, 128, true);
    gif.addFrame(painting, 8);
    const [{ pixels }] = (await decode(gif.finish())).frames;
    expect([...pixels.subarray(0, 4)]).toEqual(WHITE);
    let worst = 0;
    let sum = 0;
    for (let i = 0; i < pixels.length; i++) {
      const error = Math.abs(pixels[i] - painting[i]);
      worst = Math.max(worst, error);
      sum += error;
    }
    expect(worst).toBeLessThan(24);
    expect(sum / pixels.length).toBeLessThan(4);
  });

  it('gives paper that comes into view the color of the paper', async () => {
    // A pale figure in many shades of almost white moves by one pixel over the paper
    const next = random(3);
    const shades = Array.from({ length: 60 * 100 * 3 }, () => 248 + (next() & 7));
    const at = (left: number) =>
      picture(120, 100, (x, y) => {
        const i = (y * 60 + x - left) * 3;
        return x >= left && x < left + 60 ? [shades[i], shades[i + 1], shades[i + 2], 255] : WHITE;
      });
    const pictures = [at(10), at(11), at(12)];
    const gif = new GifWriter(120, 100, true);
    for (const rgba of pictures) gif.addFrame(rgba, 8);
    const { frames } = await decode(gif.finish());
    frames.forEach(({ pixels }, f) => {
      for (let i = 0; i < pixels.length; i += 4) {
        const color = pictures[f].subarray(i, i + 3);
        if (color[0] + color[1] + color[2] !== 765) continue;
        expect(pixels[i] + pixels[i + 1] + pixels[i + 2]).toBe(765);
      }
    });
  });

  it('stores only what changed and shows a held picture longer', async () => {
    const at = (left: number) =>
      picture(100, 80, (x, y) => (x >= left && x < left + 10 && y >= 20 && y < 30 ? RED : WHITE));
    const [first, second] = [at(10), at(15)];
    const gif = new GifWriter(100, 80, true);
    gif.addFrame(first, 8);
    gif.addFrame(first, 9);
    gif.addFrame(first.slice(), 8);
    gif.addFrame(second, 8);
    const { frames } = await decode(gif.finish());
    expect(frames.map((f) => [f.delay, f.rect])).toEqual([
      [25, [0, 0, 100, 80]],
      [8, [10, 20, 15, 10]],
    ]);
    expect(frames[0].pixels).toEqual(first);
    expect(frames[1].pixels).toEqual(second);
  });

  it('splits a frame that is longer than GIF can store', async () => {
    const paper = picture(4, 4, () => WHITE);
    const gif = new GifWriter(4, 4, true);
    for (let i = 0; i < 3; i++) gif.addFrame(paper, 30000);
    const { frames } = await decode(gif.finish());
    expect(frames.map((f) => f.delay)).toEqual([60000, 30000]);
    expect(frames[1].pixels).toEqual(paper);
  });

  it('clears what disappears from a transparent picture', async () => {
    const dot = (at: number, color = RED) =>
      picture(20, 10, (x, y) => (y === 5 && x >= at && x < at + 4 ? color : NONE));
    // Appears, grows, moves away, disappears, comes back
    const both = picture(20, 10, (x, y) => (y >= 5 && y < 7 && x >= 2 && x < 9 ? RED : NONE));
    const pictures = [dot(2), both, dot(12, WHITE), dot(30), dot(3)];
    const gif = new GifWriter(20, 10, true);
    for (const rgba of pictures) gif.addFrame(rgba, 8);
    const { frames } = await decode(gif.finish());
    expect(frames.map((f) => f.pixels)).toEqual(pictures);
  });
});
