import {
  createFolderLayer,
  getFolderDescendantIds,
  isBackgroundLayerId,
} from '../hooks/layerManager/layerTreeOps';
import { t } from '../i18n';
import type { AnimationTimeline, LayerItem } from '../types/editor';
import { getMembers, getPath, isInSymbol } from './layerSymbols';
import { groupLayersForCompositing } from './layerTree';

/** The folder that new cels go into. If it doesn't exist yet, it gets made with `members` in it. */
export interface CelFolder {
  id: string;
  name: string;
  members: string[];
}

/** The folder around the cel nearest to the playhead, as long as one can draw in it. */
function findCelFolder(layers: LayerItem[], timeline: AnimationTimeline): LayerItem | null {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const distance = (frame: string) => Math.abs(Number(frame) - timeline.currentFrame);
  const frames = Object.keys(timeline.cels).sort((a, b) => distance(a) - distance(b));
  const parents = new Set(frames.map((f) => byId.get(timeline.cels[Number(f)])?.parentId));
  for (const id of parents) {
    const folder = id ? byId.get(id) : undefined;
    if (folder?.type !== 'folder' || isInSymbol(timeline, layers, folder.id)) continue;
    const path = getPath(layers, folder.id).map((pathId) => byId.get(pathId)!);
    if (path.every((l) => l.visible && !l.locked)) return folder;
  }
  return null;
}

/**
 * The cels outside of folders that can go into one without changing the picture. Only one cel shows
 * at a time, so they may change places with each other, but not with a layer between them.
 */
function getLooseCels(layers: LayerItem[], timeline: AnimationTimeline): string[] {
  const cels = new Set(Object.values(timeline.cels));
  let longest: LayerItem[] = [];
  let run: LayerItem[] = [];
  for (const group of groupLayersForCompositing(layers.filter((l) => !l.parentId).reverse())) {
    const { id } = group.baseLayer;
    run = cels.has(id) && !isBackgroundLayerId(id) ? [...run, ...getMembers(group)] : [];
    if (run.length > longest.length) longest = run;
  }
  return longest.map((l) => l.id);
}

export function planCelFolder(layers: LayerItem[], timeline: AnimationTimeline): CelFolder {
  // With several rows of cels, a new cel goes into the folder of the selected row
  const row = layers.find((l) => l.id === timeline.trackId);
  if (row) return { id: row.id, name: row.name, members: [] };
  const folder = findCelFolder(layers, timeline);
  if (folder) return { id: folder.id, name: folder.name, members: [] };
  return {
    id: `folder-cels-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    name: t('Cels'),
    members: getLooseCels(layers, timeline),
  };
}

/** Makes the folder in place of its topmost member. */
export function createCelFolder(
  layers: LayerItem[],
  { id, name, members }: CelFolder
): LayerItem[] {
  if (layers.some((l) => l.id === id)) return layers;
  const isMember = new Set(members);
  const moving = new Set(members.flatMap((m) => [m, ...getFolderDescendantIds(layers, m)]));
  const index = Math.max(
    0,
    layers.findIndex((l) => moving.has(l.id))
  );
  const rest = layers.filter((l) => !moving.has(l.id));
  const moved = layers
    .filter((l) => moving.has(l.id))
    .map((l) => (isMember.has(l.id) ? { ...l, parentId: id } : l));
  return [...rest.slice(0, index), createFolderLayer(id, name), ...moved, ...rest.slice(index)];
}

/** Puts a new cel on top of the layers, or of its folder. The engine does the same in `add_cel`. */
export function addCelLayer(
  layers: LayerItem[],
  cel: LayerItem,
  folder: CelFolder | null | undefined
): LayerItem[] {
  if (!folder) return [cel, ...layers];
  const next = createCelFolder(layers, folder);
  const index = next.findIndex((l) => l.id === folder.id) + 1;
  return [...next.slice(0, index), { ...cel, parentId: folder.id }, ...next.slice(index)];
}
