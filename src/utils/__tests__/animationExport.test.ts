import { beforeEach, describe, expect, it, vi } from 'vitest';
import { unzipSync } from 'fflate';

const flatten = vi.fn();
const exportImage = vi.fn();
const renderProRes = vi.fn();
const contentBounds = vi.fn(async (..._args: unknown[]) => null);
vi.mock('../nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../nativeEngineBridge')>()),
  flattenNativeDocument: (...args: unknown[]) => flatten(...args),
  exportNativeDocumentImage: (...args: unknown[]) => exportImage(...args),
  getNativeLayerContentBounds: (...args: unknown[]) => contentBounds(...args),
  renderNativeProResFrame: (...args: unknown[]) => renderProRes(...args),
}));

import {
  createDefaultAnimationTimeline,
  exportAnimationToGif,
  exportAnimationToMov,
  exportAnimationToPngZip,
  exportAnimationToVideo,
  getAnimationExportSize,
  hasDefaultCelName,
  isActiveLayerHiddenOnEmptyFrame,
  setCelSpanDuration,
  setFrameCel,
} from '../animationEngine';
import { createAnimationCamera, setCameraKey } from '../animationCamera';
import { createLayerMotion, setMotionKey } from '../layerMotion';
import { SHUTTER_ANGLES } from '../motionBlur';
import type { LayerItem, LayerSymbol } from '../../types/editor';
import type { EncodedAudio } from '../audioEncoder';
import { EncodedSample, writeMov, writeMp4, writeWebm } from '../videoEncoder';

const size = { width: 4, height: 4 };

/** F1–F3 hold cel "a", F4 is cel "b", F5 is empty */
function heldTimeline() {
  let tl = { ...createDefaultAnimationTimeline(), totalFrames: 5, cels: {} };
  tl = setCelSpanDuration(setFrameCel(tl, 0, 'a'), 0, 3);
  return { ...setFrameCel(tl, 3, 'b'), totalFrames: 5 };
}

async function concat(parts: BlobPart[]): Promise<Uint8Array> {
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

function indexOf(haystack: Uint8Array, needle: number[], from = 0): number {
  for (let i = from; i <= haystack.length - needle.length; i++) {
    if (needle.every((b, k) => haystack[i + k] === b)) return i;
  }
  return -1;
}

const chars = (text: string) => Array.from(text, (c) => c.charCodeAt(0));

const samples: EncodedSample[] = Array.from({ length: 5 }, (_, i) => ({
  data: new Uint8Array([200 + i, 1, 2, 3]),
  key: i === 0 || i === 3,
}));

beforeEach(() => {
  flatten.mockReset();
  exportImage.mockReset();
  renderProRes.mockReset();
});

describe('animation export', () => {
  it('writes every frame to the PNG sequence and renders a held cel once', async () => {
    let renders = 0;
    exportImage.mockImplementation(async () => new Uint8Array([++renders]));
    const progress = vi.fn();
    const blob = await exportAnimationToPngZip(heldTimeline(), [], size, {
      onProgress: progress,
    });

    const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    expect(Object.entries(files).map(([name, data]) => [name, data[0]])).toEqual([
      ['frame_0001.png', 1],
      ['frame_0002.png', 1],
      ['frame_0003.png', 1],
      ['frame_0004.png', 2],
      ['frame_0005.png', 3],
    ]);
    expect(progress).toHaveBeenLastCalledWith(5, 5);
  });

  it('adds the sound to the PNG sequence as a 16-bit stereo WAV', async () => {
    exportImage.mockImplementation(async () => new Uint8Array([1]));
    const mono = new Float32Array([0, 0.5, -1, 2]);
    const audio = { sampleRate: 48000, length: 4, numberOfChannels: 1, getChannelData: () => mono };
    const blob = await exportAnimationToPngZip(heldTimeline(), [], size, { audio });
    const wav = unzipSync(new Uint8Array(await blob.arrayBuffer()))['audio.wav'];
    const view = new DataView(wav.buffer, wav.byteOffset);
    expect(wav.length).toBe(44 + 4 * 4);
    expect([view.getUint16(22, true), view.getUint32(24, true), view.getUint32(40, true)]).toEqual([2, 48000, 16]);
    expect([0, 1, 2, 3].map((i) => view.getInt16(44 + i * 4 + 2, true))).toEqual([0, 16384, -32767, 32767]);
  });

  it('fails instead of exporting blank frames when a frame cannot be rendered', async () => {
    flatten.mockResolvedValue(null);
    exportImage.mockResolvedValue(null);
    const message = 'Could not render a frame of the animation';
    await expect(exportAnimationToVideo(heldTimeline(), [], size, 'webm')).rejects.toThrow(message);
    await expect(exportAnimationToGif(heldTimeline(), [], size)).rejects.toThrow(message);
    await expect(exportAnimationToPngZip(heldTimeline(), [], size)).rejects.toThrow(message);
  });

  it('keeps the length of the animation in a GIF, whose frames last whole hundredths', async () => {
    let shade = 0;
    flatten.mockImplementation(async () => ({ ...size, rgba: new Uint8Array(64).fill(255 - shade++) }));
    const gif = await exportAnimationToGif({ ...heldTimeline(), fps: 12 }, [], size);
    const file = new Uint8Array(await gif.arrayBuffer());
    const delays: number[] = [];
    for (let at = 0; (at = indexOf(file, [0x21, 0xf9, 4], at)) >= 0; at++) delays.push(file[at + 4]);
    // F1–F3 are one held cel
    expect(delays).toEqual([25, 8, 9]);
  });

  it('fills the background only for MP4, which has no transparency', async () => {
    flatten.mockResolvedValue(null);
    await exportAnimationToVideo(heldTimeline(), [], size, 'mp4', { docId: 'doc' }).catch(() => {});
    await exportAnimationToVideo(heldTimeline(), [], size, 'webm', { docId: 'doc' }).catch(() => {});
    expect(flatten.mock.calls.map(([, options]) => options.fillWhiteBackground)).toEqual([true, false]);
  });

  it('leaves only the paper out of a file with a transparent background', async () => {
    const layers = ['layer-bg-1', 'a', 'b'].map((id) => ({ id }) as unknown as LayerItem);
    let renders = 0;
    renderProRes.mockImplementation(async () => {
      const frame = new Uint8Array(20).fill(++renders);
      frame.set([0, 6, 0, 2], 16);
      return frame;
    });
    const options = { docId: 'doc', hideBackground: true };
    const mov = await exportAnimationToMov(heldTimeline(), layers, size, options);
    const calls = renderProRes.mock.calls.map(([, frame]) => frame.celVisibilityOverrides);
    expect(calls).toEqual([
      { 'layer-bg-1': false, a: true, b: false },
      { 'layer-bg-1': false, a: false, b: true },
      { 'layer-bg-1': false, a: false, b: false },
    ]);
    // Editors expect every frame to be there, so a held one is repeated
    const file = new Uint8Array(await mov.arrayBuffer());
    expect([5, 4, 3, 2, 1].map((n) => file[file.length - n * 20])).toEqual([1, 1, 1, 2, 3]);
    // The picture size comes from the frames
    const codec = indexOf(file, chars('ap4h')) + 4;
    expect([file[codec + 25], file[codec + 27]]).toEqual([6, 2]);

    exportImage.mockImplementation(async () => new Uint8Array([1]));
    await exportAnimationToPngZip(heldTimeline(), layers, size, { docId: 'doc' });
    expect(exportImage.mock.calls[0][0].options.celVisibilityOverrides).toEqual({ a: true, b: false });
  });

  it('reports the real size of the exported file', () => {
    const big = { width: 4001, height: 2001 };
    expect(getAnimationExportSize('mov', {}, big)).toEqual({ width: 4000, height: 2000 });
    expect(getAnimationExportSize('png-zip', {}, big)).toEqual(big);
    expect(getAnimationExportSize('gif', {}, big)).toEqual({ width: 1280, height: 640 });
    expect(getAnimationExportSize('mp4', {}, big)).toEqual({ width: 1920, height: 960 });
    expect(getAnimationExportSize('webm', {}, { width: 101, height: 77 })).toEqual({
      width: 100,
      height: 76,
    });
    const camera = { ...createAnimationCamera(big), width: 1280, height: 720 };
    expect(getAnimationExportSize('png-zip', { camera }, big)).toEqual({ width: 1280, height: 720 });
    const off = { camera: { ...camera, enabled: false } };
    expect(getAnimationExportSize('png-zip', off, big)).toEqual(big);
  });

  it('renders every frame through a moving camera, and a still one once', async () => {
    let camera = createAnimationCamera(size);
    camera = setCameraKey(camera, 1, { easing: 'linear' }, size);
    camera = setCameraKey(camera, 3, { x: 3, zoom: 2 }, size);
    exportImage.mockImplementation(async () => new Uint8Array([1]));
    // F1–F3 hold one cel, but the camera already moves on F3; F4 and F5 differ in the cel
    await exportAnimationToPngZip({ ...heldTimeline(), camera }, [], size);

    const views = exportImage.mock.calls.map(([params]) => params.options.view);
    expect(views.map((view) => view.camera.zoom)).toEqual([1, Math.SQRT2, 2, 2].map((zoom) => expect.closeTo(zoom, 6)));
    expect(views[0]).toEqual({
      width: 4,
      height: 4,
      camera: { panX: 2, panY: 2, zoom: 1, rotation: -0, flipX: false, flipY: false },
    });
    expect(views[3].camera).toMatchObject({ panX: 0, panY: 2 });
  });

  it('renders a held cel again on every frame on which a layer moves', async () => {
    const motion = setMotionKey(createLayerMotion('sky', 1, { x: 2, y: 2 }), 2, { x: 4 });
    exportImage.mockImplementation(async () => new Uint8Array([1]));
    await exportAnimationToPngZip({ ...heldTimeline(), motions: [motion] }, [], size);
    const poses = exportImage.mock.calls.map(([params]) => params.options.layerPoses.sky);
    expect(poses.map((pose) => pose.x)).toEqual([0, 4, 4, 4]);
    expect(poses[1]).toEqual({ x: 4, y: 0, scale: 1, rotation: 0, pivotX: 2, pivotY: 2 });
  });

  it('renders a frame again when a symbol shows another drawing', async () => {
    const part = (id: string, parentId: string | null, type = 'raster') =>
      ({ id, type, parentId, visible: true }) as unknown as LayerItem;
    const layers = [part('mouth', null, 'folder'), part('open', 'mouth'), part('closed', 'mouth')];
    const symbols: LayerSymbol[] = [
      {
        layerId: 'mouth',
        keys: [
          { frame: 0, drawing: 'closed', easing: 'hold' },
          { frame: 1, drawing: 'open', easing: 'hold' },
        ],
      },
    ];
    exportImage.mockImplementation(async () => new Uint8Array([1]));
    await exportAnimationToPngZip({ ...heldTimeline(), cels: {}, symbols }, layers, size);
    const shown = exportImage.mock.calls.map(([params]) => params.options.celVisibilityOverrides);
    // F1, then the same picture from F2 on
    expect(shown).toEqual([
      { open: false, closed: true },
      { open: true, closed: false },
    ]);
  });

  it('blurs only the frames on which something moves', async () => {
    const sky = { id: 'sky', type: 'raster', parentId: null } as unknown as LayerItem;
    const motion = setMotionKey(createLayerMotion('sky', 1, { x: 2, y: 2 }), 2, { x: 4 });
    flatten.mockImplementation(async () => ({ ...size, rgba: new Uint8Array(64) }));
    const timeline = { ...heldTimeline(), motions: [motion] };
    await exportAnimationToGif(timeline, [sky], size, {
      docId: null,
      shutterAngle: SHUTTER_ANGLES.normal,
    });
    expect(contentBounds.mock.calls).toEqual([[['sky'], null]]);
    const moments = flatten.mock.calls.map(([, options]) => options.moments?.length ?? 0);
    // F1 is still, F2 starts to move, F3 arrives, F4 and F5 are still again
    expect(moments).toEqual([0, 2, 2, 0, 0]);
    expect(flatten.mock.calls[0][1]).not.toHaveProperty('moments');
  });
});

describe('cel helpers', () => {
  it('recognizes names given automatically', () => {
    for (const name of ['Cel Frame 12', 'Celda del cuadro 3', 'セル 7']) {
      expect(hasDefaultCelName(name)).toBe(true);
    }
    expect(hasDefaultCelName('Jump')).toBe(false);
  });

  it('knows when a stroke would land on a cel hidden on this frame', () => {
    const layers = [{ id: 'a' }, { id: 'b' }, { id: 'line art' }];
    const at = (currentFrame: number) => ({ ...heldTimeline(), currentFrame });
    expect(isActiveLayerHiddenOnEmptyFrame(at(4), 'a', layers)).toBe(true);
    expect(isActiveLayerHiddenOnEmptyFrame(at(4), 'line art', layers)).toBe(false);
    expect(isActiveLayerHiddenOnEmptyFrame(at(3), 'b', layers)).toBe(false);
  });
});

describe('video containers', () => {
  it('points the MP4 sample table at the media data', async () => {
    const file = await concat(
      writeMp4({ width: 4, height: 2, fps: 12, avcC: new Uint8Array([1, 100, 0, 40]) }, samples)
    );
    const view = new DataView(file.buffer);
    const box = (type: string) => indexOf(file, chars(type)) + 4;

    expect(file[view.getUint32(box('stco') + 8)]).toBe(200);
    expect(view.getUint32(box('stsz') + 8)).toBe(5);
    expect([view.getUint32(box('stss') + 4), view.getUint32(box('stss') + 8), view.getUint32(box('stss') + 12)]).toEqual([2, 1, 4]);
    // 5 frames at 12 fps
    expect(view.getUint32(box('mdhd') + 16) / view.getUint32(box('mdhd') + 12)).toBeCloseTo(5 / 12);
    expect(view.getUint32(box('mdat') - 8)).toBe(file.length - (box('mdat') - 8));
  });

  /** 30 packets of 1024 samples: 0.64 s of sound for 5 frames at 8 fps */
  const audio: EncodedAudio = {
    sampleRate: 48000,
    channels: 2,
    description: new Uint8Array([17, 144]),
    priming: 720,
    length: 30000,
    samplesPerPacket: 1024,
    packets: Array.from({ length: 30 }, (_, i) => new Uint8Array([100 + i, 7])),
  };

  it('writes the MP4 sound as a second track that skips the encoder delay', async () => {
    const track = { width: 4, height: 2, fps: 8, avcC: new Uint8Array([1, 100, 0, 40]) };
    const file = await concat(writeMp4(track, samples, audio));
    const view = new DataView(file.buffer);
    const soundTrack = indexOf(file, chars('soun')) - 200;
    const box = (type: string) => indexOf(file, chars(type), soundTrack) + 4;

    expect(file[view.getUint32(box('stco') + 8)]).toBe(100);
    expect(view.getUint32(box('stsz') + 8)).toBe(30);
    // Edit list: as long as the video, from sample 720 on
    expect([view.getUint32(box('elst') + 8), view.getUint32(box('elst') + 12)]).toEqual([5000, 720]);
    expect(view.getUint32(box('mdat') - 8)).toBe(file.length - (box('mdat') - 8));
  });

  it('writes a QuickTime file with uncompressed sound', async () => {
    const frames = [200, 201, 202].map((n) => new Uint8Array([n, 0, 0]));
    const channel = Float32Array.from({ length: 72000 }, (_, i) => (i % 2 ? 1 : 0));
    const sound = {
      sampleRate: 48000,
      length: 72000,
      numberOfChannels: 1,
      getChannelData: () => channel,
    };
    const file = await concat(writeMov({ width: 1920, height: 1080, fps: 2 }, frames, sound));
    const view = new DataView(file.buffer);
    const box = (type: string, from = 0) => indexOf(file, chars(type), from) + 4;
    const soundTrack = box('soun') - 100;

    expect(String.fromCharCode(...file.slice(4, 12))).toBe('ftypqt  ');
    const codec = box('ap4h');
    expect([view.getUint16(codec + 24), view.getUint16(codec + 26)]).toEqual([1920, 1080]);
    expect(view.getUint16(codec + 74)).toBe(32);
    // Both chunks, of 2 frames and 1: in between lies the first second of sound
    const [first, second] = [8, 12].map((at) => view.getUint32(box('stco') + at));
    expect([file[first], file[first + 3], file[second]]).toEqual([200, 201, 202]);
    expect(second - first).toBe(2 * 3 + 48000 * 4);
    const table = box('stsz', soundTrack);
    expect([view.getUint32(table + 4), view.getUint32(table + 8)]).toEqual([4, 72000]);
    const samples = view.getUint32(box('stco', soundTrack) + 8);
    expect(samples).toBe(first + 6);
    expect([0, 2, 4, 6].map((at) => view.getInt16(samples + at, true))).toEqual([0, 0, 32767, 32767]);
    expect(view.getUint32(box('mdat') - 8)).toBe(file.length - (box('mdat') - 8));
  });

  it('uses 64-bit positions in files larger than 4 GB', async () => {
    // Too large to make, but only the sizes are read
    const frame = Object.defineProperty(new Blob(), 'size', { value: 3e9 });
    const parts = writeMov({ width: 2, height: 2, fps: 1 }, [frame, frame]);
    const file = await concat(parts.filter((part) => part !== frame));
    const view = new DataView(file.buffer);
    const box = (type: string) => indexOf(file, chars(type)) + 4;
    expect(indexOf(file, chars('stco'))).toBe(-1);
    expect(view.getBigUint64(box('co64') + 8)).toBe(BigInt(file.length));
    expect(view.getBigUint64(box('co64') + 16)).toBe(BigInt(file.length + 3e9));
    expect(view.getUint32(box('mdat') - 8)).toBe(1);
    expect(view.getBigUint64(box('mdat'))).toBe(BigInt(16 + 6e9));
  });

  it('puts every WebM sound packet into the cluster of its time', async () => {
    const track = { width: 4, height: 2, fps: 8, codecId: 'V_VP9' as const };
    const file = await concat(writeWebm(track, samples, audio));
    const second = indexOf(file, [0x1f, 0x43, 0xb6, 0x75], indexOf(file, [0x1f, 0x43, 0xb6, 0x75]) + 4);
    const position = (packet: number) => indexOf(file, [0x80, 100 + packet, 7]);
    const positions = audio.packets.map((_, i) => position(i));
    expect(positions.every((p, i) => p > 0 && (i === 0 || p > positions[i - 1]))).toBe(true);
    // The second keyframe is at 375 ms; packet 17 plays at 363 ms, packet 18 at 384 ms
    expect(position(17)).toBeLessThan(second);
    expect(position(18)).toBeGreaterThan(second);
  });

  it('points the WebM cues at the clusters and marks alpha only when there is some', async () => {
    const track = { width: 4, height: 2, fps: 12, codecId: 'V_VP9' as const };
    const opaque = await concat(writeWebm(track, samples));
    const view = new DataView(opaque.buffer);
    const segmentStart = indexOf(opaque, [0x18, 0x53, 0x80, 0x67]) + 12;
    const cueOffsets: number[] = [];
    for (let i = indexOf(opaque, [0xf1, 0x01]); i >= 0; i = indexOf(opaque, [0xf1, 0x01], i + 1)) {
      cueOffsets.push(Number(view.getBigUint64(i + 9)));
    }
    expect(cueOffsets).toHaveLength(2);
    for (const offset of cueOffsets) {
      expect(view.getUint32(segmentStart + offset)).toBe(0x1f43b675);
    }
    const alphaMode = [0x53, 0xc0];
    expect(indexOf(opaque, alphaMode)).toBe(-1);
    const withAlpha = samples.map((s) => ({ ...s, alpha: new Uint8Array([9]) }));
    expect(indexOf(await concat(writeWebm(track, withAlpha)), alphaMode)).toBeGreaterThan(0);
  });
});
