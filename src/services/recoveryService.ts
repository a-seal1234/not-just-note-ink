/**
 * Production-Grade Fault-Tolerant Crash Recovery & Auto-Save System (WAL Architecture)
 *
 * Implements Write-Ahead Logging (WAL) with zero latency impact on stylus inking (120-240 Hz).
 * Provides atomic checkpoints, binary framing headers, CRC32 checksums, and rapid crash recovery.
 */

import {
  TileDelta,
  VectorStroke,
  LayerItem,
  CanvasColorMode,
  CanvasTextureSettings,
  InkTimelapseMetadata,
  AnimationTimeline,
  NotebookDocumentMeta,
} from '../types/editor';
import { PerspectiveRuler, StraightRuler } from '../types/perspective';
import { deflateAsync, inflateAsync } from '../utils/asyncCompression';
import { artworkTimeTracker } from '../utils/artworkTimeTracker';
import { isNativeCanvasActive, nativeRecoveryCheckpoint } from '../utils/nativeEngineBridge';
// TASK-210: web persistence branch — OPFS WAL/checkpoint via the storage facade,
// and the engine `.ink` serialize binding for best-effort raster snapshots.
import { webDocumentStorage } from '../utils/webStorage/webDocumentStorage';
// TASK-214: notebook metadata carrier — autosave checkpoints must never drop
// the frontend notebook model (pages/sources/activePageIndex) from doc-meta.
import { buildNotebookDocMeta } from '../utils/webStorage/notebookMeta';
// TASK-214: Page-1 thumbnail capture on autosave (Page-1 guard inside).
import { captureSaveThumbnail } from '../utils/webThumbnail';
import { webSerializeInk } from '../utils/wasmEngineClient';
// TASK-209: WAL frame format moved to utils/webStorage/walFormat (shared with the
// web OPFS storage stack). Local imports for the entry types used below.
import {
  WAL_ENTRY_LAYER_MUTATION,
  WAL_ENTRY_VECTOR_STROKE,
} from '../utils/webStorage/walFormat';

// TASK-209: The INKW WAL frame format (magic, CRC32, framing, parsing) moved
// to `utils/webStorage/walFormat.ts` — the single source of truth shared with
// the web OPFS storage stack. Re-exported here so every existing import site
// (and recovery.test.ts) keeps working unchanged; the binary format is identical.
export {
  WAL_MAGIC_BYTES,
  WAL_ENTRY_STROKE_TILE_DELTA,
  WAL_ENTRY_VECTOR_STROKE,
  WAL_ENTRY_LAYER_MUTATION,
  computeCrc32,
  formatWalFrame,
  parseWalFrames,
} from '../utils/webStorage/walFormat';
export type { WalFrame } from '../utils/webStorage/walFormat';

export const CHECKPOINT_STROKE_THRESHOLD = 25; // Trigger checkpoint after 25-30 completed strokes
export const CHECKPOINT_IDLE_TIMEOUT_MS = 30000; // Trigger checkpoint after 30 seconds of idle
export const CHECKPOINT_AFTER_RESIZE_MS = 500;

export interface DocumentManifest {
  sessionId: string;
  documentName: string;
  width: number;
  height: number;
  dpi: number;
  colorMode: CanvasColorMode;
  layers: LayerItem[];
  activeLayerId: string;
  timestamp: number;
  workTimeMs?: number;
  timelapse?: InkTimelapseMetadata | null;
  perspectiveRuler?: PerspectiveRuler | null;
  straightRuler?: StraightRuler | null;
  animationTimeline?: AnimationTimeline | null;
  canvasTexture?: CanvasTextureSettings | null;
  /**
   * TASK-214 — frontend notebook model for multi-page `.noteink` documents.
   * Rides the manifest so web checkpoints/initSession can rebuild the
   * `doc-meta.json` notebook metadata carrier (autosave never drops it).
   */
  notebook?: NotebookDocumentMeta | null;
}

export interface CrashedSessionInfo {
  session_id: string;
  timestamp: number;
  pid: number;
  manifest_json?: string | null;
  has_thumbnail: boolean;
  thumbnail_data_url?: string | null;
}

export interface WalEntryData {
  entry_type: number;
  payload: number[] | Uint8Array;
}

export interface RecoveryReplayData {
  session_id: string;
  manifest_json: string;
  base_snapshot?: number[] | Uint8Array | null;
  wal_entries: WalEntryData[];
}

const _recoveryEncoder = new TextEncoder();
const _recoveryDecoder = new TextDecoder();

function toExactUint8Array(u8: Uint8Array): Uint8Array {
  return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8 : u8.slice();
}

/**
 * Packs a checkpoint payload into a raw binary frame:
 * `[manifestLen:u32][snapshotLen:u32][thumbLen:u32][manifestUtf8][baseSnapshot][thumbnailPng]` (LE)
 */
export function packRecoveryCheckpointPayload(
  manifestJson: string,
  baseSnapshot: Uint8Array,
  thumbnailPng: Uint8Array
): Uint8Array {
  const manifestBytes = _recoveryEncoder.encode(manifestJson);
  const total = 12 + manifestBytes.byteLength + baseSnapshot.byteLength + thumbnailPng.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  view.setUint32(0, manifestBytes.byteLength, true);
  view.setUint32(4, baseSnapshot.byteLength, true);
  view.setUint32(8, thumbnailPng.byteLength, true);

  let offset = 12;
  out.set(manifestBytes, offset);
  offset += manifestBytes.byteLength;
  out.set(baseSnapshot, offset);
  offset += baseSnapshot.byteLength;
  out.set(thumbnailPng, offset);

  return out;
}

/**
 * Unpacks a binary checkpoint frame back into its components.
 */
export function unpackRecoveryCheckpointPayload(buffer: ArrayBuffer | Uint8Array): {
  manifestJson: string;
  baseSnapshot: Uint8Array;
  thumbnailPng: Uint8Array;
} {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 12) {
    throw new Error('Truncated recovery checkpoint header');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const manifestLen = view.getUint32(0, true);
  const snapshotLen = view.getUint32(4, true);
  const thumbLen = view.getUint32(8, true);

  if (12 + manifestLen + snapshotLen + thumbLen !== bytes.byteLength) {
    throw new Error('Recovery checkpoint payload size mismatch');
  }

  let offset = 12;
  const manifestJson = _recoveryDecoder.decode(bytes.subarray(offset, offset + manifestLen));
  offset += manifestLen;
  const baseSnapshot = bytes.slice(offset, offset + snapshotLen);
  offset += snapshotLen;
  const thumbnailPng = bytes.slice(offset, offset + thumbLen);

  return { manifestJson, baseSnapshot, thumbnailPng };
}

/**
 * Encodes `RecoveryReplayData` into the binary `INKR` frame matching Rust `recovery::encode_replay_data`.
 */
export function encodeRecoveryReplayData(data: RecoveryReplayData): Uint8Array {
  const sidBytes = _recoveryEncoder.encode(data.session_id);
  const manifestBytes = _recoveryEncoder.encode(data.manifest_json);
  const hasSnapshot = data.base_snapshot !== null && data.base_snapshot !== undefined;
  const snapBytes = hasSnapshot
    ? data.base_snapshot instanceof Uint8Array
      ? data.base_snapshot
      : new Uint8Array(data.base_snapshot!)
    : new Uint8Array(0);
  const walPayloads = data.wal_entries.map((e) =>
    e.payload instanceof Uint8Array ? e.payload : new Uint8Array(e.payload)
  );

  let total = 4 + 4 + sidBytes.byteLength + 4 + manifestBytes.byteLength + 1 + 4 + snapBytes.byteLength + 4;
  for (const p of walPayloads) {
    total += 5 + p.byteLength;
  }

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  // Magic 'INKR'
  out[0] = 0x49;
  out[1] = 0x4e;
  out[2] = 0x4b;
  out[3] = 0x52;

  let offset = 4;
  view.setUint32(offset, sidBytes.byteLength, true);
  offset += 4;
  out.set(sidBytes, offset);
  offset += sidBytes.byteLength;

  view.setUint32(offset, manifestBytes.byteLength, true);
  offset += 4;
  out.set(manifestBytes, offset);
  offset += manifestBytes.byteLength;

  out[offset++] = hasSnapshot ? 1 : 0;
  view.setUint32(offset, snapBytes.byteLength, true);
  offset += 4;
  if (snapBytes.byteLength > 0) {
    out.set(snapBytes, offset);
    offset += snapBytes.byteLength;
  }

  view.setUint32(offset, data.wal_entries.length, true);
  offset += 4;
  for (let i = 0; i < data.wal_entries.length; i++) {
    out[offset++] = data.wal_entries[i].entry_type & 0xff;
    const p = walPayloads[i];
    view.setUint32(offset, p.byteLength, true);
    offset += 4;
    out.set(p, offset);
    offset += p.byteLength;
  }

  return out;
}

/**
 * Decodes a binary `INKR` response returned by `recovery_load_session_data`.
 */
export function decodeRecoveryReplayData(buffer: ArrayBuffer | Uint8Array): RecoveryReplayData {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (
    bytes.byteLength < 17 ||
    bytes[0] !== 0x49 ||
    bytes[1] !== 0x4e ||
    bytes[2] !== 0x4b ||
    bytes[3] !== 0x52
  ) {
    throw new Error('Invalid recovery replay binary frame');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 4;

  const readU32 = (): number => {
    if (offset + 4 > bytes.byteLength) throw new Error('Truncated recovery replay frame');
    const v = view.getUint32(offset, true);
    offset += 4;
    return v;
  };

  const sidLen = readU32();
  if (offset + sidLen > bytes.byteLength) throw new Error('Truncated replay session_id');
  const session_id = _recoveryDecoder.decode(bytes.subarray(offset, offset + sidLen));
  offset += sidLen;

  const manifestLen = readU32();
  if (offset + manifestLen > bytes.byteLength) throw new Error('Truncated replay manifest');
  const manifest_json = _recoveryDecoder.decode(bytes.subarray(offset, offset + manifestLen));
  offset += manifestLen;

  if (offset >= bytes.byteLength) throw new Error('Truncated replay snapshot flag');
  const hasSnapshot = bytes[offset++] !== 0;

  const snapLen = readU32();
  if (offset + snapLen > bytes.byteLength) throw new Error('Truncated replay snapshot');
  const base_snapshot = hasSnapshot ? bytes.subarray(offset, offset + snapLen) : null;
  offset += snapLen;

  const walCount = readU32();
  if (walCount > Math.floor((bytes.byteLength - offset) / 5)) {
    throw new Error('Truncated replay WAL entries');
  }
  const wal_entries: WalEntryData[] = new Array(walCount);
  for (let i = 0; i < walCount; i++) {
    if (offset >= bytes.byteLength) throw new Error('Truncated WAL entry type');
    const entry_type = bytes[offset++];
    const payloadLen = readU32();
    if (offset + payloadLen > bytes.byteLength) throw new Error('Truncated WAL entry payload');
    const payload = bytes.subarray(offset, offset + payloadLen);
    offset += payloadLen;
    wal_entries[i] = { entry_type, payload };
  }

  if (offset !== bytes.byteLength) {
    throw new Error('Unexpected trailing bytes in recovery replay frame');
  }

  return {
    session_id,
    manifest_json,
    base_snapshot,
    wal_entries,
  };
}

export function isTauriEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    (window as any).__TAURI_INTERNALS__ ||
    (window as any).__TAURI__ ||
    (window as any).isTauri
  );
}

const NATIVE_DRAWING_IDLE_GRACE_MS = 1500;
const NATIVE_STROKE_SAFETY_TIMEOUT_MS = 8000;

class RecoveryService {
  private currentSessionId: string | null = null;
  private sessionInitializedOnDisk: boolean = false;
  private dirtySinceCheckpoint: boolean = false;
  private dirtySeq: number = 0;
  private strokesSinceCheckpoint: number = 0;
  private isDrawingActive: boolean = false;
  private nativeStrokeInProgress: boolean = false;
  private nativeDrawingGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private nativeStrokeSafetyTimer: ReturnType<typeof setTimeout> | null = null;
  private drawingActiveListeners: Set<(active: boolean) => void> = new Set();
  private strokeInProgressListeners: Set<(inProgress: boolean) => void> = new Set();
  private lastStrokeInProgress = false;
  private checkpointGeneration: number = 0;
  private idleCheckpointTimer: ReturnType<typeof setTimeout> | null = null;
  private layerMutationDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private isCheckpointing: boolean = false;
  /** Sessions with a canvas resize that no checkpoint has yet, and the `dirtySeq` it needs. */
  private resizedSessions = new Map<string, { seq: number }>();
  /** Sessions saved or closed while a checkpoint was running. */
  private closedDuringCheckpoint = new Set<string>();
  /** Open count per session ID — initial checkpoint fires only on first open. */
  private sessionOpenCounts = new Map<string, number>();
  private walQueue: Promise<void> = Promise.resolve();
  private invokePromise: Promise<typeof import('@tauri-apps/api/core').invoke> | null = null;
  /** True while a canvas resize is in progress — suppresses stale web checkpoints. */
  private resizeInProgress: boolean = false;

  private getInvoke(): Promise<typeof import('@tauri-apps/api/core').invoke> {
    if (!this.invokePromise) {
      this.invokePromise = import('@tauri-apps/api/core').then((m) => m.invoke);
    }
    return this.invokePromise;
  }

  private stripLayerTransientFields(layers?: LayerItem[], stripVectorStrokes: boolean = false): LayerItem[] {
    if (!layers) return [];
    return layers.map(({ maskCanvas: _mc, maskThumbnailUrl: _mt, vectorStrokes, ...rest }) => ({
      ...rest,
      ...(stripVectorStrokes ? {} : vectorStrokes !== undefined ? { vectorStrokes } : {}),
      thumbnailUrl: '',
    }));
  }

  private manifestProvider: (() => DocumentManifest | null) | null = null;
  /** TASK-210 — web visibilitychange/pagehide checkpoint hooks installed once. */
  private webLifecycleHooksInstalled = false;

  /**
   * TASK-210 — true when the WEB OPFS persistence branch is active: not a Tauri
   * desktop/Android runtime AND the storage worker runtime is available. In Node
   * (vitest) `isSupported()` is false, so the native paths stay untouched.
   */
  private isWebPersistenceActive(): boolean {
    if (isTauriEnvironment()) return false;
    try {
      return webDocumentStorage.isSupported();
    } catch {
      return false;
    }
  }

  /**
   * TASK-210 — true when recovery WAL/checkpoint writes are allowed on the
   * current runtime: native Tauri OR the active web OPFS branch. Used by the
   * stroke/mutation gates and the idle-checkpoint timer so web behaves like
   * native (journal + checkpoint) without touching the Tauri invoke paths.
   */
  private canWriteRecovery(): boolean {
    return isTauriEnvironment() || this.isWebPersistenceActive();
  }

  /**
   * TASK-210 — install best-effort web checkpoint triggers. Raster tiles are
   * snapshotted at checkpoint time (not per-stroke in the WAL), so we flush a
   * checkpoint when the tab is hidden or torn down. These are BEST EFFORT: an
   * abrupt kill mid-raster-stroke recovers up to the last checkpoint plus any
   * WAL'd vector/layer metadata (the WAL appends are flushed per-entry).
   */
  public installWebPersistenceHooks(): void {
    if (this.webLifecycleHooksInstalled) return;
    if (isTauriEnvironment()) return;
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    if (!this.isWebPersistenceActive()) return;
    this.webLifecycleHooksInstalled = true;
    const flushNow = () => {
      const sid = this.currentSessionId;
      if (sid && this.dirtySinceCheckpoint && !this.isDrawingActive) {
        void this.triggerCheckpoint(sid);
      }
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushNow();
    });
    window.addEventListener('pagehide', flushNow);
  }

  public getCurrentSessionId(): string | null {
    return this.currentSessionId;
  }

  /**
   * Notifies the recovery service when the user starts or stops an active stroke
   * so background checkpoints never contend with interactive drawing.
   */
  public getIsDrawingActive(): boolean {
    return this.isDrawingActive;
  }

  /**
   * True only while a stroke is physically in progress (pen / button down), i.e. WITHOUT the
   * post-stroke idle grace window that `getIsDrawingActive()` includes. Live previews (Navigator)
   * use this so they update right after pen-up instead of ~1.5 s later.
   */
  public isStrokeInProgress(): boolean {
    if (this.nativeStrokeInProgress) return true;
    // Inside the native post-stroke grace window drawing is "active" but no stroke is running.
    return this.isDrawingActive && this.nativeDrawingGraceTimer === null;
  }

  /** Subscribes to `isStrokeInProgress()` transitions. */
  public subscribeStrokeInProgress(listener: (inProgress: boolean) => void): () => void {
    this.strokeInProgressListeners.add(listener);
    return () => {
      this.strokeInProgressListeners.delete(listener);
    };
  }

  private emitStrokeInProgressIfChanged(): void {
    const next = this.isStrokeInProgress();
    if (next === this.lastStrokeInProgress) return;
    this.lastStrokeInProgress = next;
    for (const listener of Array.from(this.strokeInProgressListeners)) {
      try {
        listener(next);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  /**
   * Subscribes to drawing-activity transitions (`true` while actively sketching or inside the
   * post-stroke grace window, `false` once idle) so background subsystems (Navigator preview,
   * occluder rescans, BrushPreview GPU queue) can flush deferred work cleanly when idle.
   */
  public subscribeDrawingActive(listener: (active: boolean) => void): () => void {
    this.drawingActiveListeners.add(listener);
    return () => {
      this.drawingActiveListeners.delete(listener);
    };
  }

  private emitDrawingActive(active: boolean): void {
    for (const listener of Array.from(this.drawingActiveListeners)) {
      try {
        listener(active);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  private clearNativeDrawingTimers(): void {
    if (this.nativeDrawingGraceTimer) {
      clearTimeout(this.nativeDrawingGraceTimer);
      this.nativeDrawingGraceTimer = null;
    }
    if (this.nativeStrokeSafetyTimer) {
      clearTimeout(this.nativeStrokeSafetyTimer);
      this.nativeStrokeSafetyTimer = null;
    }
  }

  public setDrawingActive(active: boolean): void {
    const prev = this.isDrawingActive;
    if (!active) {
      this.nativeStrokeInProgress = false;
      this.clearNativeDrawingTimers();
    }
    this.isDrawingActive = active;
    if (prev !== active) {
      artworkTimeTracker.setDrawingActive(active);
      this.emitDrawingActive(active);
    }
    if (active) {
      if (this.idleCheckpointTimer) {
        clearTimeout(this.idleCheckpointTimer);
        this.idleCheckpointTimer = null;
      }
    } else if (this.dirtySinceCheckpoint && this.currentSessionId && this.canWriteRecovery()) {
      if (this.strokesSinceCheckpoint >= CHECKPOINT_STROKE_THRESHOLD) {
        this.strokesSinceCheckpoint = 0;
        void this.triggerCheckpoint(this.currentSessionId);
      } else {
        this.resetIdleCheckpointTimer(this.currentSessionId);
      }
    }
    this.emitStrokeInProgressIfChanged();
  }

  /**
   * Marks the start or ongoing continuation of a native DX12 stroke (triggered by unoccluded
   * pointer-down or in-contact native pointer-stat packets). Sets a safety timeout fallback so
   * a missed pointer-up/window-blur can never leave background tasks paused indefinitely.
   */
  public notifyNativeStrokeStart(safetyTimeoutMs: number = NATIVE_STROKE_SAFETY_TIMEOUT_MS): void {
    this.nativeStrokeInProgress = true;
    if (this.nativeDrawingGraceTimer) {
      clearTimeout(this.nativeDrawingGraceTimer);
      this.nativeDrawingGraceTimer = null;
    }
    if (this.nativeStrokeSafetyTimer) {
      clearTimeout(this.nativeStrokeSafetyTimer);
    }
    this.nativeStrokeSafetyTimer = setTimeout(() => {
      this.nativeStrokeSafetyTimer = null;
      if (this.nativeStrokeInProgress) {
        this.notifyNativeStrokeEnd(NATIVE_DRAWING_IDLE_GRACE_MS);
      }
    }, Math.max(500, safetyTimeoutMs));

    if (!this.isDrawingActive) {
      this.setDrawingActive(true);
    }
    this.emitStrokeInProgressIfChanged();
  }

  /**
   * Marks pen-up / commit of a native DX12 stroke while keeping `isDrawingActive === true` for
   * an idle grace window (`1500ms` default) so rapid hatching/sketching is never interrupted by
   * checkpoints, timelapse readbacks, or 2-second scratch-disk walks.
   */
  public notifyNativeStrokeEnd(graceMs: number = NATIVE_DRAWING_IDLE_GRACE_MS): void {
    this.nativeStrokeInProgress = false;
    if (this.nativeStrokeSafetyTimer) {
      clearTimeout(this.nativeStrokeSafetyTimer);
      this.nativeStrokeSafetyTimer = null;
    }
    if (!this.isDrawingActive) {
      this.setDrawingActive(true);
    }
    if (this.nativeDrawingGraceTimer) {
      clearTimeout(this.nativeDrawingGraceTimer);
    }
    this.nativeDrawingGraceTimer = setTimeout(() => {
      this.nativeDrawingGraceTimer = null;
      if (!this.nativeStrokeInProgress) {
        this.setDrawingActive(false);
      }
      this.emitStrokeInProgressIfChanged();
    }, Math.max(0, graceMs));
    this.emitStrokeInProgressIfChanged();
  }

  /**
   * Initializes or binds an active recovery session for a document tab.
   */
  public async initSession(
    sessionId: string,
    manifestProvider: () => DocumentManifest | null,
    _thumbnailProvider?: () => Promise<Uint8Array | null>
  ): Promise<void> {
    const isSameActiveSession =
      this.currentSessionId === sessionId && this.sessionInitializedOnDisk;
    this.currentSessionId = sessionId;
    this.manifestProvider = manifestProvider;
    this.closedDuringCheckpoint.delete(sessionId);

    if (isSameActiveSession) {
      return;
    }

    this.checkpointGeneration++;
    this.dirtySinceCheckpoint = false;
    this.strokesSinceCheckpoint = 0;

    if (this.idleCheckpointTimer) {
      clearTimeout(this.idleCheckpointTimer);
      this.idleCheckpointTimer = null;
    }
    if (this.layerMutationDebounceTimer) {
      clearTimeout(this.layerMutationDebounceTimer);
      this.layerMutationDebounceTimer = null;
    }

    // TASK-210 — web branch: ensure the OPFS document exists (catalog entry +
    // initial manifest checkpoint) so a freshly created/opened tab is persisted
    // even before the first explicit save, and install the best-effort
    // visibility/pagehide checkpoint hooks. Never blocks boot.
    if (!isTauriEnvironment()) {
      if (!this.isWebPersistenceActive()) return;
      this.installWebPersistenceHooks();
      try {
        const existing = await webDocumentStorage.getDocument(sessionId);
        if (!existing) {
          const rawManifest = manifestProvider();
          const safeManifest = rawManifest
            ? {
                ...rawManifest,
                layers: this.stripLayerTransientFields(rawManifest.layers),
              }
            : null;
          if (safeManifest) {
            await webDocumentStorage.saveDocument(
              sessionId,
              {
                manifest: safeManifest,
                title: safeManifest.documentName,
                // TASK-214 — the notebook model rides doc-meta from the very
                // first checkpoint (a fresh PDF/notebook tab is persisted as a
                // notebook even before its first explicit save).
                meta: buildNotebookDocMeta({
                  name: safeManifest.documentName,
                  dimensions: {
                    width: safeManifest.width,
                    height: safeManifest.height,
                    dpi: safeManifest.dpi,
                  },
                  notebook: safeManifest.notebook ?? null,
                }),
              },
              // TASK-214 §4.2 — recovery-side saves never bundle PDF sources.
              { includeSources: false }
            );
          }
        }
        if (this.currentSessionId === sessionId) {
          this.sessionInitializedOnDisk = true;
        }
      } catch (err) {
        console.warn('[RecoveryService] Web initSession failed (non-blocking):', err);
      }
      return;
    }

    try {
      const rawManifest = manifestProvider();
      const safeManifest = rawManifest
        ? {
            ...rawManifest,
            layers: this.stripLayerTransientFields(rawManifest.layers),
          }
        : {};
      const manifestJson = JSON.stringify(safeManifest);
      const invoke = await this.getInvoke();
      await invoke('recovery_init_session', {
        sessionId,
        manifestJson,
      });
      // Best-effort initial raster snapshot: a fresh document has no strokes yet,
      // so the stroke-threshold/idle checkpoint gates would never fire and the
      // journal would stay manifest-only — restoring it would lose the
      // Background fill (and any raster drawn before the first gated checkpoint).
      // Fire only on the first open of each session ID, and skip when a resize
      // is pending (stale pre-resize checkpoint would overwrite moved content).
      const openCount = (this.sessionOpenCounts.get(sessionId) ?? 0);
      this.sessionOpenCounts.set(sessionId, openCount + 1);
      if (openCount === 0 && this.resizedSessions.size === 0) {
        try {
          await nativeRecoveryCheckpoint(sessionId, sessionId, manifestJson);
        } catch (err) {
          console.warn('[RecoveryService] Initial checkpoint failed (non-blocking):', err);
        }
      }

      if (this.currentSessionId === sessionId) {
        this.sessionInitializedOnDisk = true;
        if (this.resizedSessions.has(sessionId)) {
          this.dirtySinceCheckpoint = true;
          this.dirtySeq++;
          this.resetIdleCheckpointTimer(sessionId);
        }
      }
    } catch (err) {
      console.warn('[RecoveryService] Failed to init session in Rust backend:', err);
    }
  }

  /**
   * Notifies the recovery service when a native DX12 raster stroke commits so raster-only
   * drawing sessions trigger idle and periodic recovery checkpoints even without layer mutations.
   */
  public notifyNativeStrokeCommitted(sessionId?: string | null): void {
    // Keep drawing active across rapid native sketching bursts for the idle grace window so
    // checkpoints, timelapse captures, and scratch-disk walks never fire mid-sketching.
    this.notifyNativeStrokeEnd();

    const activeId = sessionId || this.currentSessionId;
    if (!activeId || !this.canWriteRecovery()) return;

    this.dirtySinceCheckpoint = true;
    this.dirtySeq++;
    this.strokesSinceCheckpoint++;

    if (!this.isDrawingActive && this.strokesSinceCheckpoint >= CHECKPOINT_STROKE_THRESHOLD) {
      this.strokesSinceCheckpoint = 0;
      void this.triggerCheckpoint(activeId);
    } else if (!this.isDrawingActive) {
      this.resetIdleCheckpointTimer(activeId);
    }
  }

  private async dispatchWalEntryAsync(
    sessionId: string,
    entryType: number,
    compressed: Uint8Array,
    label: string
  ): Promise<void> {
    // TASK-210 — web branch: append the INKW frame to the OPFS WAL (flushed
    // per-entry, so vector/layer metadata is crash-safe between checkpoints).
    if (!isTauriEnvironment()) {
      if (!this.isWebPersistenceActive()) return;
      try {
        await webDocumentStorage.appendWalEntry(
          sessionId,
          entryType,
          toExactUint8Array(compressed)
        );
      } catch (err) {
        console.warn(`[RecoveryService] Non-blocking web WAL ${label} append error:`, err);
      }
      return;
    }
    try {
      const invoke = await this.getInvoke();
      const payload = toExactUint8Array(compressed);
      await invoke('recovery_append_wal_entry', payload, {
        headers: {
          'x-session-id': encodeURIComponent(sessionId),
          'x-entry-type': String(entryType),
        },
      });
    } catch (err) {
      console.warn(`[RecoveryService] Non-blocking WAL ${label} append error:`, err);
    }
  }

  private enqueueWalTask(task: () => Promise<void>): void {
    this.walQueue = this.walQueue
      .then(task)
      .catch((err) => {
        console.warn('[RecoveryService] Background WAL task failed:', err);
      });
  }

  /**
   * Asynchronously appends completed vector deltas to journal.wal (raster stroke deltas are
   * journaled directly in Rust `crates/ink-engine` with zero JS pixel IPC).
   */
  public logStrokeDelta(
    sessionId: string,
    _tileDeltas?: TileDelta[],
    vectorDelta?: { before: VectorStroke[]; after: VectorStroke[] },
    layerId?: string
  ): void {
    const activeId = sessionId || this.currentSessionId;
    if (!activeId || !this.canWriteRecovery()) return;

    const gen = this.checkpointGeneration;

    if (vectorDelta && Array.isArray(vectorDelta.after)) {
      const afterStrokes = vectorDelta.after;
      this.enqueueWalTask(async () => {
        if (this.checkpointGeneration !== gen) return;
        try {
          const payloadData = {
            layerId,
            strokes: afterStrokes,
          };
          const jsonBytes = _recoveryEncoder.encode(JSON.stringify(payloadData));
          const compressed = await deflateAsync(jsonBytes, { level: 1, transfer: true });
          if (this.checkpointGeneration !== gen) return;
          await this.dispatchWalEntryAsync(activeId, WAL_ENTRY_VECTOR_STROKE, compressed, 'vector');
        } catch (err) {
          console.warn('[RecoveryService] Error serializing vector stroke delta:', err);
        }
      });
    }

    this.dirtySinceCheckpoint = true;
    this.dirtySeq++;
    this.resetIdleCheckpointTimer(activeId);
  }

  /**
   * Asks for a checkpoint after a canvas resize, its undo or its redo, once `change` has reached
   * the engine. The journal has no entry for these. Layer entries are left out until then: they
   * would put the moved content over the tiles from before.
   */
  public notifyCanvasResized(sessionId: string, change: Promise<unknown>): void {
    if (!isNativeCanvasActive()) return;
    const mark = { seq: Infinity };
    this.resizedSessions.set(sessionId, mark);
    this.resizeInProgress = true;
    const onDone = () => {
      this.resizeInProgress = false;
      // Saved or closed since, or resized again
      if (this.resizedSessions.get(sessionId) !== mark) return;
      mark.seq = ++this.dirtySeq;
      // Another tab: `initSession` goes on when this one is back
      if (this.currentSessionId !== sessionId) return;
      this.dirtySinceCheckpoint = true;
      this.resetIdleCheckpointTimer(sessionId);
    };
    void change.then(onDone, onDone);
  }

  /**
   * Logs layer structure changes (add, delete, reorder, visibility, opacity, blendMode)
   * with debouncing and off-main-thread compression.
   */
  public logLayerMutation(
    sessionId: string,
    mutationType: string,
    layers: LayerItem[],
    activeLayerId?: string
  ): void {
    const activeId = sessionId || this.currentSessionId;
    if (!activeId || !this.canWriteRecovery()) return;

    if (this.resizedSessions.has(activeId)) {
      this.dirtySinceCheckpoint = true;
      this.dirtySeq++;
      this.resetIdleCheckpointTimer(activeId);
      return;
    }

    const gen = this.checkpointGeneration;
    const strippedLayers = this.stripLayerTransientFields(layers, true);

    const flushMutation = () => {
      this.enqueueWalTask(async () => {
        if (this.checkpointGeneration !== gen) return;
        try {
          const payloadData = {
            mutationType,
            layers: strippedLayers,
            activeLayerId,
            timestamp: Date.now(),
          };
          const jsonBytes = _recoveryEncoder.encode(JSON.stringify(payloadData));
          const compressed = await deflateAsync(jsonBytes, { level: 1, transfer: true });
          if (this.checkpointGeneration !== gen) return;
          await this.dispatchWalEntryAsync(activeId, WAL_ENTRY_LAYER_MUTATION, compressed, 'layer mutation');
        } catch (err) {
          console.warn('[RecoveryService] Error logging layer mutation:', err);
        }
      });
    };

    const isContinuous =
      mutationType === 'opacity' ||
      mutationType === 'set-opacity' ||
      mutationType === 'tone' ||
      mutationType === 'layer-color';

    if (this.layerMutationDebounceTimer) {
      clearTimeout(this.layerMutationDebounceTimer);
    }
    this.layerMutationDebounceTimer = setTimeout(
      () => {
        this.layerMutationDebounceTimer = null;
        flushMutation();
      },
      isContinuous ? 300 : 120
    );

    this.dirtySinceCheckpoint = true;
    this.dirtySeq++;
    this.resetIdleCheckpointTimer(activeId);
  }

  /** The timer, the dirty state and the generation belong to the current session only. */
  private resetIdleCheckpointTimer(sessionId: string): void {
    if (sessionId !== this.currentSessionId) return;
    if (this.idleCheckpointTimer) {
      clearTimeout(this.idleCheckpointTimer);
      this.idleCheckpointTimer = null;
    }
    if (this.isDrawingActive || !this.canWriteRecovery()) {
      return;
    }
    const isResized = this.resizedSessions.has(sessionId);
    this.idleCheckpointTimer = setTimeout(() => {
      this.idleCheckpointTimer = null;
      void this.triggerCheckpoint(sessionId);
    }, isResized ? CHECKPOINT_AFTER_RESIZE_MS : CHECKPOINT_IDLE_TIMEOUT_MS);
  }

  /**
   * Executes a non-blocking background native Rust checkpoint (`INKG v1` snapshot + PNG thumbnail).
   */
  public async triggerCheckpoint(sessionId: string): Promise<void> {
    if (this.isCheckpointing || !this.canWriteRecovery()) return;
    const activeId = sessionId || this.currentSessionId;
    // The manifest is that of the current session
    if (!activeId || activeId !== this.currentSessionId || !this.dirtySinceCheckpoint) return;

    if (this.isDrawingActive) {
      return;
    }

    this.isCheckpointing = true;
    this.closedDuringCheckpoint.delete(activeId);
    const capturedDirtySeq = this.dirtySeq;
    if (this.idleCheckpointTimer) {
      clearTimeout(this.idleCheckpointTimer);
      this.idleCheckpointTimer = null;
    }
    if (this.layerMutationDebounceTimer) {
      clearTimeout(this.layerMutationDebounceTimer);
      this.layerMutationDebounceTimer = null;
    }

    try {
      await this.walQueue;
      // TASK-210 — web checkpoint: OPFS saveDocument with a best-effort `.ink`
      // raster snapshot (tied into the same pointer commit point as the manifest)
      // and WAL compaction. Raster tiles are snapshotted HERE, not per-stroke.
      if (!isTauriEnvironment()) {
        await this.triggerWebCheckpoint(activeId);
        this.checkpointGeneration++;
        this.sessionInitializedOnDisk = true;
        if (this.dirtySeq === capturedDirtySeq) {
          this.dirtySinceCheckpoint = false;
        } else {
          this.resetIdleCheckpointTimer(activeId);
        }
      } else if (isNativeCanvasActive() && this.currentSessionId === activeId) {
        const rawManifest = this.manifestProvider?.() || null;
        const safeManifest = rawManifest
          ? {
              ...rawManifest,
              layers: this.stripLayerTransientFields(rawManifest.layers),
            }
          : null;
        const manifestJson = safeManifest ? JSON.stringify(safeManifest) : undefined;
        await nativeRecoveryCheckpoint(activeId, activeId, manifestJson);
        const hasNewChanges = this.currentSessionId === activeId && this.dirtySinceCheckpoint;
        if (this.closedDuringCheckpoint.delete(activeId) && !hasNewChanges) {
          // The checkpoint has created the removed session again
          const invoke = await this.getInvoke();
          await invoke('recovery_close_session', { sessionId: activeId });
          return;
        }
        if (this.currentSessionId === activeId) {
          this.checkpointGeneration++;
          this.sessionInitializedOnDisk = true;
          if (this.dirtySeq === capturedDirtySeq) {
            this.dirtySinceCheckpoint = false;
          } else {
            this.resetIdleCheckpointTimer(activeId);
          }
        }
        // Last, so that a layer entry left out meanwhile gets its own checkpoint soon
        const resized = this.resizedSessions.get(activeId);
        if (resized && resized.seq <= capturedDirtySeq) this.resizedSessions.delete(activeId);
      }
    } catch (err) {
      console.warn('[RecoveryService] Checkpoint failed:', err);
    } finally {
      this.isCheckpointing = false;
      // The timer of a tab opened meanwhile could not start its checkpoint
      const currentId = this.currentSessionId;
      if (currentId && currentId !== activeId && this.dirtySinceCheckpoint) {
        this.resetIdleCheckpointTimer(currentId);
      }
    }
  }

  /**
   * TASK-210 — web checkpoint: persist the current manifest to OPFS with a
   * best-effort `.ink` raster snapshot (tied into the same pointer commit point)
   * and compact the WAL. The snapshot is acquired via the engine `serialize_ink`
   * binding; if the engine is not ready (or the doc isn't open in the engine) we
   * fall back to a metadata-only checkpoint — the WAL still protects vector/layer
   * metadata, and raster recovers up to the last snapshot checkpoint.
   */
  private async triggerWebCheckpoint(sessionId: string): Promise<void> {
    // Suppress stale pre-resize web checkpoints: only the post-resize checkpoint lands.
    if (this.resizeInProgress) return;
    const rawManifest = this.manifestProvider?.() || null;
    const safeManifest = rawManifest
      ? {
          ...rawManifest,
          layers: this.stripLayerTransientFields(rawManifest.layers),
        }
      : null;
    if (!safeManifest) return;

    // Best-effort raster snapshot via the engine serialize binding. If it fails
    // (engine not ready / doc not open), SKIP the checkpoint entirely: do NOT
    // truncate the WAL and do NOT delete the last good snapshot (a metadata-only
    // checkpoint would orphan/destroy the raster). The WAL still protects
    // vector/layer metadata and the next trigger retries. Guardrail: never
    // truncate the WAL if the best-effort snapshot fails.
    let inkBytes: Uint8Array | null;
    try {
      inkBytes = await webSerializeInk(sessionId);
    } catch {
      inkBytes = null;
    }
    if (!inkBytes || inkBytes.byteLength === 0) {
      console.warn(
        '[RecoveryService] Web checkpoint skipped — raster serialize unavailable; WAL + last snapshot preserved'
      );
      return;
    }

    // Derive strokes.json from the manifest layers (vector strokes per layer).
    // Hybrid model: `vectorStrokes` may be a v1 array or a v2 object
    // ({nextVecNum, strokes, order, history}); extract the stroke list either way.
    const strokesByLayer: Record<string, VectorStroke[]> = {};
    for (const layer of safeManifest.layers) {
      const vs = layer.vectorStrokes;
      const list: VectorStroke[] | undefined = Array.isArray(vs)
        ? vs.length > 0
          ? vs
          : undefined
        : vs && typeof vs === 'object' && Array.isArray((vs as { strokes?: unknown }).strokes)
          ? ((vs as { strokes: VectorStroke[] }).strokes.length > 0
              ? (vs as { strokes: VectorStroke[] }).strokes
              : undefined)
          : undefined;
      if (list) {
        strokesByLayer[layer.id] = list;
      }
    }

    // TASK-214 — the notebook model rides EVERY checkpoint so autosave never
    // drops pages/sources/activePageIndex from doc-meta.json.
    const notebookMeta = buildNotebookDocMeta({
      name: safeManifest.documentName,
      dimensions: {
        width: safeManifest.width,
        height: safeManifest.height,
        dpi: safeManifest.dpi,
      },
      notebook: safeManifest.notebook ?? null,
    });

    // TASK-214 — Page-1 cover thumbnail on autosave (Page-1 guard inside:
    // viewing Page 2+ never overwrites an existing Page-1 cover). Best
    // effort — a thumbnail failure must never fail the checkpoint.
    const thumbnail = await captureSaveThumbnail(sessionId, {
      notebook: safeManifest.notebook ?? null,
      inkBytes,
    });

    await webDocumentStorage.saveDocument(
      sessionId,
      {
        manifest: safeManifest,
        title: safeManifest.documentName,
        strokes: strokesByLayer,
        inkBytes,
        meta: notebookMeta,
        thumbnail,
      },
      // TASK-214 (DESIGN.md §4.2) — recovery checkpoints NEVER re-pack
      // embedded PDFs: `includeSources: false` keeps the stored
      // sources/pdf/* (and legacy source.pdf) files untouched across every
      // checkpoint, so a large PDF is written once at ingest, not per save.
      { truncateWal: true, includeSources: false }
    );
  }

  /**
   * Called upon clean document save (Ctrl+S / Save As) to remove recovery session lock and folder.
   */
  public async markCleanSaved(sessionId: string): Promise<void> {
    const activeId = sessionId || this.currentSessionId;
    if (!activeId) return;

    this.resizedSessions.delete(activeId);
    if (this.isCheckpointing) this.closedDuringCheckpoint.add(activeId);
    if (this.currentSessionId === activeId) {
      this.checkpointGeneration++;
      if (this.idleCheckpointTimer) {
        clearTimeout(this.idleCheckpointTimer);
        this.idleCheckpointTimer = null;
      }
      if (this.layerMutationDebounceTimer) {
        clearTimeout(this.layerMutationDebounceTimer);
        this.layerMutationDebounceTimer = null;
      }
      this.dirtySinceCheckpoint = false;
      this.strokesSinceCheckpoint = 0;
      this.sessionInitializedOnDisk = false;
    }

    if (isTauriEnvironment()) {
      try {
        const invoke = await this.getInvoke();
        await invoke('recovery_close_session', { sessionId: activeId });
      } catch (err) {
        console.warn('[RecoveryService] Failed to clean up saved recovery session:', err);
      }
    }
  }

  /**
   * Called upon intentional tab closure.
   */
  public async closeSession(sessionId: string): Promise<void> {
    // TASK-210 — web: release this tab's OPFS write session (lock + sync handles)
    // so other tabs can write the document. No final checkpoint here: an
    // intentional close may be a discard, and the reloadGuard + close prompt
    // already protect unsaved work. The pagehide/visibility hooks handle
    // best-effort raster flushing when the whole browser tab is torn down.
    if (!isTauriEnvironment() && this.isWebPersistenceActive()) {
      try {
        await webDocumentStorage.closeDocument(sessionId);
      } catch (err) {
        console.warn('[RecoveryService] Web closeDocument failed:', err);
      }
    }
    await this.markCleanSaved(sessionId);
    if (this.currentSessionId === sessionId) {
      this.currentSessionId = null;
    }
  }

  /**
   * Scans for any crashed sessions with dead/stale PIDs.
   */
  public async checkForCrashedSessions(): Promise<CrashedSessionInfo[]> {
    // TASK-210 — web: a stored document with uncheckpointed WAL frames that is
    // NOT the currently active session is a crash-recovery candidate. Multi-tab
    // liveness isn't tracked, so a doc actively written by another tab may also
    // surface here; restoring it then hits a lock conflict (surfaced, not a
    // silent crash) rather than data loss. Best-effort detection.
    if (!isTauriEnvironment()) {
      if (!this.isWebPersistenceActive()) return [];
      try {
        const entries = await webDocumentStorage.listDocuments();
        const crashed: CrashedSessionInfo[] = [];
        for (const entry of entries) {
          if (entry.docId === this.currentSessionId) continue;
          try {
            const { validFrames } = await webDocumentStorage.readWalFrames(entry.docId);
            if (validFrames.length === 0) continue;
            // The reused native restore modal reads the document name/dims from
            // `manifest_json`. The catalog title is the only cheap metadata
            // available at scan time — feed it in so the prompt shows the real
            // document name instead of the "Untitled Document" fallback.
            crashed.push({
              session_id: entry.docId,
              timestamp: entry.updatedAt,
              pid: 0,
              manifest_json: entry.title
                ? JSON.stringify({ documentName: entry.title })
                : null,
              has_thumbnail: Boolean(entry.thumbnail && entry.thumbnail.byteLength > 0),
              thumbnail_data_url: null,
            });
          } catch {
            // unreadable document → skip this candidate
          }
        }
        return crashed;
      } catch (err) {
        console.warn('[RecoveryService] Web crashed-session scan failed:', err);
        return [];
      }
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const sessions = await invoke<CrashedSessionInfo[]>('recovery_check_crashed_sessions');
      return sessions || [];
    } catch (err) {
      console.warn('[RecoveryService] Error checking crashed sessions:', err);
      return [];
    }
  }

  /**
   * Discards an unrecovered crashed session directory.
   */
  public async discardCrashedSession(sessionId: string): Promise<void> {
    // TASK-210 — web: discarding recovery reverts the document to its last
    // checkpoint by truncating the uncheckpointed WAL (the stored document and
    // its raster snapshot are kept; only the pending replay is dropped).
    if (!isTauriEnvironment()) {
      if (!this.isWebPersistenceActive()) return;
      try {
        await webDocumentStorage.truncateWal(sessionId);
      } catch (err) {
        console.warn('[RecoveryService] Failed to discard crashed session WAL:', err);
      }
      return;
    }
    try {
      const invoke = await this.getInvoke();
      await invoke('recovery_close_session', { sessionId });
    } catch (err) {
      console.warn('[RecoveryService] Failed to discard crashed session:', err);
    }
  }

  /**
   * Discards multiple unrecovered crashed session directories.
   * Returns which session IDs succeeded and which (if any) failed.
   */
  public async discardAllCrashedSessions(
    sessionIds: readonly string[]
  ): Promise<{ discardedIds: string[]; failedIds: string[] }> {
    const uniqueIds = Array.from(new Set(sessionIds.filter(Boolean)));
    if (uniqueIds.length === 0) {
      return { discardedIds: [], failedIds: [] };
    }
    // TASK-210 — web: discarding reverts each document to its last checkpoint
    // by truncating its uncheckpointed WAL (stored document + raster kept).
    if (!isTauriEnvironment()) {
      if (!this.isWebPersistenceActive()) {
        return { discardedIds: uniqueIds, failedIds: [] };
      }
      const discardedIds: string[] = [];
      const failedIds: string[] = [];
      for (const sessionId of uniqueIds) {
        try {
          await webDocumentStorage.truncateWal(sessionId);
          discardedIds.push(sessionId);
        } catch (err) {
          console.warn(
            `[RecoveryService] Failed to discard crashed session WAL "${sessionId}":`,
            err
          );
          failedIds.push(sessionId);
        }
      }
      return { discardedIds, failedIds };
    }

    const discardedIds: string[] = [];
    const failedIds: string[] = [];

    let invoke: typeof import('@tauri-apps/api/core').invoke;
    try {
      invoke = await this.getInvoke();
    } catch (err) {
      console.warn('[RecoveryService] Failed to load Tauri invoke for discard all:', err);
      return { discardedIds: [], failedIds: uniqueIds };
    }

    for (const sessionId of uniqueIds) {
      try {
        await invoke('recovery_close_session', { sessionId });
        discardedIds.push(sessionId);
      } catch (err) {
        console.warn(`[RecoveryService] Failed to discard crashed session "${sessionId}":`, err);
        failedIds.push(sessionId);
      }
    }

    return { discardedIds, failedIds };
  }

  /**
   * Loads raw snapshot and parsed WAL entries for replaying a crashed session.
   */
  public async loadSessionData(sessionId: string): Promise<RecoveryReplayData> {
    // TASK-210 — web: load the manifest + uncheckpointed WAL frames from OPFS
    // for replay. WAL payloads are deflate-compressed JSON (see logStrokeDelta /
    // logLayerMutation), so each valid frame is inflated back to its JSON bytes.
    // `base_snapshot` is null on web: there is no INKG v1 base snapshot — the
    // raster lives in the `.ink` snapshot file, which the caller hydrates
    // separately through the engine open path (open_ink_bytes).
    if (!isTauriEnvironment()) {
      if (!this.isWebPersistenceActive()) {
        throw new Error('Recovery requires Tauri or web OPFS persistence');
      }
      const loaded = await webDocumentStorage.loadDocument(sessionId);
      if (!loaded) {
        throw new Error(`No stored document to recover: ${sessionId}`);
      }
      const { validFrames } = await webDocumentStorage.readWalFrames(sessionId);
      const wal_entries: WalEntryData[] = [];
      for (const frame of validFrames) {
        let payload: Uint8Array;
        try {
          payload = await inflateAsync(frame.payload);
        } catch {
          continue; // corrupted/uninflateable payload → skip this entry
        }
        wal_entries.push({ entry_type: frame.entryType, payload });
      }
      return {
        session_id: sessionId,
        manifest_json: JSON.stringify(loaded.manifest),
        base_snapshot: null,
        wal_entries,
      };
    }
    const { invoke } = await import('@tauri-apps/api/core');
    const raw = await invoke<ArrayBuffer | Uint8Array | RecoveryReplayData>(
      'recovery_load_session_data',
      undefined,
      {
        headers: {
          'x-session-id': encodeURIComponent(sessionId),
        },
      }
    );
    if (raw instanceof ArrayBuffer || raw instanceof Uint8Array) {
      return decodeRecoveryReplayData(raw);
    }
    return raw;
  }
}

export const recoveryService = new RecoveryService();
