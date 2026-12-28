/**
 * Lightweight Tauri v2 IPC bridge for `.sut` / `.sutg` SQLite brush extraction and raw flate helpers.
 *
 * All raster operations (filters, tonal corrections, flood/smart fill, liquify, transform,
 * retouch, gradients, shapes, and tile LZ4 sync) execute directly in-process inside
 * `crates/ink-engine` via `nativeEngineBridge.ts` — zero legacy pixel-IPC commands remain!
 */

import { isTauriEnvironment } from './tauriEnv';

type TauriInvoke = typeof import('@tauri-apps/api/core').invoke;

let cachedInvokePromise: Promise<TauriInvoke> | null = null;
const utf8Decoder = new TextDecoder('utf-8');

/**
 * Native Rust helpers (`.sut` brush import, LZ4) exist in every desktop build. This no longer
 * follows the old "Native Rust Acceleration" setting: turning it off only broke brush import.
 */
export function isNativeRustAvailable(): boolean {
  return isTauriEnvironment();
}

function getInvoke(): Promise<TauriInvoke> {
  if (!cachedInvokePromise) {
    cachedInvokePromise = import('@tauri-apps/api/core').then((m) => m.invoke);
  }
  return cachedInvokePromise;
}

function toUint8Array(raw: ArrayBuffer | Uint8Array | number[]): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return new Uint8Array(raw);
}

export type CspExpressionColor = 'color' | 'gray' | 'monochrome';

export interface NativeSutMaterial {
  pwId: string;
  originalPath: string;
  catalogPath: string;
  fileData: Uint8Array;
  decodedPng?: Uint8Array;
  width?: number;
  height?: number;
  expressionColor?: CspExpressionColor;
  isPaperTexture?: boolean;
  hasSubColor?: boolean;
  decodedFromLayer?: boolean;
}

export interface NativeSutExtract {
  nodeName: string | null;
  nodeUuid?: string | null;
  variantId: number | null;
  nodeInitVariantId?: number | null;
  variantValues: Map<string, unknown>;
  dualVariantValues?: Map<string, unknown>;
  materials: NativeSutMaterial[];
}

function normalizeExpressionColor(val: unknown): CspExpressionColor | undefined {
  if (val === 'color' || val === 'gray' || val === 'monochrome') {
    return val;
  }
  return undefined;
}

interface WireBlobRef {
  offset: number;
  len: number;
}

interface WireSutBrush {
  nodeName: string | null;
  nodeUuid?: string | null;
  variantId: number | null;
  nodeInitVariantId?: number | null;
  variantScalars: Record<string, unknown>;
  variantBlobs: Record<string, WireBlobRef>;
  dualVariantScalars?: Record<string, unknown>;
  dualVariantBlobs?: Record<string, WireBlobRef>;
}

interface WireSutMaterial {
  pwId: string;
  originalPath: string;
  catalogPath: string;
  fileDataOffset: number;
  fileDataLen: number;
  decodedPngOffset?: number;
  decodedPngLen?: number;
  width?: number;
  height?: number;
  expressionColor?: string;
  isPaperTexture?: boolean;
  hasSubColor?: boolean;
  decodedFromLayer?: boolean;
}

/** Splits `[magic][meta_len: u32 LE][meta_json][blobs]` into its parsed metadata and blobs. */
function readSutWire<T>(
  raw: ArrayBuffer | Uint8Array | number[],
  magic: 'SUTD' | 'SUTG'
): { meta: T; blobs: Uint8Array } {
  const wire = toUint8Array(raw);
  if (wire.byteLength < 8 || utf8Decoder.decode(wire.subarray(0, 4)) !== magic) {
    throw new Error(`Invalid ${magic} binary response from Rust backend`);
  }
  const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
  const metaLen = view.getUint32(4, true);
  if (8 + metaLen > wire.byteLength) {
    throw new Error(`Truncated ${magic} metadata header`);
  }
  return {
    meta: JSON.parse(utf8Decoder.decode(wire.subarray(8, 8 + metaLen))) as T,
    blobs: wire.subarray(8 + metaLen),
  };
}

function readVariantValues(
  scalars: Record<string, unknown> | undefined,
  refs: Record<string, WireBlobRef> | undefined,
  blobs: Uint8Array
): Map<string, unknown> {
  const values = new Map<string, unknown>();
  for (const [k, v] of Object.entries(scalars ?? {})) {
    values.set(k.toLowerCase(), v);
  }
  for (const [k, ref] of Object.entries(refs ?? {})) {
    values.set(k.toLowerCase(), blobs.subarray(ref.offset, ref.offset + ref.len));
  }
  return values;
}

function readSutBrush(
  brush: WireSutBrush,
  blobs: Uint8Array,
  materials: NativeSutMaterial[]
): NativeSutExtract {
  const dual = readVariantValues(brush.dualVariantScalars, brush.dualVariantBlobs, blobs);
  return {
    nodeName: brush.nodeName,
    nodeUuid: brush.nodeUuid ?? null,
    variantId: brush.variantId,
    nodeInitVariantId: brush.nodeInitVariantId ?? null,
    variantValues: readVariantValues(brush.variantScalars, brush.variantBlobs, blobs),
    dualVariantValues: dual.size > 0 ? dual : undefined,
    materials,
  };
}

function readSutMaterials(materials: WireSutMaterial[], blobs: Uint8Array): NativeSutMaterial[] {
  return materials.map((m) => ({
    pwId: m.pwId,
    originalPath: m.originalPath,
    catalogPath: m.catalogPath,
    fileData: blobs.subarray(m.fileDataOffset, m.fileDataOffset + m.fileDataLen),
    decodedPng:
      typeof m.decodedPngOffset === 'number' &&
      typeof m.decodedPngLen === 'number' &&
      m.decodedPngLen > 0
        ? blobs.subarray(m.decodedPngOffset, m.decodedPngOffset + m.decodedPngLen)
        : undefined,
    width: m.width,
    height: m.height,
    expressionColor: normalizeExpressionColor(m.expressionColor),
    isPaperTexture: m.isPaperTexture,
    hasSubColor: m.hasSubColor,
    decodedFromLayer: m.decodedFromLayer,
  }));
}

export async function parseSutSqliteNative(bytes: Uint8Array): Promise<NativeSutExtract> {
  const invoke = await getInvoke();
  const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('parse_sut_sqlite', bytes);
  const { meta, blobs } = readSutWire<WireSutBrush & { materials: WireSutMaterial[] }>(raw, 'SUTD');
  return readSutBrush(meta, blobs, readSutMaterials(meta.materials, blobs));
}

export interface NativeSutGroupExtract {
  groupName: string | null;
  /** One entry per sub tool, in palette order. All of them share the same `materials` array. */
  brushes: NativeSutExtract[];
}

export async function parseSutgSqliteNative(bytes: Uint8Array): Promise<NativeSutGroupExtract> {
  const invoke = await getInvoke();
  const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('parse_sutg_sqlite', bytes);
  const { meta, blobs } = readSutWire<{
    groupName: string | null;
    brushes: WireSutBrush[];
    materials: WireSutMaterial[];
  }>(raw, 'SUTG');
  const materials = readSutMaterials(meta.materials, blobs);
  return {
    groupName: meta.groupName,
    brushes: meta.brushes.map((brush) => readSutBrush(brush, blobs, materials)),
  };
}

export async function flateCompressNative(
  op: 'deflate' | 'zlib',
  data: Uint8Array,
  level: number = 1
): Promise<Uint8Array> {
  const invoke = await getInvoke();
  const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('native_flate_compress', data, {
    headers: {
      'x-op': op,
      'x-level': String(level),
    },
  });
  return toUint8Array(raw);
}

export async function flateDecompressNative(
  op: 'inflate' | 'unzlib',
  data: Uint8Array,
  maxOutputBytes?: number
): Promise<Uint8Array> {
  const invoke = await getInvoke();
  const headers: Record<string, string> = { 'x-op': op };
  if (typeof maxOutputBytes === 'number' && maxOutputBytes > 0) {
    headers['x-max-output-bytes'] = String(Math.floor(maxOutputBytes));
  }
  const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('native_flate_decompress', data, {
    headers,
  });
  return toUint8Array(raw);
}
