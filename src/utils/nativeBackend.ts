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

/** Tauri rejects with the plain `Err(String)` of the command; callers show `Error.message`. */
async function invokeNative<T = ArrayBuffer | Uint8Array | number[]>(
  command: string,
  args: Uint8Array | Record<string, unknown>
): Promise<T> {
  const invoke = await getInvoke();
  try {
    return await invoke<T>(command, args);
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err));
  }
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
  /** False for fill, selection, text and other tools. Only known for the tools of a pack. */
  isBrush?: boolean;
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
  isBrush?: boolean;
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
    isBrush: brush.isBrush,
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
  const raw = await invokeNative('parse_sut_sqlite', bytes);
  const { meta, blobs } = readSutWire<WireSutBrush & { materials: WireSutMaterial[] }>(raw, 'SUTD');
  return readSutBrush(meta, blobs, readSutMaterials(meta.materials, blobs));
}

export interface NativeSutGroupExtract {
  groupName: string | null;
  /** One entry per sub tool, in palette order. All of them share the same `materials` array. */
  brushes: NativeSutExtract[];
}

export async function parseSutgSqliteNative(bytes: Uint8Array): Promise<NativeSutGroupExtract> {
  return readSutGroup(await invokeNative('parse_sutg_sqlite', bytes));
}

function readSutGroup(raw: ArrayBuffer | Uint8Array | number[]): NativeSutGroupExtract {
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

export interface ClipStudioGroup {
  id: string;
  name: string;
  /** The tool that holds the group. */
  tool: string | null;
  /** Empty when the brushes are only known after reading the file. */
  brushes: Array<{ name: string; uuid: string | null }>;
  /** Sub tools that are not brushes. */
  skipped: number;
}

export interface ClipStudioSource {
  /** Names the file in the read commands. */
  id: string;
  /** For display only. */
  path: string;
  kind: 'brush' | 'pack' | 'database';
  /** Last change in milliseconds since 1970. */
  modified: number;
  groups: ClipStudioGroup[];
  error: string | null;
}

export interface ClipStudioFont {
  path: string;
  families: string[];
  /** Added to the app already, or installed in the system. */
  known: 'duplicate' | 'installed' | null;
}

export interface ClipStudioScan {
  /** Folders that were searched; empty when a single file was picked. */
  folders: string[];
  sources: ClipStudioSource[];
  truncated: boolean;
}

export interface ClipStudioFontScan {
  fonts: ClipStudioFont[];
  truncated: boolean;
  /** A folder was left out: fonts cannot be added from network drives. */
  hasNetworkFolder: boolean;
}

/**
 * Sets where the next searches look: in the known Clip Studio folders, or in what the user picks in
 * a native dialog. False when that dialog was canceled.
 */
export function chooseClipStudioFoldersNative(
  pick?: 'folder' | 'file',
  title?: string
): Promise<boolean> {
  return invokeNative('csp_import_choose', { pick: pick ?? null, title: title ?? null });
}

export function scanClipStudioNative(): Promise<ClipStudioScan> {
  return invokeNative('csp_import_scan', {});
}

/** Can take several seconds. `null` when there is no folder to search. */
export function scanClipStudioFontsNative(): Promise<ClipStudioFontScan | null> {
  return invokeNative('csp_import_scan_fonts', {});
}

/** Bytes of a `.sut` or `.sutg` that a search found. */
export async function readClipStudioFileNative(id: string): Promise<Uint8Array> {
  return toUint8Array(await invokeNative('csp_import_read_file', { id }));
}

/**
 * Brushes of one group of a found tool database, from position `start` on. Large groups come in
 * batches: `next` is the position of the next one, 0 after the last.
 */
export async function readClipStudioGroupNative(
  id: string,
  groupId: string,
  start: number
): Promise<{ group: NativeSutGroupExtract; next: number }> {
  const raw = toUint8Array(await invokeNative('csp_import_read_group', { id, groupId, start }));
  if (raw.byteLength < 4) throw new Error('Truncated brush group response from Rust backend');
  const next = new DataView(raw.buffer, raw.byteOffset).getUint32(0, true);
  return { group: readSutGroup(raw.subarray(4)), next };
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
