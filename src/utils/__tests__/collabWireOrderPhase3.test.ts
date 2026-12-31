import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Native tile encoding is replaced by a controllable fake (no Tauri in tests). */
const encode = vi.hoisted(() => ({
  pending: [] as Array<{ layerId: string; resolve: (p: Uint8Array[]) => void }>,
}));

vi.mock('../nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    nativeCollabEncodeTiles: (layerId: string) =>
      new Promise<Uint8Array[]>((resolve) => encode.pending.push({ layerId, resolve })),
  };
});

import { ChunkReassembler, encodeTransportFrames } from '../../services/collabTransport';
import { computeRoomTopicHash } from '../../services/webrtcSignaling';
import type { ISignalingClient, SignalingEnvelope } from '../../services/webrtcSignaling';
import { multiplayerService } from '../../services/multiplayerService';
import { WebRtcHostHub } from '../../services/webrtcHostHub';
import {
  buildDocumentTileGridCoords,
  evaluateIncomingTileOrder,
} from '../../hooks/useMultiplayer';
import { TILE_CODEC_EMPTY } from '../collabTileCodec';
import type { TileStreamMessage } from '../../types/multiplayer';
import { ANSWER_FP_LINE, OFFER_FP_LINE, TEST_ROOM_AUTH_KEY, sendTestP2pAuth } from './p2pAuthTestUtils';

const MAGIC_0 = 0x49;
const MAGIC_1 = 0x4e;
const CODE_STROKE_START = 0x01;
const CODE_STROKE_FINISH = 0x03;
const CODE_TILE_DELTA = 0x04;

/** 14-byte native tile packet: `tx i32, ty i32, fmt u8, version u32, codec u8` (+ body). */
function nativeTilePacket(tx: number, ty: number, codec: number): Uint8Array {
  const pkt = new Uint8Array(14);
  const v = new DataView(pkt.buffer);
  v.setInt32(0, tx, true);
  v.setInt32(4, ty, true);
  v.setUint8(8, 0);
  v.setUint32(9, 1, true);
  v.setUint8(13, codec);
  return pkt;
}

/** Full wire `BINARY_TILE` frame around a native tile packet. */
function wireTile(layerId: string, tx: number, ty: number, codec: number): Uint8Array {
  const lid = new TextEncoder().encode(layerId);
  const tile = nativeTilePacket(tx, ty, codec);
  const payloadLen = 2 + lid.length + tile.length;
  const pkt = new Uint8Array(11 + payloadLen);
  const v = new DataView(pkt.buffer);
  pkt[0] = MAGIC_0;
  pkt[1] = MAGIC_1;
  pkt[2] = CODE_TILE_DELTA;
  v.setUint32(3, 0, true);
  v.setUint32(7, payloadLen, true);
  v.setUint16(11, lid.length, true);
  pkt.set(lid, 13);
  pkt.set(tile, 13 + lid.length);
  return pkt;
}

function jsonBinary(code: number, payload: object): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const pkt = new Uint8Array(11 + body.length);
  const v = new DataView(pkt.buffer);
  pkt[0] = MAGIC_0;
  pkt[1] = MAGIC_1;
  pkt[2] = code;
  v.setUint32(3, 1, true);
  v.setUint32(7, body.length, true);
  pkt.set(body, 11);
  return pkt;
}

function jsonOf(bytes: ArrayBuffer | Uint8Array): Record<string, unknown> {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const len = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(7, true);
  return JSON.parse(new TextDecoder().decode(u8.subarray(11, 11 + len)));
}

function seqOf(bytes: ArrayBuffer | Uint8Array): number {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(3, true);
}

// ---------------------------------------------------------------------------
// multiplayerService: structural messages keep causal order with tiles
// ---------------------------------------------------------------------------

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static last: MockWebSocket | null = null;
  binaryType = 'arraybuffer';
  readyState = 0;
  bufferedAmount = 0;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(public url: string) {
    MockWebSocket.last = this;
    queueMicrotask(() => {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    });
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {
    this.readyState = MockWebSocket.CLOSED;
  }
}

/** The wire as a readable list: `json:<TYPE>` / `tile:<tx>,<ty>`. */
function wireLog(ws: MockWebSocket): string[] {
  const out: string[] = [];
  for (const d of ws.sent) {
    if (typeof d === 'string') {
      const type = (JSON.parse(d) as { type?: string }).type ?? '?';
      if (type !== 'JOIN_REQUEST' && type !== 'PING') out.push(`json:${type}`);
      continue;
    }
    const u8 = d instanceof Uint8Array ? d : new Uint8Array(d as ArrayBuffer);
    if (u8[2] !== CODE_TILE_DELTA) continue;
    const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const lidLen = v.getUint16(11, true);
    const t = 13 + lidLen;
    out.push(`tile:${v.getInt32(t, true)},${v.getInt32(t + 4, true)}`);
  }
  return out;
}

describe('multiplayerService causal order (structural messages vs tiles)', () => {
  const origWs = (globalThis as Record<string, unknown>).WebSocket;
  let ws: MockWebSocket;

  beforeEach(async () => {
    encode.pending.length = 0;
    (globalThis as Record<string, unknown>).WebSocket = MockWebSocket;
    await multiplayerService.connect('ws://127.0.0.1:1/', {
      id: 'me',
      name: 'Me',
      color: '#fff',
    } as never);
    ws = MockWebSocket.last!;
    ws.sent.length = 0;
  });

  afterEach(() => {
    multiplayerService.disconnect();
    (globalThis as Record<string, unknown>).WebSocket = origWs;
  });

  const layerItem = (id: string) => ({
    id,
    name: id,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
  });

  it('LAYER_TREE_SYNC requested after tiles waits until those tiles are on the wire', async () => {
    multiplayerService.streamNativeLayerTiles('L', { coords: [{ tx: 2, ty: 3 }] });
    expect(multiplayerService.hasOutgoingTileBacklog()).toBe(true);
    multiplayerService.sendLayerTreeSync([layerItem('L')] as never, { removedLayerIds: ['X'] });
    // Nothing may overtake the pending encode.
    expect(wireLog(ws)).toEqual([]);

    await vi.waitFor(() => expect(encode.pending).toHaveLength(1));
    encode.pending[0].resolve([nativeTilePacket(2, 3, TILE_CODEC_EMPTY)]);
    await vi.waitFor(() => expect(wireLog(ws)).toHaveLength(2));
    expect(wireLog(ws)).toEqual(['tile:2,3', 'json:LAYER_TREE_SYNC']);
  });

  it('LAYER_ADD sent with an idle queue goes out at once, strictly before the tiles that follow', async () => {
    expect(multiplayerService.hasOutgoingTileBacklog()).toBe(false);
    multiplayerService.sendLayerAdd(layerItem('NEW') as never, 0);
    expect(wireLog(ws)).toEqual(['json:LAYER_ADD']);

    multiplayerService.streamNativeLayerTiles('NEW', { coords: [{ tx: 0, ty: 0 }] });
    await vi.waitFor(() => expect(encode.pending).toHaveLength(1));
    encode.pending[0].resolve([nativeTilePacket(0, 0, TILE_CODEC_EMPTY)]);
    await vi.waitFor(() => expect(wireLog(ws)).toHaveLength(2));
    expect(wireLog(ws)).toEqual(['json:LAYER_ADD', 'tile:0,0']);
  });

  it('interleaved add → tiles → delete keeps request order on the wire', async () => {
    multiplayerService.sendLayerAdd(layerItem('A') as never, 0);
    multiplayerService.streamNativeLayerTiles('A', { coords: [{ tx: 1, ty: 1 }] });
    multiplayerService.sendLayerDelete('A');
    multiplayerService.streamNativeLayerTiles('B', { coords: [{ tx: 4, ty: 4 }] });

    await vi.waitFor(() => expect(encode.pending).toHaveLength(1));
    encode.pending[0].resolve([nativeTilePacket(1, 1, TILE_CODEC_EMPTY)]);
    await vi.waitFor(() => expect(encode.pending).toHaveLength(2));
    encode.pending[1].resolve([nativeTilePacket(4, 4, TILE_CODEC_EMPTY)]);
    await vi.waitFor(() => expect(wireLog(ws)).toHaveLength(4));
    expect(wireLog(ws)).toEqual(['json:LAYER_ADD', 'tile:1,1', 'json:LAYER_DELETE', 'tile:4,4']);
  });
});

// ---------------------------------------------------------------------------
// WebRtcHostHub parity with server.rs
// ---------------------------------------------------------------------------

describe('WebRtcHostHub parity with the relay server', () => {
  class FakeDataChannel {
    readyState: RTCDataChannelState = 'open';
    binaryType: BinaryType = 'arraybuffer';
    bufferedAmount = 0;
    sent: ArrayBuffer[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    send(data: ArrayBuffer) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 'closed';
    }
  }

  const createdPcs: Array<{
    dc: FakeDataChannel;
    ondatachannel: ((ev: { channel: FakeDataChannel }) => void) | null;
  }> = [];
  class FakePeerConnection {
    connectionState: RTCPeerConnectionState = 'connected';
    onicecandidate: ((ev: { candidate: null }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    ondatachannel: ((ev: { channel: FakeDataChannel }) => void) | null = null;
    dc = new FakeDataChannel();
    constructor() {
      createdPcs.push(this);
    }
    async setRemoteDescription() {}
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0\r\nanswer\r\n' + ANSWER_FP_LINE };
    }
    async setLocalDescription() {}
    async addIceCandidate() {}
    close() {
      this.connectionState = 'closed';
    }
  }

  async function startRoom() {
    createdPcs.length = 0;
    const roomHash = computeRoomTopicHash('INK-3003', 'PHASE3');
    const listeners = new Set<(env: SignalingEnvelope) => void>();
    const signaling: ISignalingClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(),
      onMessage: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      onError: () => () => {},
      close: vi.fn(),
    };
    (globalThis as Record<string, unknown>).RTCPeerConnection = FakePeerConnection;
    const hub = new WebRtcHostHub({
      roomHash,
      roomAuthKey: TEST_ROOM_AUTH_KEY,
      hostPeerId: 'host-1',
      signalingClient: signaling,
    });
    const hostBinaries: ArrayBuffer[] = [];
    const hostTexts: string[] = [];
    hub.onBinaryMessage((b) => hostBinaries.push(b));
    hub.onTextMessage((t) => hostTexts.push(t));
    await hub.start();
    for (const gid of ['guest-a', 'guest-b']) {
      for (const l of listeners) {
        l({
          v: 1,
          mid: `offer-${gid}`,
          roomHash,
          type: 'offer',
          fromPeerId: gid,
          sdp: 'v=0\r\noffer\r\n' + OFFER_FP_LINE,
          ts: Date.now(),
        });
      }
    }
    await new Promise((r) => setTimeout(r, 0));
    const dcA = createdPcs[0].dc;
    const dcB = createdPcs[1].dc;
    createdPcs[0].ondatachannel?.({ channel: dcA });
    createdPcs[1].ondatachannel?.({ channel: dcB });
    sendTestP2pAuth(dcA);
    sendTestP2pAuth(dcB);
    let frameId = 1;
    const sendText = (dc: FakeDataChannel, payload: object) => {
      for (const f of encodeTransportFrames('text', JSON.stringify(payload), frameId++)) {
        dc.onmessage?.({ data: f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) });
      }
    };
    const sendBin = (dc: FakeDataChannel, bytes: Uint8Array) => {
      for (const f of encodeTransportFrames('binary', bytes, frameId++)) {
        dc.onmessage?.({ data: f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) });
      }
    };
    sendText(dcA, { type: 'JOIN_REQUEST', peer: { id: 'guest-a', name: 'A', color: '#111' } });
    sendText(dcB, { type: 'JOIN_REQUEST', peer: { id: 'guest-b', name: 'B', color: '#222' } });
    dcA.sent.length = 0;
    dcB.sent.length = 0;
    hostBinaries.length = 0;
    hostTexts.length = 0;
    return { hub, dcA, dcB, hostBinaries, hostTexts, sendText, sendBin };
  }

  /** Every complete message a guest channel received. */
  function received(dc: FakeDataChannel) {
    const re = new ChunkReassembler();
    const out: Array<{ kind: 'text'; text: string } | { kind: 'binary'; data: ArrayBuffer }> = [];
    for (const frame of dc.sent) {
      const m = re.pushFrame(frame);
      if (m) out.push(m as never);
    }
    return out;
  }

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).RTCPeerConnection;
  });

  it('relays STROKE_START with a symmetryRuler byte-for-byte to the host and the other guests', async () => {
    const { hub, dcB, hostBinaries, sendBin, dcA } = await startRoom();
    const start = {
      strokeId: 'sym-1',
      peerId: 'guest-a',
      layerId: 'L',
      tool: 'brush',
      brushSettings: { size: 8, opacity: 1, color: '#000000' },
      startPoint: { x: 10, y: 20, pressure: 0.5, width: 8 },
      symmetryRuler: { enabled: true, centerX: 256, centerY: 256, angle: 0, segments: 4, mirror: true },
    };
    sendBin(dcA, jsonBinary(CODE_STROKE_START, start));

    expect(hostBinaries).toHaveLength(1);
    expect(new Uint8Array(hostBinaries[0])[2]).toBe(CODE_STROKE_START);
    expect(jsonOf(hostBinaries[0])).toEqual(start);
    expect(seqOf(hostBinaries[0])).toBeGreaterThan(0);

    const relayed = received(dcB).filter((m) => m.kind === 'binary');
    expect(relayed).toHaveLength(1);
    const relayedBytes = (relayed[0] as { data: ArrayBuffer }).data;
    expect(jsonOf(relayedBytes)).toEqual(start);
    expect((jsonOf(relayedBytes).symmetryRuler as { segments: number }).segments).toBe(4);
    hub.close();
  });

  it('relays a cancelled STROKE_FINISH (cancelled: true, expectedTileCount: 0) unchanged', async () => {
    const { hub, dcA, dcB, hostBinaries, sendBin } = await startRoom();
    const finish = {
      strokeId: 's-cancel',
      peerId: 'guest-a',
      layerId: 'L',
      endPoint: { x: 1, y: 2 },
      expectedTileCount: 0,
      cancelled: true,
    };
    sendBin(dcA, jsonBinary(CODE_STROKE_FINISH, finish));
    expect(hostBinaries).toHaveLength(1);
    expect(jsonOf(hostBinaries[0])).toMatchObject({ cancelled: true, expectedTileCount: 0 });
    const relayed = received(dcB).filter((m) => m.kind === 'binary');
    expect(relayed).toHaveLength(1);
    expect(jsonOf((relayed[0] as { data: ArrayBuffer }).data)).toEqual(finish);
    hub.close();
  });

  it('TILE_RESYNC_REQUEST: host-only, answered with fresh-seq tombstones the ordering gate accepts', async () => {
    const { hub, dcA, dcB, hostTexts, sendText } = await startRoom();

    // A tile the guest already applied at some seq.
    hub.sendBinary(wireTile('L', 1, 1, TILE_CODEC_EMPTY));
    const firstA = received(dcA).filter((m) => m.kind === 'binary');
    expect(firstA).toHaveLength(1);
    const seenSeq = seqOf((firstA[0] as { data: ArrayBuffer }).data);
    dcA.sent.length = 0;
    dcB.sent.length = 0;

    // The guest asks for a whole-layer resync: consumed by the host, never relayed.
    sendText(dcA, { type: 'TILE_RESYNC_REQUEST', layerIds: ['L'] });
    expect(hostTexts.some((t) => JSON.parse(t).type === 'TILE_RESYNC_REQUEST')).toBe(true);
    expect(received(dcB)).toHaveLength(0);

    // The host answers over the whole document grid, tombstones included (phantom cleanup).
    const grid = buildDocumentTileGridCoords({ width: 512, height: 512 })!;
    expect(grid).toHaveLength(4);
    for (const { tx, ty } of grid) {
      hub.sendBinaryTo('guest-a', wireTile('L', tx, ty, TILE_CODEC_EMPTY));
    }
    const replies = received(dcA).filter((m) => m.kind === 'binary');
    expect(replies).toHaveLength(4);
    expect(received(dcB)).toHaveLength(0);

    // Each unicast carries a FRESH seq above everything the guest saw, so the incoming tile
    // gate (which already holds seq `seenSeq` for tile 1,1) accepts every tombstone.
    const auth = new Map();
    const versions = new Map<string, number>();
    expect(
      evaluateIncomingTileOrder(
        { layerId: 'L', tileX: 1, tileY: 1, version: 1, data: null, seq: seenSeq, codec: TILE_CODEC_EMPTY } as TileStreamMessage,
        auth,
        versions
      )
    ).toBe(true);
    for (const r of replies) {
      const bytes = new Uint8Array((r as { data: ArrayBuffer }).data);
      const seq = seqOf(bytes);
      expect(seq).toBeGreaterThan(seenSeq);
      const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const t = 13 + v.getUint16(11, true);
      expect(bytes[t + 13]).toBe(TILE_CODEC_EMPTY);
      const msg = {
        layerId: 'L',
        tileX: v.getInt32(t, true),
        tileY: v.getInt32(t + 4, true),
        version: 1,
        data: null,
        seq,
        codec: TILE_CODEC_EMPTY,
      } as TileStreamMessage;
      expect(evaluateIncomingTileOrder(msg, auth, versions)).toBe(true);
    }
    hub.close();
  });
});
