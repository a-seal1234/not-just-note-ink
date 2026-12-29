// Paints a Clip Studio Paint brush pack with the real importer and the real engine, without a
// window, and saves the strokes as pictures. Run `npm run brush-sheet` for the options.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';
import { installBrowserShim } from './browser-shim.mjs';
import { decodePng, encodePng } from './png.mjs';
import { REFERENCE_STROKES, TEST_STROKES, TEST_VIEW, VIEW, toStrokeInput } from './strokes.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const HELP = `Usage: npm run brush-sheet -- <pack.sut|pack.sutg> --out <folder> [options]

  --reference <file.png>  screenshot to put on the left of sheet.png
  --crop <x,y>            top-left corner of the canvas in that screenshot (default 6,90)
  --main <r,g,b>          main color (default 10,57,209)
  --sub <r,g,b>           sub color (default 8,12,104)
  --only <n,n>            paint only these brushes, counted from 1
  --wire <wire.bin>       reuse the pack as an earlier run read it (saves building the app)

Writes to <folder>:
  sheet.png   every brush on one canvas, like the reference screenshot
  tests.png   one row per brush: pressure ramp, full pressure, two crossing strokes
  sheet.json, tests.json   what the engine received`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    reference: { type: 'string' },
    crop: { type: 'string', default: '6,90' },
    main: { type: 'string', default: '10,57,209' },
    sub: { type: 'string', default: '8,12,104' },
    only: { type: 'string' },
    wire: { type: 'string' },
  },
});
if (positionals.length !== 1 || !opt.out) {
  console.error(HELP);
  process.exit(1);
}
const pack = resolve(positionals[0]);
const out = resolve(opt.out);
mkdirSync(out, { recursive: true });
const numbers = (text) => text.split(',').map(Number);
// Without this file next to the example, DX12 falls back to a compiler that needs 13 s per shader.
const dxc = join(ROOT, 'src-tauri/dxc/dxcompiler.dll');
const compiler = existsSync(dxc) ? { INK_ENGINE_DXC_PATH: dxc } : {};
const cargo = (pkg, example, ...args) =>
  execFileSync('cargo', ['run', '-q', '-p', pkg, '--example', example, '--', ...args], {
    cwd: ROOT,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, ...compiler },
  });

const wireFile = opt.wire ? resolve(opt.wire) : join(out, 'wire.bin');
if (!opt.wire) cargo('ink-studio', 'sutg_wire', pack, wireFile);

const textures = [];
installBrowserShim(async (command, payload, options) => {
  if (command === 'native_engine_is_active') return true;
  if (command === 'parse_sut_sqlite' || command === 'parse_sutg_sqlite') {
    return Uint8Array.from(readFileSync(wireFile)).buffer;
  }
  if (command === 'native_engine_upload_brush_texture') {
    const head = options.headers;
    const file = `texture-${textures.length}.${head['x-format'] === 'png' ? 'png' : 'rgba'}`;
    writeFileSync(join(out, file), payload);
    textures.push({
      hash: head['x-hash'],
      kind: head['x-kind'],
      format: head['x-format'],
      width: Number(head['x-width']),
      height: Number(head['x-height']),
      file,
    });
    return null;
  }
  if (command.startsWith('plugin:event|')) return 0;
  throw new Error(`brush-sheet does not answer ${command}`);
});

const vite = await createServer({
  configFile: false,
  root: ROOT,
  appType: 'custom',
  logLevel: 'warn',
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
let brushes;
try {
  const load = (path) => vite.ssrLoadModule(path);
  const { parseSutFile, parseSutgFile } = await load('/src/utils/sutParser.ts');
  const { prepareBrushSettingsForCsp } = await load('/src/utils/brushStorage.ts');
  const { NEUTRAL_BRUSH_DEFAULTS } = await load('/src/utils/brushPresetManager.ts');
  const bridge = await load('/src/utils/nativeEngineBridge.ts');
  if (!(await bridge.initNativeEngineBridge())) throw new Error('the engine bridge stayed off');
  const bytes = Uint8Array.from(readFileSync(pack));
  const parsed = /\.sut$/i.test(pack)
    ? [await parseSutFile(bytes, basename(pack))]
    : (await parseSutgFile(bytes, basename(pack))).brushes;
  const css = (text) => `rgb(${numbers(text).join(', ')})`;
  brushes = [];
  for (const brush of parsed) {
    const settings = { ...NEUTRAL_BRUSH_DEFAULTS, ...(await prepareBrushSettingsForCsp(brush)) };
    const config = await bridge.buildNativeBrushConfigPayload('brush', settings, css(opt.main), css(opt.sub));
    brushes.push({ name: brush.name, warnings: brush.importWarnings, config });
  }
} finally {
  await vite.close();
}

const only = opt.only ? new Set(numbers(opt.only)) : null;
const wanted = brushes.map((brush, i) => ({ ...brush, i })).filter(({ i }) => !only || only.has(i + 1));
const color = numbers(opt.main).map((v) => v / 255);
const px = (v, zoom) => Math.round(v / zoom);

function plan(name, view, strokesOf) {
  const width = px(view.width, view.zoom);
  const height = px(view.height, view.zoom);
  const pictures = wanted.map(({ config, i }) => ({
    out: `${name}-${i + 1}.rgba`,
    config,
    strokes: strokesOf(i).map((s, k) => toStrokeInput(s, view.zoom, color, 1009 * (i + 1) + k)),
  }));
  const file = join(out, `${name}.json`);
  writeFileSync(file, JSON.stringify({ width, height, textures, pictures }, null, 1));
  return { file, width, height, images: () => pictures.map((p) => readFileSync(join(out, p.out))) };
}

const canvas = (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) });
function over(dst, src, width, height, dx, dy) {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const d = ((y + dy) * dst.width + x + dx) * 4;
      const a = src[s + 3] / 255;
      for (let c = 0; c < 3; c++) dst.data[d + c] = src[s + c] * a + dst.data[d + c] * (1 - a);
    }
  }
}
function scaledCrop(img, x0, y0, width, height, zoom) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = Math.min(img.width - 1.001, x0 + x * zoom);
      const sy = Math.min(img.height - 1.001, y0 + y * zoom);
      const [ix, iy] = [Math.floor(sx), Math.floor(sy)];
      const [fx, fy] = [sx - ix, sy - iy];
      for (let c = 0; c < 4; c++) {
        const at = (dx, dy) => img.data[((iy + dy) * img.width + ix + dx) * 4 + c];
        data[(y * width + x) * 4 + c] =
          (at(0, 0) * (1 - fx) + at(1, 0) * fx) * (1 - fy) + (at(0, 1) * (1 - fx) + at(1, 1) * fx) * fy;
      }
    }
  }
  return data;
}
const save = (name, img) => writeFileSync(join(out, name), encodePng(img.width, img.height, img.data));

const sheet = plan('sheet', VIEW, (i) => [REFERENCE_STROKES[i % REFERENCE_STROKES.length]]);
const tests = plan('tests', TEST_VIEW, () => TEST_STROKES);
cargo('ink-engine', 'brush_sheet', sheet.file, tests.file);

const left = opt.reference ? sheet.width : 0;
const page = canvas(left + sheet.width, sheet.height);
if (left) {
  const [x, y] = numbers(opt.crop);
  const shot = scaledCrop(decodePng(readFileSync(opt.reference)), x, y, sheet.width, sheet.height, VIEW.zoom);
  over(page, shot, sheet.width, sheet.height, 0, 0);
}
for (const image of sheet.images()) over(page, image, sheet.width, sheet.height, left, 0);
save('sheet.png', page);

const testImages = tests.images();
const rows = canvas(tests.width, tests.height * testImages.length);
testImages.forEach((image, i) => over(rows, image, tests.width, tests.height, 0, i * tests.height));
save('tests.png', rows);

for (const { name, i, warnings } of wanted) console.log(`${i + 1}. ${name}`, warnings?.length ? warnings : '');
