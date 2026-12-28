import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  CODE_CURSOR_MOVE,
  advancesResumeCursor,
  multiplayerService,
} from '../../services/multiplayerService';

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static last: MockWebSocket;
  binaryType = 'arraybuffer';
  readyState = 1;
  bufferedAmount = 0;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(public url: string) {
    MockWebSocket.last = this;
    queueMicrotask(() => this.onopen?.());
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {
    this.readyState = MockWebSocket.CLOSED;
  }
}

function cursorPacket(seq: number): ArrayBuffer {
  const body = new Uint8Array(64);
  const pkt = new Uint8Array(11 + body.length);
  const v = new DataView(pkt.buffer);
  pkt.set([0x49, 0x4e, CODE_CURSOR_MOVE]);
  v.setUint32(3, seq, true);
  v.setUint32(7, body.length, true);
  v.setUint16(11, 1, true);
  pkt[13] = 0x67;
  return pkt.buffer;
}

describe('collab link resilience', () => {
  let ws: MockWebSocket;
  let closed: Mock<(reason?: string) => void>;
  let unsub: () => void;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', MockWebSocket);
    await multiplayerService.connect('ws://localhost:1/ws', {
      id: 'g1',
      name: 'G',
      color: '#fff',
      isHost: false,
    } as never);
    ws = MockWebSocket.last;
    closed = vi.fn<(reason?: string) => void>();
    unsub = multiplayerService.onClose(closed);
  });

  afterEach(() => {
    unsub();
    multiplayerService.disconnect();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('cursor and camera packets never move the reconnect cursor past undelivered ops', () => {
    const before = multiplayerService.getLastServerSeq();
    ws.onmessage?.({ data: cursorPacket(before + 500) });
    ws.onmessage?.({
      data: JSON.stringify({ type: 'CURSOR_MOVE', peerId: 'x', x: 1, y: 1, seq: before + 600 }),
    });
    expect(multiplayerService.getLastServerSeq()).toBe(before);
    expect(advancesResumeCursor('CURSOR_MOVE')).toBe(false);
    expect(advancesResumeCursor('CAMERA_SYNC')).toBe(false);
    expect(advancesResumeCursor('BINARY_TILE')).toBe(true);
    ws.onmessage?.({
      data: JSON.stringify({ type: 'LAYER_CLEAR', layerId: 'l1', seq: before + 700 }),
    });
    expect(multiplayerService.getLastServerSeq()).toBe(before + 700);
  });

  it('reports a silent dead socket as closed so the session reconnects', () => {
    vi.advanceTimersByTime(20_000);
    expect(closed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20_000);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(multiplayerService.isConnected()).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('keeps a link that still receives anything', () => {
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(10_000);
      ws.onmessage?.({ data: cursorPacket(1) });
    }
    expect(closed).not.toHaveBeenCalled();
  });

  it('keeps a slow link whose upload backlog is still draining', () => {
    ws.bufferedAmount = 8_000_000;
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(5_000);
      ws.bufferedAmount -= 400_000;
    }
    expect(closed).not.toHaveBeenCalled();
  });
});
