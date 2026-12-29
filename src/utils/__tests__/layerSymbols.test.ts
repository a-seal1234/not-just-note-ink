import { describe, expect, it } from 'vitest';
import type { AnimationTimeline, LayerItem, LayerSymbol } from '../../types/editor';
import { createDefaultAnimationTimeline, sanitizeLoadedAnimationTimeline } from '../animationEngine';
import { sanitizeAnimationTimeline } from '../collabSyncUtils';
import {
  addSymbolDrawing,
  createSymbol,
  duplicateSymbolDrawing,
  getDrawingVisibility,
  getLayerOnFrame,
  getNewDrawingName,
  getSymbolDrawings,
  getSymbolOfLayer,
  isInSymbol,
  sanitizeLayerSymbols,
  setDrawingKey,
} from '../layerSymbols';

function layer(id: string, parentId: string | null = null, extra: Partial<LayerItem> = {}): LayerItem {
  return {
    id,
    name: id,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId,
    ...extra,
  };
}
const folder = (id: string, parentId: string | null = null) => layer(id, parentId, { type: 'folder' });

/** Top to bottom: a mouth with the drawings `closed` (with a clipped shade), `open` and `wide` */
const mouth = [
  layer('hair'),
  folder('mouth'),
  layer('wide', 'mouth'),
  layer('open', 'mouth'),
  layer('shade', 'mouth', { clipped: true }),
  layer('closed', 'mouth'),
  layer('face'),
];

/** `closed` from F1, `open` from F5, nothing from F9 */
const talking: LayerSymbol = {
  layerId: 'mouth',
  keys: [
    { frame: 0, drawing: 'closed', easing: 'hold' },
    { frame: 4, drawing: 'open', easing: 'hold' },
    { frame: 8, drawing: null, easing: 'hold' },
  ],
};
const timeline = (extra: Partial<AnimationTimeline> = {}): AnimationTimeline => ({
  ...createDefaultAnimationTimeline(),
  symbols: [talking],
  ...extra,
});
const visibleAt = (frame: number, edited?: string, layers = mouth, tl = timeline()) => {
  const visibility = getDrawingVisibility(tl, layers, frame, edited);
  return Object.keys(visibility).filter((id) => visibility[id]).sort();
};

describe('drawings of a symbol', () => {
  it('are its layers from bottom to top, each with what is clipped to it', () => {
    const drawings = getSymbolDrawings(mouth, 'mouth');
    expect(drawings.map((d) => d.baseLayer.id)).toEqual(['closed', 'open', 'wide']);
    expect(drawings[0].clippedLayers.map((l) => l.id)).toEqual(['shade']);
  });

  it('are shown one at a time and stay until the next key', () => {
    expect(Object.keys(getDrawingVisibility(timeline(), mouth, 0)).sort()).toEqual([
      'closed',
      'open',
      'shade',
      'wide',
    ]);
    expect([0, 3, 4, 7, 8, 99].map((frame) => visibleAt(frame))).toEqual([
      ['closed', 'shade'],
      ['closed', 'shade'],
      ['open'],
      ['open'],
      [],
      [],
    ]);
    const gone = mouth.filter((l) => l.id !== 'open');
    expect(visibleAt(4, undefined, gone)).toEqual([]);
  });

  it('give way to the one that is being drawn on', () => {
    expect(visibleAt(4, 'wide')).toEqual(['wide']);
    expect(visibleAt(4, 'shade')).toEqual(['closed', 'shade']);
    expect(visibleAt(4, 'mouth')).toEqual(['open']);
    expect(visibleAt(4, 'face')).toEqual(['open']);
  });

  it('get a key in place of the one on the same frame', () => {
    const changed = setDrawingKey(setDrawingKey(talking, 4, 'wide'), 6, 'closed');
    expect(changed.keys.map((k) => [k.frame, k.drawing])).toEqual([
      [0, 'closed'],
      [4, 'wide'],
      [6, 'closed'],
      [8, null],
    ]);
  });
});

describe('the layer to draw on', () => {
  const go = (frame: number, from: string, isWaiting = false) =>
    getLayerOnFrame(timeline(), mouth, frame, from, isWaiting);

  it('follows the drawing of the frame', () => {
    expect(go(4, 'closed')).toBe('open');
    expect(go(5, 'open')).toBe('open');
    expect(go(1, 'shade')).toBe('shade');
    expect(go(8, 'open')).toBe('mouth');
    expect(go(4, 'face')).toBeNull();
  });

  it('comes back from an empty frame, but not from a folder that somebody chose', () => {
    expect(go(4, 'mouth', true)).toBe('open');
    expect(go(4, 'mouth')).toBeNull();
  });

  it('stays while the layers are still missing after undo', () => {
    const layers = mouth.filter((l) => l.id !== 'open');
    expect(getLayerOnFrame(timeline(), layers, 4, 'closed')).toBe('closed');
  });

  it('goes into a folder, but not into a symbol inside of it', () => {
    const layers = [
      folder('head'),
      folder('front', 'head'),
      folder('mouth', 'front'),
      layer('open', 'mouth'),
      layer('line art', 'front', { locked: true }),
      layer('skin', 'front'),
      layer('side', 'head'),
    ];
    const head: LayerSymbol = {
      layerId: 'head',
      keys: [
        { frame: 0, drawing: 'side', easing: 'hold' },
        { frame: 4, drawing: 'front', easing: 'hold' },
      ],
    };
    const tl = { symbols: [talking, head] };
    expect(getLayerOnFrame(tl, layers, 4, 'side')).toBe('skin');
    // The outer symbol hides the inner one
    expect(getLayerOnFrame(tl, layers, 0, 'open')).toBe('side');
    expect(isInSymbol(tl, layers, 'skin')).toBe(true);
    expect(isInSymbol({ symbols: [talking] }, layers, 'skin')).toBe(false);
  });
});

describe('making a symbol', () => {
  const plain = (extra: Partial<AnimationTimeline> = {}) => timeline({ symbols: undefined, ...extra });
  const keysOf = (tl: AnimationTimeline) =>
    tl.symbols!.map((s) => s.keys.map((k) => [k.frame, k.drawing]));

  it('shows the top visible drawing of a folder and lets the symbol hide the others', () => {
    const layers = mouth.map((l) => (l.id === 'wide' ? { ...l, visible: false } : l));
    const change = createSymbol(layers, plain({ currentFrame: 7 }), 'mouth')!;
    expect(change.symbolId).toBe('mouth');
    expect(keysOf(change.timeline)).toEqual([[[0, 'open']]]);
    expect(change.layers.every((l) => l.visible)).toBe(true);
    expect(change.layers.map((l) => l.id)).toEqual(mouth.map((l) => l.id));
    expect(createSymbol(change.layers, change.timeline, 'mouth')).toBeNull();
  });

  it('puts a layer into a folder together with what is clipped to it', () => {
    const layers = [layer('shade', null, { clipped: true }), layer('arm'), layer('body')];
    const motion = { layerId: 'arm', pivotX: 1, pivotY: 2, keys: [] };
    const change = createSymbol(layers, plain({ motions: [motion] }), 'arm')!;
    const { symbolId } = change;
    expect(change.layers.map((l) => [l.id, l.parentId])).toEqual([
      [symbolId, null],
      ['shade', symbolId],
      ['arm', symbolId],
      ['body', null],
    ]);
    expect(change.layers[0]).toMatchObject({ type: 'folder', name: 'arm' });
    expect(change.activeLayerId).toBe('arm');
    expect(change.timeline.motions).toEqual([{ ...motion, layerId: symbolId }]);
    expect(getSymbolOfLayer(change.timeline.symbols!, change.layers, 'shade')?.layerId).toBe(symbolId);
    expect(getSymbolOfLayer(change.timeline.symbols!, change.layers, 'body')).toBeNull();
  });

  it('turns cels into keys without changing the picture', () => {
    const cels = { 0: 'face', 1: 'open', 2: 'open', 3: 'closed', 5: 'open' };
    const { timeline: tl } = createSymbol(mouth, plain({ cels, totalFrames: 8 }), 'mouth')!;
    expect(keysOf(tl)).toEqual([
      [
        [0, null],
        [1, 'open'],
        [3, 'closed'],
        [4, null],
        [5, 'open'],
        [6, null],
      ],
    ]);
    expect(tl.cels).toEqual({ 0: 'face' });
  });

  it('keeps showing the layer that a new timeline takes as its first cel', () => {
    const layers = [layer('arm'), layer('body')];
    const { timeline: tl } = createSymbol(layers, createDefaultAnimationTimeline(layers), 'arm')!;
    expect(keysOf(tl)).toEqual([[[0, 'arm']]]);
    expect(tl.cels).toEqual({});
  });
});

describe('new drawings', () => {
  it('go on top and are shown from the current frame on', () => {
    const tl = timeline({ currentFrame: 6 });
    expect(getNewDrawingName(mouth, 'mouth')).toBe('mouth 4');
    const change = addSymbolDrawing(mouth, tl, 'mouth', layer('new'))!;
    expect(change.layers.slice(1, 4).map((l) => [l.id, l.parentId])).toEqual([
      ['mouth', null],
      ['new', 'mouth'],
      ['wide', 'mouth'],
    ]);
    expect(visibleAt(6, undefined, change.layers, change.timeline)).toEqual(['new']);
    expect(visibleAt(5, undefined, change.layers, change.timeline)).toEqual(['open']);
    expect(addSymbolDrawing(mouth, tl, 'face', layer('new'))).toBeNull();
  });

  it('can start as a copy with everything in it', () => {
    const layers = [
      folder('mouth'),
      layer('shade', 'mouth', { clipped: true }),
      folder('closed', 'mouth'),
      layer('lips', 'closed'),
    ];
    const copy = (l: LayerItem) => `${l.id}+`;
    const change = duplicateSymbolDrawing(layers, timeline(), 'mouth', 'closed', copy)!;
    expect(change.layers.map((l) => [l.id, l.parentId])).toEqual([
      ['mouth', null],
      ['shade+', 'mouth'],
      ['closed+', 'mouth'],
      ['lips+', 'closed+'],
      ['shade', 'mouth'],
      ['closed', 'mouth'],
      ['lips', 'closed'],
    ]);
    expect(change.layers[2].name).toBe('mouth 2');
    expect(change.activeLayerId).toBe('lips+');
    expect(change.duplicates).toEqual([
      ['shade', 'shade+'],
      ['closed', 'closed+'],
      ['lips', 'lips+'],
    ]);
    expect(visibleAt(0, undefined, change.layers, change.timeline)).toEqual(['closed+', 'shade+']);
  });
});

describe('symbols from a file or a shared session', () => {
  it('are kept when they are valid', () => {
    const raw = JSON.parse(JSON.stringify(timeline()));
    expect(sanitizeLoadedAnimationTimeline(raw)?.symbols).toEqual([talking]);
    expect(sanitizeAnimationTimeline(raw)?.symbols).toEqual([talking]);
    expect(sanitizeAnimationTimeline({ ...raw, symbols: undefined })).not.toHaveProperty('symbols');
  });

  it('lose broken keys', () => {
    expect(sanitizeLayerSymbols('x')).toBeUndefined();
    const keys = [
      { frame: 4, drawing: 'b', easing: 'linear' },
      { frame: 0, drawing: null },
      { frame: 2, drawing: 7 },
      { frame: 'x', drawing: 'a' },
    ];
    expect(sanitizeLayerSymbols([{ layerId: 'a', keys }, { layerId: 'b', keys: [] }, null])).toEqual([
      {
        layerId: 'a',
        keys: [
          { frame: 0, drawing: null, easing: 'hold' },
          { frame: 4, drawing: 'b', easing: 'hold' },
        ],
      },
    ]);
  });
});
