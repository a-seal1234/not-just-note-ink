import { encodeTransportFrames } from '../../services/collabTransport';
import {
  computeP2pAuthProof,
  computeRoomAuthKey,
  encodeP2pAuthMessage,
  extractDtlsFingerprint,
} from '../../services/webrtcSignaling';

// Shared P2P join-proof fixtures for tests that drive WebRtcHostHub with fake peer connections.
export const TEST_ROOM_AUTH_KEY = computeRoomAuthKey('INK-0000', 'TEST00');

const fp = (byte: string) => Array.from({ length: 32 }, () => byte).join(':');
export const OFFER_FP_LINE = `a=fingerprint:sha-256 ${fp('0A')}\r\n`;
export const ANSWER_FP_LINE = `a=fingerprint:sha-256 ${fp('0B')}\r\n`;

/** The P2P_AUTH message of either side when both use the fixture fingerprints. */
export const testP2pAuthText = (role: 'guest' | 'host'): string =>
  encodeP2pAuthMessage(
    computeP2pAuthProof(
      role,
      TEST_ROOM_AUTH_KEY,
      extractDtlsFingerprint(OFFER_FP_LINE)!,
      extractDtlsFingerprint(ANSWER_FP_LINE)!
    )
  );

/**
 * Feeds a fixture proof into a fake DataChannel: by default the guest's into a host-side channel,
 * with `role` 'host' the host's into a guest-side channel.
 */
export function sendTestP2pAuth(
  dc: { onmessage: ((ev: { data: ArrayBuffer }) => void) | null },
  role: 'guest' | 'host' = 'guest'
): void {
  for (const f of encodeTransportFrames('text', testP2pAuthText(role), 0x7fff_0000)) {
    dc.onmessage?.({ data: f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer });
  }
}
