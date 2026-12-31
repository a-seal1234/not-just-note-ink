/** Codes of the GIF disposal method */
const KEEP = 1;
const CLEAR = 2;

const MAX_CODES = 4096;
const MAX_DELAY = 0xffff;
/** Colors are counted in cells of 4 × 4 × 4 values */
const CELL_BITS = 6;
const CELL_COUNT = 1 << (CELL_BITS * 3);
/** How much more a drawn pixel counts than one that stays from the frame before */
const DRAWN_WEIGHT = 4;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PendingFrame {
  rgba: Uint8Array | Uint8ClampedArray;
  /** 1 for every pixel that this frame draws */
  drawn: Uint8Array;
  rect: Rect;
  /** Hundredths of a second */
  delay: number;
}

const isOpaque = (alpha: number) => alpha >= 128;
const readPixels = (rgba: Uint8Array | Uint8ClampedArray): Uint32Array =>
  rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >> 2)
    : new Uint32Array(rgba.slice().buffer);

/** Colors as 0xBBGGRR, or `null` when there are more than `limit`. Fills `out` with their indices. */
function indexExactColors(
  pixels: Uint32Array,
  drawn: Uint8Array,
  limit: number,
  out: Uint8Array
): number[] | null {
  const slots = new Int16Array(1024).fill(-1);
  const colors: number[] = [];
  let lastColor = -1;
  let lastIndex = 0;
  for (let i = 0; i < pixels.length; i++) {
    if (!drawn[i]) continue;
    const color = pixels[i] & 0xffffff;
    if (color !== lastColor) {
      let slot = Math.imul(color, 0x9e3779b1) >>> 22;
      while (slots[slot] >= 0 && colors[slots[slot]] !== color) slot = (slot + 1) & 1023;
      if (slots[slot] < 0) {
        if (colors.length === limit) return null;
        slots[slot] = colors.length;
        colors.push(color);
      }
      lastColor = color;
      lastIndex = slots[slot];
    }
    out[i] = lastIndex;
  }
  return colors;
}

interface ColorBox {
  start: number;
  end: number;
  /** How much splitting this box can improve the picture */
  error: number;
  axis: 0 | 1 | 2;
  mean: number;
}

/**
 * Splits the color space where the picture has the most colors, then takes the nearest ones. The
 * rest of the picture counts too: a bit of paper that comes into view gets the color of the paper.
 */
class ColorReducer {
  private readonly counts = new Uint32Array(CELL_COUNT);
  private readonly sums = [0, 1, 2].map(() => new Float64Array(CELL_COUNT));
  /** Most frequent color of a cell, with a lower bound for how often it occurs */
  private readonly majors = new Uint32Array(CELL_COUNT);
  private readonly votes = new Uint32Array(CELL_COUNT);
  private readonly nearest = new Uint8Array(CELL_COUNT);

  index(pixels: Uint32Array, drawn: Uint8Array, limit: number, out: Uint8Array): number[] {
    const { counts, sums, majors, votes, nearest } = this;
    const [reds, greens, blues] = sums;
    [counts, ...sums, votes].forEach((list) => list.fill(0));

    const cellOf = (color: number) =>
      ((color >> 2) & 0x3f) | ((color >> 4) & 0xfc0) | ((color >> 6) & 0x3f000);
    for (let i = 0; i < pixels.length; i++) {
      if (!isOpaque(pixels[i] >>> 24)) continue;
      const color = pixels[i] & 0xffffff;
      const cell = cellOf(color);
      const weight = drawn[i] ? DRAWN_WEIGHT : 1;
      counts[cell] += weight;
      reds[cell] += (color & 0xff) * weight;
      greens[cell] += ((color >> 8) & 0xff) * weight;
      blues[cell] += (color >> 16) * weight;
      if (majors[cell] === color) {
        votes[cell] += weight;
      } else if (votes[cell] >= weight) {
        votes[cell] -= weight;
      } else {
        majors[cell] = color;
        votes[cell] = weight - votes[cell];
      }
    }

    const cells: number[] = [];
    for (let cell = 0; cell < CELL_COUNT; cell++) {
      if (counts[cell] === 0) continue;
      cells.push(cell);
      for (const sum of sums) sum[cell] /= counts[cell];
    }

    const measure = (start: number, end: number): ColorBox => {
      const box: ColorBox = { start, end, error: 0, axis: 0, mean: 0 };
      for (const axis of [0, 1, 2] as const) {
        const values = sums[axis];
        let weight = 0;
        let total = 0;
        let squares = 0;
        for (let i = start; i < end; i++) {
          const value = values[cells[i]];
          const count = counts[cells[i]];
          weight += count;
          total += value * count;
          squares += value * value * count;
        }
        const mean = total / weight;
        const error = squares - mean * total;
        if (error > box.error) Object.assign(box, { error, axis, mean });
      }
      return box;
    };

    const boxes = [measure(0, cells.length)];
    while (boxes.length < limit) {
      let worst = 0;
      for (let i = 1; i < boxes.length; i++) if (boxes[i].error > boxes[worst].error) worst = i;
      const { start, end, axis, mean, error } = boxes[worst];
      if (error < 1e-3) break;
      let middle = start;
      for (let i = start; i < end; i++) {
        if (sums[axis][cells[i]] > mean) continue;
        [cells[i], cells[middle]] = [cells[middle], cells[i]];
        middle++;
      }
      if (middle === start || middle === end) {
        boxes[worst].error = 0;
        continue;
      }
      boxes[worst] = measure(start, middle);
      boxes.push(measure(middle, end));
    }

    const colors = boxes.map(({ start, end }) => {
      let weight = 0;
      const total = [0, 0, 0];
      let major = cells[start];
      for (let i = start; i < end; i++) {
        const cell = cells[i];
        weight += counts[cell];
        sums.forEach((sum, axis) => (total[axis] += sum[cell] * counts[cell]));
        if (votes[cell] > votes[major]) major = cell;
      }
      // Paper white and flat fills stay exactly as they are
      if (votes[major] * 2 > weight) return majors[major];
      const [r, g, b] = total.map((sum) => Math.round(sum / weight));
      return r | (g << 8) | (b << 16);
    });

    const palette = colors.map((c) => [c & 0xff, (c >> 8) & 0xff, c >> 16]);
    for (const cell of cells) {
      const r = reds[cell];
      const g = greens[cell];
      const b = blues[cell];
      let best = Infinity;
      for (let i = 0; i < palette.length; i++) {
        const dg = palette[i][1] - g;
        let distance = dg * dg;
        if (distance >= best) continue;
        const dr = palette[i][0] - r;
        const db = palette[i][2] - b;
        distance += dr * dr + db * db;
        if (distance < best) {
          best = distance;
          nearest[cell] = i;
        }
      }
    }
    for (let i = 0; i < pixels.length; i++) {
      if (drawn[i]) out[i] = nearest[cellOf(pixels[i] & 0xffffff)];
    }
    return colors;
  }
}

/** LZW data of a frame, split into the blocks of up to 255 bytes that GIF wants. */
function compress(indices: Uint8Array, stride: number, rect: Rect, colorBits: number): Uint8Array {
  const codeBits = Math.max(2, colorBits);
  const clearCode = 1 << codeBits;
  // Codes never take more than 12 bits, and there are at most as many as pixels plus resets
  const pixelCount = rect.width * rect.height;
  const maxCodes = pixelCount + Math.ceil(pixelCount / (MAX_CODES - 258)) + 3;
  const maxBytes = Math.ceil((maxCodes * 12) / 8);
  const out = new Uint8Array(1 + maxBytes + Math.ceil(maxBytes / 255) + 1);
  out[0] = codeBits;
  let blockStart = 1;
  let pos = 2;
  let bits = 0;
  let bitCount = 0;
  const writeByte = (byte: number) => {
    if (pos - blockStart === 256) {
      out[blockStart] = 255;
      blockStart = pos++;
    }
    out[pos++] = byte;
  };
  let size = codeBits + 1;
  const writeCode = (code: number) => {
    bits |= code << bitCount;
    bitCount += size;
    while (bitCount >= 8) {
      writeByte(bits & 0xff);
      bits >>>= 8;
      bitCount -= 8;
    }
  };

  // Open hash table from (code of the string so far, next index) to the code of both together
  const keys = new Int32Array(1 << 13).fill(-1);
  const codes = new Uint16Array(1 << 13);
  let nextCode = clearCode + 2;
  writeCode(clearCode);
  let prefix = -1;
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let i = y * stride + rect.x, end = i + rect.width; i < end; i++) {
      const index = indices[i];
      if (prefix < 0) {
        prefix = index;
        continue;
      }
      const key = (prefix << 8) | index;
      let slot = Math.imul(key, 0x9e3779b1) >>> 19;
      while (keys[slot] >= 0 && keys[slot] !== key) slot = (slot + 1) & 0x1fff;
      if (keys[slot] === key) {
        prefix = codes[slot];
        continue;
      }
      writeCode(prefix);
      prefix = index;
      if (nextCode === MAX_CODES) {
        writeCode(clearCode);
        keys.fill(-1);
        size = codeBits + 1;
        nextCode = clearCode + 2;
      } else {
        keys[slot] = key;
        codes[slot] = nextCode;
        if (nextCode === 1 << size) size++;
        nextCode++;
      }
    }
  }
  writeCode(prefix);
  // The decoder learns one more code from that last one
  if (nextCode === 1 << size && size < 12) size++;
  writeCode(clearCode + 1);
  if (bitCount > 0) writeByte(bits & 0xff);
  out[blockStart] = pos - blockStart - 1;
  out[pos++] = 0;
  return out.subarray(0, pos);
}

/**
 * Animated GIF. A frame only stores the pixels that changed, with a palette of its own: its exact
 * colors when there are few enough, otherwise the 255 that fit the picture best.
 */
export class GifWriter {
  private readonly parts: Uint8Array<ArrayBuffer>[] = [];
  private readonly reducer = new ColorReducer();
  private readonly indices: Uint8Array;
  /** Waits for the next frame, which can need the picture cleared before it */
  private pending: PendingFrame | null = null;

  constructor(
    private readonly width: number,
    private readonly height: number,
    loop: boolean
  ) {
    this.indices = new Uint8Array(width * height);
    this.write([
      ...Array.from('GIF89a', (c) => c.charCodeAt(0)),
      ...[width & 0xff, width >> 8, height & 0xff, height >> 8, 0x70, 0, 0],
      // Without this block the animation plays once
      ...(loop
        ? [0x21, 0xff, 11, ...Array.from('NETSCAPE2.0', (c) => c.charCodeAt(0)), 3, 1, 0, 0, 0]
        : []),
    ]);
  }

  /** `delay` in hundredths of a second */
  addFrame(rgba: Uint8Array | Uint8ClampedArray, delay: number): void {
    const { width, height, pending } = this;
    const isSame = pending?.rgba === rgba;
    const before = pending && !isSame ? readPixels(pending.rgba) : null;
    const now = readPixels(rgba);
    const drawn = new Uint8Array(width * height);
    let mustClear = false;
    let left = width;
    let right = -1;
    let top = height;
    let bottom = -1;
    if (!isSame) {
      for (let y = 0, i = 0; y < height; y++) {
        for (let x = 0; x < width; x++, i++) {
          const opaque = isOpaque(now[i] >>> 24);
          if (before) {
            const wasOpaque = isOpaque(before[i] >>> 24);
            if (opaque ? wasOpaque && (now[i] ^ before[i]) << 8 === 0 : !wasOpaque) continue;
            if (!opaque) mustClear = true;
          }
          if (opaque) drawn[i] = 1;
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          bottom = y;
        }
      }
    }

    if (pending && right < 0) {
      if (pending.delay + delay <= MAX_DELAY) {
        pending.delay += delay;
        return;
      }
      // Too long for one frame: go on with one that draws nothing
      left = right = top = bottom = 0;
    }
    if (mustClear) {
      for (let i = 0; i < drawn.length; i++) drawn[i] = isOpaque(now[i] >>> 24) ? 1 : 0;
    }
    if (mustClear || !pending) [left, top, right, bottom] = [0, 0, width - 1, height - 1];
    this.flush(mustClear);
    const rect = { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
    this.pending = { rgba, drawn, rect, delay };
  }

  finish(): Blob {
    this.flush(false);
    this.write([0x3b]);
    return new Blob(this.parts, { type: 'image/gif' });
  }

  private write(bytes: ArrayLike<number>): void {
    this.parts.push(Uint8Array.from(bytes));
  }

  private flush(clearAfter: boolean): void {
    const { pending, indices, width, height } = this;
    if (!pending) return;
    const { drawn, delay } = pending;
    // Clearing only affects the area of the frame before it
    const rect = clearAfter ? { x: 0, y: 0, width, height } : pending.rect;
    let hasGaps = false;
    for (let y = rect.y; y < rect.y + rect.height && !hasGaps; y++) {
      const start = y * width + rect.x;
      hasGaps = drawn.subarray(start, start + rect.width).includes(0);
    }

    const pixels = readPixels(pending.rgba);
    const limit = hasGaps ? 255 : 256;
    const colors =
      indexExactColors(pixels, drawn, limit, indices) ??
      this.reducer.index(pixels, drawn, limit, indices);
    const gap = colors.length;
    if (hasGaps) for (let i = 0; i < drawn.length; i++) if (!drawn[i]) indices[i] = gap;

    const colorBits = Math.max(1, Math.ceil(Math.log2(colors.length + (hasGaps ? 1 : 0))));
    const table = new Uint8Array(3 << colorBits);
    colors.forEach((color, i) => table.set([color & 0xff, (color >> 8) & 0xff, color >> 16], i * 3));
    const disposal = clearAfter ? CLEAR : KEEP;
    this.write([
      ...[0x21, 0xf9, 4, (disposal << 2) | (hasGaps ? 1 : 0)],
      ...[delay & 0xff, delay >> 8, hasGaps ? gap : 0, 0],
      0x2c,
      ...[rect.x, rect.y, rect.width, rect.height].flatMap((n) => [n & 0xff, n >> 8]),
      0x80 | (colorBits - 1),
    ]);
    this.write(table);
    this.write(compress(indices, width, rect, colorBits));
    this.pending = null;
  }
}
