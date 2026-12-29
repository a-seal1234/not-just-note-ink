/** Sound for exported videos: Opus for WebM, AAC for MP4, plus WAV for image sequences. */

import type { VideoContainer } from './videoEncoder';

type Bytes = Uint8Array<ArrayBuffer>;

/** The part of `AudioBuffer` the encoders need */
export interface PcmAudio {
  readonly sampleRate: number;
  readonly length: number;
  readonly numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

export interface EncodedAudio {
  sampleRate: number;
  channels: number;
  /** `OpusHead` for WebM, `AudioSpecificConfig` for MP4 */
  description: Bytes;
  /** Samples the encoder added in front of the sound; players skip them */
  priming: number;
  /** Samples in the sound itself */
  length: number;
  samplesPerPacket: number;
  packets: Bytes[];
}

const CHANNELS = 2;
const INPUT_BLOCK = 4800;
/** AAC can't restore its very first packets, so the sound starts after this much silence */
const AAC_LEAD_IN = 2048;
const MAX_QUEUED_BLOCKS = 32;

function encoderConfig(container: VideoContainer, sampleRate: number): AudioEncoderConfig {
  return container === 'webm'
    ? { codec: 'opus', sampleRate, numberOfChannels: CHANNELS, bitrate: 160_000 }
    : { codec: 'mp4a.40.2', sampleRate, numberOfChannels: CHANNELS, bitrate: 192_000 };
}

/** Whether this system can put sound into the format. */
export async function isAudioExportSupported(container: VideoContainer): Promise<boolean> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioDecoder === 'undefined') return false;
  try {
    const { supported } = await AudioEncoder.isConfigSupported(encoderConfig(container, 48000));
    return supported === true;
  } catch {
    return false;
  }
}

function toBytes(source: AllowSharedBufferSource): Bytes {
  return ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice()
    : new Uint8Array(source).slice();
}

async function encodePackets(
  pcm: PcmAudio,
  config: AudioEncoderConfig,
  leadIn = 0
): Promise<{ packets: Bytes[]; samplesPerPacket: number; description: Bytes }> {
  const packets: Bytes[] = [];
  let samplesPerPacket = 0;
  let description: Bytes | null = null;
  let failure: unknown = null;
  const encoder = new AudioEncoder({
    output: (chunk, metadata) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      packets.push(data);
      samplesPerPacket ||= Math.round(((chunk.duration ?? 0) * config.sampleRate) / 1e6);
      const header = metadata?.decoderConfig?.description;
      if (header) description ??= toBytes(header);
    },
    error: (err) => {
      failure ??= err;
    },
  });
  try {
    encoder.configure(config);
    const channels = Array.from({ length: CHANNELS }, (_, c) =>
      pcm.getChannelData(Math.min(c, pcm.numberOfChannels - 1))
    );
    // Silence at the end pushes the last samples through the encoder's own delay
    const total = leadIn + pcm.length + INPUT_BLOCK;
    for (let from = 0; from < total && !failure; from += INPUT_BLOCK) {
      while (!failure && encoder.encodeQueueSize >= MAX_QUEUED_BLOCKS) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      const block = new Float32Array(INPUT_BLOCK * CHANNELS);
      const start = Math.min(pcm.length, Math.max(0, from - leadIn));
      const end = Math.min(pcm.length, Math.max(0, from - leadIn + INPUT_BLOCK));
      const silence = Math.max(0, leadIn - from);
      channels.forEach((data, c) =>
        block.set(data.subarray(start, end), c * INPUT_BLOCK + silence)
      );
      const audio = new AudioData({
        format: 'f32-planar',
        sampleRate: config.sampleRate,
        numberOfFrames: INPUT_BLOCK,
        numberOfChannels: CHANNELS,
        timestamp: Math.round((from * 1e6) / config.sampleRate),
        data: block,
      });
      encoder.encode(audio);
      audio.close();
    }
    if (!failure) await encoder.flush();
  } catch (err) {
    failure ??= err;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
  if (failure) throw failure;
  if (!description || !samplesPerPacket) throw new Error('The audio encoder returned no header.');
  return { packets, samplesPerPacket, description };
}

/**
 * AAC encoders delay the sound by an amount that depends on the system and isn't reported anywhere,
 * so it is measured with a short click.
 */
async function measureAacDelay(config: AudioEncoderConfig): Promise<number> {
  const clickAt = 6000;
  const click = new Float32Array(INPUT_BLOCK * 3);
  for (let i = 0; i < 40; i++) click[clickAt + i] = 0.9 * Math.cos(i * 0.6) * (1 - i / 40);
  const { packets, samplesPerPacket, description } = await encodePackets(
    {
      sampleRate: config.sampleRate,
      length: click.length,
      numberOfChannels: 1,
      getChannelData: () => click,
    },
    config
  );

  let position = 0;
  let loudest = 0;
  let foundAt = clickAt;
  let failure: unknown = null;
  const decoder = new AudioDecoder({
    output: (audio) => {
      const data = new Float32Array(audio.numberOfFrames);
      audio.copyTo(data, { planeIndex: 0, format: 'f32-planar' });
      audio.close();
      for (let i = 0; i < data.length; i++) {
        if (Math.abs(data[i]) > loudest) {
          loudest = Math.abs(data[i]);
          foundAt = position + i;
        }
      }
      position += data.length;
    },
    error: (err) => {
      failure ??= err;
    },
  });
  try {
    decoder.configure({
      codec: config.codec,
      sampleRate: config.sampleRate,
      numberOfChannels: CHANNELS,
      description,
    });
    packets.forEach((data, i) =>
      decoder.decode(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: Math.round((i * samplesPerPacket * 1e6) / config.sampleRate),
          data,
        })
      )
    );
    await decoder.flush();
  } finally {
    if (decoder.state !== 'closed') decoder.close();
  }
  if (failure) throw failure;
  return Math.max(0, foundAt - clickAt);
}

export async function encodeAudio(pcm: PcmAudio, container: VideoContainer): Promise<EncodedAudio> {
  const config = encoderConfig(container, pcm.sampleRate);
  const leadIn = container === 'mp4' ? AAC_LEAD_IN : 0;
  const { packets, samplesPerPacket, description } = await encodePackets(pcm, config, leadIn);
  const priming =
    container === 'webm'
      ? new DataView(description.buffer).getUint16(10, true) // `OpusHead` pre-skip
      : leadIn + (await measureAacDelay(config));
  const needed = Math.ceil((priming + pcm.length) / samplesPerPacket);
  if (packets.length < needed) throw new Error('The audio encoder dropped part of the sound.');
  return {
    sampleRate: pcm.sampleRate,
    channels: CHANNELS,
    description,
    priming,
    length: pcm.length,
    samplesPerPacket,
    packets: packets.slice(0, needed),
  };
}

/** 16-bit little-endian stereo samples */
export function toPcm16(pcm: PcmAudio): Bytes {
  const out = new Uint8Array(pcm.length * CHANNELS * 2);
  const view = new DataView(out.buffer);
  for (let c = 0; c < CHANNELS; c++) {
    const data = pcm.getChannelData(Math.min(c, pcm.numberOfChannels - 1));
    for (let i = 0; i < data.length; i++) {
      const sample = Math.max(-1, Math.min(1, data[i]));
      view.setInt16((i * CHANNELS + c) * 2, Math.round(sample * 0x7fff), true);
    }
  }
  return out;
}

/** 16-bit stereo WAV file */
export function writeWav(pcm: PcmAudio): Bytes {
  const blockAlign = CHANNELS * 2;
  const dataLength = pcm.length * blockAlign;
  const out = new Uint8Array(44 + dataLength);
  const view = new DataView(out.buffer);
  const text = (at: number, value: string) =>
    Array.from(value).forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, CHANNELS, true);
  view.setUint32(24, pcm.sampleRate, true);
  view.setUint32(28, pcm.sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, dataLength, true);
  out.set(toPcm16(pcm), 44);
  return out;
}
