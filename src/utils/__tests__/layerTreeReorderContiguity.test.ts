import { describe, expect, it } from 'vitest';
import type { LayerItem } from '../../types/editor';
import {
  computeBatchReorderLayers,
  computeGroupLayers,
  computeMoveLayerToFolder,
  normalizeLayerTreeOrder,
  resolveLayerDropTarget,
} from '../../hooks/layerManager/layerTreeOps';
import { buildLayerTree } from '../layerTree';
import { resolveDropZoneFromElement } from '../fileDropImport';

function makeLayer(
  id: string,
  name: string,
  type: LayerItem['type'] = 'raster',
  parentId: string | null = null,
  collapsed = false
): LayerItem {
  return {
    id,
    name,
    type,
    visible: true,
    opacity: 1,
    blendMode: type === 'folder' || type === 'frame-folder' ? 'pass-through' : 'normal',
    locked: false,
    collapsed,
    parentId,
    thumbnailUrl: '',
  };
}

/** Asserts that every folder in `layers` is immediately followed by all its recursive descendants. */
function assertContiguousTree(layers: LayerItem[]) {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const isDescendantOf = (layerId: string, ancId: string): boolean => {
    let cur = byId.get(layerId)?.parentId ?? null;
    let depth = 0;
    while (cur && depth < 64) {
      if (cur === ancId) return true;
      cur = byId.get(cur)?.parentId ?? null;
      depth++;
    }
    return false;
  };

  for (let i = 0; i < layers.length; i++) {
    const folder = layers[i];
    if (folder.type !== 'folder' && folder.type !== 'frame-folder') continue;
    let exitedSubtree = false;
    for (let j = i + 1; j < layers.length; j++) {
      const inSubtree = isDescendantOf(layers[j].id, folder.id);
      if (!inSubtree) {
        exitedSubtree = true;
      } else if (exitedSubtree) {
        throw new Error(
          `Folder "${folder.id}" is split by non-descendant before "${layers[j].id}": [${layers.map((l) => `${l.id}(${l.parentId ?? 'root'})`).join(', ')}]`
        );
      }
    }
  }
}

describe('Layer tree reorder contiguity & folder drop zones', () => {
  const stack: LayerItem[] = [
    makeLayer('folder-3', 'Folder 3', 'folder', null),
    makeLayer('l13', 'Layer 13', 'raster', 'folder-3'),
    makeLayer('sub-1', 'Subfolder', 'folder', 'folder-3'),
    makeLayer('sub-child', 'Sub Child', 'raster', 'sub-1'),
    makeLayer('l9', 'Layer 9', 'raster', 'folder-3'),
    makeLayer('l14', 'Layer 14', 'raster', null),
    makeLayer('folder-2', 'Folder 2', 'folder', null),
    makeLayer('l2', 'Layer 2', 'raster', 'folder-2'),
  ];

  it('drops a layer BELOW a folder after all of its descendants (never between folder and children)', () => {
    // Move l14 above folder-3 first, then drop it below folder-3
    const above = computeBatchReorderLayers(stack, ['l14'], 'l14', 'folder-3', 'above');
    expect(above.map((l) => l.id)[0]).toBe('l14');
    assertContiguousTree(above);

    const below = computeBatchReorderLayers(above, ['l14'], 'l14', 'folder-3', 'below');
    assertContiguousTree(below);
    expect(below.find((l) => l.id === 'l14')?.parentId).toBeNull();
    expect(below.map((l) => l.id)).toEqual([
      'folder-3',
      'l13',
      'sub-1',
      'sub-child',
      'l9',
      'l14',
      'folder-2',
      'l2',
    ]);
  });

  it('drops a child BELOW its own parent folder cleanly outside and below all remaining siblings', () => {
    const res = computeBatchReorderLayers(stack, ['l13'], 'l13', 'folder-3', 'below');
    assertContiguousTree(res);
    expect(res.find((l) => l.id === 'l13')?.parentId).toBeNull();
    expect(res.map((l) => l.id)).toEqual([
      'folder-3',
      'sub-1',
      'sub-child',
      'l9',
      'l13',
      'l14',
      'folder-2',
      'l2',
    ]);
  });

  it('drops a layer BELOW a nested subfolder after all of that subfolder descendants, staying inside outer folder', () => {
    const res = computeBatchReorderLayers(stack, ['l14'], 'l14', 'sub-1', 'below');
    assertContiguousTree(res);
    expect(res.find((l) => l.id === 'l14')?.parentId).toBe('folder-3');
    expect(res.map((l) => l.id)).toEqual([
      'folder-3',
      'l13',
      'sub-1',
      'sub-child',
      'l14',
      'l9',
      'folder-2',
      'l2',
    ]);
  });

  it('drops a layer INSIDE a folder as its topmost child', () => {
    const res = computeBatchReorderLayers(stack, ['l14'], 'l14', 'folder-3', 'inside');
    assertContiguousTree(res);
    expect(res.find((l) => l.id === 'l14')?.parentId).toBe('folder-3');
    expect(res.map((l) => l.id).slice(0, 3)).toEqual(['folder-3', 'l14', 'l13']);
  });

  it('normalizeLayerTreeOrder heals an interleaved stack to match buildLayerTree compositing order', () => {
    // Exact corrupted layout from user screenshot: Layer 14 (root) stuck between Folder 3 and Layer 13..9
    const broken: LayerItem[] = [
      makeLayer('folder-3', 'Folder 3', 'folder', null),
      makeLayer('l14', 'Layer 14', 'raster', null),
      makeLayer('l13', 'Layer 13', 'raster', 'folder-3'),
      makeLayer('l12', 'Layer 12', 'raster', 'folder-3'),
      makeLayer('folder-2', 'Folder 2', 'folder', null),
      makeLayer('l2', 'Layer 2', 'raster', 'folder-2'),
    ];

    const healed = normalizeLayerTreeOrder(broken);
    assertContiguousTree(healed);
    expect(healed.map((l) => l.id)).toEqual([
      'folder-3',
      'l13',
      'l12',
      'l14',
      'folder-2',
      'l2',
    ]);

    // Compositor root order matches healed root order
    const treeRoots = buildLayerTree(broken).map((n) => n.layer.id);
    expect(treeRoots).toEqual(['folder-3', 'l14', 'folder-2']);

    // Already-valid stack returns exact same array reference
    expect(normalizeLayerTreeOrder(healed)).toBe(healed);
  });

  it('computeMoveLayerToFolder relocates layers and folder subtrees contiguously', () => {
    const movedIn = computeMoveLayerToFolder(stack, 'l14', 'folder-3');
    assertContiguousTree(movedIn);
    expect(movedIn.find((l) => l.id === 'l14')?.parentId).toBe('folder-3');
    expect(movedIn.map((l) => l.id).slice(0, 3)).toEqual(['folder-3', 'l14', 'l13']);

    const movedOut = computeMoveLayerToFolder(movedIn, 'l14', null);
    assertContiguousTree(movedOut);
    expect(movedOut.find((l) => l.id === 'l14')?.parentId).toBeNull();
    expect(movedOut.map((l) => l.id)).toEqual([
      'folder-3',
      'l13',
      'sub-1',
      'sub-child',
      'l9',
      'l14',
      'folder-2',
      'l2',
    ]);
  });

  it('computeGroupLayers on mixed-parent selection never splits an existing folder', () => {
    // Select l13 (inside folder-3) and l14 (root)
    const res = computeGroupLayers(stack, ['l13', 'l14'], 'l14', 'new-group');
    expect(res).not.toBeNull();
    if (!res) return;
    assertContiguousTree(res.nextLayers);
    expect(res.newFolder.parentId).toBeNull();
  });

  it('external file drop treats bottom edge of expanded folder as inside, and collapsed folder as below', () => {
    const makeRow = (expanded: boolean) => {
      const row = {
        dataset: {
          dropZone: 'layers',
          layerId: 'folder-3',
          layerFolder: 'true',
          layerExpanded: expanded ? 'true' : 'false',
        },
        getBoundingClientRect: () => ({ top: 100, height: 40 }),
        closest(selector: string) {
          if (selector === '[data-layer-id]' || selector === '[data-drop-zone]') return row;
          return null;
        },
      } as unknown as Element;
      return row;
    };

    // y = 138 => ratio = 0.95 (bottom 25%)
    const expandedDrop = resolveDropZoneFromElement(makeRow(true), 138);
    expect(expandedDrop).toEqual({
      zone: 'layers',
      targetLayerId: 'folder-3',
      position: 'inside',
    });

    const collapsedDrop = resolveDropZoneFromElement(makeRow(false), 138);
    expect(collapsedDrop).toEqual({
      zone: 'layers',
      targetLayerId: 'folder-3',
      position: 'below',
    });

    // y = 104 => ratio = 0.10 (top 25%) -> above in both cases
    expect(resolveDropZoneFromElement(makeRow(true), 104)?.position).toBe('above');
    expect(resolveDropZoneFromElement(makeRow(false), 104)?.position).toBe('above');
  });

  it('resolveLayerDropTarget computes exact targetDepth and exits group on bottom 25% of last visible child', () => {
    // First child of expanded Folder 3 (top 50%) -> indented depth 1, inside Folder 3 above l13
    expect(
      resolveLayerDropTarget({
        layers: stack,
        draggedIds: ['l14'],
        hoveredLayerId: 'l13',
        yRatio: 0.2,
      })
    ).toEqual({
      targetId: 'l13',
      position: 'above',
      visualRowId: 'l13',
      targetDepth: 1,
    });

    // Last visible child of Folder 3 (l9):
    // 50..75% -> stays inside Folder 3 below l9 (indented depth 1)
    expect(
      resolveLayerDropTarget({
        layers: stack,
        draggedIds: ['l14'],
        hoveredLayerId: 'l9',
        yRatio: 0.6,
      })
    ).toEqual({
      targetId: 'l9',
      position: 'below',
      visualRowId: 'l9',
      targetDepth: 1,
    });

    // 75..100% -> exits Folder 3 to root level below Folder 3 (full-width depth 0, drawn under l9)
    expect(
      resolveLayerDropTarget({
        layers: stack,
        draggedIds: ['l14'],
        hoveredLayerId: 'l9',
        yRatio: 0.85,
      })
    ).toEqual({
      targetId: 'folder-3',
      position: 'below',
      visualRowId: 'l9',
      targetDepth: 0,
    });

    // Last child of nested subfolder (sub-child) at 85% -> exits sub-1 to depth 1 (inside Folder 3)
    expect(
      resolveLayerDropTarget({
        layers: stack,
        draggedIds: ['l14'],
        hoveredLayerId: 'sub-child',
        yRatio: 0.85,
      })
    ).toEqual({
      targetId: 'sub-1',
      position: 'below',
      visualRowId: 'sub-child',
      targetDepth: 1,
    });

    // Expanded folder header: top 25% -> above (depth 0), bottom 75% -> inside (depth 1)
    expect(
      resolveLayerDropTarget({
        layers: stack,
        draggedIds: ['l14'],
        hoveredLayerId: 'folder-3',
        yRatio: 0.1,
      })
    ).toEqual({
      targetId: 'folder-3',
      position: 'above',
      visualRowId: 'folder-3',
      targetDepth: 0,
    });
    expect(
      resolveLayerDropTarget({
        layers: stack,
        draggedIds: ['l14'],
        hoveredLayerId: 'folder-3',
        yRatio: 0.9,
      })
    ).toEqual({
      targetId: 'folder-3',
      position: 'inside',
      visualRowId: 'folder-3',
      targetDepth: 1,
    });

    // Collapsed folder header: bottom 25% -> below (depth 0)
    const collapsedStack = stack.map((l) =>
      l.id === 'folder-3' ? { ...l, collapsed: true } : l
    );
    expect(
      resolveLayerDropTarget({
        layers: collapsedStack,
        draggedIds: ['l14'],
        hoveredLayerId: 'folder-3',
        yRatio: 0.85,
      })
    ).toEqual({
      targetId: 'folder-3',
      position: 'below',
      visualRowId: 'folder-3',
      targetDepth: 0,
    });
  });
});
