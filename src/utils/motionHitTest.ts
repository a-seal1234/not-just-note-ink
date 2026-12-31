import { isFolderLikeLayer, type AnimationTimeline, type LayerItem } from '../types/editor';
import { buildCelVisibilityOverrides } from './animationEngine';
import { getMotionPose, undoMotionPose } from './layerMotion';
import { getDrawingVisibility } from './layerSymbols';
import { buildLayerTree, groupTreeNodesForCompositing, type LayerTreeNode } from './layerTree';
import { getPaintedNativeLayers, type NativeLayerPoint } from './nativeEngineBridge';

type Point = { x: number; y: number };

interface PaintedLayer {
  id: string;
  /** Everything whose movement moves it, from the outside in */
  carriers: string[];
  /** Layers that it is clipped to: it can be seen only where one of each list is painted */
  clips: string[][];
}

/** Visible layers that can be painted on, from top to bottom. */
function getPaintedLayers(
  layers: LayerItem[],
  isVisible: (layer: LayerItem) => boolean
): PaintedLayer[] {
  const visit = (nodes: LayerTreeNode[], outer: string[], clips: string[][]): PaintedLayer[] =>
    groupTreeNodesForCompositing(nodes.slice().reverse())
      .reverse()
      .flatMap(({ baseNode, clippedNodes }) => {
        const getInside = (node: LayerTreeNode, path: string[], inside: string[][]) => {
          if (!isVisible(node.layer)) return [];
          const carriers = [...path, node.layer.id];
          return isFolderLikeLayer(node.layer)
            ? visit(node.children, carriers, inside)
            : [{ id: node.layer.id, carriers, clips: inside }];
        };
        const base = getInside(baseNode, outer, clips);
        const below = [...clips, base.map((layer) => layer.id)];
        const clipped = clippedNodes
          .slice()
          .reverse()
          .flatMap((node) => getInside(node, [...outer, baseNode.layer.id], below));
        return [...clipped, ...base];
      });
  return visit(buildLayerTree(layers), [], []);
}

/**
 * The motion of the topmost moving drawing at a point of the canvas, as the current frame shows it.
 * `radius` is how far the paint may be away, in canvas pixels.
 */
export async function findMotionAt(
  timeline: AnimationTimeline,
  layers: LayerItem[],
  docId: string | null | undefined,
  point: Point,
  radius: number
): Promise<string | null> {
  const { currentFrame } = timeline;
  const visibility: Record<string, boolean> = {
    ...buildCelVisibilityOverrides(timeline, currentFrame),
    ...getDrawingVisibility(timeline, layers, currentFrame),
  };
  const painted = getPaintedLayers(
    layers,
    (layer) => layer.visible && visibility[layer.id] !== false
  );
  const motions = new Map((timeline.motions ?? []).map((motion) => [motion.layerId, motion]));
  const places = painted.map(({ id, carriers }): NativeLayerPoint => {
    let place = point;
    let scale = 1;
    for (const carrier of carriers) {
      const motion = motions.get(carrier);
      if (!motion) continue;
      const pose = getMotionPose(motion, currentFrame);
      place = undoMotionPose(motion, pose, place);
      scale *= pose.scale;
    }
    return { layerId: id, ...place, radius: radius / scale };
  });
  const hits = new Set(await getPaintedNativeLayers(places, docId));
  for (const { id, carriers, clips } of painted) {
    if (!hits.has(id) || !clips.every((clip) => clip.some((base) => hits.has(base)))) continue;
    const moving = carriers.filter((carrier) => motions.has(carrier));
    if (moving.length > 0) return moving[moving.length - 1];
  }
  return null;
}
