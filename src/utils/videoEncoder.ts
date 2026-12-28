/**
 * Frame-by-frame video export (.webm / .mp4), and the container for ProRes frames (.mov).
 *
 * Pictures are compressed with WebCodecs and written into the container here, so every frame gets
 * an exact timestamp and rendering speed never changes the length of the video. Where WebCodecs
 * is missing (older WebKit), falls back to a MediaRecorder that is paused while a frame renders.
 */

import { t } from '../i18n';
import {
  EncodedAudio,
  PcmAudio,
  encodeAudio,
  isAudioExportSupported,
  toPcm16,
} from './audioEncoder';

export type VideoContainer = 'webm' | 'mp4';

export interface VideoFrameImage {
  width: number;
  height: number;
  /** Straight (non-premultiplied) RGBA8 */
  rgba: Uint8ClampedArray<ArrayBuffer>;
}

export interface EncodeVideoOptions {
  container: VideoContainer;
  fps: number;
  frameCount: number;
  /** Return the same object for a repeated frame to skip converting its pixels again. */
  getFrame: (index: number) => Promise<VideoFrameImage>;
  /** Sound as long as the video */
  audio?: PcmAudio | null;
  onProgress?: (current: number, total: number) => void;
}

export interface EncodedSample {
  data: Uint8Array<ArrayBuffer>;
  /** Separately encoded alpha plane (WebM only) */
  alpha?: Uint8Array<ArrayBuffer>;
  key: boolean;
}

export interface VideoTrackInfo {
  width: number;
  height: number;
  fps: number;
}

type Bytes = Uint8Array<ArrayBuffer>;
/** Blobs may live on the disk, so long files don't have to fit into memory */
type FilePart = Bytes | Blob;

const COLOR_BITRATE = 8_000_000;
const ALPHA_BITRATE = 4_000_000;
const KEYFRAME_INTERVAL_SEC = 2;
const MAX_QUEUED_FRAMES = 8;

const MIME_TYPES: Record<VideoContainer, string> = { webm: 'video/webm', mp4: 'video/mp4' };

// Standard HD video color. Pixels are converted here because browsers pick a different matrix or
// range depending on the codec and picture size, which shifts the colors.
const BT709_LIMITED: VideoColorSpaceInit = {
  primaries: 'bt709',
  transfer: 'bt709',
  matrix: 'bt709',
  fullRange: false,
};
/** BT.709 in the numbering shared by the WebM `Colour` element and the MP4 `colr` box */
const BT709_CODE = 1;

function byteLength(parts: readonly Bytes[]): number {
  let total = 0;
  for (const p of parts) total += p.length;
  return total;
}

function ascii(text: string): Bytes {
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

// ---------------------------------------------------------------------------
// WebM
// ---------------------------------------------------------------------------

function bigEndian(value: number, length: number): Bytes {
  const out = new Uint8Array(length);
  let rest = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  return out;
}

function ebmlUint(value: number): Bytes {
  let length = 1;
  while (value >= 256 ** length) length += 1;
  return bigEndian(value, length);
}

/** Element ID and size. Sizes always take 8 bytes, so offsets are known before the content is. */
function ebmlTag(id: number, contentLength: number): Bytes[] {
  const size = bigEndian(contentLength, 8);
  size[0] = 0x01;
  return [ebmlUint(id), size];
}

function ebml(id: number, ...content: Bytes[]): Bytes[] {
  return [...ebmlTag(id, byteLength(content)), ...content];
}

function webmAudioTrack(audio: EncodedAudio): Bytes[] {
  const rate = new Uint8Array(8);
  new DataView(rate.buffer).setFloat64(0, audio.sampleRate);
  return ebml(
    0xae,
    ...ebml(0xd7, ebmlUint(2)),
    ...ebml(0x73c5, ebmlUint(2)),
    ...ebml(0x9c, ebmlUint(0)),
    ...ebml(0x83, ebmlUint(2)),
    ...ebml(0x86, ascii('A_OPUS')),
    ...ebml(0x56aa, ebmlUint(Math.round((audio.priming * 1e9) / audio.sampleRate))),
    ...ebml(0x56bb, ebmlUint(80_000_000)), // Opus needs 80 ms to settle after seeking
    ...ebml(0x63a2, audio.description),
    ...ebml(0xe1, ...ebml(0xb5, rate), ...ebml(0x9f, ebmlUint(audio.channels)))
  );
}

export function writeWebm(
  track: VideoTrackInfo & { codecId: 'V_VP9' | 'V_VP8' },
  samples: readonly EncodedSample[],
  audio?: EncodedAudio | null
): Bytes[] {
  const { width, height, fps } = track;
  const hasAlpha = samples.some((s) => s.alpha);
  const timeMs = (index: number) => Math.round((index * 1000) / fps);

  const duration = new Uint8Array(8);
  new DataView(duration.buffer).setFloat64(0, (samples.length * 1000) / fps);

  const info = ebml(
    0x1549a966,
    ...ebml(0x2ad7b1, ebmlUint(1_000_000)), // timestamps in milliseconds
    ...ebml(0x4489, duration),
    ...ebml(0x4d80, ascii('Ink Studio')),
    ...ebml(0x5741, ascii('Ink Studio'))
  );
  const tracks = ebml(
    0x1654ae6b,
    ...ebml(
      0xae,
      ...ebml(0xd7, ebmlUint(1)),
      ...ebml(0x73c5, ebmlUint(1)),
      ...ebml(0x9c, ebmlUint(0)),
      ...ebml(0x83, ebmlUint(1)),
      ...ebml(0x86, ascii(track.codecId)),
      ...ebml(0x23e383, ebmlUint(Math.round(1e9 / fps))),
      ...(hasAlpha ? ebml(0x55ee, ebmlUint(1)) : []),
      ...ebml(
        0xe0,
        ...ebml(0xb0, ebmlUint(width)),
        ...ebml(0xba, ebmlUint(height)),
        ...(hasAlpha ? ebml(0x53c0, ebmlUint(1)) : []),
        ...ebml(
          0x55b0,
          ...ebml(0x55b1, ebmlUint(BT709_CODE)),
          ...ebml(0x55b9, ebmlUint(1)), // limited range
          ...ebml(0x55ba, ebmlUint(BT709_CODE)),
          ...ebml(0x55bb, ebmlUint(BT709_CODE))
        )
      )
    ),
    ...(audio ? webmAudioTrack(audio) : [])
  );
  const audioTimeMs = (packet: number) =>
    audio ? Math.round((packet * audio.samplesPerPacket * 1000) / audio.sampleRate) : Infinity;

  // Each keyframe starts a cluster, which keeps block offsets far below their 16-bit limit
  const clusters: Array<{ time: number; parts: Bytes[] }> = [];
  let index = 0;
  let packet = 0;
  while (index < samples.length) {
    const start = index;
    const clusterTime = timeMs(start);
    const blocks: Bytes[] = [];
    const blockHeader = (trackNumber: number, time: number, flags: number): Bytes => {
      const header = new Uint8Array(4);
      header[0] = 0x80 | trackNumber;
      new DataView(header.buffer).setInt16(1, time - clusterTime);
      header[3] = flags;
      return header;
    };
    const writeAudioBefore = (time: number) => {
      while (audio && packet < audio.packets.length && audioTimeMs(packet) < time) {
        blocks.push(
          ...ebml(0xa3, blockHeader(2, audioTimeMs(packet), 0x80), audio.packets[packet])
        );
        packet += 1;
      }
    };
    do {
      const { data, alpha, key } = samples[index];
      const time = timeMs(index);
      const references: Bytes[] = [];
      if (!key) {
        const previous = new Uint8Array(2);
        new DataView(previous.buffer).setInt16(0, timeMs(index - 1) - time);
        references.push(...ebml(0xfb, previous));
      }
      blocks.push(
        ...ebml(
          0xa0,
          ...ebml(0xa1, blockHeader(1, time, 0), data),
          ...(alpha
            ? ebml(0x75a1, ...ebml(0xa6, ...ebml(0xee, ebmlUint(1)), ...ebml(0xa5, alpha)))
            : []),
          ...ebml(0x9b, ebmlUint(timeMs(index + 1) - time)),
          ...references
        )
      );
      index += 1;
      writeAudioBefore(index < samples.length ? timeMs(index) : Infinity);
    } while (index < samples.length && !samples[index].key);
    clusters.push({
      time: clusterTime,
      parts: ebml(0x1f43b675, ...ebml(0xe7, ebmlUint(clusterTime)), ...blocks),
    });
  }

  const writeCues = (firstClusterOffset: number): Bytes[] => {
    let offset = firstClusterOffset;
    const points: Bytes[] = [];
    for (const cluster of clusters) {
      points.push(
        ...ebml(
          0xbb,
          ...ebml(0xb3, ebmlUint(cluster.time)),
          ...ebml(0xb7, ...ebml(0xf7, ebmlUint(1)), ...ebml(0xf1, bigEndian(offset, 8)))
        )
      );
      offset += byteLength(cluster.parts);
    }
    return ebml(0x1c53bb6b, ...points);
  };
  const cuesLength = byteLength(writeCues(0));
  const cues = writeCues(byteLength(info) + byteLength(tracks) + cuesLength);

  // Long videos have too many parts to pass as arguments
  const segment = [info, tracks, cues, ...clusters.map((c) => c.parts)].flat();
  return [
    ...ebml(
      0x1a45dfa3,
      ...ebml(0x4286, ebmlUint(1)),
      ...ebml(0x42f7, ebmlUint(1)),
      ...ebml(0x42f2, ebmlUint(4)),
      ...ebml(0x42f3, ebmlUint(8)),
      ...ebml(0x4282, ascii('webm')),
      ...ebml(0x4287, ebmlUint(4)),
      ...ebml(0x4285, ebmlUint(2))
    ),
    ...ebmlTag(0x18538067, byteLength(segment)),
    ...segment,
  ];
}

// ---------------------------------------------------------------------------
// MP4
// ---------------------------------------------------------------------------

const u16 = (...values: number[]): Bytes => {
  const out = new Uint8Array(values.length * 2);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => view.setUint16(i * 2, v));
  return out;
};

const u32 = (...values: number[]): Bytes => {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => view.setUint32(i * 4, v));
  return out;
};

function box(type: string, ...content: Bytes[]): Bytes[] {
  return [u32(8 + byteLength(content)), ascii(type), ...content];
}

const u64 = (value: number): Bytes => u32(Math.floor(value / 0x100000000), value % 0x100000000);

const UNITY_MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
/** Length of the alternating pieces of picture and sound in the file */
const MOVIE_CHUNK_SEC = 1;
/** Larger files need 64-bit positions */
const MOVIE_32_BIT_LIMIT = 0xf0000000;
const FRAME_TICKS = 1000;

interface MovieTrack {
  timescale: number;
  sampleTicks: number;
  sampleCount: number;
  /** One size for all samples, or the size of each */
  sampleSizes: number | readonly number[];
  readSamples: (from: number, to: number) => readonly FilePart[];
  /** Position of the first real sample; earlier ones are encoder padding */
  mediaStart: number;
  handler: 'vide' | 'soun';
  mediaHeader: Bytes[];
  sampleEntry: Bytes[];
  keyframes?: number[];
  width: number;
  height: number;
}

function aacSampleEntry(audio: EncodedAudio): Bytes[] {
  const descriptor = (tag: number, ...content: Bytes[]): Bytes[] => [
    Uint8Array.of(tag, 0x80, 0x80, 0x80, byteLength(content)),
    ...content,
  ];
  const bytes = audio.packets.reduce((sum, p) => sum + p.length, 0);
  const seconds = (audio.packets.length * audio.samplesPerPacket) / audio.sampleRate;
  const bitrate = Math.round((bytes * 8) / seconds);
  return box(
    'mp4a',
    new Uint8Array(6),
    u16(1),
    new Uint8Array(8),
    u16(audio.channels, 16, 0, 0),
    u32(audio.sampleRate * 0x10000),
    ...box(
      'esds',
      u32(0),
      ...descriptor(
        3,
        Uint8Array.of(0, 0, 0),
        ...descriptor(
          4,
          Uint8Array.of(0x40, 0x15, 0, 0, 0), // AAC, audio stream
          u32(bitrate, bitrate),
          ...descriptor(5, audio.description)
        ),
        ...descriptor(6, Uint8Array.of(2))
      )
    )
  );
}

function videoSampleEntry(
  codec: string,
  { width, height }: VideoTrackInfo,
  { name, depth }: { name: string; depth: number },
  ...extensions: Bytes[]
): Bytes[] {
  const label = new Uint8Array(32);
  label.set([name.length, ...ascii(name)]);
  return box(
    codec,
    new Uint8Array(6),
    u16(1),
    new Uint8Array(16),
    u16(width, height),
    u32(0x480000, 0x480000, 0),
    u16(1),
    label,
    u16(depth, 0xffff),
    ...extensions
  );
}

function videoTrack(
  { width, height, fps }: VideoTrackInfo,
  frames: readonly FilePart[],
  sampleEntry: Bytes[],
  keyframes?: number[]
): MovieTrack {
  return {
    timescale: fps * FRAME_TICKS,
    sampleTicks: FRAME_TICKS,
    sampleCount: frames.length,
    sampleSizes: frames.map((frame) => (frame instanceof Blob ? frame.size : frame.length)),
    readSamples: (from, to) => frames.slice(from, to),
    mediaStart: 0,
    handler: 'vide',
    mediaHeader: box('vmhd', u32(1, 0, 0)),
    sampleEntry,
    ...(keyframes ? { keyframes } : {}),
    width,
    height,
  };
}

export function writeMp4(
  track: VideoTrackInfo & { avcC: Bytes },
  samples: readonly EncodedSample[],
  audio?: EncodedAudio | null
): FilePart[] {
  const sampleEntry = videoSampleEntry(
    'avc1',
    track,
    { name: '', depth: 0x18 },
    ...box('avcC', track.avcC),
    ...box('colr', ascii('nclx'), u16(BT709_CODE, BT709_CODE, BT709_CODE), new Uint8Array(1))
  );
  const video = videoTrack(
    track,
    samples.map((s) => s.data),
    sampleEntry,
    samples.flatMap((s, i) => (s.key ? [i + 1] : []))
  );
  const sound: MovieTrack[] = audio
    ? [
        {
          timescale: audio.sampleRate,
          sampleTicks: audio.samplesPerPacket,
          sampleCount: audio.packets.length,
          sampleSizes: audio.packets.map((packet) => packet.length),
          readSamples: (from, to) => audio.packets.slice(from, to),
          mediaStart: audio.priming,
          handler: 'soun',
          mediaHeader: box('smhd', u32(0, 0)),
          sampleEntry: aacSampleEntry(audio),
          width: 0,
          height: 0,
        },
      ]
    : [];
  return writeMovie('mp4', video, ...sound);
}

/** The picture size in the header of a ProRes frame */
export function getProResSize(frame: Bytes): { width: number; height: number } {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  return { width: view.getUint16(16), height: view.getUint16(18) };
}

/** QuickTime file with ProRes 4444 frames and uncompressed sound, which video editors prefer */
export function writeMov(
  track: VideoTrackInfo,
  frames: readonly FilePart[],
  audio?: PcmAudio | null
): FilePart[] {
  const sampleEntry = videoSampleEntry(
    'ap4h',
    track,
    // 32 bits: with alpha
    { name: 'ProRes 4444', depth: 0x20 },
    ...box('fiel', Uint8Array.of(1, 0)),
    ...box('colr', ascii('nclc'), u16(BT709_CODE, BT709_CODE, BT709_CODE))
  );
  const sound: MovieTrack[] = [];
  if (audio) {
    const pcm = toPcm16(audio);
    const sampleSize = pcm.length / audio.length;
    sound.push({
      timescale: audio.sampleRate,
      sampleTicks: 1,
      sampleCount: audio.length,
      sampleSizes: sampleSize,
      readSamples: (from, to) => [pcm.subarray(from * sampleSize, to * sampleSize)],
      mediaStart: 0,
      handler: 'soun',
      mediaHeader: box('smhd', u32(0, 0)),
      sampleEntry: box(
        'sowt',
        new Uint8Array(6),
        u16(1),
        new Uint8Array(8),
        u16(sampleSize / 2, 16, 0, 0),
        u32(audio.sampleRate * 0x10000)
      ),
      width: 0,
      height: 0,
    });
  }
  return writeMovie('mov', videoTrack(track, frames, sampleEntry), ...sound);
}

/** MP4 grew out of QuickTime files, so both are almost the same */
function writeMovie(
  container: 'mp4' | 'mov',
  video: MovieTrack,
  ...sound: MovieTrack[]
): FilePart[] {
  const tracks = [video, ...sound];
  const { timescale } = video;
  const duration = video.sampleCount * video.sampleTicks;
  const isMov = container === 'mov';

  // Picture and sound alternate, so a player doesn't have to jump between two ends of the file
  const media: FilePart[] = [];
  const chunks = tracks.map(() => [] as Array<{ offset: number; count: number }>);
  const written = tracks.map(() => 0);
  let mediaLength = 0;
  for (
    let second = MOVIE_CHUNK_SEC;
    written.some((n, i) => n < tracks[i].sampleCount);
    second += MOVIE_CHUNK_SEC
  ) {
    tracks.forEach((tr, i) => {
      const from = written[i];
      const to = Math.min(tr.sampleCount, Math.ceil((second * tr.timescale) / tr.sampleTicks));
      if (to <= from) return;
      chunks[i].push({ offset: mediaLength, count: to - from });
      for (const part of tr.readSamples(from, to)) {
        media.push(part);
        mediaLength += part instanceof Blob ? part.size : part.length;
      }
      written[i] = to;
    });
  }
  const isLarge = mediaLength > MOVIE_32_BIT_LIMIT;

  const handlerBox = (kind: string, type: string, name: string): Bytes[] =>
    box(
      'hdlr',
      u32(0),
      isMov ? ascii(kind) : u32(0),
      ascii(type),
      u32(0, 0, 0),
      // QuickTime puts the length first, MP4 a zero last
      ...(isMov ? [Uint8Array.of(name.length), ascii(name)] : [ascii(`${name}\0`)])
    );

  const writeTrack = (tr: MovieTrack, index: number, mediaOffset: number): Bytes[] => {
    const mediaDuration = tr.sampleCount * tr.sampleTicks;
    const offsets = chunks[index].map((c) => mediaOffset + c.offset);
    // Runs of chunks with the same number of samples
    const runs = chunks[index].flatMap(({ count }, i, all) =>
      i === 0 || count !== all[i - 1].count ? [i + 1, count, 1] : []
    );
    return box(
      'trak',
      ...box(
        'tkhd',
        u32(3, 0, 0, index + 1, 0, duration, 0, 0),
        u16(0, 0, tr.handler === 'soun' ? 0x100 : 0, 0),
        u32(...UNITY_MATRIX, tr.width * 0x10000, tr.height * 0x10000)
      ),
      ...(tr.handler === 'soun'
        ? box('edts', ...box('elst', u32(0, 1, duration, tr.mediaStart, 0x10000)))
        : []),
      ...box(
        'mdia',
        // No language
        ...box(
          'mdhd',
          u32(0, 0, 0, tr.timescale, mediaDuration),
          u16(isMov ? 0x7fff : 0x55c4, 0)
        ),
        ...handlerBox('mhlr', tr.handler, tr.handler === 'soun' ? 'SoundHandler' : 'VideoHandler'),
        ...box(
          'minf',
          ...tr.mediaHeader,
          ...(isMov ? handlerBox('dhlr', 'url ', 'DataHandler') : []),
          ...box('dinf', ...box('dref', u32(0, 1), ...box('url ', u32(1)))),
          ...box(
            'stbl',
            ...box('stsd', u32(0, 1), ...tr.sampleEntry),
            ...box('stts', u32(0, 1, tr.sampleCount, tr.sampleTicks)),
            ...(tr.keyframes ? box('stss', u32(0, tr.keyframes.length, ...tr.keyframes)) : []),
            ...box('stsc', u32(0, runs.length / 3, ...runs)),
            ...box(
              'stsz',
              typeof tr.sampleSizes === 'number'
                ? u32(0, tr.sampleSizes, tr.sampleCount)
                : u32(0, 0, tr.sampleCount, ...tr.sampleSizes)
            ),
            ...(isLarge
              ? box('co64', u32(0, offsets.length), ...offsets.map(u64))
              : box('stco', u32(0, offsets.length, ...offsets)))
          )
        )
      )
    );
  };

  const writeMoov = (mediaOffset: number): Bytes[] =>
    box(
      'moov',
      ...box(
        'mvhd',
        u32(0, 0, 0, timescale, duration, 0x10000),
        u16(0x100, 0),
        u32(0, 0, ...UNITY_MATRIX, 0, 0, 0, 0, 0, 0, tracks.length + 1)
      ),
      ...tracks.flatMap((tr, i) => writeTrack(tr, i, mediaOffset))
    );

  const ftyp = isMov
    ? box('ftyp', ascii('qt  '), u32(0x200), ascii('qt  '))
    : box('ftyp', ascii('isom'), u32(0x200), ascii('isomiso2avc1mp41'));
  const mdat = isLarge
    ? [u32(1), ascii('mdat'), u64(16 + mediaLength)]
    : [u32(8 + mediaLength), ascii('mdat')];
  const moovLength = byteLength(writeMoov(0));
  const mediaOffset = byteLength(ftyp) + moovLength + byteLength(mdat);
  // Long videos have too many parts to pass as arguments
  return [ftyp, writeMoov(mediaOffset), mdat, media].flat<FilePart[][]>();
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

async function pickEncoderConfig(
  container: VideoContainer,
  width: number,
  height: number,
  fps: number
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined') return null;
  // H.264 levels: 4.0 covers 1080p30, 5.1 covers everything larger or faster that we export
  const level = width * height > 1920 * 1088 || fps > 30 ? '33' : '28';
  const codecs =
    container === 'webm'
      ? ['vp09.00.50.08', 'vp8']
      : [`avc1.6400${level}`, `avc1.4d00${level}`, `avc1.42e0${level}`];
  for (const codec of codecs) {
    const config: VideoEncoderConfig = {
      codec,
      width,
      height,
      framerate: fps,
      bitrate: COLOR_BITRATE,
      ...(container === 'mp4' ? { avc: { format: 'avc' as const } } : {}),
    };
    try {
      if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
    } catch {
      // This engine doesn't know the codec string: try the next one
    }
  }
  return null;
}

function pickRecorderMimeType(container: VideoContainer): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  const candidates =
    container === 'webm'
      ? ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      : ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1.42e01f', 'video/mp4'];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? null;
}

/** What this system can write in the format. Real-time recording has no sound. */
export async function getVideoExportSupport(
  container: VideoContainer
): Promise<{ video: boolean; audio: boolean }> {
  if (await pickEncoderConfig(container, 1280, 720, 24)) {
    return { video: true, audio: await isAudioExportSupported(container) };
  }
  return { video: pickRecorderMimeType(container) !== null, audio: false };
}

/** Video codecs store color at half resolution, so both sides must be even. */
export function evenVideoSize(width: number, height: number): { width: number; height: number } {
  return { width: Math.max(2, width & ~1), height: Math.max(2, height & ~1) };
}

function cropToSize(image: VideoFrameImage, width: number, height: number): VideoFrameImage {
  if (image.width === width && image.height === height) return image;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const rows = Math.min(height, image.height);
  const rowBytes = Math.min(width, image.width) * 4;
  for (let y = 0; y < rows; y++) {
    const from = y * image.width * 4;
    rgba.set(image.rgba.subarray(from, from + rowBytes), y * width * 4);
  }
  return { width, height, rgba };
}

/** Converts to BT.709 I420. Colors of transparent pixels don't bleed into their neighbors. */
function toI420(image: VideoFrameImage): Bytes {
  const { width, height, rgba } = image;
  const pixels = width * height;
  const out = new Uint8Array((pixels * 3) / 2);
  let u = pixels;
  let v = (pixels * 5) / 4;
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let weight = 0;
      for (let k = 0; k < 4; k++) {
        const i = (y + (k >> 1)) * width + x + (k & 1);
        const p = i * 4;
        const r = rgba[p];
        const g = rgba[p + 1];
        const b = rgba[p + 2];
        const a = rgba[p + 3];
        out[i] = 16.5 + 0.182586 * r + 0.614231 * g + 0.062007 * b;
        red += r * a;
        green += g * a;
        blue += b * a;
        weight += a;
      }
      const scale = weight > 0 ? 1 / weight : 0;
      out[u++] = 128.5 + (-0.100644 * red - 0.338572 * green + 0.439216 * blue) * scale;
      out[v++] = 128.5 + (0.439216 * red - 0.398942 * green - 0.040274 * blue) * scale;
    }
  }
  return out;
}

/** Alpha as the luma of a gray I420 picture (how WebM stores it), or null for an opaque image. */
function extractAlphaPlane(image: VideoFrameImage): Bytes | null {
  const { width, height, rgba } = image;
  const pixels = width * height;
  const plane = new Uint8Array((pixels * 3) / 2).fill(128, pixels);
  let opaque = true;
  for (let i = 0; i < pixels; i++) {
    const a = rgba[i * 4 + 3];
    plane[i] = a;
    if (a !== 255) opaque = false;
  }
  return opaque ? null : plane;
}

class StreamEncoder {
  readonly chunks: Array<{ data: Bytes; key: boolean }> = [];
  decoderConfig: VideoDecoderConfig | undefined;
  private failure: unknown = null;
  private lastTimestamp = -1;
  private readonly encoder: VideoEncoder;

  constructor(config: VideoEncoderConfig) {
    this.encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        if (chunk.timestamp <= this.lastTimestamp) {
          this.failure ??= new Error('The video encoder returned frames out of order.');
          return;
        }
        this.lastTimestamp = chunk.timestamp;
        if (metadata?.decoderConfig) this.decoderConfig ??= metadata.decoderConfig;
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        this.chunks.push({ data, key: chunk.type === 'key' });
      },
      error: (err) => {
        this.failure ??= err;
      },
    });
    this.encoder.configure(config);
  }

  async encode(i420: Bytes, init: VideoFrameBufferInit, keyFrame: boolean): Promise<void> {
    while (!this.failure && this.encoder.encodeQueueSize >= MAX_QUEUED_FRAMES) {
      await new Promise((resolve) => setTimeout(resolve, 4));
    }
    this.throwIfFailed();
    const frame = new VideoFrame(i420, init);
    try {
      this.encoder.encode(frame, { keyFrame });
    } finally {
      frame.close();
    }
  }

  async finish(expected: number): Promise<void> {
    try {
      await this.encoder.flush();
    } catch (err) {
      this.failure ??= err;
    }
    this.throwIfFailed();
    if (this.chunks.length !== expected) {
      throw new Error('The video encoder dropped frames.');
    }
  }

  close(): void {
    if (this.encoder.state !== 'closed') this.encoder.close();
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure;
  }
}

async function encodeWithWebCodecs(
  options: EncodeVideoOptions,
  config: VideoEncoderConfig,
  firstFrame: VideoFrameImage
): Promise<Blob> {
  const { container, fps, frameCount, getFrame, onProgress } = options;
  const { width, height } = config;
  const keyInterval = Math.max(1, Math.round(fps * KEYFRAME_INTERVAL_SEC));
  const frameInit = (index: number): VideoFrameBufferInit => ({
    format: 'I420',
    colorSpace: BT709_LIMITED,
    codedWidth: width,
    codedHeight: height,
    timestamp: Math.round((index * 1e6) / fps),
    duration: Math.round(1e6 / fps),
  });

  // First, so that a sound problem shows up before minutes of rendering
  const audio = options.audio ? await encodeAudio(options.audio, container) : null;
  const color = new StreamEncoder(config);
  let alpha: StreamEncoder | null = null;
  try {
    let source: VideoFrameImage | null = null;
    let colorPlanes: Bytes = new Uint8Array(0);
    let alphaPlane: Bytes | null = null;
    const opaquePlane = () =>
      new Uint8Array((width * height * 3) / 2).fill(255, 0, width * height).fill(128, width * height);

    for (let i = 0; i < frameCount; i++) {
      onProgress?.(i + 1, frameCount);
      const next = i === 0 ? firstFrame : await getFrame(i);
      if (next !== source) {
        source = next;
        const image = cropToSize(next, width, height);
        colorPlanes = toI420(image);
        alphaPlane = container === 'webm' ? extractAlphaPlane(image) : null;
      }
      const keyFrame = i % keyInterval === 0;
      await color.encode(colorPlanes, frameInit(i), keyFrame);

      if (alphaPlane && !alpha) {
        // First transparent frame: earlier ones were opaque and still need an alpha picture each
        alpha = new StreamEncoder({ ...config, bitrate: ALPHA_BITRATE });
        const opaque = opaquePlane();
        for (let j = 0; j < i; j++) {
          await alpha.encode(opaque, frameInit(j), j % keyInterval === 0);
        }
      }
      if (alpha) {
        await alpha.encode(alphaPlane ?? opaquePlane(), frameInit(i), keyFrame);
      }
    }
    await color.finish(frameCount);
    await alpha?.finish(frameCount);

    const track: VideoTrackInfo = { width, height, fps };
    const samples = color.chunks.map((chunk, i) => ({ ...chunk, alpha: alpha?.chunks[i].data }));
    let parts: FilePart[];
    if (container === 'mp4') {
      const description = color.decoderConfig?.description;
      if (!description) throw new Error('The video encoder returned no H.264 header.');
      const avcC = ArrayBuffer.isView(description)
        ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
        : new Uint8Array(description);
      parts = writeMp4({ ...track, avcC: avcC.slice() }, samples, audio);
    } else {
      parts = writeWebm(
        { ...track, codecId: config.codec === 'vp8' ? 'V_VP8' : 'V_VP9' },
        samples,
        audio
      );
    }
    return new Blob(parts, { type: MIME_TYPES[container] });
  } finally {
    color.close();
    alpha?.close();
  }
}

/** Real-time fallback. Recording is paused while a frame renders, so slow frames add no length. */
async function encodeWithMediaRecorder(
  options: EncodeVideoOptions,
  mimeType: string,
  firstFrame: VideoFrameImage,
  size: { width: number; height: number }
): Promise<Blob> {
  const { container, fps, frameCount, getFrame, onProgress } = options;
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to create a 2D context for video export.');

  const stream = canvas.captureStream(Math.max(30, fps));
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: COLOR_BITRATE });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  let failure: unknown = null;
  const stopped = new Promise<void>((resolve) => {
    recorder.onstop = () => resolve();
    recorder.onerror = (e) => {
      failure = (e as Event & { error?: unknown }).error ?? new Error('MediaRecorder failed.');
      resolve();
    };
  });

  try {
    recorder.start();
    for (let i = 0; i < frameCount && !failure; i++) {
      onProgress?.(i + 1, frameCount);
      recorder.pause();
      const source = i === 0 ? firstFrame : await getFrame(i);
      const image = cropToSize(source, size.width, size.height);
      recorder.resume();
      ctx.putImageData(new ImageData(image.rgba, image.width, image.height), 0, 0);
      await new Promise((resolve) => setTimeout(resolve, 1000 / fps));
    }
    if (recorder.state !== 'inactive') recorder.stop();
    await stopped;
    if (failure) throw failure;
    return new Blob(chunks, { type: MIME_TYPES[container] });
  } finally {
    if (recorder.state !== 'inactive') recorder.stop();
    stream.getTracks().forEach((track) => track.stop());
  }
}

export async function encodeVideo(options: EncodeVideoOptions): Promise<Blob> {
  if (options.frameCount < 1) throw new Error('Cannot export a video with 0 frames.');
  const firstFrame = await options.getFrame(0);
  const size = evenVideoSize(firstFrame.width, firstFrame.height);

  const config = await pickEncoderConfig(options.container, size.width, size.height, options.fps);
  if (config) return encodeWithWebCodecs(options, config, firstFrame);

  const mimeType = pickRecorderMimeType(options.container);
  if (mimeType && options.audio) {
    throw new Error(t('This system can\'t add sound to this format'));
  }
  if (mimeType) return encodeWithMediaRecorder(options, mimeType, firstFrame, size);

  throw new Error(t('This system has no encoder for this video format. Try another one.'));
}
