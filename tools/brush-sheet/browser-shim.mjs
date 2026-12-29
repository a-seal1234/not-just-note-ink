// The few browser features the brush importer touches: PNG `Image`, a 2D canvas that copies pixels,
// and the Tauri `invoke` channel. Anything else throws, so a gap shows up instead of hiding.
import { decodePng, encodePng } from './png.mjs';

const PNG_URL = 'data:image/png;base64,';

class ShimImage {
  onload = null;
  onerror = null;
  #src = '';
  get src() {
    return this.#src;
  }
  set src(url) {
    this.#src = url;
    queueMicrotask(() => {
      try {
        if (!url.startsWith(PNG_URL)) throw new Error(`not a PNG data URL: ${url.slice(0, 40)}`);
        this.pixels = decodePng(Buffer.from(url.slice(PNG_URL.length), 'base64'));
        this.width = this.naturalWidth = this.pixels.width;
        this.height = this.naturalHeight = this.pixels.height;
      } catch (err) {
        console.warn(`[brush-sheet] ${err.message}`);
        this.onerror?.(err);
        return;
      }
      this.onload?.();
    });
  }
}

function createCanvas() {
  const canvas = { width: 0, height: 0 };
  let pixels = null;
  const own = () => {
    if (pixels?.width !== canvas.width || pixels?.height !== canvas.height) {
      const { width, height } = canvas;
      pixels = { width, height, data: new Uint8ClampedArray(width * height * 4) };
    }
    return pixels;
  };
  const context = {
    drawImage(img, x, y, w = img.width, h = img.height) {
      const dst = own();
      if (x || y || w !== dst.width || h !== dst.height || w !== img.width || h !== img.height) {
        throw new Error('brush-sheet canvas only copies whole images');
      }
      dst.data.set(img.pixels.data);
    },
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    getImageData: () => ({ ...own(), data: own().data.slice() }),
    putImageData: (image) => own().data.set(image.data),
  };
  canvas.getContext = () => context;
  canvas.toDataURL = () =>
    PNG_URL + encodePng(canvas.width, canvas.height, own().data).toString('base64');
  return canvas;
}

export function installBrowserShim(invoke) {
  globalThis.window = globalThis;
  globalThis.Image = ShimImage;
  globalThis.document = {
    createElement(tag) {
      if (tag !== 'canvas') throw new Error(`brush-sheet has no <${tag}>`);
      return createCanvas();
    },
  };
  globalThis.__TAURI_INTERNALS__ = { invoke, transformCallback: () => 0 };
}
