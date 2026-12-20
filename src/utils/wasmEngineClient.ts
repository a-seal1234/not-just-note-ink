/**
 * TASK-208 — WASM engine client: owns the `ink-wasm` pkg lifecycle (load, init,
 * tick loop, command dispatch, packed sample pushes).
 *
 * The pkg is copied to `src/wasm-pkg/` by the `build:wasm:web` script and imported
 * as a real Vite module (the documented wasm-bindgen `--target web` + Vite pattern:
 * the glue's `import.meta.url` resolves the `.wasm` sibling asset in dev and build).
 * StrictMode-safe: `initWasmEngine` is idempotent and single-flight.
 */

/** wasm-bindgen module surface used by the client (phase-A + phase-B bindings). */
export interface InkWasmModule {
  /** wasm-bindgen `--target web` default init (instantiates the wasm module). */
  default?: (input?: unknown) => Promise<void>;
  init_app(canvas: HTMLCanvasElement, config: unknown): Promise<unknown>;
  tick(): boolean;
  dispatch_command(cmd: string, args: unknown): unknown;
  push_pen_samples_f32(buf: Float32Array): boolean;
  push_touch_samples_f32(buf: Float32Array): boolean;
  /** Zero-copy bake/raster ingest (Uint8Array borrowed as &[u8] in wasm). */
  ingest_dirty_rect(
    docId: string,
    layerId: string,
    x: number,
    y: number,
    width: number,
    height: number,
    isMask: boolean,
    recordHistory: boolean,
    actionType: string,
    label: string,
    peerId: string | null,
    strokeId: string | null,
    bytes: Uint8Array,
  ): unknown;
  /** Zero-copy decoupled `PdfLinked` quad upload (PR 6). */
  set_layer_quad(
    docId: string,
    layerId: string,
    slot: string,
    rectX: number,
    rectY: number,
    rectW: number,
    rectH: number,
    width: number,
    height: number,
    bytes: Uint8Array,
  ): unknown;
  clear_layer_quad(
    docId: string,
    layerId: string,
    slot: string | null,
  ): unknown;
  /**
   * TASK-210 — serialize an open document to `.ink` v2 ZIP bytes. Synchronous
   * wasm-bindgen call returning a fresh Uint8Array (Vec<u8> conversion).
   */
  serialize_ink(docId: string): Uint8Array;
  /**
   * TASK-210 — open `.ink` v2 ZIP bytes into the engine. `bytes` is borrowed as
   * &[u8]; returns the OpenNativeDocumentResult-shaped JSON object.
   */
  open_ink_bytes(
    docId: string,
    fileName: string,
    maxHistorySteps: number | null,
    bytes: Uint8Array,
  ): unknown;
}

let mod: InkWasmModule | null = null;
let initialized = false;
let initInFlight: Promise<void> | null = null;
let initError: string | null = null;
let ticking = false;

/** Load + instantiate the wasm pkg (idempotent). */
export async function loadInkWasm(): Promise<InkWasmModule> {
  if (mod) return mod;
  // @ts-ignore — generated wasm-bindgen glue (copied to src/wasm-pkg by build:wasm:web).
  const m = (await import('../wasm-pkg/ink_wasm.js')) as InkWasmModule;
  if (typeof m.default === 'function') {
    try {
      await m.default();
    } catch (err) {
      // Instantiation failed — do NOT cache a half-initialized module; the
      // next caller (canvas mount / preload retry) starts from scratch.
      throw err;
    }
  }
  mod = m;
  return m;
}

/**
 * Eagerly download + instantiate the wasm pkg at startup — WITHOUT binding a
 * canvas. The WebGPU surface is bound later by `init_app` when the canvas
 * mounts; preloading moves the multi-MB module fetch off the first-canvas
 * critical path so startup actions that need the engine (the session-restore
 * prompt hydrating an OPFS document, cold-save serialization) never stall on
 * a cold module fetch or hit an uninitialized engine.
 *
 * Best-effort: failures are logged and swallowed — the canvas mount retries
 * through `initWasmEngine`, which shares this loader.
 */
export async function preloadInkWasm(): Promise<void> {
  try {
    await loadInkWasm();
  } catch (err) {
    console.warn('[ink-wasm] eager preload failed (canvas mount will retry):', err);
  }
}

/**
 * Spawn the engine on `canvas` and start the rAF tick loop. Idempotent: repeated
 * calls (React StrictMode double-mount) reuse the single flight.
 */
export async function initWasmEngine(
  canvas: HTMLCanvasElement,
  config: { docWidth?: number; docHeight?: number } = {},
): Promise<void> {
  if (initialized) return;
  if (initInFlight) return initInFlight;
  initInFlight = (async () => {
    const m = await loadInkWasm();
    try {
      await m.init_app(canvas, config);
    } catch (err) {
      initError = String(err);
      initInFlight = null;
      throw err;
    }
    initialized = true;
    startTickLoop(m);
    installDevTestHook(m);
  })();
  await initInFlight;
}

/**
 * Dev-only test/diagnostic hook: exposes the LIVE wasm module's entry points on
 * `window.__inkWasmDev` so on-page listeners (re-entrancy integration tests) and
 * the tablet console (no-ADB debugging) can call into the initialized instance —
 * a fresh `import()` of the pkg glue would create a second, uninitialized
 * instance. Never installed in production builds.
 */
function installDevTestHook(m: InkWasmModule): void {
  if ((import.meta as { env?: { DEV?: boolean } }).env?.DEV !== true) return;
  if (typeof window === 'undefined') return;
  (window as unknown as Record<string, unknown>).__inkWasmDev = {
    dispatchCommand: (cmd: string, args: unknown) => m.dispatch_command(cmd, args),
    pushPenSamplesF32: (buf: Float32Array) => m.push_pen_samples_f32(buf),
    tick: () => m.tick(),
  };
}

export function isWasmInitialized(): boolean {
  return initialized;
}

export function wasmInitError(): string | null {
  return initError;
}

/** Resolve once the engine is up (or reject with the init error). */
export function wasmReady(): Promise<void> {
  if (initialized) return Promise.resolve();
  if (initInFlight) return initInFlight;
  return Promise.reject(new Error(initError ?? 'wasm engine init not started'));
}

function startTickLoop(m: InkWasmModule): void {
  if (ticking) return;
  ticking = true;
  const loop = () => {
    try {
      m.tick();
    } catch (err) {
      // A trapping frame must not kill the loop silently — surface once, keep ticking.
      console.error('[ink-wasm] tick failed:', err);
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

/**
 * Dispatch one `native_engine_*` command. Returns the JSON result; rejects when
 * the bindings report an error (the transport maps most UI-facing commands to
 * safe stubs before they ever get here).
 */
export async function dispatchWasm(cmd: string, args: unknown): Promise<unknown> {
  if (!mod || !initialized) {
    throw new Error(`ink-wasm engine not initialized (command ${cmd})`);
  }
  return mod.dispatch_command(cmd, args);
}

/** Packed pen/mouse samples (9 floats each — see commands.rs F32_SAMPLE_FLOATS). */
export function pushPenSamplesF32(buf: Float32Array): boolean {
  if (!mod || !initialized) return false;
  return mod.push_pen_samples_f32(buf);
}

/**
 * Bake/raster ingest (TASK-208 web): routes raw pixel bytes through the dedicated
 * zero-copy wasm binding instead of the JSON dispatch channel — mirrors native
 * `ingestNativeDirtyRect`'s raw-body IPC without the multi-MB JSON payload.
 */
export async function webIngestDirtyRect(params: {
  docId: string;
  layerId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isMask?: boolean;
  recordHistory?: boolean;
  actionType?: string;
  label?: string;
  peerId?: string;
  strokeId?: string;
  bytes: Uint8Array;
}): Promise<unknown> {
  if (!mod || !initialized) {
    await wasmReady();
  }
  if (!mod || !initialized) {
    throw new Error('ink-wasm engine not initialized (ingest_dirty_rect)');
  }
  return mod.ingest_dirty_rect(
    params.docId,
    params.layerId,
    Math.round(params.x),
    Math.round(params.y),
    Math.max(1, Math.round(params.width)),
    Math.max(1, Math.round(params.height)),
    params.isMask === true,
    params.recordHistory !== false,
    params.actionType ?? 'raster',
    params.label ?? 'Edit Layer',
    params.peerId ?? null,
    params.strokeId ?? null,
    params.bytes,
  );
}

/**
 * Decoupled `PdfLinked` GPU quad upload (PR 6): borrows `Uint8Array` as `&[u8]`
 * and stores it in the layer's transient `base` or `lod` slot (never `SparseLayerGrid`).
 */
export async function webSetLayerQuad(params: {
  docId: string;
  layerId: string;
  slot: 'base' | 'lod';
  docRect: [number, number, number, number];
  width: number;
  height: number;
  bytes: Uint8Array;
}): Promise<unknown> {
  if (!mod || !initialized) {
    await wasmReady();
  }
  if (!mod || !initialized) {
    throw new Error('ink-wasm engine not initialized (set_layer_quad)');
  }
  const [rx, ry, rw, rh] = params.docRect;
  return mod.set_layer_quad(
    params.docId,
    params.layerId,
    params.slot,
    rx,
    ry,
    rw,
    rh,
    Math.max(1, Math.round(params.width)),
    Math.max(1, Math.round(params.height)),
    params.bytes,
  );
}

/** Clear one slot (`'base' | 'lod'`) or both slots (`null`/`undefined`) of a layer's quad. */
export async function webClearLayerQuad(params: {
  docId: string;
  layerId: string;
  slot?: 'base' | 'lod' | null;
}): Promise<unknown> {
  if (!mod || !initialized) {
    await wasmReady();
  }
  if (!mod || !initialized) {
    throw new Error('ink-wasm engine not initialized (clear_layer_quad)');
  }
  return mod.clear_layer_quad(params.docId, params.layerId, params.slot ?? null);
}

/** Packed finger-touch samples (same layout, backend 4). */
export function pushTouchSamplesF32(buf: Float32Array): boolean {
  if (!mod || !initialized) return false;
  return mod.push_touch_samples_f32(buf);
}

/**
 * TASK-210 — serialize an open document to `.ink` v2 ZIP bytes (web save path).
 *
 * Routes through the dedicated `serialize_ink` wasm binding (not the JSON
 * dispatch channel) so the multi-MB raster snapshot never round-trips as a JSON
 * array. Returns a fresh Uint8Array the caller owns; the web storage layer
 * hands it to the OPFS worker (structured clone) and keeps no lingering copy.
 */
export async function webSerializeInk(docId: string): Promise<Uint8Array> {
  if (!mod || !initialized) {
    await wasmReady();
  }
  if (!mod || !initialized) {
    throw new Error('ink-wasm engine not initialized (serialize_ink)');
  }
  return mod.serialize_ink(docId);
}

/**
 * TASK-210 — open `.ink` v2 ZIP bytes into the engine (web open path).
 *
 * Routes the raw bytes through the dedicated `open_ink_bytes` binding (borrowed
 * as &[u8], no JSON bloat). Returns the OpenNativeDocumentResult-shaped object
 * `{ doc, previewDataUrl, sourceFormat, fileSizeBytes }`. Colliding docIds are
 * replaced cleanly by the binding.
 */
export async function webOpenInkBytes(params: {
  docId: string;
  fileName: string;
  maxHistorySteps?: number | null;
  bytes: Uint8Array;
}): Promise<unknown> {
  if (!mod || !initialized) {
    await wasmReady();
  }
  if (!mod || !initialized) {
    throw new Error('ink-wasm engine not initialized (open_ink_bytes)');
  }
  return mod.open_ink_bytes(
    params.docId,
    params.fileName,
    params.maxHistorySteps ?? null,
    params.bytes,
  );
}