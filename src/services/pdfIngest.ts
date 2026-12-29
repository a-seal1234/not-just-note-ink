/**
 * TASK-214 (Slice 2) — chunked PDF ingest into multi-source OPFS storage.
 *
 * DESIGN.md Rev. 2 §4.4: a picked `File` is streamed into
 * `sources/pdf/<sourceId>.pdf` with chunked `File.slice()` reads (the
 * TASK-210 pattern — a large PDF is never materialized whole in RAM), while
 * recording the metadata the `.noteink` manifest needs:
 *
 *   { id, kind: 'pdf', path, sha256, pageCount, title, embed_mode: 'full' }
 *
 * which is structurally identical to `NoteinkSourceMeta` (src/types/editor.ts)
 * and to `noteinkSourcePdfPath()` (src/utils/notebookModel.ts), so Slice 3
 * can push the result straight into `manifest.sources[]`.
 *
 * Design notes:
 * - **Storage-agnostic core.** The writer talks to a tiny structural
 *   `PdfIngestStorageLike` (truncate + append); the default is the
 *   `webDocumentStorage` facade, but tests (and future runtimes) inject a
 *   fake. Bytes are appended chunk-by-chunk with flush, so a crash mid-
 *   ingest leaves the written prefix durable and the target truncated fresh
 *   on the next attempt.
 * - **sha256 while streaming.** WebCrypto has no incremental digest, so a
 *   compact pure-JS SHA-256 (FIPS 180-4) hashes each chunk as it streams —
 *   no whole-file buffer, no second read pass. Unit-tested against
 *   `crypto.subtle` and the standard test vectors.
 * - **pageCount is best-effort by design.** pdf.js is not a dependency yet
 *   (Slice 3 owns rendering), so the default counter is a structural scan
 *   (`/Type /Page` tokens + the page-tree `/Count`, chunk-boundary safe).
 *   When the scan finds nothing — e.g. pages hidden in compressed object
 *   streams (pdf-lib's default save, PDF 1.5+ `/Type /ObjStm`) — a
 *   whole-file pdf-lib parse recovers the authoritative count, capped at
 *   50 MiB so huge files keep the streaming memory bound. Pass
 *   `options.pageCount` to supply the authoritative count (e.g. from
 *   pdf.js once Slice 3 wires it) — the scan is a fallback, not a contract.
 * - **No content validation.** This module transports bytes; whether the
 *   file is a parseable PDF is the renderer's concern (Slice 3).
 */

import { PDFDocument } from 'pdf-lib';
import { pdfSourceRelPath } from '../utils/webStorage/types';
import { webDocumentStorage } from '../utils/webStorage/webDocumentStorage';

/**
 * Default chunk size for `File.slice()` reads: 1 MiB — large enough to keep
 * OPFS append round-trips few, small enough to stream slowly-picked files
 * without RAM spikes.
 */
export const PDF_INGEST_DEFAULT_CHUNK_SIZE = 1024 * 1024;

/**
 * Structural subset of a browser `File`/`Blob` (real `File` satisfies it):
 * `size` plus Blob-style `slice()` range reads.
 */
export interface PdfIngestFileLike {
  readonly size: number;
  /** Optional display name (used for the default source title). */
  readonly name?: string;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

/**
 * Structural storage surface used by the ingest writer. `WebDocumentStorage`
 * satisfies it (`truncatePdfSource` + `appendPdfSource`); inject a fake in
 * tests. Both operations require the document write lock (LOCK_CONFLICT
 * surfaces like every other OPFS write path).
 */
export interface PdfIngestStorageLike {
  truncatePdfSource(docId: string, sourceId: string): Promise<void>;
  appendPdfSource(
    docId: string,
    sourceId: string,
    chunk: Uint8Array,
    flush?: boolean
  ): Promise<number>;
}

/**
 * One `manifest.sources[]` entry produced by ingest — structurally identical
 * to `NoteinkSourceMeta` (src/types/editor.ts): `id`/`kind`/`path` always
 * set; `sha256`/`pageCount`/`title` filled by ingest; `embed_mode` is
 * `'full'` for MVP ingests (DESIGN.md §3.1).
 */
export interface PdfIngestSourceMeta {
  id: string;
  kind: 'pdf';
  /** OPFS/ZIP relative path: `sources/pdf/<sourceId>.pdf`. */
  path: string;
  /** Hex sha256 of the ingested bytes. */
  sha256: string;
  pageCount: number;
  /**
   * TASK-214 follow-up — per-page MediaBox sizes in points (rotation-adjusted
   * so they match what pdfium renders), best-effort from pdf-lib. Null when
   * unavailable (explicit pageCount override, oversized file, parse failure);
   * the notebook seeder then falls back to uniform user-chosen dimensions.
   */
  pageDimensions: Array<{ width: number; height: number }> | null;
  title: string;
  embed_mode: 'full';
}

export interface IngestPdfFileOptions {
  /** Target document id (the OPFS document directory). */
  docId: string;
  /** The picked file (browser `File` or any structural equivalent). */
  file: PdfIngestFileLike;
  /**
   * Source id (`manifest.sources[].id`). Generated (`src-…`) when absent.
   * Sanitized through the storage key rules before it becomes a file name.
   */
  sourceId?: string;
  /** Display title; defaults to the file name without its extension. */
  title?: string;
  /**
   * Authoritative page count (e.g. from pdf.js in Slice 3). When absent, a
   * best-effort structural scan estimates it (see module header). Must be a
   * non-negative integer when provided.
   */
  pageCount?: number;
  /** `File.slice()` chunk size (default {@link PDF_INGEST_DEFAULT_CHUNK_SIZE}). */
  chunkSize?: number;
  /** Storage surface (default: the `webDocumentStorage` singleton). */
  storage?: PdfIngestStorageLike;
  /** Progress hook fired after each durable chunk append. */
  onProgress?: (writtenBytes: number, totalBytes: number) => void;
}

let sourceIdCounter = 0;

function generateSourceId(): string {
  return `src-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${++sourceIdCounter}`;
}

function resolveTitle(explicit: string | undefined, fileName: string | undefined, sourceId: string): string {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  if (typeof fileName === 'string' && fileName.trim()) {
    const base = fileName.trim().replace(/\.pdf$/i, '');
    if (base) return base;
  }
  return sourceId;
}

// ---------------------------------------------------------------------------
// Incremental SHA-256 (FIPS 180-4) — hashes streamed chunks without buffering
// the whole file. Pure JS so it runs identically in Node (tests) and the
// browser; verified against crypto.subtle + the standard test vectors.
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_H_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr32(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/** One FIPS 180-4 compression round over a single 64-byte block. */
function sha256ProcessBlock(
  block: Uint8Array,
  words: Uint32Array,
  state: Uint32Array
): void {
  const view = new DataView(block.buffer, block.byteOffset, 64);
  for (let i = 0; i < 16; i++) words[i] = view.getUint32(i * 4, false);
  for (let i = 16; i < 64; i++) {
    const s15 = words[i - 15];
    const s10 = words[i - 2];
    const sigma0 = rotr32(s15, 7) ^ rotr32(s15, 18) ^ (s15 >>> 3);
    const sigma1 = rotr32(s10, 17) ^ rotr32(s10, 19) ^ (s10 >>> 10);
    words[i] = (words[i - 16] + sigma0 + words[i - 7] + sigma1) >>> 0;
  }
  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];
  for (let i = 0; i < 64; i++) {
    const sum1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
    const ch = (e & f) ^ (~e & g);
    const temp1 = (h + sum1 + ch + SHA256_K[i] + words[i]) >>> 0;
    const sum0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (sum0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }
  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

class Sha256Hasher {
  private readonly state = Uint32Array.from(SHA256_H_INIT);
  private readonly block = new Uint8Array(64);
  private readonly words = new Uint32Array(64);
  private blockLength = 0;
  private totalBytes = 0;

  /** Feed the next streamed chunk (any size, including 0). */
  update(chunk: Uint8Array): void {
    const chunkLength = chunk.byteLength;
    if (chunkLength === 0) return;
    this.totalBytes += chunkLength;
    let offset = 0;
    while (offset < chunkLength) {
      if (this.blockLength === 64) {
        sha256ProcessBlock(this.block, this.words, this.state);
        this.blockLength = 0;
      }
      const take = Math.min(64 - this.blockLength, chunkLength - offset);
      this.block.set(chunk.subarray(offset, offset + take), this.blockLength);
      this.blockLength += take;
      offset += take;
    }
  }

  /** Non-destructive: the hasher stays usable after digesting. */
  digest(): Uint8Array {
    const totalBytes = this.totalBytes;
    const block = Uint8Array.from(this.block.subarray(0, this.blockLength));
    const state = Uint32Array.from(this.state);
    const words = new Uint32Array(64);

    // Padding: 0x80, zeros until length ≡ 56 (mod 64), then the 8-byte
    // big-endian bit length.
    const remainder = block.length % 64;
    const zeroCount = remainder < 56 ? 55 - remainder : 119 - remainder;
    const padded = new Uint8Array(block.length + 1 + zeroCount + 8);
    padded.set(block);
    padded[block.length] = 0x80;
    const bits = totalBytes * 8; // exact for messages < 2^50 bytes
    const paddedView = new DataView(padded.buffer);
    const lengthOffset = padded.length - 8;
    paddedView.setUint32(lengthOffset, Math.floor(bits / 4294967296), false);
    paddedView.setUint32(lengthOffset + 4, bits % 4294967296, false);

    for (let offset = 0; offset < padded.length; offset += 64) {
      sha256ProcessBlock(padded.subarray(offset, offset + 64), words, state);
    }

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) outView.setUint32(i * 4, state[i], false);
    return out;
  }

  digestHex(): string {
    const digest = this.digest();
    let hex = '';
    for (let i = 0; i < digest.length; i++) {
      hex += digest[i].toString(16).padStart(2, '0');
    }
    return hex;
  }
}

// ---------------------------------------------------------------------------
// Best-effort PDF page count (structural scan; see module header)
// ---------------------------------------------------------------------------

/**
 * Carry-over window (bytes) so tokens straddling a chunk boundary are still
 * seen. Must exceed the longest scanned token (~20 bytes for `/Type /Page`).
 */
const SCANNER_CARRY_BYTES = 64;
const PAGE_TOKEN_PATTERN = /\/Type\s*\/Page\b/g;
const COUNT_PATTERN = /\/Count\s*(\d+)/g;
const latin1Decoder = new TextDecoder('latin1');

class PdfPageCountScanner {
  private carry = '';
  private pageTokens = 0;
  private maxPageTreeCount = 0;

  update(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const combined = this.carry + latin1Decoder.decode(chunk);
    // Count only matches that complete AFTER the prepended carry region:
    // tokens fully inside the carry were already counted in an earlier
    // round (the carry is ≥ the longest token, so nothing straddling is
    // lost and nothing is double-counted).
    const threshold = this.carry.length;
    this.scanRegion(combined, threshold);
    this.carry =
      combined.length > SCANNER_CARRY_BYTES
        ? combined.slice(combined.length - SCANNER_CARRY_BYTES)
        : combined;
  }

  /** Prefer the page-tree `/Count` when present; fall back to token count. */
  estimate(): number {
    return this.maxPageTreeCount > 0 ? this.maxPageTreeCount : this.pageTokens;
  }

  private scanRegion(text: string, threshold: number): void {
    PAGE_TOKEN_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PAGE_TOKEN_PATTERN.exec(text)) !== null) {
      if (match.index + match[0].length > threshold) this.pageTokens += 1;
    }
    COUNT_PATTERN.lastIndex = 0;
    while ((match = COUNT_PATTERN.exec(text)) !== null) {
      if (match.index + match[0].length > threshold) {
        const value = parseInt(match[1], 10);
        if (Number.isFinite(value) && value > this.maxPageTreeCount) {
          this.maxPageTreeCount = value;
        }
      }
    }
  }
}

/**
 * Best-effort page count for a whole PDF byte buffer (same structural scan
 * the streaming ingest uses). Exposed for tests and for Slice 3 validation;
 * prefer the authoritative pdf.js count when available.
 */
export function estimatePdfPageCount(bytes: Uint8Array): number {
  const scanner = new PdfPageCountScanner();
  scanner.update(bytes);
  return scanner.estimate();
}

/**
 * Size cap (50 MiB) for the whole-file pdf-lib page-count fallback. Above
 * the cap the structural scan's best-effort value stands, so streaming a
 * huge PDF never materializes it whole in RAM.
 */
export const PDF_PAGE_COUNT_FALLBACK_MAX_BYTES = 50 * 1024 * 1024;

/** True when the first streamed chunk starts with the `%PDF-` magic. */
function looksLikePdfHeader(firstChunk: Uint8Array | null): boolean {
  if (firstChunk === null || firstChunk.byteLength < 5) return false;
  return (
    firstChunk[0] === 0x25 && // %
    firstChunk[1] === 0x50 && // P
    firstChunk[2] === 0x44 && // D
    firstChunk[3] === 0x46 && // F
    firstChunk[4] === 0x2d // -
  );
}

/**
 * Authoritative page count via pdf-lib for files the structural scan cannot
 * read — e.g. pdf-lib's default save (`useObjectStreams: true`) or any
 * PDF 1.5+ file whose page objects live in compressed object streams.
 * Returns null when the bytes cannot be parsed; the caller then keeps the
 * scan's best-effort value.
 */
async function pdfLibPageInfo(
  file: PdfIngestFileLike
): Promise<{ pageCount: number; pageDimensions: Array<{ width: number; height: number }> | null } | null> {
  try {
    const whole = new Uint8Array(await file.slice(0, file.size).arrayBuffer());
    const doc = await PDFDocument.load(whole, {
      updateMetadata: false,
      ignoreEncryption: true,
    });
    const count = doc.getPageCount();
    if (!Number.isInteger(count) || count <= 0) return null;
    // TASK-214 follow-up — per-page MediaBox sizes (points). /Rotate 90/270
    // swaps width/height so the dims match the rotated bitmap pdfium renders.
    // All-or-nothing: any degenerate page dims → null (uniform fallback).
    const pageDimensions: Array<{ width: number; height: number }> = [];
    for (const page of doc.getPages()) {
      const size = page.getSize();
      const rotation = (((page.getRotation().angle % 360) + 360) % 360);
      const swapped = rotation === 90 || rotation === 270;
      const width = swapped ? size.height : size.width;
      const height = swapped ? size.width : size.height;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return { pageCount: count, pageDimensions: null };
      }
      pageDimensions.push({ width, height });
    }
    return { pageCount: count, pageDimensions };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Chunked ingest
// ---------------------------------------------------------------------------

/**
 * Stream a picked PDF file into `sources/pdf/<sourceId>.pdf` with chunked
 * `File.slice()` reads (TASK-210 pattern) and return the `manifest.sources[]`
 * entry for it.
 *
 * The target is truncated first (re-ingest of the same sourceId starts
 * fresh), then each chunk is appended + flushed. sha256 and the page-count
 * estimate are computed from the streamed chunks — the file is never held
 * whole in memory, except for the capped (≤ 50 MiB) pdf-lib page-count
 * fallback when the structural scan finds no pages. Lock conflicts surface
 * as-is (WebStorageLockConflictError from the default storage) so callers
 * can show the read-only notice.
 */
export async function ingestPdfFile(
  options: IngestPdfFileOptions
): Promise<PdfIngestSourceMeta> {
  const docId = typeof options.docId === 'string' ? options.docId.trim() : '';
  if (!docId) throw new Error('pdfIngest: docId is required');
  const file = options.file;
  if (
    !file ||
    typeof file.size !== 'number' ||
    !Number.isFinite(file.size) ||
    file.size < 0
  ) {
    throw new Error('pdfIngest: file must expose a finite, non-negative size');
  }
  if (file.size === 0) {
    throw new Error('pdfIngest: refusing to ingest an empty file (0 bytes)');
  }
  const chunkSize = options.chunkSize ?? PDF_INGEST_DEFAULT_CHUNK_SIZE;
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new Error('pdfIngest: chunkSize must be a positive integer');
  }
  if (
    options.pageCount !== undefined &&
    (!Number.isInteger(options.pageCount) || options.pageCount < 0)
  ) {
    throw new Error('pdfIngest: pageCount override must be a non-negative integer');
  }

  const sourceId =
    typeof options.sourceId === 'string' && options.sourceId.trim()
      ? options.sourceId.trim()
      : generateSourceId();
  const storage = options.storage ?? webDocumentStorage;
  const hasher = new Sha256Hasher();
  const scanner = new PdfPageCountScanner();
  const totalBytes = file.size;

  // Fresh target: drop any previous ingest of this sourceId (no-op when the
  // file does not exist yet).
  await storage.truncatePdfSource(docId, sourceId);

  let writtenBytes = 0;
  let firstChunk: Uint8Array | null = null;
  while (writtenBytes < totalBytes) {
    const end = Math.min(writtenBytes + chunkSize, totalBytes);
    const chunk = new Uint8Array(await file.slice(writtenBytes, end).arrayBuffer());
    if (firstChunk === null) firstChunk = chunk;
    hasher.update(chunk);
    scanner.update(chunk);
    await storage.appendPdfSource(docId, sourceId, chunk);
    writtenBytes = end;
    options.onProgress?.(writtenBytes, totalBytes);
  }

  const title = resolveTitle(options.title, file.name, sourceId);
  let pageCount =
    options.pageCount !== undefined
      ? options.pageCount
      : scanner.estimate();

  // TASK-214 follow-up — per-page dimensions: one pdf-lib load (capped at
  // 50 MiB so huge files keep the streaming memory bound) recovers both the
  // authoritative page count AND each page's MediaBox size. Best-effort:
  // null dims fall back to uniform user-chosen page dimensions downstream.
  let pageDimensions: Array<{ width: number; height: number }> | null = null;
  if (
    options.pageCount === undefined &&
    looksLikePdfHeader(firstChunk) &&
    file.size <= PDF_PAGE_COUNT_FALLBACK_MAX_BYTES
  ) {
    const info = await pdfLibPageInfo(file);
    if (info) {
      // TASK-214 smoke-test finding #2: the structural scan is blind to PDFs
      // whose page objects live in compressed object streams (pdf-lib's default
      // save, PDF 1.5+ `/Type /ObjStm`) and reports 0 pages. Recover the
      // authoritative count with pdf-lib.
      if (pageCount === 0) pageCount = info.pageCount;
      pageDimensions = info.pageDimensions;
    }
  }

  return {
    id: sourceId,
    kind: 'pdf',
    path: pdfSourceRelPath(sourceId),
    sha256: hasher.digestHex(),
    pageCount,
    pageDimensions,
    title,
    embed_mode: 'full',
  };
}