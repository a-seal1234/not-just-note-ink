import {
  cloneLayerItemForHistory,
  computeGroupLayers,
  displayLayerName,
  getFolderDescendantIds,
  isBackgroundLayerId,
} from '../hooks/layerManager/layerTreeOps';
import {
  isFolderLikeLayer,
  type AnimationTimeline,
  type LayerItem,
  type LayerSymbol,
  type LayerSymbolKey,
} from '../types/editor';
import { getMovement, putKey, sanitizeKeys } from './animationKeys';
import { groupLayersForCompositing, type LayerRenderGroup } from './layerTree';

export const MAX_LAYER_SYMBOLS = 200;

type SymbolTimeline = Pick<AnimationTimeline, 'symbols'>;

export const getMembers = ({ baseLayer, clippedLayers }: LayerRenderGroup) => [
  baseLayer,
  ...clippedLayers,
];

const createKey = (frame: number, drawing: string | null): LayerSymbolKey => ({
  frame,
  drawing,
  easing: 'hold',
});

/** What a symbol can show, from bottom to top: its layers and folders, each with what is clipped to it. */
export function getSymbolDrawings(layers: LayerItem[], symbolId: string): LayerRenderGroup[] {
  return groupLayersForCompositing(layers.filter((l) => l.parentId === symbolId).reverse());
}

function findDrawing(drawings: LayerRenderGroup[], layerId: string | null) {
  return drawings.find((drawing) => getMembers(drawing).some((l) => l.id === layerId)) ?? null;
}

export function getKeyedDrawing(symbol: LayerSymbol, frame: number): string | null {
  return getMovement(symbol, frame).from.drawing;
}

export function setDrawingKey(
  symbol: LayerSymbol,
  frame: number,
  drawing: string | null
): LayerSymbol {
  return putKey<LayerSymbolKey, LayerSymbol>(symbol, createKey(frame, drawing));
}

/** Symbols of the timeline whose folder still exists. A deleted folder is a symbol again on undo. */
export function getShownSymbols(
  timeline: SymbolTimeline,
  layerIds: ReadonlySet<string>
): LayerSymbol[] {
  return (timeline.symbols ?? []).filter((symbol) => layerIds.has(symbol.layerId));
}

export function replaceSymbol(symbols: readonly LayerSymbol[], next: LayerSymbol): LayerSymbol[] {
  return symbols.map((symbol) => (symbol.layerId === next.layerId ? next : symbol));
}

/** The symbol that a layer is, or is a drawing of. */
export function getSymbolOfLayer(
  symbols: readonly LayerSymbol[],
  layers: LayerItem[],
  layerId: string
): LayerSymbol | null {
  const find = (id: string | null | undefined) => symbols.find((s) => s.layerId === id);
  return find(layerId) ?? find(layers.find((l) => l.id === layerId)?.parentId) ?? null;
}

/** A layer and the folders around it, from the inside out. */
export function getPath(layers: LayerItem[], layerId: string): string[] {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const path: string[] = [];
  let layer = byId.get(layerId);
  while (layer && !path.includes(layer.id)) {
    path.push(layer.id);
    layer = layer.parentId ? byId.get(layer.parentId) : undefined;
  }
  return path;
}

/** Whether a layer is a symbol or anywhere inside one. */
export function isInSymbol(
  timeline: SymbolTimeline,
  layers: LayerItem[],
  layerId: string | null | undefined
): boolean {
  const { symbols } = timeline;
  if (!symbols || symbols.length === 0 || !layerId) return false;
  const path = getPath(layers, layerId);
  return symbols.some((symbol) => path.includes(symbol.layerId));
}

/**
 * The drawing that the canvas shows on a frame. While one draws on `editedLayerId`, its drawing is
 * shown in place of the one that belongs to the frame, so that the pen hits what it is aimed at.
 */
export function getShownDrawing(
  symbol: LayerSymbol,
  layers: LayerItem[],
  frame: number,
  editedLayerId?: string | null
): LayerRenderGroup | null {
  const drawings = getSymbolDrawings(layers, symbol.layerId);
  const edited = editedLayerId
    ? getPath(layers, editedLayerId)
        .map((id) => findDrawing(drawings, id))
        .find((drawing) => drawing !== null)
    : null;
  return edited ?? findDrawing(drawings, getKeyedDrawing(symbol, frame));
}

/** Which drawings are visible, for every layer directly in a symbol. */
export function getDrawingVisibility(
  timeline: SymbolTimeline,
  layers: LayerItem[],
  frame: number,
  editedLayerId?: string | null
): Record<string, boolean> {
  const visibility: Record<string, boolean> = {};
  for (const symbol of timeline.symbols ?? []) {
    const shown = getShownDrawing(symbol, layers, frame, editedLayerId);
    for (const drawing of getSymbolDrawings(layers, symbol.layerId)) {
      const isShown = drawing.baseLayer === shown?.baseLayer;
      for (const { id } of getMembers(drawing)) visibility[id] = isShown;
    }
  }
  return visibility;
}

/** Where the pen goes in a drawing: the layer itself, or the top layer of a folder. */
function getLayerToDrawOn(
  symbols: readonly LayerSymbol[],
  layers: LayerItem[],
  { baseLayer }: LayerRenderGroup
): string {
  if (!isFolderLikeLayer(baseLayer)) return baseLayer.id;
  const inside = layers.find((layer) => {
    if (layer.type !== 'raster' || !layer.visible || layer.locked) return false;
    const path = getPath(layers, layer.id);
    const outer = path.indexOf(baseLayer.id);
    // Drawings of a symbol inside have frames of their own
    return outer > 0 && !symbols.some((s) => path.slice(0, outer + 1).includes(s.layerId));
  });
  return (inside ?? baseLayer).id;
}

/**
 * The layer to draw on when `frame` is shown and `layerId` was drawn on before: the same one, or
 * that of the drawing that takes its place, or the symbol when it shows nothing. `null` when the
 * layer isn't in a symbol. `isWaiting` says that `layerId` is a symbol that showed nothing.
 */
export function getLayerOnFrame(
  timeline: SymbolTimeline,
  layers: LayerItem[],
  frame: number,
  layerId: string,
  isWaiting = false
): string | null {
  const symbols = timeline.symbols ?? [];
  const path = getPath(layers, layerId);
  const folders = isWaiting ? path : path.slice(1);
  const around = folders.flatMap((id) => symbols.find((s) => s.layerId === id) ?? []);
  if (around.length === 0) return null;
  for (const symbol of around.reverse()) {
    const keyed = getKeyedDrawing(symbol, frame);
    if (keyed === null) return symbol.layerId;
    const drawing = findDrawing(getSymbolDrawings(layers, symbol.layerId), keyed);
    // Undo brings the layers back a moment after the timeline
    if (!drawing) return layerId;
    if (!getMembers(drawing).some((l) => path.includes(l.id))) {
      return getLayerToDrawOn(symbols, layers, drawing);
    }
  }
  return layerId;
}

export type SymbolAction =
  | { type: 'create'; layerId: string }
  /** A new empty drawing */
  | { type: 'add'; symbolId: string }
  | { type: 'duplicate'; symbolId: string; drawingId: string };

export interface SymbolChange {
  symbolId: string;
  layers: LayerItem[];
  timeline: AnimationTimeline;
  activeLayerId: string;
  /** `[source, new id]` layers whose pixels have to be copied */
  duplicates?: Array<[string, string]>;
}

/** Cels among the drawings become keys, so that the symbol looks the same as before. */
function takeOverCels(
  timeline: AnimationTimeline,
  drawings: LayerRenderGroup[],
  shown: string | null
): Pick<LayerSymbol, 'keys'> & Pick<AnimationTimeline, 'cels'> {
  const { cels, totalFrames } = timeline;
  const celFrames = Object.keys(cels).map(Number);
  const getDrawingAt = (frame: number) => findDrawing(drawings, cels[frame] ?? null)?.baseLayer.id;
  const ownFrames = celFrames.filter(getDrawingAt);
  if (ownFrames.length === 0) return { keys: [createKey(0, shown)], cels };
  // A new timeline starts with some layer as its only cel, which nobody has chosen
  if (celFrames.length === 1 && celFrames[0] === 0) {
    return { keys: [createKey(0, getDrawingAt(0) ?? null)], cels: {} };
  }

  const keys: LayerSymbolKey[] = [];
  const end = Math.max(totalFrames, ...ownFrames.map((frame) => frame + 1));
  for (let frame = 0; frame < end; frame++) {
    const drawing = getDrawingAt(frame) ?? null;
    if (keys.length === 0 || keys[keys.length - 1].drawing !== drawing) {
      keys.push(createKey(frame, drawing));
    }
  }
  const own = new Set(ownFrames);
  return {
    keys,
    cels: Object.fromEntries(Object.entries(cels).filter(([frame]) => !own.has(Number(frame)))),
  };
}

/** Turns a folder into a symbol. A single layer gets a folder first, with what is clipped to it. */
export function createSymbol(
  layers: LayerItem[],
  timeline: AnimationTimeline,
  layerId: string
): SymbolChange | null {
  const symbols = timeline.symbols ?? [];
  const layer = layers.find((l) => l.id === layerId);
  if (!layer || isBackgroundLayerId(layerId) || symbols.length >= MAX_LAYER_SYMBOLS) return null;
  if (symbols.some((s) => s.layerId === layerId)) return null;

  let symbolId = layerId;
  let nextLayers = layers;
  let activeLayerId = layerId;
  let { motions } = timeline;
  if (!isFolderLikeLayer(layer)) {
    const parentId = layer.parentId ?? null;
    const siblings = layers.filter((l) => (l.parentId ?? null) === parentId).reverse();
    const group = findDrawing(groupLayersForCompositing(siblings), layerId);
    const members = group ? getMembers(group).map((l) => l.id) : [layerId];
    const grouped = computeGroupLayers(layers, members, layerId);
    if (!grouped) return null;
    const { id } = grouped.newFolder;
    const { id: baseId, name } = group?.baseLayer ?? layer;
    symbolId = id;
    nextLayers = grouped.nextLayers.map((l) => (l.id === id ? { ...l, name } : l));
    // It moves with all of its drawings
    motions = motions?.map((m) => (m.layerId === baseId ? { ...m, layerId: id } : m));
  }

  const drawings = getSymbolDrawings(nextLayers, symbolId);
  const onTop = drawings.slice().reverse();
  const shown = (onTop.find((d) => d.baseLayer.visible) ?? onTop[0])?.baseLayer.id ?? null;
  // Drawings are often kept hidden until they are needed; from now on the symbol does that
  const hidden = new Set(drawings.filter((d) => !d.baseLayer.visible).map((d) => d.baseLayer.id));
  if (hidden.size > 0) {
    nextLayers = nextLayers.map((l) => (hidden.has(l.id) ? { ...l, visible: true } : l));
  }
  const { keys, cels } = takeOverCels(timeline, drawings, shown);
  return {
    symbolId,
    layers: nextLayers,
    timeline: {
      ...timeline,
      cels,
      ...(motions ? { motions } : {}),
      symbols: [...symbols, { layerId: symbolId, keys }],
    },
    activeLayerId,
  };
}

/** `Mouth 4` for the fourth drawing of `Mouth` */
export function getNewDrawingName(layers: LayerItem[], symbolId: string): string {
  const name = displayLayerName(layers.find((l) => l.id === symbolId)?.name ?? '');
  const names = new Set(layers.filter((l) => l.parentId === symbolId).map((l) => l.name));
  let number = getSymbolDrawings(layers, symbolId).length + 1;
  while (names.has(`${name} ${number}`)) number++;
  return `${name} ${number}`;
}

function addDrawing(
  layers: LayerItem[],
  timeline: AnimationTimeline,
  symbolId: string,
  drawing: LayerItem[],
  baseId: string
): SymbolChange | null {
  const symbol = timeline.symbols?.find((s) => s.layerId === symbolId);
  const index = layers.findIndex((l) => l.id === symbolId);
  if (!symbol || index < 0) return null;
  const next = setDrawingKey(symbol, timeline.currentFrame, baseId);
  return {
    symbolId,
    layers: [...layers.slice(0, index + 1), ...drawing, ...layers.slice(index + 1)],
    timeline: { ...timeline, symbols: replaceSymbol(timeline.symbols ?? [], next) },
    activeLayerId: baseId,
  };
}

/** Puts a new layer on top of the drawings and shows it from the current frame on. */
export function addSymbolDrawing(
  layers: LayerItem[],
  timeline: AnimationTimeline,
  symbolId: string,
  layer: LayerItem
): SymbolChange | null {
  return addDrawing(layers, timeline, symbolId, [{ ...layer, parentId: symbolId }], layer.id);
}

/** Copies a drawing with everything in it and shows the copy from the current frame on. */
export function duplicateSymbolDrawing(
  layers: LayerItem[],
  timeline: AnimationTimeline,
  symbolId: string,
  drawingId: string,
  createId: (layer: LayerItem) => string
): SymbolChange | null {
  const source = findDrawing(getSymbolDrawings(layers, symbolId), drawingId);
  if (!source) return null;
  const members = getMembers(source).map((l) => l.id);
  const copied = new Set(members.flatMap((id) => [id, ...getFolderDescendantIds(layers, id)]));
  const originals = layers.filter((l) => copied.has(l.id));
  const newIds = new Map(originals.map((l) => [l.id, createId(l)]));
  const baseId = newIds.get(source.baseLayer.id)!;
  const copies = originals.map((l) => {
    const copy = cloneLayerItemForHistory(l, true);
    const id = newIds.get(l.id)!;
    return {
      ...copy,
      id,
      parentId: (l.parentId && newIds.get(l.parentId)) || l.parentId,
      ...(copy.comicFrames
        ? { comicFrames: copy.comicFrames.map((f) => ({ ...f, layerId: id })) }
        : {}),
      ...(l === source.baseLayer
        ? { name: getNewDrawingName(layers, symbolId), visible: true }
        : {}),
    };
  });
  const change = addDrawing(layers, timeline, symbolId, copies, baseId);
  if (!change) return null;
  return {
    ...change,
    activeLayerId: getLayerToDrawOn(
      timeline.symbols ?? [],
      change.layers,
      findDrawing(getSymbolDrawings(change.layers, symbolId), baseId)!
    ),
    duplicates: [...newIds],
  };
}

/** Symbols from a file or another person's computer. `undefined` when there is no list at all. */
export function sanitizeLayerSymbols(raw: unknown): LayerSymbol[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const isId = (id: unknown): id is string =>
    typeof id === 'string' && id.length > 0 && id.length <= 256;
  const byLayer = new Map<string, LayerSymbol>();
  for (const item of raw.slice(0, MAX_LAYER_SYMBOLS)) {
    if (!item || typeof item !== 'object') continue;
    const { layerId, keys: rawKeys } = item as Record<string, unknown>;
    if (!isId(layerId)) continue;
    const keys = sanitizeKeys<LayerSymbolKey>(rawKeys, ({ drawing }) =>
      drawing === null || isId(drawing) ? { drawing } : null
    ).map(({ frame, drawing }) => createKey(frame, drawing));
    if (keys.length > 0) byLayer.set(layerId, { layerId, keys });
  }
  return [...byLayer.values()];
}
