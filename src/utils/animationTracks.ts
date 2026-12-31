/**
 * Several rows of cels, like the layers of the timeline in Krita. Each row is a folder of the
 * Layers panel. `timeline.cels` holds the cels of the selected row, so that all cel editing works
 * on it, and `timeline.otherTracks` keeps the rest.
 */
import { createFolderLayer } from '../hooks/layerManager/layerTreeOps';
import { t } from '../i18n';
import type { AnimationCelTrack, AnimationTimeline, LayerItem } from '../types/editor';
import { createCelFolder, planCelFolder } from './celFolder';

export const MAX_CEL_TRACKS = 8;

/** Every row with its cels, the selected one first */
export function getAllCelTracks(timeline: AnimationTimeline): AnimationCelTrack[] {
  return [{ id: timeline.trackId ?? '', cels: timeline.cels }, ...(timeline.otherTracks ?? [])];
}

/** Every layer that is a cel of any row */
export function getAllCelIds(timeline: AnimationTimeline): Set<string> {
  return new Set(getAllCelTracks(timeline).flatMap((track) => Object.values(track.cels)));
}

/**
 * The rows from top to bottom, as their folders are in the Layers panel. A row whose folder and
 * drawings are gone is left out, but kept in the timeline so that undo brings it back.
 */
export function getCelTrackRows(
  timeline: AnimationTimeline,
  layers: readonly LayerItem[]
): AnimationCelTrack[] {
  const order = new Map(layers.map((l, index) => [l.id, index]));
  const place = ({ id, cels }: AnimationCelTrack) =>
    order.get(id) ??
    Math.min(layers.length, ...Object.values(cels).map((cel) => order.get(cel) ?? layers.length));
  return getAllCelTracks(timeline)
    .filter((track) => place(track) < layers.length)
    .sort((a, b) => place(a) - place(b));
}

export function selectCelTrack(timeline: AnimationTimeline, id: string): AnimationTimeline {
  const target = timeline.otherTracks?.find((track) => track.id === id);
  if (!target) return timeline;
  return {
    ...timeline,
    trackId: target.id,
    cels: target.cels,
    otherTracks: getAllCelTracks(timeline).filter((track) => track.id !== id),
  };
}

/** The same for any selection of a row, to tell a change of the cels from a change of the row */
export function getCelTracksSignature(timeline: AnimationTimeline): string {
  return JSON.stringify(
    getAllCelTracks(timeline)
      .map((track) => [track.id, track.cels] as const)
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

/**
 * Adds an empty row above the others and selects it. The first time, the cels that are there go
 * into a folder, which is their row from then on.
 */
export function addCelTrack(
  layers: LayerItem[],
  timeline: AnimationTimeline
): { layers: LayerItem[]; timeline: AnimationTimeline; activeLayerId: string } | null {
  const rows = getCelTrackRows(timeline, layers);
  if (rows.length >= MAX_CEL_TRACKS) return null;

  let nextLayers = layers;
  let trackId = timeline.trackId;
  if (!trackId || !layers.some((l) => l.id === trackId)) {
    const folder = planCelFolder(layers, { ...timeline, trackId: undefined });
    const isNew = !layers.some((l) => l.id === folder.id);
    nextLayers = createCelFolder(
      layers,
      isNew ? { ...folder, name: t('Track {n}', { n: 1 }) } : folder
    );
    trackId = folder.id;
  }
  const current = { id: trackId, cels: timeline.cels };
  const others = timeline.otherTracks ?? [];

  const id = `folder-track-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  const folderIds = new Set([current, ...others].map((track) => track.id));
  const index = Math.max(
    0,
    nextLayers.findIndex((l) => folderIds.has(l.id))
  );
  const folderLayer = {
    ...createFolderLayer(id, t('Track {n}', { n: Math.max(1, rows.length) + 1 })),
    parentId: nextLayers[index]?.parentId ?? null,
  };

  return {
    layers: [...nextLayers.slice(0, index), folderLayer, ...nextLayers.slice(index)],
    timeline: { ...timeline, trackId: id, cels: {}, otherTracks: [current, ...others] },
    activeLayerId: id,
  };
}

/** `trackId` and `otherTracks` of a saved or received timeline */
export function sanitizeCelTracks(
  raw: { trackId?: unknown; otherTracks?: unknown },
  maxFrames: number
): Pick<AnimationTimeline, 'trackId' | 'otherTracks'> {
  const isId = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 256;
  if (!isId(raw.trackId)) return {};
  const used = new Set([raw.trackId]);
  const otherTracks: AnimationCelTrack[] = [];
  for (const track of Array.isArray(raw.otherTracks) ? raw.otherTracks : []) {
    // Rows of deleted folders are kept too, so there can be more than are shown
    if (otherTracks.length >= MAX_CEL_TRACKS * 4) break;
    if (!track || !isId(track.id) || used.has(track.id)) continue;
    used.add(track.id);
    const cels: Record<number, string> = {};
    for (const [key, layerId] of Object.entries(track.cels ?? {})) {
      const frame = Number(key);
      if (Number.isInteger(frame) && frame >= 0 && frame < maxFrames && isId(layerId)) {
        cels[frame] = layerId;
      }
    }
    otherTracks.push({ id: track.id, cels });
  }
  return { trackId: raw.trackId, ...(otherTracks.length ? { otherTracks } : {}) };
}
