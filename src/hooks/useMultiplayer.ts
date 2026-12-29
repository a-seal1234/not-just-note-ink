import { useState, useEffect, useCallback, useRef } from 'react';
import { safeLocalStorageSetItem } from '../utils/safeStorage';
import {
  AccessDeniedMessage,
  BrushRequestMessage,
  BrushShareMessage,
  CameraSyncMessage,
  CameraSyncRequestMessage,
  ChatMessage,
  CollabChatMessage,
  CollabDiagnostics,
  CollabPeer,
  CollabPeerCamera,
  CollabRole,
  CollabSharedBrushSnapshot,
  ConnectionStatus,
  SessionHostInfo,
  MultiplayerMessage,
  StateChecksumAuditMessage,
  StrokeStartMessage,
  StrokeChunkMessage,
  StrokeFinishMessage,
  BrushAssetDataMessage,
  BrushAssetRequestMessage,
  CursorMoveMessage,
  JoinAcceptedMessage,
  LayerMaskDataMessage,
  PeerBanMessage,
  PeerKickMessage,
  PeerRoleUpdateMessage,
  PeerUnbanMessage,
  TileResyncRequestMessage,
  MaskCompactRequestMessage,
  TileStreamMessage,
  TileVerdictMessage,
  SelectiveUndoMessage,
  WireLayerItem,
} from '../types/multiplayer';
import {
  buildP2pShareUrl,
  advancesResumeCursor,
  multiplayerService,
  parseCollabTarget,
  ParsedCollabTarget,
} from '../services/multiplayerService';
import type { WebRtcTurnConfig } from '../services/webrtcHostHub';
import {
  computeRoomAuthKey,
  computeRoomTopicHash,
  generateP2pRoomCredentials,
  normalizeRoomCode,
  normalizeRoomSecret,
} from '../services/webrtcSignaling';
import {
  getBrushAssetRecord,
  registerRemoteBrushAsset,
} from '../utils/brushAssetSync';
import { serializeLayerForWire } from '../utils/collabSyncUtils';
import { shouldHostAnswerDocSyncRequest } from '../utils/collabResync';
import {
  localizeCollabMessage,
  normalizeRole,
  peerIdEquals,
  validateIncomingRemoteMutation,
} from '../utils/collabPermissions';
import {
  MAX_CHAT_HISTORY,
  resolveBrushDisplayName,
  resolveShareableBrushTool,
} from '../utils/collabFeatures';
import {
  AnimationTimeline,
  CanvasColorMode,
  CanvasDimensions,
  LayerItem,
} from '../types/editor';
import { PerspectiveRuler, StraightRuler } from '../types/perspective';
import { ResizeCanvasOptions } from '../types/settings';
import { parseTileKey } from '../utils/tauriEnv';
import {
  TILE_CODEC_EMPTY,
  TILE_CODEC_SUBRECT_LZ4,
  applyTileSubRectPatch,
  serializeWireTilePacket,
} from '../utils/collabTileCodec';
import type { CollabDirtyLayer, CollabShadowOp } from '../utils/nativeEngineBridge';
import {
  isNativeCanvasActive,
  nativeCollabApplyTileDeltas,
  nativeCollabShadow,
  nativeCollabChecksum,
  nativeCollabStateChecksum,
  runSerializedNativeCollabOp,
  subscribeNativePointerStat,
} from '../utils/nativeEngineBridge';
import {
  DEFAULT_STATE_AUDIT_IDLE_MS,
  DEFAULT_STATE_AUDIT_INTERVAL_MS,
  TileContentHashCacheEntry,
  DocumentStateChecksum,
  buildDocumentStateChecksumFromNative,
  buildNativeDocumentStateChecksum,
  diffStateChecksums,
} from '../utils/collabDiagnostics';
import { uiStoreActions, useToolStore, useUiStore } from '../stores';
import {
  NICKNAME_CUSTOMIZED_STORAGE_KEY as NICKNAME_CUSTOMIZED_KEY,
  NICKNAME_STORAGE_KEY as NICKNAME_KEY,
} from '../types/settings';
import { createPeerCursorStore, PeerCursorStore } from '../utils/peerCursorStore';
import { NativeTileApplyPipeline, remoteDraftController } from '../utils/collabRemoteDrafts';
import { listenForDeepLinks, takePendingDeepLinks } from '../utils/deepLink';
import { t, td } from '../i18n';

const PEER_COLORS = [
  '#f43f5e', // Rose
  '#3b82f6', // Blue
  '#10b981', // Emerald
  '#f59e0b', // Amber
  '#8b5cf6', // Violet
  '#06b6d4', // Cyan
  '#ec4899', // Pink
  '#84cc16', // Lime
];

export const RECONNECT_BASE_DELAY_MS = 1000;
export const RECONNECT_MAX_DELAY_MS = 30000;
/** After this many failed attempts the user is told once; the attempts go on until they leave. */
export const RECONNECT_NOTICE_ATTEMPT = 12;

export function computeReconnectDelayMs(
  attempt: number,
  rng: () => number = Math.random
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const exp = Math.min(
    RECONNECT_MAX_DELAY_MS,
    RECONNECT_BASE_DELAY_MS * Math.pow(2, safeAttempt - 1)
  );
  const raw = rng();
  const clampedRng = Math.max(0, Math.min(1, Number.isFinite(raw) ? raw : 0.5));
  const jitterFactor = 0.8 + 0.4 * clampedRng; // +/- 20% jitter
  return Math.min(RECONNECT_MAX_DELAY_MS, Math.round(exp * jitterFactor));
}

function getRandomColor(): string {
  return PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)];
}

export function isTauriEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI__ || (window as any).isTauri
  );
}

function getInitialPeerName(): string {
  if (typeof window === 'undefined') return 'Guest';
  try {
    const isCustomized = localStorage.getItem(NICKNAME_CUSTOMIZED_KEY) === '1';
    const saved = (localStorage.getItem(NICKNAME_KEY) || '').trim();
    if (isCustomized && saved) {
      return saved;
    }
    if (!isTauriEnvironment()) {
      return 'Guest';
    }
    return 'Artist';
  } catch {
    return isTauriEnvironment() ? 'Artist' : 'Guest';
  }
}

type ActiveSessionParams =
  | {
      kind: 'ws';
      wsUrl: string;
      token?: string;
      roomName: string;
      host: string;
      port: number;
      isSecure: boolean;
      isHost: boolean;
    }
  | {
      kind: 'webrtc-guest';
      roomCode: string;
      roomSecret: string;
      roomHash: string;
      roomName: string;
      customSignalingUrl?: string;
      isHost: false;
    };

function getWebRtcNetworkConfigFromSettings(signalingOverride?: string): {
  customSignalingUrl?: string;
  turnConfig?: WebRtcTurnConfig;
} {
  const settings = useUiStore.getState().appSettings;
  const customSignalingUrl = (signalingOverride || settings.collabSignalingUrl || '').trim() || undefined;
  const turnUrl = (settings.collabTurnUrl || '').trim();
  const turnConfig: WebRtcTurnConfig | undefined = turnUrl
    ? {
        turnUrl,
        turnUsername: settings.collabTurnUsername || undefined,
        turnCredential: settings.collabTurnCredential || undefined,
      }
    : undefined;
  return { customSignalingUrl, turnConfig };
}

export interface AuthoritativeTileCursor {
  seq: number;
  senderKey: string;
}

export interface RemoteAppliedTileEntry {
  tileKey: string;
  senderId?: string | number;
}

export interface RemoteTileBatchInfo {
  layerId: string;
  tiles: RemoteAppliedTileEntry[];
  appliedCount: number;
}

/**
 * Authoritative incoming tile ordering gate:
 * - When `seq` is present (stateful Rust server or WebRTC Host Hub), strictly orders by
 *   `(serverSeq, senderId)` and never rejects updates using client-local `tile.version`.
 * - When `seq` is absent (unsequenced dumb relay), compares client-local `tile.version`
 *   strictly per `(tileKey, senderId)` so independent peer counters never drop each other.
 */
export function evaluateIncomingTileOrder(
  tMsg: Pick<
    TileStreamMessage,
    'layerId' | 'tileX' | 'tileY' | 'version' | 'data' | 'subRect' | 'seq' | 'senderId' | 'codec'
  >,
  authMap: Map<string, AuthoritativeTileCursor>,
  unsequencedSenderVersions: Map<string, number>
): boolean {
  const tileKey = `${tMsg.layerId}:${tMsg.tileX}:${tMsg.tileY}`;
  const senderKey =
    tMsg.senderId !== undefined && tMsg.senderId !== null ? String(tMsg.senderId) : '';

  if (typeof tMsg.seq === 'number' && Number.isSafeInteger(tMsg.seq) && tMsg.seq >= 0) {
    const prev = authMap.get(tileKey);
    if (prev !== undefined) {
      if (tMsg.seq < prev.seq) {
        return false;
      }
      if (tMsg.seq === prev.seq && senderKey <= prev.senderKey) {
        return false;
      }
    }
    authMap.set(tileKey, { seq: tMsg.seq, senderKey });
    return true;
  }

  if (senderKey.length > 0) {
    const senderTileKey = `${tileKey}\0${senderKey}`;
    const prevVer = unsequencedSenderVersions.get(senderTileKey);
    // Native mode never decodes tile bodies in JS (`data` is always null there), so the wire
    // codec byte is the only reliable way to tell a real EMPTY tombstone from a pixel tile.
    const isEmptyTombstone =
      tMsg.codec !== undefined
        ? tMsg.codec === TILE_CODEC_EMPTY
        : tMsg.data === null && !tMsg.subRect;
    if (
      !isEmptyTombstone &&
      prevVer !== undefined &&
      tMsg.version > 0 &&
      tMsg.version <= prevVer
    ) {
      return false;
    }
    if (isEmptyTombstone) {
      unsequencedSenderVersions.delete(senderTileKey);
    } else if (tMsg.version > 0) {
      unsequencedSenderVersions.set(senderTileKey, tMsg.version);
    }
  }
  return true;
}

/** Upper bound of tile coords one whole-layer resync may encode (8K × 8K = 1024 tiles). */
const MAX_RESYNC_GRID_TILES = 4096;

/**
 * Every `(tx, ty)` of the document's 256-px tile grid, or `null` when the document is too large
 * (callers then fall back to encoding only the populated tiles).
 */
export function buildDocumentTileGridCoords(
  dims: { width: number; height: number } | null | undefined
): { tx: number; ty: number }[] | null {
  if (!dims || !(dims.width > 0) || !(dims.height > 0)) return null;
  const cols = Math.ceil(dims.width / 256);
  const rows = Math.ceil(dims.height / 256);
  if (cols * rows > MAX_RESYNC_GRID_TILES) return null;
  const out: { tx: number; ty: number }[] = [];
  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < cols; tx++) {
      out.push({ tx, ty });
    }
  }
  return out;
}

/**
 * Local document checksum for `STATE_CHECKSUM_AUDIT`: the exact Rust per-tile checksum when the
 * native engine provides it (diverged tiles are pinpointed by `tileDigests`), else the legacy
 * whole-document hash. Host and guests run the same build, so both sides pick the same method.
 */
async function computeLocalStateChecksum(
  layers: ReadonlyArray<LayerItem>
): Promise<DocumentStateChecksum> {
  try {
    const exact = await nativeCollabStateChecksum();
    if (exact) return buildDocumentStateChecksumFromNative(layers, exact);
  } catch {
    // Older engine without the command: fall through to the legacy checksum.
  }
  const hashHex = await nativeCollabChecksum();
  return buildNativeDocumentStateChecksum(layers, hashHex);
}

export type PendingTileBatchEntry =
  | { kind: 'full'; msg: TileStreamMessage }
  | { kind: 'subrects'; patches: TileStreamMessage[] };

/**
 * Coalesces one incoming `BINARY_TILE` into the per-frame pending batch without letting a full
 * tile and a SUBRECT patch for the same tile clobber each other.
 *
 * - A full tile (or EMPTY tombstone) fully determines the tile, so it replaces whatever is
 *   pending for that key.
 * - A patch stacks after the pending full tile: merged in JS when its pixels are decoded (web
 *   mode), otherwise the full tile is handed to `enqueueFull` FIRST and the patch starts the
 *   pending patch list, so the patch always lands on top of its base, never under it.
 *
 * Native mode leaves `subRect` undecoded, so the codec byte decides whether this is a patch.
 */
export function coalesceIncomingTile(
  pending: Map<string, PendingTileBatchEntry>,
  tMsg: TileStreamMessage,
  enqueueFull: (layerId: string, packet: Uint8Array, seq?: number) => void
): void {
  const tileKey = `${tMsg.layerId}:${tMsg.tileX}:${tMsg.tileY}`;
  const isSubRect = Boolean(tMsg.subRect) || tMsg.codec === TILE_CODEC_SUBRECT_LZ4;
  if (!isSubRect) {
    pending.set(tileKey, { kind: 'full', msg: tMsg });
    return;
  }
  const existing = pending.get(tileKey);
  if (existing?.kind === 'full') {
    if (
      tMsg.subRect &&
      existing.msg.data !== null &&
      existing.msg.format === tMsg.format &&
      applyTileSubRectPatch(existing.msg.data, tMsg.format, tMsg.subRect)
    ) {
      existing.msg = {
        ...existing.msg,
        rawPacket: undefined,
        version: tMsg.version,
        seq: tMsg.seq,
        senderId: tMsg.senderId,
      };
      return;
    }
    // Flush the pending full tile first so a patch that can't merge in place never drops it.
    pending.delete(tileKey);
    const fullWire =
      existing.msg.rawPacket ??
      serializeWireTilePacket({
        layerId: existing.msg.layerId,
        tileX: existing.msg.tileX,
        tileY: existing.msg.tileY,
        format: existing.msg.format,
        version: existing.msg.version,
        data: existing.msg.data,
      });
    // Queued (not applied concurrently) so the patches that follow in the same frame are
    // guaranteed to land on top of this full tile.
    enqueueFull(existing.msg.layerId, fullWire, existing.msg.seq);
    pending.set(tileKey, { kind: 'subrects', patches: [tMsg] });
  } else if (existing?.kind === 'subrects') {
    existing.patches.push(tMsg);
  } else {
    pending.set(tileKey, { kind: 'subrects', patches: [tMsg] });
  }
}

/** Sends tiles that hold local work the room lacks (merged under a peer's, or drawn offline). */
export function sendDirtyTiles(dirty: CollabDirtyLayer[] | undefined): void {
  for (const { layerId, coords, mask } of dirty ?? []) {
    if (coords.length > 0) {
      multiplayerService.streamNativeLayerTiles(layerId, {
        coords: coords.map(([tx, ty]) => ({ tx, ty })),
      });
    }
    if (mask) multiplayerService.sendNativeLayerMask(layerId);
  }
}

/** Queues a shadow step behind every native collab op that is already on its way. */
function queueShadowOp(op: CollabShadowOp, args?: { layerId?: string; version?: number }): void {
  void runSerializedNativeCollabOp(() => nativeCollabShadow(op, args))
    .then(sendDirtyTiles)
    .catch((err) => console.warn(`[Multiplayer] Shadow step "${op}" failed:`, err));
}

async function startHostShadow(): Promise<void> {
  if (!isNativeCanvasActive()) return;
  try {
    await runSerializedNativeCollabOp(() => nativeCollabShadow('host'));
    multiplayerService.setTileVersioning(true);
  } catch (err) {
    console.warn('[Multiplayer] Tile versions are off for this session:', err);
  }
}

/** No snapshot tile for this long: the snapshot is complete. */
const SNAPSHOT_QUIET_MS = 3000;
const DIAGNOSTICS_POLL_INTERVAL_MS = 1500;
const AUDIT_RESYNC_COOLDOWN_MS = 15_000;

function areDiagnosticsDisplayEqual(
  a: CollabDiagnostics | null,
  b: CollabDiagnostics | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.transport === b.transport &&
    a.iceCandidateType === b.iceCandidateType &&
    Math.round(a.rttMs ?? -1) === Math.round(b.rttMs ?? -1) &&
    Math.round(a.txBytesPerSec / 64) === Math.round(b.txBytesPerSec / 64) &&
    Math.round(a.rxBytesPerSec / 64) === Math.round(b.rxBytesPerSec / 64) &&
    Math.round(a.txMsgsPerSec) === Math.round(b.txMsgsPerSec) &&
    Math.round(a.rxMsgsPerSec) === Math.round(b.rxMsgsPerSec) &&
    a.tileQueueDepth === b.tileQueueDepth &&
    a.droppedEphemeralCount === b.droppedEphemeralCount &&
    a.lastAuditStatus === b.lastAuditStatus &&
    a.auditResyncCount === b.auditResyncCount &&
    a.lastAuditAt === b.lastAuditAt
  );
}

export interface UseMultiplayerProps {
  dimensions: CanvasDimensions;
  colorMode: CanvasColorMode;
  layers: LayerItem[];
  perspectiveRuler?: PerspectiveRuler | null;
  straightRuler?: StraightRuler | null;
  animationTimeline?: AnimationTimeline | null;
  onRemoteStrokeStart?: (msg: StrokeStartMessage) => void;
  onRemoteStrokeChunk?: (msg: StrokeChunkMessage) => void;
  onRemoteStrokeFinish?: (msg: StrokeFinishMessage) => void;
  onRemoteLayerAction?: (msg: MultiplayerMessage) => void;
  onRemoteMaskData?: (msg: LayerMaskDataMessage) => void;
  onRemotePerspectiveRuler?: (ruler: PerspectiveRuler | null) => void;
  onRemoteStraightRuler?: (ruler: StraightRuler | null) => void;
  onRemoteAnimationSync?: (timeline: AnimationTimeline | null) => void;
  onRemoteCanvasResize?: (dimensions: CanvasDimensions, options: ResizeCanvasOptions) => void;
  onRemoteDocSync?: (
    dimensions: CanvasDimensions,
    colorMode: CanvasColorMode,
    layers: WireLayerItem[],
    assignedLayerId?: string,
    roomName?: string,
    perspectiveRuler?: PerspectiveRuler | null,
    straightRuler?: StraightRuler | null,
    animationTimeline?: AnimationTimeline | null,
    isReconnect?: boolean
  ) => void;
  onRemoteJoinRequest?: (
    peer: CollabPeer
  ) => { assignedLayerId: string; updatedLayers: LayerItem[] } | void;
  onRemoteAssignedLayer?: (layerId: string) => void;
  onRemoteSelectiveUndo?: (strokeId: string, peerId: string | number) => void;
  onRemoteTileApplied?: (layerId: string, batchInfo?: RemoteTileBatchInfo) => void;
  onRemotePeerLeft?: (peerId: string | number) => void;
  onRemoteCameraSync?: (peerId: string | number, camera: CollabPeerCamera) => void;
  onCameraSyncRequest?: (requesterPeerId?: string | number) => void;
  onBrushRequest?: (requesterPeerId: string | number) => void;
  onRemoteBrushShare?: (snapshot: CollabSharedBrushSnapshot, explicit?: boolean) => void;
  enableConsistencyAudit?: boolean;
  auditIntervalMs?: number;
  auditIdleMs?: number;
  showToast: (msg: string) => void;
}

export function useMultiplayer({
  dimensions,
  colorMode,
  layers,
  perspectiveRuler = null,
  straightRuler = null,
  animationTimeline = null,
  onRemoteStrokeStart,
  onRemoteStrokeChunk,
  onRemoteStrokeFinish,
  onRemoteLayerAction,
  onRemoteMaskData,
  onRemotePerspectiveRuler,
  onRemoteStraightRuler,
  onRemoteAnimationSync,
  onRemoteCanvasResize,
  onRemoteDocSync,
  onRemoteJoinRequest,
  onRemoteAssignedLayer,
  onRemoteSelectiveUndo,
  onRemoteTileApplied,
  onRemotePeerLeft,
  onRemoteCameraSync,
  onCameraSyncRequest,
  onBrushRequest,
  onRemoteBrushShare,
  enableConsistencyAudit = true,
  auditIntervalMs = DEFAULT_STATE_AUDIT_INTERVAL_MS,
  auditIdleMs = DEFAULT_STATE_AUDIT_IDLE_MS,
  showToast,
}: UseMultiplayerProps) {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected');
  const [isConnected, setIsConnected] = useState(false);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [isHost, setIsHost] = useState(false);
  const [myRole, setMyRole] = useState<CollabRole>('editor');
  const [hostInfo, setHostInfo] = useState<SessionHostInfo | null>(null);
  const [peers, setPeers] = useState<CollabPeer[]>([]);
  const [bannedPeerIds, setBannedPeerIds] = useState<string[]>([]);
  const [diagnostics, setDiagnostics] = useState<CollabDiagnostics | null>(null);

  const peersRef = useRef<CollabPeer[]>([]);
  const myRoleRef = useRef<CollabRole>('editor');
  const bannedPeerIdsRef = useRef<Set<string>>(new Set());
  const peerRolesRef = useRef<Map<string, CollabRole>>(new Map());

  const [myPeer, setMyPeer] = useState<CollabPeer>(() => ({
    id: `peer-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    name: getInitialPeerName(),
    color: getRandomColor(),
    role: 'editor',
  }));
  const myPeerRef = useRef(myPeer);

  const [activePings, setActivePings] = useState<
    Array<{ id: string; x: number; y: number; color: string; name: string }>
  >([]);
  const [chatMessages, setChatMessages] = useState<CollabChatMessage[]>([]);
  const [unreadChatCount, setUnreadChatCount] = useState(0);
  const chatSeenIdsRef = useRef<Set<string>>(new Set());
  const isChatVisibleRef = useRef(false);
  const peerBrushesRef = useRef<Record<string, CollabSharedBrushSnapshot>>({});
  const peerCamerasRef = useRef<Map<string, CollabPeerCamera>>(new Map());
  const peerCursorStoreRef = useRef<PeerCursorStore | null>(null);
  if (!peerCursorStoreRef.current) {
    peerCursorStoreRef.current = createPeerCursorStore();
  }
  const peerCursorStore = peerCursorStoreRef.current;
  const peerCursorsRef = useRef(peerCursorStore.cursors);
  const [isHostModalOpen, setIsHostModalOpen] = useState(false);

  // Smart Clipboard Invitation Prompt (supports WS links, P2P links, and INK-XXXX room codes)
  const [clipboardInvite, setClipboardInvite] = useState<ParsedCollabTarget | null>(null);
  const lastProcessedClipboardUrlRef = useRef<string | null>(null);

  // Web Landing modal for browser guests visiting via ?room=... or ?p2p=...
  const [webLandingInvite, setWebLandingInvite] = useState<ParsedCollabTarget | null>(null);
  const lastHandledDeepLinkRef = useRef<{ url: string; ts: number } | null>(null);

  // Auto-reconnect & seq/version tracking refs
  const sessionParamsRef = useRef<ActiveSessionParams | null>(null);
  const intentionalDisconnectRef = useRef(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef(0);
  const isReconnectingInFlightRef = useRef(false);
  const pendingReconnectCatchUpRef = useRef(false);
  const lastAppliedSeqRef = useRef(0);
  const tileAuthMapRef = useRef<Map<string, AuthoritativeTileCursor>>(new Map());
  const tileVersionMapRef = useRef<Map<string, number>>(new Map());
  const pendingTileBatchRef = useRef<Map<string, PendingTileBatchEntry>>(new Map());
  const tileBatchRafRef = useRef<number | null>(null);
  const tileBatchMicrotaskPendingRef = useRef(false);
  const tileBatchEpochRef = useRef(0);
  const lastActivityAtRef = useRef<number>(Date.now());
  const tileHashCacheRef = useRef<Map<string, TileContentHashCacheEntry>>(new Map());
  const lastAuditResyncAtRef = useRef<number>(0);
  const enableConsistencyAuditRef = useRef(enableConsistencyAudit);
  const auditIdleMsRef = useRef(auditIdleMs);
  enableConsistencyAuditRef.current = enableConsistencyAudit;
  auditIdleMsRef.current = auditIdleMs;
  const docFieldSeqRef = useRef({
    layerTree: 0,
    perspectiveRuler: 0,
    straightRuler: 0,
    animationTimeline: 0,
    canvasResize: 0,
  });

  // Synchronous refs for event handlers
  const dimensionsRef = useRef(dimensions);
  const colorModeRef = useRef(colorMode);
  const layersRef = useRef(layers);
  const perspectiveRulerRef = useRef(perspectiveRuler);
  const straightRulerRef = useRef(straightRuler);
  const animationTimelineRef = useRef(animationTimeline);
  const isHostRef = useRef(isHost);
  const hostInfoRef = useRef(hostInfo);

  dimensionsRef.current = dimensions;
  colorModeRef.current = colorMode;
  layersRef.current = layers;
  perspectiveRulerRef.current = perspectiveRuler;
  straightRulerRef.current = straightRuler;
  animationTimelineRef.current = animationTimeline;
  isHostRef.current = isHost;
  hostInfoRef.current = hostInfo;
  myPeerRef.current = myPeer;
  peersRef.current = peers;
  myRoleRef.current = myRole;

  // Keep callback refs
  const onRemoteStrokeStartRef = useRef(onRemoteStrokeStart);
  const onRemoteStrokeChunkRef = useRef(onRemoteStrokeChunk);
  const onRemoteStrokeFinishRef = useRef(onRemoteStrokeFinish);
  const onRemoteLayerActionRef = useRef(onRemoteLayerAction);
  const onRemoteMaskDataRef = useRef(onRemoteMaskData);
  const onRemotePerspectiveRulerRef = useRef(onRemotePerspectiveRuler);
  const onRemoteStraightRulerRef = useRef(onRemoteStraightRuler);
  const onRemoteAnimationSyncRef = useRef(onRemoteAnimationSync);
  const onRemoteCanvasResizeRef = useRef(onRemoteCanvasResize);
  const onRemoteDocSyncRef = useRef(onRemoteDocSync);
  const onRemoteJoinRequestRef = useRef(onRemoteJoinRequest);
  const onRemoteAssignedLayerRef = useRef(onRemoteAssignedLayer);
  const onRemoteSelectiveUndoRef = useRef(onRemoteSelectiveUndo);
  const onRemoteTileAppliedRef = useRef(onRemoteTileApplied);
  const onRemotePeerLeftRef = useRef(onRemotePeerLeft);
  const onRemoteCameraSyncRef = useRef(onRemoteCameraSync);
  const onCameraSyncRequestRef = useRef(onCameraSyncRequest);
  const onBrushRequestRef = useRef(onBrushRequest);
  const onRemoteBrushShareRef = useRef(onRemoteBrushShare);
  const showToastRef = useRef(showToast);

  onRemoteStrokeStartRef.current = onRemoteStrokeStart;
  onRemoteStrokeChunkRef.current = onRemoteStrokeChunk;
  onRemoteStrokeFinishRef.current = onRemoteStrokeFinish;
  onRemoteLayerActionRef.current = onRemoteLayerAction;
  onRemoteMaskDataRef.current = onRemoteMaskData;
  onRemotePerspectiveRulerRef.current = onRemotePerspectiveRuler;
  onRemoteStraightRulerRef.current = onRemoteStraightRuler;
  onRemoteAnimationSyncRef.current = onRemoteAnimationSync;
  onRemoteCanvasResizeRef.current = onRemoteCanvasResize;
  onRemoteDocSyncRef.current = onRemoteDocSync;
  onRemoteJoinRequestRef.current = onRemoteJoinRequest;
  onRemoteAssignedLayerRef.current = onRemoteAssignedLayer;
  onRemoteSelectiveUndoRef.current = onRemoteSelectiveUndo;
  onRemoteTileAppliedRef.current = onRemoteTileApplied;
  onRemotePeerLeftRef.current = onRemotePeerLeft;
  onRemoteCameraSyncRef.current = onRemoteCameraSync;
  onCameraSyncRequestRef.current = onCameraSyncRequest;
  onBrushRequestRef.current = onBrushRequest;
  onRemoteBrushShareRef.current = onRemoteBrushShare;
  showToastRef.current = showToast;

  // Ordered native tile-apply pipeline: packets are applied strictly in arrival order, one native
  // batch call at a time (see `native_collab_apply_tile_deltas`), through the shared
  // native-collab FIFO: tiles that land right behind DOC_SYNC_RESPONSE / LAYER_ADD / LAYER_CLEAR
  // wait for those native ops instead of racing them (a tile applied before its document or
  // layer exists was silently dropped). Drafts of finished strokes are dropped in the same
  // native step that shows their tiles (no flash).
  const nativeTileApplyRef = useRef<NativeTileApplyPipeline | null>(null);
  if (nativeTileApplyRef.current === null) {
    nativeTileApplyRef.current = new NativeTileApplyPipeline((batch, disposeStrokes) =>
      runSerializedNativeCollabOp(() =>
        nativeCollabApplyTileDeltas(batch, true, null, disposeStrokes)
      ).then(sendDirtyTiles)
    );
  }
  const nativeTileApply = nativeTileApplyRef.current;

  /** A document snapshot of the room was applied in this session. */
  const hadDocSyncRef = useRef(false);
  const snapshotDoneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Once the snapshot is complete, offline edits on tiles the room has empty go out as well. */
  const armSnapshotDone = useCallback(() => {
    if (snapshotDoneTimerRef.current !== null) clearTimeout(snapshotDoneTimerRef.current);
    snapshotDoneTimerRef.current = setTimeout(() => {
      snapshotDoneTimerRef.current = null;
      if (multiplayerService.isConnected() && multiplayerService.hasTileVersioning()) {
        queueShadowOp('resume');
      }
    }, SNAPSHOT_QUIET_MS);
  }, []);

  const pumpNativeTileApplies = useCallback(() => {
    nativeTileApply.pump();
  }, [nativeTileApply]);

  const enqueueNativeTileApply = useCallback(
    (layerId: string, packet: Uint8Array, seq?: number) => {
      nativeTileApply.enqueueTile(layerId, packet, seq);
    },
    [nativeTileApply]
  );

  const clearPendingTileBatch = useCallback(() => {
    tileBatchEpochRef.current++;
    nativeTileApply.clearTiles();
    if (tileBatchRafRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(tileBatchRafRef.current);
      } else if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(tileBatchRafRef.current);
      }
      tileBatchRafRef.current = null;
    }
    tileBatchMicrotaskPendingRef.current = false;
    pendingTileBatchRef.current.clear();
  }, []);

  const dropPendingTilesForLayer = useCallback((layerId: string) => {
    if (!layerId) return;
    const prefix = `${layerId}:`;
    for (const [key, entry] of pendingTileBatchRef.current.entries()) {
      const entryLayerId = entry.kind === 'full' ? entry.msg.layerId : entry.patches[0]?.layerId;
      if (entryLayerId === layerId) {
        pendingTileBatchRef.current.delete(key);
      }
    }
    for (const key of tileVersionMapRef.current.keys()) {
      if (key.startsWith(prefix)) {
        tileVersionMapRef.current.delete(key);
      }
    }
  }, []);

  const flushPendingTileBatch = useCallback(() => {
    if (tileBatchRafRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(tileBatchRafRef.current);
      } else if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(tileBatchRafRef.current);
      }
      tileBatchRafRef.current = null;
    }
    tileBatchMicrotaskPendingRef.current = false;

    if (pendingTileBatchRef.current.size === 0) return;
    const batch = Array.from(pendingTileBatchRef.current.values());
    pendingTileBatchRef.current.clear();

    const touchedByLayer = new Map<string, RemoteAppliedTileEntry[]>();

    for (let i = 0; i < batch.length; i++) {
      const entry = batch[i];
      if (entry.kind === 'full') {
        const tMsg = entry.msg;
        let layerEntries = touchedByLayer.get(tMsg.layerId);
        if (!layerEntries) {
          layerEntries = [];
          touchedByLayer.set(tMsg.layerId, layerEntries);
        }
        layerEntries.push({
          tileKey: `${tMsg.tileX}:${tMsg.tileY}`,
          senderId: tMsg.senderId,
        });

        const wirePacket =
          tMsg.rawPacket ??
          serializeWireTilePacket({
            layerId: tMsg.layerId,
            tileX: tMsg.tileX,
            tileY: tMsg.tileY,
            format: tMsg.format,
            version: tMsg.version,
            data: tMsg.data,
          });
        enqueueNativeTileApply(tMsg.layerId, wirePacket, tMsg.seq);
        continue;
      }

      const patches = entry.patches;
      if (patches.length === 0) continue;
      const first = patches[0];
      const last = patches[patches.length - 1];
      let layerEntries = touchedByLayer.get(first.layerId);
      if (!layerEntries) {
        layerEntries = [];
        touchedByLayer.set(first.layerId, layerEntries);
      }
      layerEntries.push({
        tileKey: `${first.tileX}:${first.tileY}`,
        senderId: last.senderId,
      });

      for (let pIdx = 0; pIdx < patches.length; pIdx++) {
        const patchMsg = patches[pIdx];
        if (patchMsg.rawPacket) {
          enqueueNativeTileApply(patchMsg.layerId, patchMsg.rawPacket, patchMsg.seq);
        }
      }
    }

    pumpNativeTileApplies();

    if (touchedByLayer.size > 0) {
      for (const [layerId, tiles] of touchedByLayer.entries()) {
        onRemoteTileAppliedRef.current?.(layerId, {
          layerId,
          tiles,
          appliedCount: tiles.length,
        });
      }
    }
  }, []);

  /**
   * STROKE_FINISH of a remote raster stroke: every tile of it arrived before this message
   * (the author sends FINISH behind its tiles), so flush the coalescing batch now and queue the
   * draft's disposal right behind those tiles in the native FIFO. A cancelled stroke has no
   * tiles: its draft goes in the next native step.
   */
  const handoffRemoteDraft = useCallback(
    (peerId: string, strokeId: string) => {
      if (!remoteDraftController.finish(peerId, strokeId)) return;
      flushPendingTileBatch();
      nativeTileApply.enqueueHandoff(peerId, strokeId);
      remoteDraftController.forget(peerId, strokeId);
      pumpNativeTileApplies();
    },
    [flushPendingTileBatch, pumpNativeTileApplies]
  );

  const scheduleTileBatchFlush = useCallback(() => {
    if (tileBatchRafRef.current !== null || tileBatchMicrotaskPendingRef.current) return;
    const epoch = tileBatchEpochRef.current;
    const rafFn =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame.bind(window)
          : null;

    if (rafFn) {
      tileBatchRafRef.current = rafFn(() => {
        tileBatchRafRef.current = null;
        if (tileBatchEpochRef.current !== epoch) return;
        flushPendingTileBatch();
      });
    } else {
      tileBatchMicrotaskPendingRef.current = true;
      queueMicrotask(() => {
        tileBatchMicrotaskPendingRef.current = false;
        if (tileBatchEpochRef.current !== epoch) return;
        flushPendingTileBatch();
      });
    }
  }, [flushPendingTileBatch]);

  const hasPendingTilesForLayer = useCallback((layerId: string): boolean => {
    if (!layerId) return false;
    for (const entry of pendingTileBatchRef.current.values()) {
      const entryLayerId = entry.kind === 'full' ? entry.msg.layerId : entry.patches[0]?.layerId;
      if (entryLayerId === layerId) return true;
    }
    return multiplayerService.hasPendingIncomingTilesForLayer(layerId);
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const applyLocalRole = useCallback((nextRole: CollabRole) => {
    myRoleRef.current = nextRole;
    setMyRole(nextRole);
    multiplayerService.setLocalRole(nextRole);
    setMyPeer((prev) => {
      if (prev.role === nextRole && Boolean(prev.isHost) === (nextRole === 'host')) {
        return prev;
      }
      const next: CollabPeer = {
        ...prev,
        role: nextRole,
        isHost: nextRole === 'host',
      };
      myPeerRef.current = next;
      return next;
    });
  }, []);

  const resetSessionState = useCallback(() => {
    clearReconnectTimer();
    clearPendingTileBatch();
    hadDocSyncRef.current = false;
    if (snapshotDoneTimerRef.current !== null) clearTimeout(snapshotDoneTimerRef.current);
    snapshotDoneTimerRef.current = null;
    if (multiplayerService.hasTileVersioning()) {
      multiplayerService.setTileVersioning(false);
      queueShadowOp('end');
    }
    isReconnectingInFlightRef.current = false;
    pendingReconnectCatchUpRef.current = false;
    reconnectAttemptRef.current = 0;
    setReconnectAttempt(0);
    sessionParamsRef.current = null;
    setIsConnected(false);
    setConnectionStatus('disconnected');
    setIsHost(false);
    isHostRef.current = false;
    setHostInfo(null);
    hostInfoRef.current = null;
    setPeers([]);
    peersRef.current = [];
    setChatMessages([]);
    chatSeenIdsRef.current.clear();
    setUnreadChatCount(0);
    peerBrushesRef.current = {};
    peerCamerasRef.current.clear();
    peerCursorStore.clear();
    bannedPeerIdsRef.current.clear();
    setBannedPeerIds([]);
    setDiagnostics(null);
    tileHashCacheRef.current.clear();
    lastAuditResyncAtRef.current = 0;
    peerRolesRef.current.clear();
    lastAppliedSeqRef.current = 0;
    tileAuthMapRef.current.clear();
    tileVersionMapRef.current.clear();
    docFieldSeqRef.current = {
      layerTree: 0,
      perspectiveRuler: 0,
      straightRuler: 0,
      animationTimeline: 0,
      canvasResize: 0,
    };
    applyLocalRole('editor');
  }, [applyLocalRole, clearPendingTileBatch, clearReconnectTimer]);

  // Desktop: resolve default peer name from OS account name unless explicitly customized
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    try {
      if (
        localStorage.getItem(NICKNAME_CUSTOMIZED_KEY) === '1' &&
        (localStorage.getItem(NICKNAME_KEY) || '').trim()
      ) {
        return;
      }
    } catch {
      // ignore storage errors
    }

    let cancelled = false;
    (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const osName = await invoke<string>('get_os_username');
        const trimmed = (osName || '').trim();
        if (!cancelled && trimmed) {
          setMyPeer((prev) => {
            const next = { ...prev, name: trimmed };
            myPeerRef.current = next;
            return next;
          });
          const curSettings = useUiStore.getState().appSettings;
          if (!curSettings.userName || curSettings.userName === 'Artist') {
            uiStoreActions.updateAppSettings({ ...curSettings, userName: trimmed });
          }
        }
      } catch {
        // Fallback stays 'Artist'
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Keep myPeer.name synchronized when changed via SettingsModal
  useEffect(() => {
    return useUiStore.subscribe(() => {
      const configured = (useUiStore.getState().appSettings.userName || '').trim();
      if (configured && configured !== myPeerRef.current.name) {
        setMyPeer((prev) => {
          if (prev.name === configured) return prev;
          const next = { ...prev, name: configured };
          myPeerRef.current = next;
          return next;
        });
      }
    });
  }, []);

  // Direct Rust-to-wire paced tile streaming (zero JS tile allocations)
  const streamTilesPaced = useCallback(
    (layersToStream: LayerItem[], targetPeerId?: string | number, onFlushed?: () => void) => {
      const rasterLayers = layersToStream.filter(
        (l) => l.type !== 'folder' && l.type !== 'frame-folder' && l.type !== 'adjustment'
      );
      if (rasterLayers.length === 0) {
        onFlushed?.();
        return;
      }
      let remaining = rasterLayers.length;
      const markDone = () => {
        remaining -= 1;
        if (remaining === 0) {
          onFlushed?.();
        }
      };
      for (let i = 0; i < rasterLayers.length; i++) {
        multiplayerService.streamNativeLayerTiles(rasterLayers[i].id, {
          targetPeerId,
          onFlushed: markDone,
        });
      }
    },
    []
  );

  // Host: stream a full DOC_SYNC_RESPONSE snapshot (layers + paced tiles + masks).
  // Shared by JOIN_REQUEST and the DOC_SYNC_REQUEST fallback so a guest asking for
  // a full resync after op-log eviction is answered instead of silently dropped.
  const streamFullSnapshotToPeer = useCallback(
    (
      targetPeerId: string | number,
      effectiveLayers: LayerItem[],
      assignedLayerId: string | undefined,
      isReconnect: boolean
    ) => {
      const roomName = hostInfoRef.current?.roomName || 'Studio';
      const wireAnim = animationTimelineRef.current
        ? { ...animationTimelineRef.current, isPlaying: false }
        : null;
      multiplayerService.sendMessage({
        type: 'DOC_SYNC_RESPONSE',
        targetPeerId,
        roomName,
        assignedLayerId,
        dimensions: dimensionsRef.current,
        colorMode: colorModeRef.current,
        layers: effectiveLayers.map(serializeLayerForWire),
        perspectiveRuler: perspectiveRulerRef.current,
        straightRuler: straightRulerRef.current,
        animationTimeline: wireAnim,
        isReconnect,
      });

      const maskedLayers = effectiveLayers.filter((l) => Boolean(l.hasMask || l.maskCanvas));
      let pendingSnapshotStreams = 1 + maskedLayers.length;
      const markSnapshotStreamDone = () => {
        pendingSnapshotStreams -= 1;
        if (pendingSnapshotStreams === 0) {
          multiplayerService.finishPeerSnapshot(targetPeerId);
        }
      };
      streamTilesPaced(effectiveLayers, targetPeerId, markSnapshotStreamDone);
      for (const layer of maskedLayers) {
        multiplayerService.sendNativeLayerMask(layer.id, targetPeerId, markSnapshotStreamDone);
      }
    },
    [streamTilesPaced]
  );

  // Auto-reconnect scheduler with exponential backoff and missed seq/tile catch-up
  const scheduleReconnectRef = useRef<(immediate?: boolean) => void>(() => {});
  const scheduleReconnect = useCallback(
    (immediate = false) => {
      if (intentionalDisconnectRef.current) return;
      const params = sessionParamsRef.current;
      if (!params) return;
      if (multiplayerService.isConnected() || isReconnectingInFlightRef.current) return;

      clearReconnectTimer();

      const nextAttempt = reconnectAttemptRef.current + 1;
      if (nextAttempt === RECONNECT_NOTICE_ATTEMPT + 1) {
        showToastRef.current(
          t('Still no connection to the room. You can keep drawing: reconnection continues until you leave.')
        );
      }

      reconnectAttemptRef.current = nextAttempt;
      setReconnectAttempt(nextAttempt);
      setConnectionStatus('reconnecting');
      setIsConnected(false);

      const delay = immediate ? 150 : computeReconnectDelayMs(nextAttempt);

      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        if (intentionalDisconnectRef.current || !sessionParamsRef.current) return;
        if (multiplayerService.isConnected() || isReconnectingInFlightRef.current) return;

        const targetParams = sessionParamsRef.current;
        const sinceSeq = Math.max(
          lastAppliedSeqRef.current,
          multiplayerService.getLastServerSeq()
        );
        const reconnectPeer: CollabPeer = {
          ...myPeerRef.current,
          isHost: targetParams.isHost,
          role: myRoleRef.current,
        };

        isReconnectingInFlightRef.current = true;
        pendingReconnectCatchUpRef.current = true;

        const attemptConnect =
          targetParams.kind === 'ws'
            ? multiplayerService.connect(targetParams.wsUrl, reconnectPeer, targetParams.token, {
                isReconnect: true,
                sinceSeq,
              })
            : (async () => {
                const { customSignalingUrl, turnConfig } = getWebRtcNetworkConfigFromSettings(
                  targetParams.customSignalingUrl
                );
                const { WebRtcGuestClient } = await import('../services/webrtcGuestClient');
                const guestClient = new WebRtcGuestClient({
                  roomHash: targetParams.roomHash,
                  roomAuthKey: computeRoomAuthKey(targetParams.roomCode, targetParams.roomSecret),
                  peerId: String(reconnectPeer.id),
                  customSignalingUrl,
                  turnConfig,
                });
                await guestClient.connect();
                multiplayerService.attachTransport(guestClient, reconnectPeer, {
                  isReconnect: true,
                  sinceSeq,
                  sendJoinRequest: true,
                });
              })();

        attemptConnect
          .then(() => {
            isReconnectingInFlightRef.current = false;
            if (intentionalDisconnectRef.current || !sessionParamsRef.current) {
              multiplayerService.disconnect();
              return;
            }
            reconnectAttemptRef.current = 0;
            setReconnectAttempt(0);
            setIsConnected(true);
            setConnectionStatus('connected');
            // Refresh tile version dedupe on reconnect while keeping room brush asset cache intact
            multiplayerService.clearSentTileVersions();
            showToastRef.current(t('Reconnected to collaborative session'));
          })
          .catch(() => {
            isReconnectingInFlightRef.current = false;
            if (!intentionalDisconnectRef.current && sessionParamsRef.current) {
              scheduleReconnectRef.current(false);
            }
          });
      }, delay);
    },
    [clearReconnectTimer]
  );
  scheduleReconnectRef.current = scheduleReconnect;

  // Retry immediately if the browser reports network connectivity restored while reconnecting
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleOnline = () => {
      if (
        !intentionalDisconnectRef.current &&
        sessionParamsRef.current &&
        !multiplayerService.isConnected() &&
        !isReconnectingInFlightRef.current
      ) {
        reconnectAttemptRef.current = Math.max(0, reconnectAttemptRef.current - 1);
        scheduleReconnectRef.current(true);
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, []);

  // Clean up timers & pending rAF tile ingestion on unmount
  useEffect(() => {
    return () => {
      intentionalDisconnectRef.current = true;
      clearReconnectTimer();
      clearPendingTileBatch();
    };
  }, [clearPendingTileBatch, clearReconnectTimer]);

  // Lightweight throttled network diagnostics snapshot (max ~0.67 Hz, zero paint re-render overhead)
  useEffect(() => {
    if (!isConnected) {
      setDiagnostics(null);
      return;
    }

    let tickCount = 0;
    const poll = () => {
      if (tickCount % 3 === 0) {
        void multiplayerService.refreshIceCandidateType();
      }
      tickCount += 1;
      const snap = multiplayerService.getDiagnosticsSnapshot();
      setDiagnostics((prev) => (areDiagnosticsDisplayEqual(prev, snap) ? prev : snap));
    };

    poll();
    const timer = setInterval(poll, DIAGNOSTICS_POLL_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [isConnected]);

  // Stream the local cursor to peers from the native engine's pointer telemetry. It covers every
  // input backend (WinTab / Windows Ink / mouse / touch), including stylus hover, reports the
  // exact document position of the on-canvas brush indicator, and reports `null` coordinates when
  // the stylus leaves hover range or the pointer leaves the viewport -> peers hide our cursor.
  useEffect(() => {
    if (!isConnected) return;
    const unsubscribe = subscribeNativePointerStat((stat) => {
      const x = stat.docX;
      const y = stat.docY;
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
        multiplayerService.sendCursorHide({ source: 'native' });
        return;
      }
      const isDrawing = typeof stat.pressure === 'number' && stat.pressure > 0.001;
      multiplayerService.sendCursor(
        x,
        y,
        isDrawing,
        useToolStore.getState().tool,
        false,
        'native'
      );
    });

    const handleBlur = () => {
      multiplayerService.sendCursorHide({ force: true });
    };
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        multiplayerService.sendCursorHide({ force: true });
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', handleBlur);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    return () => {
      unsubscribe();
      if (typeof window !== 'undefined') {
        window.removeEventListener('blur', handleBlur);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [isConnected]);

  // Manual or periodic Host-driven consistency checksum audit (computed in Rust ink-engine)
  const runConsistencyAuditNow = useCallback((): boolean => {
    if (!isHostRef.current || !multiplayerService.isConnected()) return false;
    void computeLocalStateChecksum(layersRef.current).then((checksum) => {
      if (!isHostRef.current || !multiplayerService.isConnected()) return;
      multiplayerService.sendStateChecksumAudit(
        Math.max(lastAppliedSeqRef.current, multiplayerService.getLastServerSeq()),
        checksum.docHash,
        checksum.layers
      );
      multiplayerService.recordAuditResult('ok');
    });
    return true;
  }, []);

  // Periodic idle-gated Host state integrity checksum audit (default every 30s when idle)
  useEffect(() => {
    if (!isConnected || !isHost || !enableConsistencyAudit || auditIntervalMs <= 0) return;

    const timer = setInterval(() => {
      if (peersRef.current.length === 0) return;
      // Never hash the whole document while the user is mid-stroke (native strokes don't set
      // `activeStrokeId`; they are only announced after commit).
      if (multiplayerService.hasActiveLocalStroke() || useUiStore.getState().isDrawing) return;
      if (nativeTileApply.isInFlight || nativeTileApply.pendingTileCount > 0) return;
      const lastActivity = Math.max(
        lastActivityAtRef.current,
        multiplayerService.getLastMutationTxAt()
      );
      if (Date.now() - lastActivity < auditIdleMs) return;
      if (
        multiplayerService.getActiveTileQueueDepth() > 0 ||
        pendingTileBatchRef.current.size > 0
      ) {
        return;
      }
      runConsistencyAuditNow();
    }, auditIntervalMs);

    return () => {
      clearInterval(timer);
    };
  }, [isConnected, isHost, enableConsistencyAudit, auditIntervalMs, auditIdleMs, runConsistencyAuditNow]);

  // Handle incoming messages & unexpected close
  useEffect(() => {
    const unsubscribe = multiplayerService.onMessage((msg: MultiplayerMessage) => {
      if (
        msg.type !== 'CANVAS_PING' &&
        msg.senderId !== undefined &&
        peerIdEquals(msg.senderId, myPeerRef.current.id)
      ) {
        return;
      }

      // Track highest applied authoritative seq for reconnect catch-up
      if (
        typeof msg.seq === 'number' &&
        Number.isSafeInteger(msg.seq) &&
        msg.seq > lastAppliedSeqRef.current &&
        advancesResumeCursor(msg.type)
      ) {
        lastAppliedSeqRef.current = msg.seq;
      }

      if (
        msg.type === 'STROKE_START' ||
        msg.type === 'STROKE_CHUNK' ||
        msg.type === 'STROKE_FINISH' ||
        msg.type === 'BINARY_TILE' ||
        msg.type === 'BINARY_MASK' ||
        msg.type === 'SELECTIVE_UNDO' ||
        msg.type === 'CANVAS_RESIZE' ||
        msg.type === 'DOC_SYNC_RESPONSE' ||
        msg.type.startsWith('LAYER_')
      ) {
        lastActivityAtRef.current = Date.now();
      }

      // Defense-in-depth validation against rogue viewer / unauthorized layer mutations
      const senderPeer =
        msg.senderId !== undefined
          ? peersRef.current.find((p) => peerIdEquals(p.id, msg.senderId))
          : undefined;
      const permCheck = validateIncomingRemoteMutation(msg, senderPeer, layersRef.current);
      if (!permCheck.allowed) {
        return;
      }

      switch (msg.type) {
        case 'ROOM_INFO': {
          // Do not leapfrog lastAppliedSeq before missed reconnect ops arrive
          if (
            typeof msg.serverSeq === 'number' &&
            !pendingReconnectCatchUpRef.current &&
            lastAppliedSeqRef.current === 0
          ) {
            lastAppliedSeqRef.current = msg.serverSeq;
            multiplayerService.updateServerSeq(msg.serverSeq);
          }
          break;
        }

        case 'ACCESS_DENIED': {
          const denied = msg as AccessDeniedMessage;
          if (
            denied.targetPeerId !== undefined &&
            !peerIdEquals(denied.targetPeerId, myPeerRef.current.id)
          ) {
            return;
          }
          if (denied.code === 'BANNED' || denied.code === 'KICKED') {
            intentionalDisconnectRef.current = true;
            multiplayerService.disconnect();
            resetSessionState();
          }
          showToastRef.current(denied.reason ? localizeCollabMessage(denied.reason) : t('Access denied'));
          break;
        }

        case 'PEER_ROLE_UPDATE': {
          const roleMsg = msg as PeerRoleUpdateMessage;
          const nextRole = normalizeRole(roleMsg.role, false);
          if (nextRole === 'host') break; // Guests cannot be promoted to host via this event

          peerRolesRef.current.set(String(roleMsg.targetPeerId), nextRole);

          if (peerIdEquals(roleMsg.targetPeerId, myPeerRef.current.id)) {
            if (!isHostRef.current) {
              applyLocalRole(nextRole);
              showToastRef.current(
                nextRole === 'viewer'
                  ? t('Your role was changed to Viewer (read-only)')
                  : t('Your role was changed to Editor')
              );
            }
          } else {
            setPeers((prev) => {
              const next = prev.map((p) =>
                peerIdEquals(p.id, roleMsg.targetPeerId) ? { ...p, role: nextRole } : p
              );
              peersRef.current = next;
              return next;
            });
          }
          break;
        }

        case 'PEER_KICK':
        case 'PEER_BAN': {
          const modMsg = msg as PeerKickMessage | PeerBanMessage;
          const isBan = modMsg.type === 'PEER_BAN';

          if (peerIdEquals(modMsg.targetPeerId, myPeerRef.current.id)) {
            intentionalDisconnectRef.current = true;
            multiplayerService.disconnect();
            resetSessionState();
            showToastRef.current(
              modMsg.reason
                ? localizeCollabMessage(modMsg.reason)
                : isBan
                  ? t('You have been banned from this room by the host')
                  : t('You were removed from this room by the host')
            );
            break;
          }

          if (isBan && isHostRef.current) {
            const key = String(modMsg.targetPeerId);
            if (!bannedPeerIdsRef.current.has(key)) {
              bannedPeerIdsRef.current.add(key);
              setBannedPeerIds(Array.from(bannedPeerIdsRef.current));
            }
          }

          onRemotePeerLeftRef.current?.(modMsg.targetPeerId);
          multiplayerService.clearPeerDedupeState(modMsg.targetPeerId);
          peerCamerasRef.current.delete(String(modMsg.targetPeerId));
          peerCursorStore.delete(modMsg.targetPeerId);
          if (peerBrushesRef.current[String(modMsg.targetPeerId)]) {
            const nextBrushes = { ...peerBrushesRef.current };
            delete nextBrushes[String(modMsg.targetPeerId)];
            peerBrushesRef.current = nextBrushes;
          }
          setPeers((prev) => {
            const target = prev.find((p) => peerIdEquals(p.id, modMsg.targetPeerId));
            if (target) {
              showToastRef.current(
                isBan
                  ? t('{name} was banned', { name: target.name })
                  : t('{name} was kicked', { name: target.name })
              );
            }
            const next = prev.filter((p) => !peerIdEquals(p.id, modMsg.targetPeerId));
            peersRef.current = next;
            return next;
          });
          break;
        }

        case 'PEER_UNBAN': {
          const unbanMsg = msg as PeerUnbanMessage;
          const key = String(unbanMsg.targetPeerId);
          if (bannedPeerIdsRef.current.delete(key)) {
            setBannedPeerIds(Array.from(bannedPeerIdsRef.current));
          }
          break;
        }

        case 'JOIN_REQUEST': {
          // Host fallback handler when server is a dumb relay (stateful Rust server handles this directly)
          if (msg.peer && isHostRef.current) {
            const rawGuest = msg.peer;
            const guestIdKey = String(rawGuest.id);

            if (bannedPeerIdsRef.current.has(guestIdKey)) {
              multiplayerService.sendAccessDenied(
                'BANNED',
                t('You are banned from this room'),
                rawGuest.id
              );
              break;
            }

            const assignedRole: CollabRole =
              peerRolesRef.current.get(guestIdKey) === 'viewer' ? 'viewer' : 'editor';
            peerRolesRef.current.set(guestIdKey, assignedRole);

            const guestPeer: CollabPeer = {
              ...rawGuest,
              isHost: false,
              role: assignedRole,
            };

            setPeers((prev) => {
              const filtered = prev.filter((p) => !peerIdEquals(p.id, guestPeer.id));
              const next = [...filtered, guestPeer];
              peersRef.current = next;
              return next;
            });

            if (!msg.isReconnect) {
              showToastRef.current(t('{name} joined the canvas', { name: guestPeer.name }));
            }

            let assignedLayerId: string | undefined;
            let effectiveLayers = layersRef.current;

            if (assignedRole !== 'viewer' && onRemoteJoinRequestRef.current) {
              const existingOwned = effectiveLayers.find(
                (l) => l.id === `layer-${guestPeer.id}-1`
              );
              if (existingOwned) {
                assignedLayerId = existingOwned.id;
              } else {
                const res = onRemoteJoinRequestRef.current(guestPeer);
                if (res) {
                  assignedLayerId = res.assignedLayerId;
                  effectiveLayers = res.updatedLayers;
                }
              }
            }

            const roomName = hostInfoRef.current?.roomName || 'Studio';
            const canIncremental =
              Boolean(msg.isReconnect) &&
              typeof msg.sinceSeq === 'number' &&
              multiplayerService.canIncrementalCatchUp(msg.sinceSeq);

            const joinAcceptedMsg: JoinAcceptedMessage = {
              type: 'JOIN_ACCEPTED',
              targetPeerId: guestPeer.id,
              roomName,
              peers: [
                ...peersRef.current.filter((p) => !peerIdEquals(p.id, guestPeer.id)),
                { ...myPeerRef.current, isHost: true, role: 'host' },
              ],
              hostId: myPeerRef.current.id,
              docDimensions: dimensionsRef.current,
              colorMode: colorModeRef.current,
              assignedLayerId,
              assignedRole,
              isReconnect: Boolean(msg.isReconnect),
              tileVersions: true,
            };

            if (canIncremental) {
              // Incremental catch-up on WebRTC Host Hub: replay only missed op_log entries > sinceSeq
              // instead of forcing a full canvas + tiles + masks re-download.
              multiplayerService.sendMessage(joinAcceptedMsg);
              multiplayerService.replayIncrementalToPeer(guestPeer.id, msg.sinceSeq!);
            } else {
              // Isolate the joining guest from live room broadcasts while the initial snapshot
              // (DOC_SYNC_RESPONSE + paced tiles + masks) streams, then drain op_log > snapshotSeq.
              multiplayerService.beginPeerSnapshot(guestPeer.id);
              multiplayerService.sendMessage(joinAcceptedMsg);

              // Keep room-wide brush asset & tile dedupe caches intact for existing peers;
              // targeted snapshot streaming below passes `guestPeer.id` explicitly, and
              // newcomers fetch missing brush textures on demand via BRUSH_ASSET_REQUEST.
              const wireLayers = effectiveLayers.map(serializeLayerForWire);
              const wireAnim = animationTimelineRef.current
                ? { ...animationTimelineRef.current, isPlaying: false }
                : null;
              multiplayerService.sendMessage({
                type: 'DOC_SYNC_RESPONSE',
                targetPeerId: guestPeer.id,
                roomName,
                assignedLayerId,
                dimensions: dimensionsRef.current,
                colorMode: colorModeRef.current,
                layers: wireLayers,
                perspectiveRuler: perspectiveRulerRef.current,
                straightRuler: straightRulerRef.current,
                animationTimeline: wireAnim,
                tileVersions: true,
              });

              const maskedLayers = effectiveLayers.filter((l) => Boolean(l.hasMask || l.maskCanvas));
              let pendingSnapshotStreams = 1 + maskedLayers.length;
              const markSnapshotStreamDone = () => {
                pendingSnapshotStreams -= 1;
                if (pendingSnapshotStreams === 0) {
                  multiplayerService.finishPeerSnapshot(guestPeer.id);
                }
              };

              streamTilesPaced(effectiveLayers, guestPeer.id, markSnapshotStreamDone);

              for (const layer of maskedLayers) {
                multiplayerService.sendNativeLayerMask(
                  layer.id,
                  guestPeer.id,
                  markSnapshotStreamDone
                );
              }
            }

            multiplayerService.sendMessage({
              type: 'PEER_JOINED',
              peer: guestPeer,
            });
          }
          break;
        }

        case 'DOC_SYNC_REQUEST': {
          // Host fallback for a request the hub could not serve from its op-log
          // window (or a full, no-sinceSeq audit request). The hub forwards these
          // to the host only when it did NOT replay incrementally, so this never
          // double-serves. Without it the guest's self-heal retries go unanswered.
          const requesterId =
            msg.senderId !== undefined && msg.senderId !== null ? String(msg.senderId) : null;
          if (!requesterId) break;
          if (
            !shouldHostAnswerDocSyncRequest({
              isHost: isHostRef.current,
              requesterId,
              sinceSeq: typeof msg.sinceSeq === 'number' ? msg.sinceSeq : undefined,
              canIncrementalCatchUp: (seq) => multiplayerService.canIncrementalCatchUp(seq),
            })
          ) {
            break;
          }
          const effectiveLayers = layersRef.current;
          const assignedLayerId = effectiveLayers.find((l) => l.id === `layer-${requesterId}-1`)?.id;
          multiplayerService.beginPeerSnapshot(requesterId);
          // A resync must preserve the guest's document id, active layer and viewport.
          streamFullSnapshotToPeer(requesterId, effectiveLayers, assignedLayerId, true);
          break;
        }

        case 'JOIN_ACCEPTED': {
          const accMsg = msg as JoinAcceptedMessage;
          if (accMsg.targetPeerId && !peerIdEquals(accMsg.targetPeerId, myPeerRef.current.id)) {
            return;
          }

          const wasReconnect = Boolean(accMsg.isReconnect || pendingReconnectCatchUpRef.current);
          pendingReconnectCatchUpRef.current = false;
          if (wasReconnect && multiplayerService.hasTileVersioning()) {
            // Whatever the room changed meanwhile is refused here and merged when it arrives.
            queueShadowOp('resume');
          }

          if (accMsg.assignedRole && !isHostRef.current) {
            applyLocalRole(normalizeRole(accMsg.assignedRole, false));
          }

          const allOtherPeers = (accMsg.peers || [])
            .filter((p) => !peerIdEquals(p.id, myPeerRef.current.id))
            .map((p) => ({
              ...p,
              role: normalizeRole(p.role, p.isHost),
            }));
          setPeers(allOtherPeers);
          peersRef.current = allOtherPeers;

          if (accMsg.assignedLayerId && !wasReconnect) {
            onRemoteAssignedLayerRef.current?.(accMsg.assignedLayerId);
          }

          if (!wasReconnect) {
            showToastRef.current(t('Connected to room "{name}"', { name: accMsg.roomName }));
          }
          // Share our initial camera snapshot so peers can immediately follow us
          onCameraSyncRequestRef.current?.();
          break;
        }

        case 'PEER_JOINED': {
          if (msg.peer && !peerIdEquals(msg.peer.id, myPeerRef.current.id)) {
            const normalizedPeer: CollabPeer = {
              ...msg.peer,
              role: normalizeRole(msg.peer.role, msg.peer.isHost),
            };
            // Do NOT clear room-wide dedupe caches on peer join: existing peers retain
            // sentAssetHashes/sentTileVersions and serve newcomers on-demand via BRUSH_ASSET_REQUEST.
            setPeers((prev) => {
              const existed = prev.some((p) => peerIdEquals(p.id, normalizedPeer.id));
              const next = [
                ...prev.filter((p) => !peerIdEquals(p.id, normalizedPeer.id)),
                normalizedPeer,
              ];
              peersRef.current = next;
              if (!existed) {
                showToastRef.current(t('{name} joined the canvas', { name: normalizedPeer.name }));
              }
              return next;
            });
            onCameraSyncRequestRef.current?.(normalizedPeer.id);
          }
          break;
        }

        case 'PEER_LEFT':
        case 'PEER_DISCONNECTED': {
          const id = (msg as any).peerId ?? (msg as any).clientId;
          if (id === undefined || id === null) break;
          onRemotePeerLeftRef.current?.(id);
          multiplayerService.clearPeerDedupeState(id);
          peerCamerasRef.current.delete(String(id));
          peerCursorStore.delete(id);
          if (peerBrushesRef.current[String(id)]) {
            const nextBrushes = { ...peerBrushesRef.current };
            delete nextBrushes[String(id)];
            peerBrushesRef.current = nextBrushes;
          }
          setPeers((prev) => {
            const leaving = prev.find((p) => peerIdEquals(p.id, id));
            if (leaving) {
              showToastRef.current(t('{name} left the canvas', { name: leaving.name }));
            }
            const next = prev.filter((p) => !peerIdEquals(p.id, id));
            peersRef.current = next;
            return next;
          });
          break;
        }

        case 'CURSOR_MOVE': {
          const cMsg = msg as CursorMoveMessage;
          if (cMsg.hidden) {
            peerCursorStore.hide(cMsg.peerId);
          } else {
            peerCursorStore.update(cMsg.peerId, {
              x: cMsg.x,
              y: cMsg.y,
              isDrawing: cMsg.isDrawing,
              hidden: false,
              tool: cMsg.tool,
              lastActive: Date.now(),
            });
          }

          // Zero React re-renders on cursor motion: only mutate `peers` roster state when
          // discovering an unseen peer or when low-frequency metadata (name/color) changed.
          const existing = peersRef.current.find((p) => peerIdEquals(p.id, cMsg.peerId));
          if (!existing) {
            const newPeer: CollabPeer = {
              id: cMsg.peerId,
              name: cMsg.peerName || 'Guest',
              color: cMsg.peerColor || getRandomColor(),
              role: 'editor',
            };
            setPeers((prev) => {
              if (prev.some((p) => peerIdEquals(p.id, cMsg.peerId))) return prev;
              const next = [...prev, newPeer];
              peersRef.current = next;
              return next;
            });
          } else {
            const nextName = cMsg.peerName || existing.name;
            const nextColor = cMsg.peerColor || existing.color;
            if (nextName !== existing.name || nextColor !== existing.color) {
              setPeers((prev) => {
                let changed = false;
                const next = prev.map((p) => {
                  if (!peerIdEquals(p.id, cMsg.peerId)) return p;
                  if (p.name === nextName && p.color === nextColor) return p;
                  changed = true;
                  return { ...p, name: nextName, color: nextColor };
                });
                if (!changed) return prev;
                peersRef.current = next;
                return next;
              });
            }
          }
          break;
        }

        case 'STROKE_START': {
          const sMsg = msg as StrokeStartMessage;
          const isShareableBrush = sMsg.tool === 'brush' || sMsg.tool === 'decoration';
          const resolvedBrushName = isShareableBrush
            ? resolveBrushDisplayName(sMsg.brushSettings)
            : undefined;

          // Remote cursors are driven only by the CURSOR_MOVE stream: native raster strokes are
          // announced after commit, so their start point is stale and would make the cursor jump.

          if (isShareableBrush && resolvedBrushName) {
            const snap: CollabSharedBrushSnapshot = {
              peerId: sMsg.peerId,
              peerName: sMsg.peerName || 'Guest',
              brushName: resolvedBrushName,
              tool: resolveShareableBrushTool(sMsg.tool, sMsg.brushSettings?.preset),
              brushSettings: sMsg.brushSettings,
              brushAssetRefs: sMsg.brushAssetRefs,
              updatedAt: Date.now(),
            };
            const peerKey = String(sMsg.peerId);
            peerBrushesRef.current = { ...peerBrushesRef.current, [peerKey]: snap };
          }

          const existingPeer = peersRef.current.find((p) => peerIdEquals(p.id, sMsg.peerId));
          if (!existingPeer) {
            const newPeer: CollabPeer = {
              id: sMsg.peerId,
              name: sMsg.peerName || 'Guest',
              color: sMsg.peerColor || getRandomColor(),
              role: 'editor',
              ...(resolvedBrushName ? { activeBrushName: resolvedBrushName } : {}),
            };
            setPeers((prev) => {
              if (prev.some((p) => peerIdEquals(p.id, sMsg.peerId))) return prev;
              const next = [...prev, newPeer];
              peersRef.current = next;
              return next;
            });
          } else if (resolvedBrushName && existingPeer.activeBrushName !== resolvedBrushName) {
            setPeers((prev) => {
              let changed = false;
              const next = prev.map((p) => {
                if (!peerIdEquals(p.id, sMsg.peerId)) return p;
                if (p.activeBrushName === resolvedBrushName) return p;
                changed = true;
                return { ...p, activeBrushName: resolvedBrushName };
              });
              if (!changed) return prev;
              peersRef.current = next;
              return next;
            });
          }
          onRemoteStrokeStartRef.current?.(sMsg);
          break;
        }

        case 'CAMERA_SYNC': {
          const camMsg = msg as CameraSyncMessage;
          const cam: CollabPeerCamera = {
            centerX: camMsg.centerX,
            centerY: camMsg.centerY,
            zoom: camMsg.zoom,
            rotation: camMsg.rotation,
            flipX: camMsg.flipX,
            flipY: camMsg.flipY,
            viewportWidth: camMsg.viewportWidth,
            viewportHeight: camMsg.viewportHeight,
            updatedAt: Date.now(),
          };
          peerCamerasRef.current.set(String(camMsg.peerId), cam);
          onRemoteCameraSyncRef.current?.(camMsg.peerId, cam);
          break;
        }

        case 'CAMERA_SYNC_REQUEST': {
          const reqMsg = msg as CameraSyncRequestMessage;
          if (peerIdEquals(reqMsg.targetPeerId, myPeerRef.current.id)) {
            onCameraSyncRequestRef.current?.(reqMsg.senderId);
          }
          break;
        }

        case 'CHAT_MESSAGE': {
          const chatMsg = msg as ChatMessage;
          if (chatSeenIdsRef.current.has(chatMsg.id)) break;
          chatSeenIdsRef.current.add(chatMsg.id);
          const matchingPeer = peersRef.current.find((p) =>
            peerIdEquals(p.id, chatMsg.senderId)
          );
          const item: CollabChatMessage = {
            id: chatMsg.id,
            senderId: chatMsg.senderId ?? 'unknown',
            senderName: matchingPeer?.name || chatMsg.senderName || 'Peer',
            senderColor: matchingPeer?.color || chatMsg.senderColor || '#38bdf8',
            text: chatMsg.text,
            timestamp: chatMsg.timestamp || Date.now(),
            isLocal: false,
          };
          setChatMessages((prev) => [...prev, item].slice(-MAX_CHAT_HISTORY));
          if (!isChatVisibleRef.current) {
            setUnreadChatCount((c) => c + 1);
          }
          break;
        }

        case 'BRUSH_REQUEST': {
          const reqMsg = msg as BrushRequestMessage;
          if (
            peerIdEquals(reqMsg.targetPeerId, myPeerRef.current.id) &&
            reqMsg.senderId !== undefined
          ) {
            onBrushRequestRef.current?.(reqMsg.senderId);
          }
          break;
        }

        case 'BRUSH_SHARE': {
          const shareMsg = msg as BrushShareMessage;
          if (
            shareMsg.targetPeerId !== undefined &&
            !peerIdEquals(shareMsg.targetPeerId, myPeerRef.current.id)
          ) {
            break;
          }
          const matchingPeer = peersRef.current.find((p) =>
            peerIdEquals(p.id, shareMsg.peerId)
          );
          const resolvedPeerName = matchingPeer?.name || shareMsg.peerName || 'Peer';
          const resolvedBrushName =
            shareMsg.brushName || resolveBrushDisplayName(shareMsg.brushSettings);
          const snapshot: CollabSharedBrushSnapshot = {
            peerId: shareMsg.peerId,
            peerName: resolvedPeerName,
            brushName: resolvedBrushName,
            tool: resolveShareableBrushTool(shareMsg.tool, shareMsg.brushSettings?.preset),
            brushSettings: shareMsg.brushSettings,
            brushAssetRefs: shareMsg.brushAssetRefs,
            updatedAt: Date.now(),
          };
          const peerKey = String(shareMsg.peerId);
          peerBrushesRef.current = { ...peerBrushesRef.current, [peerKey]: snapshot };
          setPeers((prev) => {
            let changed = false;
            const next = prev.map((p) => {
              if (peerIdEquals(p.id, shareMsg.peerId) && p.activeBrushName !== resolvedBrushName) {
                changed = true;
                return { ...p, activeBrushName: resolvedBrushName };
              }
              return p;
            });
            if (!changed) return prev;
            peersRef.current = next;
            return next;
          });

          if (shareMsg.explicit) {
            const shareChatId = `brush-share-${peerKey}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            chatSeenIdsRef.current.add(shareChatId);
            const shareCard: CollabChatMessage = {
              id: shareChatId,
              senderId: shareMsg.peerId,
              senderName: resolvedPeerName,
              senderColor: matchingPeer?.color || '#38bdf8',
              text: t('Shared brush "{name}"', { name: td(resolvedBrushName) }),
              timestamp: Date.now(),
              isLocal: false,
              sharedBrush: {
                peerId: snapshot.peerId,
                peerName: snapshot.peerName,
                brushName: snapshot.brushName,
                tool: snapshot.tool,
                brushSettings: snapshot.brushSettings,
                brushAssetRefs: snapshot.brushAssetRefs,
              },
            };
            setChatMessages((prev) => [...prev, shareCard].slice(-MAX_CHAT_HISTORY));
            if (!isChatVisibleRef.current) {
              setUnreadChatCount((c) => c + 1);
            }
            showToastRef.current(
              t('{peerName} shared "{brushName}" brush', {
                peerName: resolvedPeerName,
                brushName: td(resolvedBrushName),
              })
            );
          }

          onRemoteBrushShareRef.current?.(snapshot, shareMsg.explicit);
          break;
        }

        case 'STROKE_CHUNK': {
          const chunkMsg = msg as StrokeChunkMessage;
          onRemoteStrokeChunkRef.current?.(chunkMsg);
          break;
        }

        case 'STROKE_FINISH': {
          const finishMsg = msg as StrokeFinishMessage;
          // Vector strokes are rasterized by the receiver itself: `useCollabSync` drops their
          // draft once that is done.
          if (!finishMsg.vectorStroke && finishMsg.strokeId) {
            handoffRemoteDraft(String(finishMsg.peerId), finishMsg.strokeId);
          }
          onRemoteStrokeFinishRef.current?.(finishMsg);
          break;
        }

        case 'BRUSH_ASSET_DATA': {
          const aMsg = msg as BrushAssetDataMessage;
          registerRemoteBrushAsset(aMsg.hash, aMsg.mime, aMsg.data);
          break;
        }

        case 'BRUSH_ASSET_REQUEST': {
          const rMsg = msg as BrushAssetRequestMessage;
          if (
            rMsg.targetPeerId !== undefined &&
            !peerIdEquals(rMsg.targetPeerId, myPeerRef.current.id)
          ) {
            break;
          }
          const rec = getBrushAssetRecord(rMsg.hash);
          if (rec) {
            // Unicast to requester when transport supports it instead of flooding the whole room
            multiplayerService.sendBrushAssetData(rec.hash, rec.mime, rec.bytes, rMsg.senderId);
          }
          break;
        }

        case 'LAYER_ADD':
        case 'LAYER_DELETE':
        case 'LAYER_CLEAR':
        case 'LAYER_RENAME':
        case 'LAYER_VISIBILITY':
        case 'LAYER_OPACITY':
        case 'LAYER_UPDATE':
        case 'LAYER_TREE_SYNC': {
          if (msg.type === 'LAYER_TREE_SYNC' && typeof msg.seq === 'number') {
            if (msg.seq < docFieldSeqRef.current.layerTree) break;
            docFieldSeqRef.current.layerTree = msg.seq;
          }
          if (msg.type === 'LAYER_CLEAR' || msg.type === 'LAYER_DELETE') {
            dropPendingTilesForLayer(msg.layerId);
          } else if (msg.type === 'LAYER_TREE_SYNC' && msg.removedLayerIds) {
            for (let i = 0; i < msg.removedLayerIds.length; i++) {
              dropPendingTilesForLayer(msg.removedLayerIds[i]);
            }
          }
          onRemoteLayerActionRef.current?.(msg);
          if (msg.type === 'LAYER_CLEAR' && multiplayerService.hasTileVersioning()) {
            queueShadowOp('reset', { layerId: msg.layerId, version: msg.seq ?? 0 });
          }
          break;
        }

        case 'BINARY_MASK': {
          const mMsg = msg as LayerMaskDataMessage;
          const isMergedByEngine = multiplayerService.hasTileVersioning();
          onRemoteMaskDataRef.current?.(isMergedByEngine ? { ...mMsg, isMergedByEngine } : mMsg);
          if (isMergedByEngine) {
            nativeTileApply.enqueueMask(mMsg);
            pumpNativeTileApplies();
            if (snapshotDoneTimerRef.current !== null) armSnapshotDone();
          }
          break;
        }

        case 'PERSPECTIVE_RULER_SYNC': {
          if (typeof msg.seq === 'number') {
            if (msg.seq < docFieldSeqRef.current.perspectiveRuler) break;
            docFieldSeqRef.current.perspectiveRuler = msg.seq;
          }
          onRemotePerspectiveRulerRef.current?.(msg.perspectiveRuler ?? null);
          break;
        }

        case 'STRAIGHT_RULER_SYNC': {
          if (typeof msg.seq === 'number') {
            if (msg.seq < docFieldSeqRef.current.straightRuler) break;
            docFieldSeqRef.current.straightRuler = msg.seq;
          }
          onRemoteStraightRulerRef.current?.(msg.straightRuler ?? null);
          break;
        }

        case 'ANIMATION_SYNC': {
          if (typeof msg.seq === 'number') {
            if (msg.seq < docFieldSeqRef.current.animationTimeline) break;
            docFieldSeqRef.current.animationTimeline = msg.seq;
          }
          onRemoteAnimationSyncRef.current?.(msg.animationTimeline ?? null);
          break;
        }

        case 'CANVAS_RESIZE': {
          if (typeof msg.seq === 'number') {
            if (msg.seq < docFieldSeqRef.current.canvasResize) break;
            docFieldSeqRef.current.canvasResize = msg.seq;
          }
          // Apply any queued pre-resize tiles before resizing so content isn't dropped or misplaced
          flushPendingTileBatch();
          onRemoteCanvasResizeRef.current?.(msg.dimensions, msg.options);
          if (multiplayerService.hasTileVersioning()) {
            queueShadowOp('reset', { version: msg.seq ?? 0 });
          }
          break;
        }

        case 'DOC_SYNC_RESPONSE': {
          if (msg.targetPeerId && !peerIdEquals(msg.targetPeerId, myPeerRef.current.id)) {
            return;
          }
          const isReconnectSync = Boolean(msg.isReconnect || pendingReconnectCatchUpRef.current);
          pendingReconnectCatchUpRef.current = false;
          hadDocSyncRef.current = true;
          if (multiplayerService.hasTileVersioning()) queueShadowOp('stash');

          const snapSeq = typeof msg.seq === 'number' ? msg.seq : 0;
          if (snapSeq > lastAppliedSeqRef.current) {
            lastAppliedSeqRef.current = snapSeq;
          }
          clearPendingTileBatch();
          tileAuthMapRef.current.clear();
          tileVersionMapRef.current.clear();
          tileHashCacheRef.current.clear();
          docFieldSeqRef.current = {
            layerTree: snapSeq,
            perspectiveRuler: snapSeq,
            straightRuler: snapSeq,
            animationTimeline: snapSeq,
            canvasResize: snapSeq,
          };
          if (onRemoteDocSyncRef.current && msg.layers) {
            onRemoteDocSyncRef.current(
              msg.dimensions,
              msg.colorMode,
              msg.layers,
              msg.assignedLayerId,
              msg.roomName,
              msg.perspectiveRuler ?? null,
              msg.straightRuler ?? null,
              msg.animationTimeline ?? null,
              isReconnectSync
            );
          }
          multiplayerService.setTileVersioning(msg.tileVersions === true && isNativeCanvasActive());
          if (multiplayerService.hasTileVersioning()) {
            queueShadowOp('join');
            armSnapshotDone();
          } else {
            queueShadowOp('end');
          }
          break;
        }

        case 'CANVAS_PING': {
          const pingId = `ping-${Date.now()}-${Math.random()}`;
          setActivePings((prev) => [
            ...prev,
            { id: pingId, x: msg.x, y: msg.y, color: msg.sender.color, name: msg.sender.name },
          ]);
          setTimeout(() => {
            setActivePings((prev) => prev.filter((p) => p.id !== pingId));
          }, 2400);
          break;
        }

        case 'BINARY_TILE': {
          const tMsg = msg as TileStreamMessage;
          if (
            !evaluateIncomingTileOrder(
              tMsg,
              tileAuthMapRef.current,
              tileVersionMapRef.current
            )
          ) {
            break;
          }

          coalesceIncomingTile(pendingTileBatchRef.current, tMsg, enqueueNativeTileApply);
          scheduleTileBatchFlush();
          if (snapshotDoneTimerRef.current !== null) armSnapshotDone();
          break;
        }

        case 'TILE_VERDICT': {
          const vMsg = msg as TileVerdictMessage;
          const tileKey = `${vMsg.layerId}:${vMsg.tileX}:${vMsg.tileY}`;
          // Never overtakes a tile that arrived before it.
          if (vMsg.wholeLayer || pendingTileBatchRef.current.has(tileKey)) flushPendingTileBatch();
          nativeTileApply.enqueueVerdict(vMsg);
          pumpNativeTileApplies();
          break;
        }

        case 'STATE_CHECKSUM_AUDIT': {
          if (isHostRef.current || !enableConsistencyAuditRef.current) break;
          const auditMsg = msg as StateChecksumAuditMessage;
          const nowMs = Date.now();
          const idleThreshold = Math.min(1500, auditIdleMsRef.current);
          const lastActivity = Math.max(
            lastActivityAtRef.current,
            multiplayerService.getLastMutationTxAt()
          );
          if (
            multiplayerService.hasActiveLocalStroke() ||
            useUiStore.getState().isDrawing ||
            nativeTileApply.isInFlight ||
            nativeTileApply.pendingTileCount > 0 ||
            nowMs - lastActivity < idleThreshold ||
            multiplayerService.getActiveTileQueueDepth() > 0 ||
            pendingTileBatchRef.current.size > 0
          ) {
            break;
          }

          void computeLocalStateChecksum(layersRef.current).then((localChecksum) => {
            if (isHostRef.current || !multiplayerService.isConnected()) return;
            const diff = diffStateChecksums(localChecksum, {
              docHash: auditMsg.docHash,
              layers: auditMsg.layers,
            });
            if (diff.matches) {
              multiplayerService.recordAuditResult('ok');
              return;
            }
            const curNow = Date.now();
            if (curNow - lastAuditResyncAtRef.current < AUDIT_RESYNC_COOLDOWN_MS) {
              return;
            }
            lastAuditResyncAtRef.current = curNow;
            multiplayerService.recordAuditResult('resyncing');

            if (auditMsg.auditSeq > lastAppliedSeqRef.current && lastAppliedSeqRef.current > 0) {
              multiplayerService.sendDocSyncRequest(lastAppliedSeqRef.current);
            } else if (diff.needsFullDocSync) {
              multiplayerService.sendDocSyncRequest();
            } else if (
              diff.mismatchedTileKeys.length > 0 ||
              diff.mismatchedLayerIds.length > 0
            ) {
              multiplayerService.sendTileResyncRequest({
                tileKeys: diff.mismatchedTileKeys,
                layerIds: diff.mismatchedLayerIds,
              });
            } else {
              multiplayerService.sendDocSyncRequest();
            }
          });
          break;
        }

        case 'TILE_RESYNC_REQUEST': {
          if (!isHostRef.current) break;
          const reqMsg = msg as TileResyncRequestMessage;
          if (reqMsg.senderId === undefined) break;

          const coordsByLayer = new Map<string, { tx: number; ty: number }[]>();
          const seenKeys = new Set<string>();
          if (Array.isArray(reqMsg.tileKeys)) {
            for (let i = 0; i < reqMsg.tileKeys.length && i < 256; i++) {
              const rawKey = reqMsg.tileKeys[i];
              if (seenKeys.has(rawKey)) continue;
              const parsed = parseTileKey(rawKey);
              if (!parsed) continue;
              seenKeys.add(rawKey);
              let list = coordsByLayer.get(parsed.layerId);
              if (!list) {
                list = [];
                coordsByLayer.set(parsed.layerId, list);
              }
              list.push({ tx: parsed.tileX, ty: parsed.tileY });
            }
          }

          for (const [layerId, coords] of coordsByLayer.entries()) {
            multiplayerService.streamNativeLayerTiles(layerId, {
              coords,
              targetPeerId: reqMsg.senderId,
            });
          }

          if (Array.isArray(reqMsg.layerIds)) {
            // Whole-layer resync: encode every tile of the document grid, not only the tiles the
            // host has. Tiles empty on the host go out as 14-byte EMPTY tombstones, which is
            // what clears phantom tiles that only the requesting guest still holds.
            const gridCoords = buildDocumentTileGridCoords(dimensionsRef.current);
            for (let i = 0; i < reqMsg.layerIds.length && i < 32; i++) {
              const layerId = reqMsg.layerIds[i];
              if (typeof layerId !== 'string' || !layerId) continue;
              multiplayerService.streamNativeLayerTiles(layerId, {
                ...(gridCoords ? { coords: gridCoords } : {}),
                targetPeerId: reqMsg.senderId,
              });
            }
          }
          break;
        }

        case 'MASK_COMPACT_REQUEST': {
          // The relay's per-layer mask history overflowed on our delta: resend the whole mask
          // as one full-replace packet so the server store (and late joiners) converge again.
          const compactMsg = msg as MaskCompactRequestMessage;
          if (compactMsg.senderId !== undefined || compactMsg.seq !== undefined) break;
          // `sendNativeLayerMask` itself refuses when this peer may not mutate (viewer).
          if (!compactMsg.layerId) break;
          // Only answer for a layer that really has a mask: for a mask-less layer the native
          // encoder would produce a full-canvas opaque mask and peers would create a fake one.
          const compactLayer = layersRef.current.find((l) => l.id === compactMsg.layerId);
          if (!compactLayer || !(compactLayer.hasMask || compactLayer.maskCanvas)) break;
          multiplayerService.sendNativeLayerMask(compactMsg.layerId);
          break;
        }

        case 'SELECTIVE_UNDO': {
          const uMsg = msg as SelectiveUndoMessage;
          onRemoteSelectiveUndoRef.current?.(uMsg.strokeId, uMsg.peerId);
          break;
        }
      }
    });

    // Unexpected close: keep session state & seq cursors, reconnect with exponential backoff
    const unsubClose = multiplayerService.onClose((reason?: string) => {
      if (intentionalDisconnectRef.current || !sessionParamsRef.current) {
        resetSessionState();
        return;
      }

      // If the P2P host explicitly closed the room, notify cleanly without endless retries
      if (
        sessionParamsRef.current.kind === 'webrtc-guest' &&
        reason &&
        /host closed/i.test(reason)
      ) {
        intentionalDisconnectRef.current = true;
        resetSessionState();
        showToastRef.current(t('Host ended the P2P room. Your canvas remains open locally.'));
        return;
      }

      setIsConnected(false);
      setConnectionStatus('reconnecting');
      if (reconnectAttemptRef.current === 0) {
        showToastRef.current(
          sessionParamsRef.current.kind === 'webrtc-guest'
            ? t('Host connection interrupted. Reconnecting to P2P room...')
            : t('Connection lost. Reconnecting...')
        );
      }
      scheduleReconnectRef.current(false);
    });

    return () => {
      unsubscribe();
      unsubClose();
    };
  }, [
    applyLocalRole,
    clearPendingTileBatch,
    dropPendingTilesForLayer,
    flushPendingTileBatch,
    handoffRemoteDraft,
    resetSessionState,
    scheduleTileBatchFlush,
    streamTilesPaced,
  ]);

  // TASK-213: Removed the focus-triggered "smart clipboard invitation detection".
  // It called `navigator.clipboard.readText()` on every window 'focus' event with no
  // user gesture, which triggers unsolicited clipboard-permission prompts on desktop
  // and is restricted/blocked entirely on Android/mobile. Invite detection now relies
  // on the URL query-parameter path below (`setWebLandingInvite`), which needs no
  // clipboard access. If clipboard-based invite detection is ever re-added, gate it
  // behind an explicit user gesture (a button) or a native 'paste' event — never a
  // focus / mount / polling / keydown listener. (Regression test: multiplayerReconnectAndRoles.test.tsx
  // "does NOT read the clipboard on window focus" — verified to fail if a focus read is re-added.)

  // Check URL query parameters on initial page load (for Web Browser joins)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const parsed = parseCollabTarget(window.location.href);
    if (parsed) {
      setWebLandingInvite(parsed);
    }
  }, []);

  // START HOSTING
  const startHosting = useCallback(
    async (
      roomName: string = 'Ink Studio Session',
      port: number = 30303,
      hostNickname?: string,
      isGlobal: boolean = true,
      onStatus?: (status: string) => void
    ) => {
      try {
        clearReconnectTimer();
        intentionalDisconnectRef.current = false;
        reconnectAttemptRef.current = 0;
        setReconnectAttempt(0);
        setConnectionStatus('connecting');

        let currentName = myPeerRef.current.name;
        if (hostNickname && hostNickname.trim()) {
          currentName = hostNickname.trim();
        }

        let serverInfo: SessionHostInfo;

        if (isTauriEnvironment()) {
          const { invoke } = await import('@tauri-apps/api/core');
          if (isGlobal) {
            const installed = await invoke<boolean>('is_cloudflared_installed').catch(() => true);
            if (!installed) {
              onStatus?.(t('Downloading Cloudflare Tunnel (first time)...'));
            } else {
              onStatus?.(t('Starting Worldwide Tunnel...'));
            }
          } else {
            onStatus?.(t('Starting Local Server...'));
          }
          serverInfo = await invoke<SessionHostInfo>('start_collab_server', {
            port,
            roomName,
            enableTunnel: isGlobal,
          });
        } else {
          const host = window.location.hostname || '127.0.0.1';
          serverInfo = {
            isRunning: true,
            port,
            localIp: host,
            roomName,
            inviteUrl: `http://${host}:${port}/?room=${encodeURIComponent(roomName)}`,
            peerCount: 1,
            isGlobal: false,
          };
        }

        const resolvedPort = serverInfo.port || port;
        const resolvedIp = serverInfo.localIp || (serverInfo as any).local_ip || '127.0.0.1';
        const resolvedRoomName = serverInfo.roomName || (serverInfo as any).room_name || roomName;
        const resolvedRoomToken = serverInfo.roomToken || (serverInfo as any).room_token || '';
        const tokenQuery = resolvedRoomToken
          ? `&token=${encodeURIComponent(resolvedRoomToken)}`
          : '';
        const resolvedInviteUrl =
          serverInfo.inviteUrl ||
          (serverInfo as any).invite_url ||
          `http://${resolvedIp}:${resolvedPort}/?room=${encodeURIComponent(resolvedRoomName)}${tokenQuery}`;
        const isGlobalServer = Boolean(serverInfo.isGlobal ?? (serverInfo as any).is_global);
        const localInviteUrl = serverInfo.localInviteUrl || (serverInfo as any).local_invite_url;

        const normalizedServerInfo: SessionHostInfo = {
          isRunning: true,
          port: resolvedPort,
          localIp: resolvedIp,
          roomName: resolvedRoomName,
          roomToken: resolvedRoomToken || undefined,
          inviteUrl: resolvedInviteUrl,
          peerCount: serverInfo.peerCount || 1,
          isGlobal: isGlobalServer,
          localInviteUrl,
          transport: 'ws',
        };

        setHostInfo(normalizedServerInfo);
        setIsHost(true);
        isHostRef.current = true;
        hostInfoRef.current = normalizedServerInfo;

        bannedPeerIdsRef.current.clear();
        setBannedPeerIds([]);
        peerRolesRef.current.clear();
        lastAppliedSeqRef.current = 0;
        clearPendingTileBatch();
        tileAuthMapRef.current.clear();
        tileVersionMapRef.current.clear();
        pendingReconnectCatchUpRef.current = false;

        const hostPeer: CollabPeer = {
          ...myPeerRef.current,
          name: currentName,
          isHost: true,
          role: 'host',
        };
        setMyPeer(hostPeer);
        myPeerRef.current = hostPeer;
        myRoleRef.current = 'host';
        setMyRole('host');
        multiplayerService.setLocalRole('host');

        // Host connects locally via 127.0.0.1 with the room token
        const wsUrl = `ws://127.0.0.1:${resolvedPort}/ws`;
        sessionParamsRef.current = {
          kind: 'ws',
          wsUrl,
          token: resolvedRoomToken || undefined,
          roomName: resolvedRoomName,
          host: '127.0.0.1',
          port: resolvedPort,
          isSecure: false,
          isHost: true,
        };

        // The host's own relay always checks versions; the shadow must exist before the first edit.
        await startHostShadow();
        await multiplayerService.connect(wsUrl, hostPeer, resolvedRoomToken || undefined);
        setIsConnected(true);
        setConnectionStatus('connected');

        // Seed the stateful server immediately so joining peers sync directly from the server
        const initialLayers = layersRef.current;
        const wireLayers = initialLayers.map(serializeLayerForWire);
        const wireAnim = animationTimelineRef.current
          ? { ...animationTimelineRef.current, isPlaying: false }
          : null;
        multiplayerService.sendMessage({
          type: 'DOC_SYNC_RESPONSE',
          targetPeerId: '__server__',
          roomName: resolvedRoomName,
          dimensions: dimensionsRef.current,
          colorMode: colorModeRef.current,
          layers: wireLayers,
          perspectiveRuler: perspectiveRulerRef.current,
          straightRuler: straightRulerRef.current,
          animationTimeline: wireAnim,
        });
        streamTilesPaced(initialLayers);
        for (const layer of initialLayers) {
          if (layer.hasMask || layer.maskCanvas) {
            multiplayerService.sendNativeLayerMask(layer.id);
          }
        }

        // Auto-copy invite link
        try {
          await navigator.clipboard.writeText(normalizedServerInfo.inviteUrl);
          lastProcessedClipboardUrlRef.current = normalizedServerInfo.inviteUrl;
          showToast(
            isGlobalServer
              ? t('Worldwide invite link copied to clipboard.')
              : t('Local Wi-Fi invite link copied to clipboard.')
          );
        } catch {
          showToast(t('Room created: {url}', { url: normalizedServerInfo.inviteUrl }));
        }

        return normalizedServerInfo;
      } catch (err: any) {
        console.error('Failed to start host session:', err);
        resetSessionState();
        const errMsg = err?.message || (typeof err === 'string' ? err : t('Connection error'));
        showToast(t('Failed to start host: {error}', { error: localizeCollabMessage(errMsg) }));
        throw err;
      }
    },
    [clearPendingTileBatch, clearReconnectTimer, resetSessionState, showToast, streamTilesPaced]
  );

  // START QUICK P2P HOSTING (SERVERLESS WEBRTC STAR HUB, NO CLOUDFLARED REQUIRED)
  const startWebRtcHosting = useCallback(
    async (
      roomName: string = 'Ink Studio Session',
      hostNickname?: string,
      onStatus?: (status: string) => void
    ): Promise<SessionHostInfo> => {
      try {
        clearReconnectTimer();
        intentionalDisconnectRef.current = false;
        reconnectAttemptRef.current = 0;
        setReconnectAttempt(0);
        setConnectionStatus('connecting');

        let currentName = myPeerRef.current.name;
        if (hostNickname && hostNickname.trim()) {
          currentName = hostNickname.trim();
        }

        const resolvedRoomName = roomName.trim() || 'Ink Studio Session';
        const creds = generateP2pRoomCredentials();
        const { customSignalingUrl, turnConfig } = getWebRtcNetworkConfigFromSettings();

        onStatus?.(t('Connecting to P2P signaling...'));

        const hostPeer: CollabPeer = {
          ...myPeerRef.current,
          name: currentName,
          isHost: true,
          role: 'host',
        };

        const { WebRtcHostHub } = await import('../services/webrtcHostHub');
        const hub = new WebRtcHostHub({
          roomHash: creds.roomHash,
          roomAuthKey: creds.roomAuthKey,
          hostPeerId: String(hostPeer.id),
          customSignalingUrl,
          turnConfig,
        });

        await hub.start();

        const shareUrl = buildP2pShareUrl(
          creds.roomCode,
          creds.roomSecret,
          resolvedRoomName,
          customSignalingUrl
        );

        const normalizedServerInfo: SessionHostInfo = {
          isRunning: true,
          port: 0,
          localIp: 'WebRTC P2P',
          roomName: resolvedRoomName,
          roomToken: creds.roomSecret,
          inviteUrl: shareUrl,
          peerCount: 1,
          isGlobal: true,
          transport: 'webrtc',
          roomCode: creds.roomCode,
          roomSecret: creds.roomSecret,
          joinCode: creds.joinCode,
        };

        setHostInfo(normalizedServerInfo);
        setIsHost(true);
        isHostRef.current = true;
        hostInfoRef.current = normalizedServerInfo;

        bannedPeerIdsRef.current.clear();
        setBannedPeerIds([]);
        peerRolesRef.current.clear();
        lastAppliedSeqRef.current = 0;
        clearPendingTileBatch();
        tileAuthMapRef.current.clear();
        tileVersionMapRef.current.clear();
        pendingReconnectCatchUpRef.current = false;

        setMyPeer(hostPeer);
        myPeerRef.current = hostPeer;
        myRoleRef.current = 'host';
        setMyRole('host');
        multiplayerService.setLocalRole('host');

        sessionParamsRef.current = null;
        await startHostShadow();
        multiplayerService.attachTransport(hub, hostPeer, { sendJoinRequest: false });

        setIsConnected(true);
        setConnectionStatus('connected');

        // Auto-copy short join code (graceful fallback if clipboard blocked)
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(creds.joinCode);
            lastProcessedClipboardUrlRef.current = creds.joinCode;
            showToast(t('Quick P2P room ready! Code {code} copied.', { code: creds.joinCode }));
          } else {
            showToast(t('Quick P2P room ready: {code}', { code: creds.joinCode }));
          }
        } catch {
          showToast(t('Quick P2P room ready: {code}', { code: creds.joinCode }));
        }

        return normalizedServerInfo;
      } catch (err: any) {
        console.error('Failed to start WebRTC P2P host session:', err);
        resetSessionState();
        const errMsg = err?.message || (typeof err === 'string' ? err : t('P2P connection error'));
        showToast(t('Failed to start P2P room: {error}', { error: localizeCollabMessage(errMsg) }));
        throw err;
      }
    },
    [clearPendingTileBatch, clearReconnectTimer, resetSessionState, showToast]
  );

  // STOP HOSTING
  const stopHosting = useCallback(async () => {
    try {
      const wasWebRtc = hostInfoRef.current?.transport === 'webrtc';
      intentionalDisconnectRef.current = true;
      clearReconnectTimer();
      multiplayerService.disconnect();
      if (!wasWebRtc && isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('stop_collab_server');
      }
      resetSessionState();
      showToast(t('Collaborative session stopped'));
    } catch (err) {
      console.error('Failed to stop collab server:', err);
    }
  }, [clearReconnectTimer, resetSessionState, showToast]);

  // JOIN ROOM
  const joinRoom = useCallback(
    async (
      host: string,
      port: number,
      roomName: string,
      guestNickname?: string,
      token?: string,
      isSecureOverride?: boolean,
      persistName: boolean = false,
      wsPath?: string
    ): Promise<boolean> => {
      try {
        clearReconnectTimer();
        intentionalDisconnectRef.current = false;
        reconnectAttemptRef.current = 0;
        setReconnectAttempt(0);
        setConnectionStatus('connecting');

        let currentName = myPeerRef.current.name;
        if (guestNickname && guestNickname.trim()) {
          currentName = guestNickname.trim();
          if (persistName) {
            safeLocalStorageSetItem(NICKNAME_KEY, currentName, 'artist name');
            safeLocalStorageSetItem(NICKNAME_CUSTOMIZED_KEY, '1', 'artist name flag');
          }
        }

        const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
        const isSecure =
          isSecureOverride !== undefined
            ? isSecureOverride
            : isHttps || port === 443 || host.toLowerCase().endsWith('.trycloudflare.com');
        const proto = isSecure ? 'wss' : 'ws';
        const portPart = port === 80 || port === 443 || !port ? '' : `:${port}`;
        const normalizedPath = wsPath && wsPath.startsWith('/') ? wsPath : '/ws';
        const wsUrl = `${proto}://${host}${portPart}${normalizedPath}`;

        const guestPeer: CollabPeer = {
          ...myPeerRef.current,
          name: currentName,
          isHost: false,
          role: 'editor',
        };
        setMyPeer(guestPeer);
        myPeerRef.current = guestPeer;
        myRoleRef.current = 'editor';
        setMyRole('editor');
        multiplayerService.setLocalRole('editor');

        lastAppliedSeqRef.current = 0;
        clearPendingTileBatch();
        tileAuthMapRef.current.clear();
        tileVersionMapRef.current.clear();
        pendingReconnectCatchUpRef.current = false;

        sessionParamsRef.current = {
          kind: 'ws',
          wsUrl,
          token,
          roomName,
          host,
          port,
          isSecure,
          isHost: false,
        };

        await multiplayerService.connect(wsUrl, guestPeer, token);
        setIsConnected(true);
        setConnectionStatus('connected');
        setIsHost(false);
        isHostRef.current = false;

        const inviteProto = isSecure ? 'https' : 'http';
        const tokenQuery = token ? `&token=${encodeURIComponent(token)}` : '';
        const nextHostInfo: SessionHostInfo = {
          isRunning: true,
          port,
          localIp: host,
          roomName,
          roomToken: token,
          inviteUrl: `${inviteProto}://${host}${portPart}/?room=${encodeURIComponent(roomName)}${tokenQuery}`,
          peerCount: 1,
          isGlobal: isSecure,
          transport: 'ws',
        };
        setHostInfo(nextHostInfo);
        hostInfoRef.current = nextHostInfo;
        setClipboardInvite(null);
        setWebLandingInvite(null);
        return true;
      } catch (err: any) {
        resetSessionState();
        showToast(t('Failed to connect: {error}', { error: localizeCollabMessage(err?.message || String(err)) }));
        return false;
      }
    },
    [clearPendingTileBatch, clearReconnectTimer, resetSessionState, showToast]
  );

  // JOIN WORLDWIDE P2P ROOM (WEBRTC GUEST)
  const joinWebRtcRoom = useCallback(
    async (
      rawRoomCode: string,
      rawRoomSecret: string = '',
      guestNickname?: string,
      signalingUrlOverride?: string,
      persistName: boolean = false,
      roomNameOverride?: string
    ): Promise<boolean> => {
      const roomSecret = normalizeRoomSecret(rawRoomSecret);
      if (!roomSecret) {
        // Every room has a secret. Without it, anyone who guesses the 4-digit code could pose as host
        showToast(t('Enter the Room Passcode to join this room'));
        return false;
      }
      try {
        clearReconnectTimer();
        intentionalDisconnectRef.current = false;
        reconnectAttemptRef.current = 0;
        setReconnectAttempt(0);
        setConnectionStatus('connecting');

        const roomCode = normalizeRoomCode(rawRoomCode);
        const roomHash = computeRoomTopicHash(roomCode, roomSecret);
        const joinCode = roomSecret ? `${roomCode}-${roomSecret}` : roomCode;
        const resolvedRoomName = (roomNameOverride || roomCode).trim() || roomCode;

        let currentName = myPeerRef.current.name;
        if (guestNickname && guestNickname.trim()) {
          currentName = guestNickname.trim();
          if (persistName) {
            safeLocalStorageSetItem(NICKNAME_KEY, currentName, 'artist name');
            safeLocalStorageSetItem(NICKNAME_CUSTOMIZED_KEY, '1', 'artist name flag');
          }
        }

        const guestPeer: CollabPeer = {
          ...myPeerRef.current,
          name: currentName,
          isHost: false,
          role: 'editor',
        };
        setMyPeer(guestPeer);
        myPeerRef.current = guestPeer;
        myRoleRef.current = 'editor';
        setMyRole('editor');
        multiplayerService.setLocalRole('editor');

        lastAppliedSeqRef.current = 0;
        clearPendingTileBatch();
        tileAuthMapRef.current.clear();
        tileVersionMapRef.current.clear();
        pendingReconnectCatchUpRef.current = false;

        const { customSignalingUrl, turnConfig } =
          getWebRtcNetworkConfigFromSettings(signalingUrlOverride);

        sessionParamsRef.current = {
          kind: 'webrtc-guest',
          roomCode,
          roomSecret,
          roomHash,
          roomName: resolvedRoomName,
          customSignalingUrl,
          isHost: false,
        };

        const { WebRtcGuestClient } = await import('../services/webrtcGuestClient');
        const guestClient = new WebRtcGuestClient({
          roomHash,
          roomAuthKey: computeRoomAuthKey(roomCode, roomSecret),
          peerId: String(guestPeer.id),
          customSignalingUrl,
          turnConfig,
        });

        await guestClient.connect();
        multiplayerService.attachTransport(guestClient, guestPeer, {
          sendJoinRequest: true,
        });

        setIsConnected(true);
        setConnectionStatus('connected');
        setIsHost(false);
        isHostRef.current = false;

        const nextHostInfo: SessionHostInfo = {
          isRunning: true,
          port: 0,
          localIp: 'WebRTC P2P',
          roomName: resolvedRoomName,
          roomToken: roomSecret || undefined,
          inviteUrl: buildP2pShareUrl(roomCode, roomSecret, resolvedRoomName, customSignalingUrl),
          peerCount: 1,
          isGlobal: true,
          transport: 'webrtc',
          roomCode,
          roomSecret: roomSecret || undefined,
          joinCode,
        };
        setHostInfo(nextHostInfo);
        hostInfoRef.current = nextHostInfo;
        setClipboardInvite(null);
        setWebLandingInvite(null);
        return true;
      } catch (err: any) {
        resetSessionState();
        showToast(t('Failed to join P2P room: {error}', { error: localizeCollabMessage(err?.message || String(err)) }));
        return false;
      }
    },
    [clearPendingTileBatch, clearReconnectTimer, resetSessionState, showToast]
  );

  const joinByInviteUrl = useCallback(
    async (
      rawUrl: string,
      nickname?: string,
      persistName: boolean = false,
      secretOverride?: string
    ): Promise<boolean> => {
      const target = parseCollabTarget(rawUrl);
      if (!target) {
        showToast(
          t('Invalid room code or link. Enter an INK-XXXX code, P2P link, or wss:// / ws:// URL.')
        );
        return false;
      }
      if (target.kind === 'p2p') {
        const effectiveSecret =
          secretOverride !== undefined && secretOverride.trim()
            ? secretOverride.trim()
            : target.roomSecret;
        return joinWebRtcRoom(
          target.roomCode,
          effectiveSecret,
          nickname,
          target.signalingUrl,
          persistName,
          target.roomName
        );
      }
      return joinRoom(
        target.host,
        target.port,
        target.roomName,
        nickname,
        target.token,
        target.isSecure,
        persistName,
        target.wsPath
      );
    },
    [joinRoom, joinWebRtcRoom, showToast]
  );

  const leaveRoom = useCallback(() => {
    intentionalDisconnectRef.current = true;
    clearReconnectTimer();
    multiplayerService.disconnect();
    resetSessionState();
    showToast(t('Left the collaborative session'));
  }, [clearReconnectTimer, resetSessionState, showToast]);

  // OS DEEP-LINK AUTO-JOIN (`inkstudio://join?...` and `inkstudio://p2p?...`)
  const joinByInviteUrlRef = useRef(joinByInviteUrl);
  joinByInviteUrlRef.current = joinByInviteUrl;
  const stopHostingRef = useRef(stopHosting);
  stopHostingRef.current = stopHosting;
  const clearReconnectTimerRef = useRef(clearReconnectTimer);
  clearReconnectTimerRef.current = clearReconnectTimer;
  const resetSessionStateRef = useRef(resetSessionState);
  resetSessionStateRef.current = resetSessionState;

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    const handleDeepLinkBatch = async (urls: string[]) => {
      if (cancelled || urls.length === 0) return;

      // Pick the latest valid collaboration deep link in the batch
      let chosen: ParsedCollabTarget | null = null;
      for (let i = urls.length - 1; i >= 0; i--) {
        const parsed = parseCollabTarget(urls[i]);
        if (parsed) {
          chosen = parsed;
          break;
        }
      }
      if (!chosen) return;

      const now = Date.now();
      const last = lastHandledDeepLinkRef.current;
      if (last && last.url === chosen.url && now - last.ts < 1500) {
        return;
      }
      lastHandledDeepLinkRef.current = { url: chosen.url, ts: now };

      // Skip reconnect if already connected to the exact same room/server
      const active = sessionParamsRef.current;
      if (active && multiplayerService.isConnected()) {
        const sameWs =
          chosen.kind === 'ws' &&
          active.kind === 'ws' &&
          active.host.toLowerCase() === chosen.host.toLowerCase() &&
          active.port === chosen.port &&
          (active.token || '') === (chosen.token || '') &&
          active.roomName === chosen.roomName;
        const sameP2p =
          chosen.kind === 'p2p' &&
          active.kind === 'webrtc-guest' &&
          active.roomCode === chosen.roomCode &&
          active.roomSecret === chosen.roomSecret;
        if (sameWs || sameP2p) {
          showToastRef.current(t('Already connected to "{room}"', { room: chosen.roomName }));
          return;
        }
      }

      // Resolve OS username if cold launch raced ahead of initial OS username lookup
      let resolvedNickname = myPeerRef.current.name;
      try {
        const isCustomized = localStorage.getItem(NICKNAME_CUSTOMIZED_KEY) === '1';
        const saved = (localStorage.getItem(NICKNAME_KEY) || '').trim();
        if (isCustomized && saved) {
          resolvedNickname = saved;
        } else if (!resolvedNickname || resolvedNickname === 'Artist') {
          const { invoke } = await import('@tauri-apps/api/core');
          const osName = await invoke<string>('get_os_username').catch(() => '');
          if (!cancelled && osName && osName.trim()) {
            resolvedNickname = osName.trim();
          }
        }
      } catch {
        // Keep current peer name fallback
      }
      if (cancelled) return;

      // Cleanly leave any previous session before connecting to the new invite target
      if (isHostRef.current) {
        await stopHostingRef.current();
      } else if (sessionParamsRef.current) {
        intentionalDisconnectRef.current = true;
        clearReconnectTimerRef.current();
        multiplayerService.disconnect();
        resetSessionStateRef.current();
      }
      if (cancelled) return;

      setClipboardInvite(null);
      setWebLandingInvite(null);
      showToastRef.current(t('Connecting to "{room}"...', { room: chosen.roomName }));
      await joinByInviteUrlRef.current(chosen.url, resolvedNickname, false);
    };

    (async () => {
      const detach = await listenForDeepLinks((urls) => {
        void handleDeepLinkBatch(urls);
      });
      if (cancelled) {
        detach();
        return;
      }
      unlisten = detach;

      const pending = await takePendingDeepLinks();
      if (!cancelled && pending.length > 0) {
        void handleDeepLinkBatch(pending);
      }
    })();

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // HOST MODERATION: ROLE CHANGE, KICK, BAN, UNBAN
  const setPeerRole = useCallback(
    (peerId: string | number, role: Exclude<CollabRole, 'host'>) => {
      if (!isHostRef.current) {
        showToast(t('Only the Host can change participant roles'));
        return;
      }
      if (peerIdEquals(peerId, myPeerRef.current.id)) return;

      peerRolesRef.current.set(String(peerId), role);
      setPeers((prev) => {
        const next = prev.map((p) => (peerIdEquals(p.id, peerId) ? { ...p, role } : p));
        peersRef.current = next;
        return next;
      });
      multiplayerService.sendPeerRoleUpdate(peerId, role);
    },
    [showToast]
  );

  const kickPeer = useCallback(
    (peerId: string | number, reason?: string) => {
      if (!isHostRef.current) {
        showToast(t('Only the Host can kick participants'));
        return;
      }
      if (peerIdEquals(peerId, myPeerRef.current.id)) return;

      multiplayerService.sendPeerKick(peerId, reason);
      multiplayerService.clearPeerDedupeState(peerId);
      onRemotePeerLeftRef.current?.(peerId);
      peerCursorStore.delete(peerId);
      setPeers((prev) => {
        const target = prev.find((p) => peerIdEquals(p.id, peerId));
        if (target) {
          showToast(t('Kicked {name} from the room', { name: target.name }));
        }
        const next = prev.filter((p) => !peerIdEquals(p.id, peerId));
        peersRef.current = next;
        return next;
      });
    },
    [showToast]
  );

  const banPeer = useCallback(
    (peerId: string | number, reason?: string) => {
      if (!isHostRef.current) {
        showToast(t('Only the Host can ban participants'));
        return;
      }
      if (peerIdEquals(peerId, myPeerRef.current.id)) return;

      const key = String(peerId);
      bannedPeerIdsRef.current.add(key);
      setBannedPeerIds(Array.from(bannedPeerIdsRef.current));

      multiplayerService.sendPeerBan(peerId, reason);
      multiplayerService.clearPeerDedupeState(peerId);
      onRemotePeerLeftRef.current?.(peerId);
      peerCursorStore.delete(peerId);
      setPeers((prev) => {
        const target = prev.find((p) => peerIdEquals(p.id, peerId));
        if (target) {
          showToast(t('Banned {name} from the room', { name: target.name }));
        }
        const next = prev.filter((p) => !peerIdEquals(p.id, peerId));
        peersRef.current = next;
        return next;
      });
    },
    [showToast]
  );

  const unbanPeer = useCallback(
    (peerId: string | number) => {
      if (!isHostRef.current) {
        showToast(t('Only the Host can unban participants'));
        return;
      }
      const key = String(peerId);
      if (bannedPeerIdsRef.current.delete(key)) {
        setBannedPeerIds(Array.from(bannedPeerIdsRef.current));
        multiplayerService.sendPeerUnban(peerId);
        showToast(t('Unbanned {id}', { id: key }));
      }
    },
    [showToast]
  );

  const updateMyName = useCallback((name: string, markCustomized: boolean = true) => {
    const fallback = isTauriEnvironment() ? 'Artist' : 'Guest';
    const trimmed = name.trim() || fallback;
    if (markCustomized) {
      safeLocalStorageSetItem(NICKNAME_KEY, trimmed, 'artist name');
      safeLocalStorageSetItem(NICKNAME_CUSTOMIZED_KEY, '1', 'artist name flag');
      const curSettings = useUiStore.getState().appSettings;
      if (curSettings.userName !== trimmed) {
        uiStoreActions.updateAppSettings({ ...curSettings, userName: trimmed });
      }
    }
    setMyPeer((prev) => {
      const next = { ...prev, name: trimmed };
      myPeerRef.current = next;
      return next;
    });
  }, []);

  const updateMyColor = useCallback((color: string) => {
    setMyPeer((prev) => {
      const next = { ...prev, color };
      myPeerRef.current = next;
      return next;
    });
  }, []);

  const sendPing = useCallback((x: number, y: number) => {
    multiplayerService.sendPing(x, y);
  }, []);

  const sendChatMessage = useCallback((text: string): boolean => {
    const sent = multiplayerService.sendChatMessage(text);
    if (!sent) return false;
    chatSeenIdsRef.current.add(sent.id);
    const item: CollabChatMessage = {
      id: sent.id,
      senderId: sent.senderId ?? myPeerRef.current.id,
      senderName: sent.senderName,
      senderColor: sent.senderColor,
      text: sent.text,
      timestamp: sent.timestamp,
      isLocal: true,
    };
    setChatMessages((prev) => [...prev, item].slice(-MAX_CHAT_HISTORY));
    return true;
  }, []);

  const appendLocalSharedBrushChat = useCallback(
    (snapshot: Omit<CollabSharedBrushSnapshot, 'updatedAt'>) => {
      const id = `brush-share-local-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      chatSeenIdsRef.current.add(id);
      const item: CollabChatMessage = {
        id,
        senderId: myPeerRef.current.id,
        senderName: myPeerRef.current.name,
        senderColor: myPeerRef.current.color,
        text: t('Shared brush "{name}"', { name: td(snapshot.brushName) }),
        timestamp: Date.now(),
        isLocal: true,
        sharedBrush: snapshot,
      };
      setChatMessages((prev) => [...prev, item].slice(-MAX_CHAT_HISTORY));
    },
    []
  );

  const setChatVisible = useCallback((visible: boolean) => {
    isChatVisibleRef.current = visible;
    if (visible) {
      setUnreadChatCount(0);
    }
  }, []);

  return {
    isConnected,
    connectionStatus,
    isReconnecting: connectionStatus === 'reconnecting',
    reconnectAttempt,
    isHost,
    myRole,
    hostInfo,
    peers,
    bannedPeerIds,
    diagnostics,
    myPeer,
    activePings,
    chatMessages,
    unreadChatCount,
    peerBrushes: peerBrushesRef.current,
    peerBrushesRef,
    peerCamerasRef,
    peerCursorStore,
    peerCursorsRef,
    clipboardInvite,
    setClipboardInvite,
    webLandingInvite,
    setWebLandingInvite,
    isHostModalOpen,
    setIsHostModalOpen,
    startHosting,
    startWebRtcHosting,
    stopHosting,
    joinRoom,
    joinWebRtcRoom,
    joinByInviteUrl,
    leaveRoom,
    setPeerRole,
    kickPeer,
    banPeer,
    unbanPeer,
    updateMyName,
    updateMyColor,
    sendPing,
    sendChatMessage,
    appendLocalSharedBrushChat,
    setChatVisible,
    hasPendingTilesForLayer,
    flushPendingTileBatch,
    runConsistencyAuditNow,
  };
}
