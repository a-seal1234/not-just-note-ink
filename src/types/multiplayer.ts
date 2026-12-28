import {
  AnimationTimeline,
  BrushSettings,
  CanvasColorMode,
  CanvasDimensions,
  DirtyRect,
  LayerItem,
  Point,
  ToolType,
  VectorStroke,
} from './editor';
import { PerspectiveRuler, StraightRuler } from './perspective';
import { ResizeCanvasOptions } from './settings';

export type CollabRole = 'host' | 'editor' | 'viewer';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export type AccessDeniedCode =
  | 'BANNED'
  | 'KICKED'
  | 'VIEWER_READONLY'
  | 'LAYER_LOCKED'
  | 'NOT_OWNER'
  | 'FORBIDDEN';

export interface CollabPeerCamera {
  /** Document-space X coordinate centered in the peer's viewport. */
  centerX: number;
  /** Document-space Y coordinate centered in the peer's viewport. */
  centerY: number;
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  viewportWidth: number;
  viewportHeight: number;
  updatedAt: number;
}

export interface CollabSharedBrushSnapshot {
  peerId: string | number;
  peerName: string;
  brushName: string;
  tool: 'brush' | 'decoration';
  brushSettings: BrushSettings;
  brushAssetRefs?: BrushAssetRefs;
  updatedAt: number;
}

export interface CollabChatMessage {
  id: string;
  senderId: string | number;
  senderName: string;
  senderColor: string;
  text: string;
  timestamp: number;
  isLocal?: boolean;
  sharedBrush?: Omit<CollabSharedBrushSnapshot, 'updatedAt'>;
}

export interface CollabPeer {
  id: string | number;
  name: string;
  color: string;
  isHost?: boolean;
  role?: CollabRole;
  isDrawing?: boolean;
  x?: number;
  y?: number;
  tool?: ToolType;
  lastActive?: number;
  activeBrushName?: string;
  camera?: CollabPeerCamera;
}

export type CollabIceCandidateType = 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown';

export interface CollabDiagnostics {
  /** Smoothed EWMA round-trip time in milliseconds, or null before the first pong arrives. */
  rttMs: number | null;
  /** Most recent raw RTT sample in milliseconds, or null. */
  lastRttMs: number | null;
  /** Rolling outbound wire throughput (bytes/sec). */
  txBytesPerSec: number;
  /** Rolling inbound wire throughput (bytes/sec). */
  rxBytesPerSec: number;
  /** Rolling outbound message rate (messages/sec). */
  txMsgsPerSec: number;
  /** Rolling inbound message rate (messages/sec). */
  rxMsgsPerSec: number;
  /** Cumulative session bytes transmitted. */
  totalTxBytes: number;
  /** Cumulative session bytes received. */
  totalRxBytes: number;
  /** Active pending tile queue depth (outgoing + incoming). */
  tileQueueDepth: number;
  /** Count of ephemeral packets dropped under transport backpressure. */
  droppedEphemeralCount: number;
  /** Active transport family ('ws' | 'webrtc' | null). */
  transport: 'ws' | 'webrtc' | null;
  /** Active WebRTC ICE candidate pair type when connected via WebRTC. */
  iceCandidateType: CollabIceCandidateType | null;
  /** Timestamp (ms) of the last completed consistency audit, or null. */
  lastAuditAt: number | null;
  /** Result of the latest consistency audit. */
  lastAuditStatus: 'idle' | 'ok' | 'resyncing';
  /** Number of self-healing resyncs triggered by checksum mismatches in this session. */
  auditResyncCount: number;
}

export type MultiplayerMessageType =
  | 'ROOM_INFO'
  | 'JOIN_REQUEST'
  | 'JOIN_ACCEPTED'
  | 'PEER_JOINED'
  | 'PEER_LEFT'
  | 'PEER_DISCONNECTED'
  | 'PEER_ROLE_UPDATE'
  | 'PEER_KICK'
  | 'PEER_BAN'
  | 'PEER_UNBAN'
  | 'ACCESS_DENIED'
  | 'CURSOR_MOVE'
  | 'CAMERA_SYNC'
  | 'CAMERA_SYNC_REQUEST'
  | 'CHAT_MESSAGE'
  | 'STROKE_START'
  | 'STROKE_CHUNK'
  | 'STROKE_FINISH'
  | 'BRUSH_ASSET_DATA'
  | 'BRUSH_ASSET_REQUEST'
  | 'BRUSH_PROFILE_DATA'
  | 'BRUSH_PROFILE_REQUEST'
  | 'BRUSH_REQUEST'
  | 'BRUSH_SHARE'
  | 'LAYER_ADD'
  | 'LAYER_DELETE'
  | 'LAYER_CLEAR'
  | 'LAYER_RENAME'
  | 'LAYER_VISIBILITY'
  | 'LAYER_OPACITY'
  | 'LAYER_UPDATE'
  | 'LAYER_TREE_SYNC'
  | 'BINARY_MASK'
  | 'PERSPECTIVE_RULER_SYNC'
  | 'STRAIGHT_RULER_SYNC'
  | 'ANIMATION_SYNC'
  | 'CANVAS_RESIZE'
  | 'DOC_SYNC_REQUEST'
  | 'DOC_SYNC_RESPONSE'
  | 'CANVAS_PING'
  | 'BINARY_TILE'
  | 'TILE_VERDICT'
  | 'SELECTIVE_UNDO'
  | 'STATE_CHECKSUM_AUDIT'
  | 'TILE_RESYNC_REQUEST'
  | 'MASK_COMPACT_REQUEST';

/**
 * JSON-safe wire representation of a LayerItem.
 * Excludes DOM-only/transient fields (`maskCanvas`, `thumbnailUrl`, `maskThumbnailUrl`).
 */
export type WireLayerItem = Omit<
  LayerItem,
  'maskCanvas' | 'thumbnailUrl' | 'maskThumbnailUrl'
> & {
  /** Whether the layer owns a non-destructive grayscale mask canvas (pixel bytes stream via BINARY_MASK). */
  hasMask?: boolean;
};

export type LayerClearableField =
  | 'alphaLocked'
  | 'clipped'
  | 'isReference'
  | 'colorLabel'
  | 'isToneLayer'
  | 'toneEnabled'
  | 'toneFrequency'
  | 'toneAngle'
  | 'toneDotShape'
  | 'toneDensity'
  | 'toneDensityType'
  | 'toneNoiseSize'
  | 'toneNoiseFactor'
  | 'toneOffsetX'
  | 'toneOffsetY'
  | 'toneTextureId'
  | 'toneTextureScale'
  | 'toneTextureMix'
  | 'toneTextureInvert'
  | 'toneReflectOpacity'
  | 'toneWhite'
  | 'tonePosterize'
  | 'layerColorEnabled'
  | 'layerColor'
  | 'layerSubColor'
  | 'expressionColor'
  | 'monoThreshold'
  | 'monoExpressBlack'
  | 'monoExpressWhite'
  | 'maskEnabled'
  | 'maskLinked'
  | 'maskVersion'
  | 'hasMask'
  | 'adjustmentData'
  | 'styles'
  | 'vectorStrokes'
  | 'comicFrames'
  | 'textData'
  | 'ownerPeerId'
  | 'ownerPeerName'
  | 'reservedByPeerId'
  | 'reservedByPeerName';

export interface SubTipAssetRef {
  hash: string;
  width: number;
  height: number;
  isColor?: boolean;
  isDualToneTip?: boolean;
}

export interface BrushAssetRefs {
  tipHash?: string;
  dualTipHash?: string;
  paperTextureHash?: string;
  dualPaperTextureHash?: string;
  subTipHashes?: SubTipAssetRef[];
  dualSubTipHashes?: SubTipAssetRef[];
}

export interface BaseMultiplayerMessage {
  type: MultiplayerMessageType;
  senderId?: string | number;
  /** Server-assigned monotonic sequence number for deterministic ordering. */
  seq?: number;
}

export interface RoomInfoMessage extends BaseMultiplayerMessage {
  type: 'ROOM_INFO';
  clientId: number;
  roomName: string;
  serverSeq?: number;
}

export interface JoinRequestMessage extends BaseMultiplayerMessage {
  type: 'JOIN_REQUEST';
  peer: CollabPeer;
  isReconnect?: boolean;
  sinceSeq?: number;
}

export interface JoinAcceptedMessage extends BaseMultiplayerMessage {
  type: 'JOIN_ACCEPTED';
  targetPeerId?: string | number;
  roomName: string;
  peers: CollabPeer[];
  hostId: string | number;
  docDimensions: CanvasDimensions;
  colorMode: CanvasColorMode;
  assignedLayerId?: string;
  assignedRole?: CollabRole;
  isReconnect?: boolean;
  serverSeq?: number;
  /** See `DocSyncResponseMessage.tileVersions`. */
  tileVersions?: boolean;
}

export interface PeerJoinedMessage extends BaseMultiplayerMessage {
  type: 'PEER_JOINED';
  peer: CollabPeer;
}

export interface PeerLeftMessage extends BaseMultiplayerMessage {
  type: 'PEER_LEFT';
  peerId: string | number;
}

export interface PeerDisconnectedMessage extends BaseMultiplayerMessage {
  type: 'PEER_DISCONNECTED';
  peerId: string | number;
}

export interface PeerRoleUpdateMessage extends BaseMultiplayerMessage {
  type: 'PEER_ROLE_UPDATE';
  targetPeerId: string | number;
  role: CollabRole;
}

export interface PeerKickMessage extends BaseMultiplayerMessage {
  type: 'PEER_KICK';
  targetPeerId: string | number;
  reason?: string;
}

export interface PeerBanMessage extends BaseMultiplayerMessage {
  type: 'PEER_BAN';
  targetPeerId: string | number;
  reason?: string;
}

export interface PeerUnbanMessage extends BaseMultiplayerMessage {
  type: 'PEER_UNBAN';
  targetPeerId: string | number;
}

export interface AccessDeniedMessage extends BaseMultiplayerMessage {
  type: 'ACCESS_DENIED';
  targetPeerId?: string | number;
  code: AccessDeniedCode;
  reason: string;
}

export interface CursorMoveMessage extends BaseMultiplayerMessage {
  type: 'CURSOR_MOVE';
  peerId: string | number;
  peerName?: string;
  peerColor?: string;
  x: number;
  y: number;
  isDrawing: boolean;
  tool: ToolType;
  /** Sender's pointer left the canvas (stylus out of hover range / mouse left / focus lost). */
  hidden?: boolean;
}

export interface CameraSyncMessage extends BaseMultiplayerMessage {
  type: 'CAMERA_SYNC';
  peerId: string | number;
  centerX: number;
  centerY: number;
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  viewportWidth: number;
  viewportHeight: number;
}

export interface CameraSyncRequestMessage extends BaseMultiplayerMessage {
  type: 'CAMERA_SYNC_REQUEST';
  targetPeerId: string | number;
}

export interface ChatMessage extends BaseMultiplayerMessage {
  type: 'CHAT_MESSAGE';
  id: string;
  senderName: string;
  senderColor: string;
  text: string;
  timestamp: number;
}

export interface BrushRequestMessage extends BaseMultiplayerMessage {
  type: 'BRUSH_REQUEST';
  targetPeerId: string | number;
}

export interface BrushShareMessage extends BaseMultiplayerMessage {
  type: 'BRUSH_SHARE';
  peerId: string | number;
  peerName: string;
  brushName: string;
  tool: 'brush' | 'decoration';
  brushSettings: BrushSettings;
  brushAssetRefs?: BrushAssetRefs;
  targetPeerId?: string | number;
  /** True when the artist proactively clicked "Share My Brush" with the room. */
  explicit?: boolean;
}

/** Symmetry ruler of a live stroke, in document pixels (mirrors the native config). */
export interface WireSymmetryRuler {
  enabled: boolean;
  visible: boolean;
  mode: 'off' | 'vertical' | 'horizontal' | 'quadrant' | 'radial' | 'kaleidoscope';
  centerX: number;
  centerY: number;
  angleDeg: number;
  radialCount: number;
}

export interface StrokeStartMessage extends BaseMultiplayerMessage {
  type: 'STROKE_START';
  strokeId: string;
  peerId: string | number;
  peerName: string;
  peerColor: string;
  layerId: string;
  brushSettings: BrushSettings;
  brushAssetRefs?: BrushAssetRefs;
  /** Content-addressed 128-bit hex hash of canonical `{ wireSettings, assetRefs }`. */
  brushProfileHash?: string;
  /** Set true by low-level decoder when a slim STROKE_START references an uncached profile hash. */
  brushProfileCacheMiss?: boolean;
  tool: ToolType;
  startPoint: Point;
  /** Symmetry the author paints with, so the live draft mirrors like the final tiles. */
  symmetryRuler?: WireSymmetryRuler;
  /** Announced after commit (e.g. a mask stroke): no live points follow, draw no draft. */
  noDraft?: boolean;
}

export interface BrushProfileDataMessage extends BaseMultiplayerMessage {
  type: 'BRUSH_PROFILE_DATA';
  hash: string;
  brushSettings: BrushSettings;
  brushAssetRefs?: BrushAssetRefs;
}

export interface BrushProfileRequestMessage extends BaseMultiplayerMessage {
  type: 'BRUSH_PROFILE_REQUEST';
  hash: string;
  targetPeerId?: string | number;
}

export interface BrushAssetDataMessage extends BaseMultiplayerMessage {
  type: 'BRUSH_ASSET_DATA';
  hash: string;
  mime: string;
  data: Uint8Array;
}

export interface BrushAssetRequestMessage extends BaseMultiplayerMessage {
  type: 'BRUSH_ASSET_REQUEST';
  hash: string;
  targetPeerId?: string | number;
}

export interface StrokeChunkMessage extends BaseMultiplayerMessage {
  type: 'STROKE_CHUNK';
  strokeId: string;
  peerId: string | number;
  points: Point[];
}

export interface StrokeFinishMessage extends BaseMultiplayerMessage {
  type: 'STROKE_FINISH';
  strokeId: string;
  peerId: string | number;
  layerId: string;
  endPoint: Point;
  dirtyRect?: DirtyRect;
  vectorStroke?: VectorStroke;
  /** Optional number of authoritative BINARY_TILE packets emitted for this raster stroke commit. */
  expectedTileCount?: number;
  /** Optional sender-side commit sequence tag for zero-flicker stroke-to-tile handoff. */
  commitSeq?: number;
  /** The author cancelled the live stroke: no tiles follow, drop the draft. */
  cancelled?: boolean;
}

export interface LayerActionMessage extends BaseMultiplayerMessage {
  type: 'LAYER_ADD' | 'LAYER_DELETE' | 'LAYER_CLEAR' | 'LAYER_RENAME' | 'LAYER_VISIBILITY' | 'LAYER_OPACITY';
  layerId: string;
  layerItem?: WireLayerItem;
  insertIndex?: number;
  newName?: string;
  visible?: boolean;
  opacity?: number;
  /** `LAYER_CLEAR`: asks the room to confirm at which version the layer became empty. */
  token?: number;
}

export interface LayerUpdateMessage extends BaseMultiplayerMessage {
  type: 'LAYER_UPDATE';
  layerId: string;
  patch: Partial<WireLayerItem>;
  clearedFields?: LayerClearableField[];
  lamport?: number;
}

export interface LayerTreeSyncMessage extends BaseMultiplayerMessage {
  type: 'LAYER_TREE_SYNC';
  layers: WireLayerItem[];
  lamport: number;
  dirtyTileLayerIds?: string[];
  removedLayerIds?: string[];
}

export interface LayerMaskDataMessage extends BaseMultiplayerMessage {
  type: 'BINARY_MASK';
  layerId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isFullReplace: boolean;
  /** Non-undefined when the entire rect is a uniform grayscale value (0..255). */
  solidFill?: number;
  /** 1-byte-per-pixel grayscale luminance values (width * height), null when solidFill is used. */
  data: Uint8Array | null;
  /** The engine merges the pixels itself (`NativeTileApplyPipeline`); only the layer list is left. */
  isMergedByEngine?: boolean;
}

export interface PerspectiveRulerSyncMessage extends BaseMultiplayerMessage {
  type: 'PERSPECTIVE_RULER_SYNC';
  perspectiveRuler: PerspectiveRuler | null;
  lamport?: number;
}

export interface StraightRulerSyncMessage extends BaseMultiplayerMessage {
  type: 'STRAIGHT_RULER_SYNC';
  straightRuler: StraightRuler | null;
  lamport?: number;
}

export interface AnimationSyncMessage extends BaseMultiplayerMessage {
  type: 'ANIMATION_SYNC';
  animationTimeline: AnimationTimeline | null;
  lamport?: number;
}

export interface CanvasResizeMessage extends BaseMultiplayerMessage {
  type: 'CANVAS_RESIZE';
  dimensions: CanvasDimensions;
  options: ResizeCanvasOptions;
  lamport?: number;
}

export interface DocSyncRequestMessage extends BaseMultiplayerMessage {
  type: 'DOC_SYNC_REQUEST';
  targetPeerId: string | number;
  /** Optional last applied server sequence number for incremental op-log catch-up. */
  sinceSeq?: number;
}

export interface DocSyncResponseMessage extends BaseMultiplayerMessage {
  type: 'DOC_SYNC_RESPONSE';
  targetPeerId: string | number;
  roomName?: string;
  assignedLayerId?: string;
  dimensions: CanvasDimensions;
  colorMode: CanvasColorMode;
  layers: WireLayerItem[];
  perspectiveRuler?: PerspectiveRuler | null;
  straightRuler?: StraightRuler | null;
  animationTimeline?: AnimationTimeline | null;
  /** True when this snapshot answers a reconnect / resync, not a first join. */
  isReconnect?: boolean;
  /** The room refuses tiles built on an outdated version and answers with `TILE_VERDICT`. */
  tileVersions?: boolean;
}

/** The room's answer to an own versioned tile (or, with `wholeLayer`, to a `LAYER_CLEAR`). */
export interface TileVerdictMessage extends BaseMultiplayerMessage {
  type: 'TILE_VERDICT';
  layerId: string;
  token: number;
  tileX: number;
  tileY: number;
  wholeLayer: boolean;
  /** Room version the tile became, 0 = refused: somebody else changed it first. */
  version: number;
>>>>>>> v2.4.0
}

export interface CanvasPingMessage extends BaseMultiplayerMessage {
  type: 'CANVAS_PING';
  sender: CollabPeer;
  x: number;
  y: number;
  timestamp: number;
}

export interface TileSubRectPatch {
  rx: number;
  ry: number;
  rw: number;
  rh: number;
  /** Decompressed pixel bytes for the sub-rectangle only. */
  data: Uint8Array;
}

export interface TileStreamMessage extends BaseMultiplayerMessage {
  type: 'BINARY_TILE';
  layerId: string;
  tileX: number;
  tileY: number;
  format: 'monochrome-1bit' | 'grayscale-8bit' | 'color-32bit';
  version: number;
  /** Raw full tile bytes (decompressed on wire) or null to delete/clear the tile (or when subRect is present). */
  data: Uint8Array | null;
  /** Optional sub-rectangle patch (codec = TILE_CODEC_SUBRECT_LZ4) to apply onto an existing base tile. */
  subRect?: TileSubRectPatch;
  /**
   * Wire codec byte (header byte 13: EMPTY / RAW / LZ4 / SOLID / SUBRECT_LZ4). Always set in
   * native mode, where `data` stays `null` and `subRect` is not decoded in JS.
   */
  codec?: number;
  /** Raw wire tile packet (14-byte header + compressed/solid payload) forwarded straight to Rust `ink-engine` without JS decompression. */
  rawPacket?: Uint8Array;
}

export interface SelectiveUndoMessage extends BaseMultiplayerMessage {
  type: 'SELECTIVE_UNDO';
  strokeId: string;
  peerId: string | number;
  lamport: number;
}

export interface LayerChecksumEntry {
  layerId: string;
  /** Unsigned 32-bit FNV-1a checksum of layer metadata + sorted non-empty tile content hashes. */
  hash: number;
  tileCount: number;
  /** Optional compact map of `"tileX:tileY" -> uint32 content hash` for targeted tile-level self-healing. */
  tileDigests?: Record<string, number>;
}

export interface StateChecksumAuditMessage extends BaseMultiplayerMessage {
  type: 'STATE_CHECKSUM_AUDIT';
  auditSeq: number;
  docHash: number;
  layers: LayerChecksumEntry[];
  targetPeerId?: string | number;
}

export interface TileResyncRequestMessage extends BaseMultiplayerMessage {
  type: 'TILE_RESYNC_REQUEST';
  targetPeerId?: string | number;
  /** Specific `"layerId:tileX:tileY"` keys to resend (or tombstone if deleted on host/server). */
  tileKeys?: string[];
  /** Specific layer IDs whose tiles should be resent. */
  layerIds?: string[];
}

/**
 * Sent directly by the relay server to the peer whose mask delta overflowed the server's
 * per-layer mask history. The peer answers with one full-replace mask packet, which resets the
 * stored history so late joiners replay a complete mask again.
 */
export interface MaskCompactRequestMessage extends BaseMultiplayerMessage {
  type: 'MASK_COMPACT_REQUEST';
  layerId: string;
}

export type MultiplayerMessage =
  | RoomInfoMessage
  | JoinRequestMessage
  | JoinAcceptedMessage
  | PeerJoinedMessage
  | PeerLeftMessage
  | PeerDisconnectedMessage
  | PeerRoleUpdateMessage
  | PeerKickMessage
  | PeerBanMessage
  | PeerUnbanMessage
  | AccessDeniedMessage
  | CursorMoveMessage
  | CameraSyncMessage
  | CameraSyncRequestMessage
  | ChatMessage
  | StrokeStartMessage
  | StrokeChunkMessage
  | StrokeFinishMessage
  | BrushAssetDataMessage
  | BrushAssetRequestMessage
  | BrushProfileDataMessage
  | BrushProfileRequestMessage
  | BrushRequestMessage
  | BrushShareMessage
  | LayerActionMessage
  | LayerUpdateMessage
  | LayerTreeSyncMessage
  | LayerMaskDataMessage
  | PerspectiveRulerSyncMessage
  | StraightRulerSyncMessage
  | AnimationSyncMessage
  | CanvasResizeMessage
  | DocSyncRequestMessage
  | DocSyncResponseMessage
  | CanvasPingMessage
  | TileStreamMessage
  | TileVerdictMessage
  | SelectiveUndoMessage
  | StateChecksumAuditMessage
  | TileResyncRequestMessage
  | MaskCompactRequestMessage;


export interface SessionHostInfo {
  isRunning: boolean;
  port: number;
  localIp: string;
  roomName: string;
  roomToken?: string;
  inviteUrl: string;
  peerCount: number;
  isGlobal?: boolean;
  localInviteUrl?: string;
  /** Underlying room transport ('ws' for LAN/Relay WebSocket, 'webrtc' for serverless P2P). */
  transport?: 'ws' | 'webrtc';
  /** Short human-friendly P2P room code (e.g. "INK-7429"). */
  roomCode?: string;
  /** Room authentication secret paired with roomCode. */
  roomSecret?: string;
  /** Combined copyable join code (e.g. "INK-7429-K8P2M9"). */
  joinCode?: string;
}
