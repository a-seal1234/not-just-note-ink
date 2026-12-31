import { describe, expect, it } from 'vitest';
import type { LayerItem } from '../../types/editor';
import {
  areDeleteTargetsBlockedByLock,
  computeBatchDeleteLayers,
  getDeleteLockReason,
  getEffectiveLockReason,
  hasLockedAncestor,
  hasLockedDescendant,
  isLayerEffectivelyLocked,
  isLayerProtectedFromDelete,
} from '../../hooks/useLayerManager';
import { DEFAULT_COMMANDS, ShortcutManager } from '../shortcutManager';

function makeLayer(
  id: string,
  name: string,
  type: LayerItem['type'] = 'raster',
  parentId: string | null = null,
  locked: boolean = false
): LayerItem {
  return {
    id,
    name,
    type,
    visible: true,
    opacity: 1,
    blendMode: type === 'folder' || type === 'frame-folder' ? 'pass-through' : 'normal',
    locked,
    parentId,
    thumbnailUrl: '',
  };
}

describe('Locked layer delete protection', () => {
  const tree: LayerItem[] = [
    makeLayer('bg', 'Background', 'raster', null, true),
    makeLayer('unlocked-root', 'Unlocked Root', 'raster', null, false),
    makeLayer('locked-root', 'Locked Root', 'raster', null, true),
    makeLayer('locked-folder', 'Locked Folder', 'folder', null, true),
    makeLayer('child-in-locked-folder', 'Child In Locked Folder', 'raster', 'locked-folder', false),
    makeLayer('nested-folder', 'Nested Folder', 'folder', 'locked-folder', false),
    makeLayer('grandchild-in-locked', 'Grandchild', 'raster', 'nested-folder', false),
    makeLayer('unlocked-folder', 'Unlocked Folder', 'folder', null, false),
    makeLayer('locked-child', 'Locked Child', 'raster', 'unlocked-folder', true),
    makeLayer('unlocked-child', 'Unlocked Child', 'raster', 'unlocked-folder', false),
    makeLayer('empty-unlocked-folder', 'Empty Folder', 'folder', null, false),
    makeLayer('locked-frame-folder', 'Locked Frame Folder', 'frame-folder', null, true),
    makeLayer('locked-child-in-locked-folder', 'Locked Child In Locked Folder', 'raster', 'locked-folder', true),
    makeLayer('outer-unlocked-folder', 'Outer Unlocked Folder', 'folder', null, false),
    makeLayer('inner-locked-folder', 'Inner Locked Folder', 'folder', 'outer-unlocked-folder', true),
  ];

  it('detects direct locks and inherited locks from ancestor folders', () => {
    expect(isLayerEffectivelyLocked(tree, 'unlocked-root')).toBe(false);
    expect(isLayerEffectivelyLocked(tree, 'locked-root')).toBe(true);
    expect(isLayerEffectivelyLocked(tree, 'locked-folder')).toBe(true);
    expect(isLayerEffectivelyLocked(tree, 'child-in-locked-folder')).toBe(true);
    expect(isLayerEffectivelyLocked(tree, 'grandchild-in-locked')).toBe(true);
    expect(isLayerEffectivelyLocked(tree, 'unlocked-folder')).toBe(false);
    expect(isLayerEffectivelyLocked(tree, 'unlocked-child')).toBe(false);
  });

  it('detects folders containing locked descendants', () => {
    expect(hasLockedDescendant(tree, 'unlocked-folder')).toBe(true);
    expect(hasLockedDescendant(tree, 'empty-unlocked-folder')).toBe(false);
    expect(hasLockedDescendant(tree, 'unlocked-root')).toBe(false);
  });

  it('marks locked items, children of locked folders, and folders with locked descendants as protected', () => {
    expect(isLayerProtectedFromDelete(tree, 'locked-root')).toBe(true);
    expect(isLayerProtectedFromDelete(tree, 'locked-folder')).toBe(true);
    expect(isLayerProtectedFromDelete(tree, 'child-in-locked-folder')).toBe(true);
    expect(isLayerProtectedFromDelete(tree, 'grandchild-in-locked')).toBe(true);
    expect(isLayerProtectedFromDelete(tree, 'unlocked-folder')).toBe(true);
    expect(isLayerProtectedFromDelete(tree, 'unlocked-root')).toBe(false);
    expect(isLayerProtectedFromDelete(tree, 'unlocked-child')).toBe(false);
    expect(isLayerProtectedFromDelete(tree, 'empty-unlocked-folder')).toBe(false);
  });

  it('strictly blocks multi-selection when ANY selected item is lock-protected', () => {
    expect(areDeleteTargetsBlockedByLock(tree, ['unlocked-root', 'locked-root'], 'unlocked-root')).toBe(true);
    expect(areDeleteTargetsBlockedByLock(tree, ['unlocked-root', 'unlocked-folder'], 'unlocked-root')).toBe(true);
    expect(areDeleteTargetsBlockedByLock(tree, ['unlocked-root', 'child-in-locked-folder'], 'unlocked-root')).toBe(true);
    expect(areDeleteTargetsBlockedByLock(tree, ['unlocked-root', 'empty-unlocked-folder'], 'unlocked-root')).toBe(false);
  });

  it('distinguishes group vs layer lock reasons for delete toasts', () => {
    expect(hasLockedAncestor(tree, 'child-in-locked-folder')).toBe(true);
    expect(hasLockedAncestor(tree, 'grandchild-in-locked')).toBe(true);
    expect(hasLockedAncestor(tree, 'locked-folder')).toBe(false);
    expect(hasLockedAncestor(tree, 'locked-root')).toBe(false);

    // Locked groups and items inside locked groups -> 'group'
    expect(getDeleteLockReason(tree, ['locked-folder'])).toBe('group');
    expect(getDeleteLockReason(tree, ['locked-frame-folder'])).toBe('group');
    expect(getDeleteLockReason(tree, ['child-in-locked-folder'])).toBe('group');
    expect(getDeleteLockReason(tree, ['nested-folder'])).toBe('group');
    expect(getDeleteLockReason(tree, ['grandchild-in-locked'])).toBe('group');
    expect(getDeleteLockReason(tree, ['locked-child-in-locked-folder'])).toBe('group');
    expect(getDeleteLockReason(tree, ['outer-unlocked-folder'])).toBe('group');

    // Locked standalone layers or unlocked folder containing a locked non-group layer -> 'layer'
    expect(getDeleteLockReason(tree, ['locked-root'])).toBe('layer');
    expect(getDeleteLockReason(tree, ['locked-child'])).toBe('layer');
    expect(getDeleteLockReason(tree, ['unlocked-folder'])).toBe('layer');

    // Multi-selection combinations
    expect(getDeleteLockReason(tree, ['unlocked-root', 'locked-folder'], 'unlocked-root')).toBe('group');
    expect(getDeleteLockReason(tree, ['unlocked-root', 'child-in-locked-folder'], 'unlocked-root')).toBe('group');
    expect(getDeleteLockReason(tree, ['locked-root', 'locked-folder'], 'locked-root')).toBe('group');
    expect(getDeleteLockReason(tree, ['unlocked-root', 'locked-root'], 'unlocked-root')).toBe('layer');
    expect(getDeleteLockReason(tree, ['unlocked-root', 'empty-unlocked-folder'], 'unlocked-root')).toBeNull();

    // Unlocked items -> null
    expect(getDeleteLockReason(tree, ['unlocked-root'])).toBeNull();
    expect(getDeleteLockReason(tree, ['unlocked-child'])).toBeNull();
    expect(getDeleteLockReason(tree, ['empty-unlocked-folder'])).toBeNull();

    // Effective lock reason (used by clear / mask-delete; checks self + ancestors only)
    expect(getEffectiveLockReason(tree, 'locked-folder')).toBe('group');
    expect(getEffectiveLockReason(tree, 'locked-frame-folder')).toBe('group');
    expect(getEffectiveLockReason(tree, 'child-in-locked-folder')).toBe('group');
    expect(getEffectiveLockReason(tree, 'nested-folder')).toBe('group');
    expect(getEffectiveLockReason(tree, 'grandchild-in-locked')).toBe('group');
    expect(getEffectiveLockReason(tree, 'locked-child-in-locked-folder')).toBe('group');
    expect(getEffectiveLockReason(tree, 'locked-root')).toBe('layer');
    expect(getEffectiveLockReason(tree, 'locked-child')).toBe('layer');
    expect(getEffectiveLockReason(tree, 'unlocked-folder')).toBeNull();
    expect(getEffectiveLockReason(tree, 'outer-unlocked-folder')).toBeNull();
    expect(getEffectiveLockReason(tree, 'unlocked-root')).toBeNull();
  });

  it('computeBatchDeleteLayers refuses to delete locked layers, children of locked folders, folders with locked children, or mixed selections', () => {
    for (const blockedTargets of [
      ['locked-root'],
      ['locked-folder'],
      ['child-in-locked-folder'],
      ['grandchild-in-locked'],
      ['unlocked-folder'],
      ['unlocked-root', 'locked-root'],
      ['unlocked-root', 'unlocked-folder'],
    ]) {
      const res = computeBatchDeleteLayers(tree, blockedTargets, blockedTargets[0]);
      expect(res.deletedIds).toEqual([]);
      expect(res.nextLayers).toBe(tree);
    }
  });

  it('computeBatchDeleteLayers still deletes unlocked items and supports ignoreLocks for remote sync', () => {
    const unlockedRes = computeBatchDeleteLayers(tree, ['unlocked-root'], 'unlocked-root');
    expect(unlockedRes.deletedIds).toEqual(['unlocked-root']);
    expect(unlockedRes.nextLayers.some((l) => l.id === 'unlocked-root')).toBe(false);

    const remoteRes = computeBatchDeleteLayers(tree, ['locked-root'], 'locked-root', {
      ignoreLocks: true,
    });
    expect(remoteRes.deletedIds).toEqual(['locked-root']);
    expect(remoteRes.nextLayers.some((l) => l.id === 'locked-root')).toBe(false);
  });

  it('exposes customizable layer.delete shortcut defaulting to Shift+Delete', () => {
    const cmd = DEFAULT_COMMANDS.find((c) => c.id === 'layer.delete');
    expect(cmd).toBeDefined();
    expect(cmd?.category).toBe('Layer');
    expect(cmd?.defaultShortcut).toBe('Shift+Delete');

    const mgr = new ShortcutManager(DEFAULT_COMMANDS);
    const defaultMatched = mgr.matchEvent({
      key: 'Delete',
      code: 'Delete',
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      metaKey: false,
    });
    expect(defaultMatched?.id).toBe('layer.delete');

    mgr.setOverrides({ 'layer.delete': 'Ctrl+Shift+Delete' });
    const matched = mgr.matchEvent({
      key: 'Delete',
      code: 'Delete',
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
    });
    expect(matched?.id).toBe('layer.delete');
  });
});
