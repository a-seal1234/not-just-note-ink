/**
 * Receiver side of collaborators' LIVE strokes ("drafts").
 *
 * STROKE_START / STROKE_CHUNK bypass the incoming tile queue and are forwarded to the native
 * engine at once, which rasterizes the draft with the author's brush at the stroke's own layer
 * position. On STROKE_FINISH the draft is NOT dropped here: `useMultiplayer` hands it over to
 * the stroke's committed tiles in the native collab FIFO (`nativeCollabApplyTileDeltas(...,
 * disposeStrokes)`), so the draft disappears in the very frame the final pixels appear.
 *
 * This controller keeps the JS bookkeeping (which strokes are live, on which layer, for which
 * peer), resolves brush tips, and drops drafts that would otherwise stay forever (lost FINISH,
 * author went silent, layer deleted, peer left, document resynced, disconnect).
 */
import type { BrushSettings, Point, ToolType } from '../types/editor';
import type {
  BrushAssetRefs,
  StrokeChunkMessage,
  StrokeStartMessage,
  LayerMaskDataMessage,
  TileVerdictMessage,
  WireSymmetryRuler,
} from '../types/multiplayer';
import { getBrushAssetDataUrl } from './brushAssetSync';
import {
  NativeRemoteStrokePoint,
  NativeRemoteStrokeStartParams,
  NativeTileBatchEntry,
  ensureNativeTextureUploaded,
  nativeCollabRemoteDraftsClear,
  nativeCollabRemoteLayerDispose,
  nativeCollabRemotePeerDispose,
  nativeCollabRemoteStrokeChunk,
  nativeCollabRemoteStrokeDispose,
  nativeCollabRemoteStrokeFinish,
  nativeCollabRemoteStrokeStart,
} from './nativeEngineBridge';

/** Draft kept after STROKE_FINISH if its tiles never arrive. */
export const REMOTE_DRAFT_FINISHED_TIMEOUT_MS = 10_000;
/** Draft dropped when the author sends nothing for this long. */
export const REMOTE_DRAFT_IDLE_TIMEOUT_MS = 30_000;
/** How long a stroke start waits for its brush tip upload before drawing with a round tip. */
export const REMOTE_DRAFT_TIP_WAIT_MS = 250;

export interface RemoteDraftNative {
  start: (params: NativeRemoteStrokeStartParams) => Promise<void> | void;
  chunk: (peerId: string, strokeId: string, points: NativeRemoteStrokePoint[]) => Promise<void> | void;
  finish: (peerId: string, strokeId: string) => Promise<void> | void;
  disposeStroke: (peerId: string, strokeId: string) => Promise<void> | void;
  disposePeer: (peerId: string) => Promise<void> | void;
  disposeLayer: (layerId: string) => Promise<void> | void;
  clearAll: () => Promise<void> | void;
  /** Resolves a brush asset hash to an uploaded native tip key (`tip:<hash>`), or null. */
  resolveTip: (assetHash: string) => Promise<string | null>;
}

const defaultNative: RemoteDraftNative = {
  start: nativeCollabRemoteStrokeStart,
  chunk: nativeCollabRemoteStrokeChunk,
  finish: nativeCollabRemoteStrokeFinish,
  disposeStroke: nativeCollabRemoteStrokeDispose,
  disposePeer: nativeCollabRemotePeerDispose,
  disposeLayer: nativeCollabRemoteLayerDispose,
  clearAll: nativeCollabRemoteDraftsClear,
  resolveTip: (assetHash) => ensureNativeTextureUploaded(getBrushAssetDataUrl(assetHash), 'tip'),
};

interface DraftEntry {
  peerId: string;
  strokeId: string;
  layerId: string;
  /** Native start sent (or skipped): chunks are chained behind it to keep their order. */
  ready: Promise<void>;
  /** Handed off / disposed: pending start or chunks must not reach the engine any more. */
  dead: boolean;
  finished: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const clamp = (v: unknown, lo: number, hi: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;

/** Native live-draft brush from the author's wire brush settings. */
export function draftParamsFromBrush(
  peerId: string,
  strokeId: string,
  layerId: string,
  bs: Partial<BrushSettings> | undefined,
  tool: ToolType | undefined,
  tipKey: string | null,
  symmetry: WireSymmetryRuler | null | undefined
): NativeRemoteStrokeStartParams {
  const s = bs ?? {};
  // `thickness` > 1 flattens the other axis: same ellipse, rotated a quarter turn.
  const thickness = clamp(s.thickness, 0.05, 20, 1);
  const roundness = thickness <= 1 ? thickness : 1 / thickness;
  const baseAngle = clamp(s.customTipAngle, -3600, 3600, 0);
  return {
    peerId,
    strokeId,
    layerId,
    color: typeof s.color === 'string' && s.color ? s.color : '#000000',
    size: clamp(s.size, 0.5, 5000, 10),
    opacity: clamp(s.opacity, 0, 1, 1),
    hardness: clamp(s.hardness, 0, 1, 0.9),
    isEraser: tool === 'eraser' || s.isTransparentInk === true,
    usePressureSize: s.usePressure !== false,
    flow: clamp(s.flow, 0, 1, 1),
    spacing: clamp(s.spacing, 0.01, 1, 0.1),
    roundness,
    angleDeg: thickness > 1 ? baseAngle + 90 : baseAngle,
    usePressureOpacity: s.opacitySensor?.usePressure === true,
    minSizeFactor: clamp(s.minSizeFactor, 0, 1, 0.1),
    tipHash: tipKey,
    symmetry: symmetry ?? null,
  };
}

export function toNativeDraftPoint(p: Point): NativeRemoteStrokePoint {
  return {
    x: p.x,
    y: p.y,
    pressure: Number.isFinite(p.pressure) ? p.pressure : 1,
    width: Number.isFinite(p.width) ? p.width : 0,
    tiltX: p.tiltX ?? 0,
    tiltY: p.tiltY ?? 0,
    twist: p.twist ?? 0,
    isCorner: p.isCorner === true,
  };
}

const isFinitePoint = (p: Point | undefined | null): p is Point =>
  !!p && Number.isFinite(p.x) && Number.isFinite(p.y);

export class RemoteDraftController {
  private drafts = new Map<string, DraftEntry>();
  /** Brush asset hash -> uploaded native tip key (or in-flight upload). */
  private tipKeys = new Map<string, Promise<string | null>>();
  /** Finished drafts whose tile handoff is queued: key -> dispose backstop timer. */
  private handoffBackstops = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private native: RemoteDraftNative = defaultNative) {}

  private key(peerId: string | number, strokeId: string): string {
    return `${String(peerId)}\u0000${strokeId}`;
  }

  get size(): number {
    return this.drafts.size;
  }

  has(peerId: string | number, strokeId: string): boolean {
    return this.drafts.has(this.key(peerId, strokeId));
  }

  layerOf(peerId: string | number, strokeId: string): string | undefined {
    return this.drafts.get(this.key(peerId, strokeId))?.layerId;
  }

  private resolveTip(refs: BrushAssetRefs | undefined): Promise<string | null> {
    const hash = refs?.tipHash;
    if (!hash) return Promise.resolve(null);
    let p = this.tipKeys.get(hash);
    if (!p) {
      p = this.native.resolveTip(hash).catch(() => null);
      this.tipKeys.set(hash, p);
      // A failed lookup (asset not received yet) may succeed on a later stroke.
      void p.then((k) => {
        if (!k) this.tipKeys.delete(hash);
      });
    }
    return p;
  }

  private arm(entry: DraftEntry): void {
    if (entry.timer !== null) clearTimeout(entry.timer);
    const ms = entry.finished ? REMOTE_DRAFT_FINISHED_TIMEOUT_MS : REMOTE_DRAFT_IDLE_TIMEOUT_MS;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (this.drafts.get(this.key(entry.peerId, entry.strokeId)) !== entry) return;
      this.disposeStroke(entry.peerId, entry.strokeId);
    }, ms);
  }

  private drop(entry: DraftEntry): void {
    entry.dead = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.drafts.delete(this.key(entry.peerId, entry.strokeId));
  }

  /** STROKE_START: create the native draft and stamp the first point right away. */
  start(msg: StrokeStartMessage): void {
    if (!msg.strokeId || !msg.layerId || msg.noDraft === true) return;
    const peerId = String(msg.peerId);
    const k = this.key(peerId, msg.strokeId);
    const prev = this.drafts.get(k);
    if (prev) this.drop(prev);

    const entry: DraftEntry = {
      peerId,
      strokeId: msg.strokeId,
      layerId: msg.layerId,
      ready: Promise.resolve(),
      dead: false,
      finished: false,
      timer: null,
    };
    this.drafts.set(k, entry);
    this.arm(entry);

    const tip = this.resolveTip(msg.brushAssetRefs);
    const tipWithDeadline = Promise.race<string | null>([
      tip,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), REMOTE_DRAFT_TIP_WAIT_MS)),
    ]);
    const first = msg.startPoint;
    entry.ready = tipWithDeadline.then(async (tipKey) => {
      if (entry.dead) return;
      await this.native.start(
        draftParamsFromBrush(
          peerId,
          msg.strokeId,
          msg.layerId,
          msg.brushSettings,
          msg.tool,
          tipKey,
          msg.symmetryRuler
        )
      );
      if (!entry.dead && isFinitePoint(first)) {
        await this.native.chunk(peerId, msg.strokeId, [toNativeDraftPoint(first)]);
      }
    }).catch((err) => {
      console.warn('[Collab] remote draft start failed:', err);
    });
  }

  /** STROKE_CHUNK: unknown strokes (start lost) are ignored; points stay in order. */
  chunk(msg: StrokeChunkMessage): void {
    const entry = this.drafts.get(this.key(msg.peerId, msg.strokeId));
    if (!entry || entry.dead || entry.finished || !Array.isArray(msg.points)) return;
    const pts = msg.points.filter(isFinitePoint).map(toNativeDraftPoint);
    if (pts.length === 0) return;
    this.arm(entry);
    entry.ready = entry.ready.then(() => {
      if (entry.dead) return;
      return this.native.chunk(entry.peerId, entry.strokeId, pts);
    }).catch(() => {});
  }

  /**
   * STROKE_FINISH: the pen is up. Returns true when a draft exists; the caller then hands it
   * over to the stroke's tiles (and calls `forget`).
   */
  finish(peerId: string | number, strokeId: string): boolean {
    const entry = this.drafts.get(this.key(peerId, strokeId));
    if (!entry) return false;
    entry.finished = true;
    this.arm(entry);
    // Sent even if the handoff (`forget`) comes first: it only arms the engine-side 10 s
    // safety timeout, and is a no-op for a draft that is already gone.
    entry.ready = entry.ready.then(() => this.native.finish(entry.peerId, entry.strokeId)).catch(() => {});
    return true;
  }

  /**
   * The native handoff for this stroke is queued (its draft goes away with the tiles): stop
   * tracking it, and skip a start / chunks that are still waiting for their tip.
   */
  forget(peerId: string | number, strokeId: string): void {
    const key = this.key(peerId, strokeId);
    const entry = this.drafts.get(key);
    if (!entry) return;
    const finished = entry.finished;
    this.drop(entry);
    if (!finished) return;
    // The handoff is queued but not confirmed yet: keep a dispose backstop so a
    // failed (or hung) tile batch cannot leave the draft on screen forever.
    this.clearHandoffBackstop(key);
    this.handoffBackstops.set(
      key,
      setTimeout(() => {
        this.handoffBackstops.delete(key);
        void entry.ready.then(() => this.native.disposeStroke(entry.peerId, entry.strokeId));
      }, REMOTE_DRAFT_FINISHED_TIMEOUT_MS)
    );
  }

  /** The tile batch carrying this stroke's handoff applied: drop the backstop. */
  confirmHandoff(peerId: string | number, strokeId: string): void {
    this.clearHandoffBackstop(this.key(peerId, strokeId));
  }

  /** The tile batch failed: dispose now instead of waiting for the backstop. */
  disposeFailedHandoff(peerId: string | number, strokeId: string): void {
    this.clearHandoffBackstop(this.key(peerId, strokeId));
    void this.native.disposeStroke(String(peerId), strokeId);
  }

  private clearHandoffBackstop(key: string): void {
    const timer = this.handoffBackstops.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.handoffBackstops.delete(key);
    }
  }

  /** Pending post-handoff dispose backstops (tests / diagnostics). */
  get handoffBackstopCount(): number {
    return this.handoffBackstops.size;
  }

  disposeStroke(peerId: string | number, strokeId: string): void {
    const entry = this.drafts.get(this.key(peerId, strokeId));
    if (!entry) return;
    this.drop(entry);
    // Behind a start that may still be in flight, so the dispose cannot overtake it.
    void entry.ready.then(() => this.native.disposeStroke(entry.peerId, entry.strokeId));
  }

  disposePeer(peerId: string | number): void {
    const peerKey = String(peerId);
    const pending: Promise<void>[] = [];
    for (const entry of [...this.drafts.values()]) {
      if (entry.peerId !== peerKey) continue;
      this.drop(entry);
      pending.push(entry.ready);
    }
    void Promise.all(pending).then(() => this.native.disposePeer(peerKey));
  }

  disposeLayer(layerId: string): void {
    const pending: Promise<void>[] = [];
    for (const entry of [...this.drafts.values()]) {
      if (entry.layerId !== layerId) continue;
      this.drop(entry);
      pending.push(entry.ready);
    }
    void Promise.all(pending).then(() => this.native.disposeLayer(layerId));
  }

  /** Document replaced (sync) or session ended: every draft goes. */
  clearAll(): void {
    for (const timer of this.handoffBackstops.values()) clearTimeout(timer);
    this.handoffBackstops.clear();
    const pending: Promise<void>[] = [];
    for (const entry of [...this.drafts.values()]) {
      this.drop(entry);
      pending.push(entry.ready);
    }
    void Promise.all(pending).then(() => this.native.clearAll());
  }
}

/** The app-wide receiver of collaborators' live strokes. */
export const remoteDraftController = new RemoteDraftController();

export type NativeTileApplyFn = (
  batch: NativeTileBatchEntry[],
  disposeStrokes: Array<[string, string]>
) => Promise<unknown>;

/**
 * Ordered native apply pipeline for remote tiles: packets go to the engine strictly in arrival
 * order, one native batch call at a time. A draft handoff (`[peerId, strokeId]`) is queued
 * right behind the stroke's own tiles and travels in the same native call as the last of them
 * (or in the next one when those are already in flight), never before them.
 */
export class NativeTileApplyPipeline {
  private tiles: NativeTileBatchEntry[] = [];
  private handoffs: Array<[string, string]> = [];
  private inFlight = false;

  constructor(
    private apply: NativeTileApplyFn,
    private onError: (err: unknown) => void = (err) =>
      console.error('[Multiplayer] Failed to apply remote tile batch:', err),
    private drafts: RemoteDraftController = remoteDraftController
  ) {}

  get pendingTileCount(): number {
    return this.tiles.length;
  }

  get pendingHandoffCount(): number {
    return this.handoffs.length;
  }

  get isInFlight(): boolean {
    return this.inFlight;
  }

  enqueueTile(layerId: string, packet: Uint8Array, seq?: number): void {
    this.tiles.push(seq === undefined ? { layerId, packet } : { layerId, packet, seq });
  }

  /** The room's answer to an own tile, in order with the tiles that arrived around it. */
  enqueueVerdict(msg: TileVerdictMessage): void {
    const packet = new Uint8Array(12);
    const view = new DataView(packet.buffer);
    view.setUint32(0, msg.token, true);
    view.setInt32(4, msg.tileX, true);
    view.setInt32(8, msg.tileY, true);
    this.tiles.push({ layerId: msg.layerId, packet, seq: msg.version, verdict: true });
  }

  /** A layer mask of the room, for the engine to merge with the local one. */
  enqueueMask(msg: LayerMaskDataMessage): void {
    const solid = msg.solidFill !== undefined;
    const pixels = solid ? new Uint8Array([msg.solidFill!]) : msg.data;
    if (!pixels) return;
    const packet = new Uint8Array(18 + pixels.byteLength);
    packet[0] = msg.isFullReplace ? 1 : 0;
    packet[1] = solid ? 1 : 0;
    const view = new DataView(packet.buffer);
    [msg.x, msg.y, msg.width, msg.height].forEach((v, i) => view.setUint32(2 + i * 4, v, true));
    packet.set(pixels, 18);
    this.tiles.push({ layerId: msg.layerId, packet, seq: msg.seq ?? 0, mask: true });
  }

  enqueueHandoff(peerId: string, strokeId: string): void {
    this.handoffs.push([peerId, strokeId]);
  }

  /** Drops queued tiles (document resync). Handoffs stay: dropping a missing draft is a no-op. */
  clearTiles(): void {
    this.tiles.length = 0;
  }

  pump(): void {
    if (this.inFlight) return;
    if (this.tiles.length === 0 && this.handoffs.length === 0) return;
    const batch = this.tiles.splice(0, this.tiles.length);
    const disposeStrokes = this.handoffs.splice(0, this.handoffs.length);
    this.inFlight = true;
    let p: Promise<unknown>;
    try {
      p = Promise.resolve(this.apply(batch, disposeStrokes));
    } catch (err) {
      p = Promise.reject(err);
    }
    void p
      .then(() => {
        for (const [peerId, strokeId] of disposeStrokes) {
          this.drafts.confirmHandoff(peerId, strokeId);
        }
      })
      .catch((err) => {
        this.onError(err);
        // Drafts were forgotten optimistically when the handoff was queued; if
        // the batch never lands they would stay on screen, so dispose them now.
        for (const [peerId, strokeId] of disposeStrokes) {
          this.drafts.disposeFailedHandoff(peerId, strokeId);
        }
      })
      .finally(() => {
        this.inFlight = false;
        this.pump();
      });
  }
}
