import { BrushPresetId } from '../types/editor';
import { createStore } from './createStore';
import {
  ActiveDecorationSubToolTab,
  ActiveSubToolGroupTab,
  BrushGroupOverridesMap,
  BuiltinGroupOrdersMap,
  BuiltinTargetGroupId,
  CustomSubToolGroup,
  SubToolGroupIconId,
  SubToolGroupScope,
  createSubToolGroupId,
  getFactoryGroupIdForBrush,
  isBuiltinTargetGroupId,
  isDecorationCustomGroup,
  loadSubToolGroupsState,
  normalizeBrushIdForGroup,
  saveSubToolGroupsState,
} from '../utils/subToolGroups';
import { t } from '../i18n';

export interface SubToolGroupStoreState {
  groups: CustomSubToolGroup[];
  activeTab: ActiveSubToolGroupTab;
  activeDecorationTab: ActiveDecorationSubToolTab;
  brushGroupOverrides: BrushGroupOverridesMap;
  builtinGroupOrders: BuiltinGroupOrdersMap;
}

const createInitialSubToolGroupState = (): SubToolGroupStoreState => {
  const loaded = loadSubToolGroupsState();
  return {
    groups: loaded.groups,
    activeTab: loaded.activeTab,
    activeDecorationTab: loaded.activeDecorationTab ?? 'all',
    brushGroupOverrides: loaded.brushGroupOverrides ?? {},
    builtinGroupOrders: loaded.builtinGroupOrders ?? {},
  };
};

export const useSubToolGroupStore = createStore<SubToolGroupStoreState>(
  createInitialSubToolGroupState
);

function persistCurrentState(): void {
  const s = useSubToolGroupStore.getState();
  saveSubToolGroupsState({
    version: 1,
    groups: s.groups,
    activeTab: s.activeTab,
    activeDecorationTab: s.activeDecorationTab,
    brushGroupOverrides: s.brushGroupOverrides,
    builtinGroupOrders: s.builtinGroupOrders,
  });
}

function stripBrushFromBuiltinOrders(
  orders: BuiltinGroupOrdersMap,
  normBrushId: BrushPresetId,
  keepGroupId?: BuiltinTargetGroupId
): BuiltinGroupOrdersMap {
  let mutated = false;
  const next: BuiltinGroupOrdersMap = { ...orders };
  for (const [gid, list] of Object.entries(orders) as Array<
    [BuiltinTargetGroupId, BrushPresetId[] | undefined]
  >) {
    if (!list || gid === keepGroupId) continue;
    const filtered = list.filter((id) => id !== normBrushId);
    if (filtered.length !== list.length) {
      mutated = true;
      if (filtered.length > 0) next[gid] = filtered;
      else delete next[gid];
    }
  }
  return mutated ? next : orders;
}

function stripBrushFromCustomGroups(
  groups: CustomSubToolGroup[],
  normBrushId: BrushPresetId,
  keepGroupId?: string
): CustomSubToolGroup[] {
  return groups.map((g) => {
    if (g.id === keepGroupId) return g;
    const brushIds = Array.isArray(g.brushIds) ? g.brushIds : [];
    const filtered = brushIds.filter((id) => id !== normBrushId);
    if (filtered.length === brushIds.length) return g;
    return {
      ...g,
      brushIds: filtered,
      lastActiveBrushId:
        g.lastActiveBrushId && filtered.includes(g.lastActiveBrushId)
          ? g.lastActiveBrushId
          : filtered[0],
    };
  });
}

export const subToolGroupStoreActions = {
  setActiveTab(tab: ActiveSubToolGroupTab): void {
    const resolvedTab: ActiveSubToolGroupTab = tab === 'texture-fx' ? 'brush' : tab;
    useSubToolGroupStore.setState({ activeTab: resolvedTab });
    persistCurrentState();
  },

  setActiveDecorationTab(tab: ActiveDecorationSubToolTab): void {
    useSubToolGroupStore.setState({ activeDecorationTab: tab });
    persistCurrentState();
  },

  createGroup(options: {
    name?: string;
    color?: string | null;
    icon?: SubToolGroupIconId;
    toolScope?: SubToolGroupScope;
    initialBrushIds?: BrushPresetId[];
    selectTab?: boolean;
  } = {}): CustomSubToolGroup {
    const prev = useSubToolGroupStore.getState();
    const isDecoScope = options.toolScope === 'decoration';
    const sameScopeCount = prev.groups.filter((g) =>
      isDecoScope ? isDecorationCustomGroup(g) : !isDecorationCustomGroup(g)
    ).length;
    const cleanName =
      options.name && options.name.trim().length > 0
        ? options.name.trim().slice(0, 32)
        : t('Custom Group {n}', { n: sameScopeCount + 1 });

    const initialClean: BrushPresetId[] = [];
    const initialSet = new Set<string>();
    for (const rawId of options.initialBrushIds ?? []) {
      const norm = normalizeBrushIdForGroup(rawId);
      if (norm && !initialSet.has(norm)) {
        initialSet.add(norm);
        initialClean.push(norm);
      }
    }

    const newGroup: CustomSubToolGroup = {
      id: createSubToolGroupId(),
      name: cleanName,
      color: options.color ?? null,
      icon: options.icon ?? 'folder',
      ...(isDecoScope ? { toolScope: 'decoration' as const } : {}),
      brushIds: initialClean,
      lastActiveBrushId: initialClean[0],
      createdAt: Date.now(),
    };

    let nextOverrides = prev.brushGroupOverrides;
    let nextBuiltinOrders = prev.builtinGroupOrders;
    let updatedExisting = prev.groups;

    if (initialSet.size > 0) {
      nextOverrides = { ...prev.brushGroupOverrides };
      for (const id of initialClean) {
        delete nextOverrides[id];
        nextBuiltinOrders = stripBrushFromBuiltinOrders(nextBuiltinOrders, id);
        updatedExisting = stripBrushFromCustomGroups(updatedExisting, id);
      }
    }

    useSubToolGroupStore.setState({
      groups: [...updatedExisting, newGroup],
      activeTab: !isDecoScope && options.selectTab !== false ? newGroup.id : prev.activeTab,
      activeDecorationTab:
        isDecoScope && options.selectTab !== false ? newGroup.id : prev.activeDecorationTab,
      brushGroupOverrides: nextOverrides,
      builtinGroupOrders: nextBuiltinOrders,
    });
    persistCurrentState();
    return newGroup;
  },

  renameGroup(groupId: string, newName: string): void {
    const trimmed = newName.trim().slice(0, 32);
    if (!trimmed) return;
    useSubToolGroupStore.setState((prev) => ({
      groups: prev.groups.map((g) => (g.id === groupId ? { ...g, name: trimmed } : g)),
    }));
    persistCurrentState();
  },

  updateGroupAppearance(
    groupId: string,
    patch: { color?: string | null; icon?: SubToolGroupIconId }
  ): void {
    useSubToolGroupStore.setState((prev) => ({
      groups: prev.groups.map((g) => (g.id === groupId ? { ...g, ...patch } : g)),
    }));
    persistCurrentState();
  },

  deleteGroup(groupId: string): void {
    useSubToolGroupStore.setState((prev) => {
      const groups = prev.groups.filter((g) => g.id !== groupId);
      const activeTab = prev.activeTab === groupId ? 'all' : prev.activeTab;
      const activeDecorationTab =
        prev.activeDecorationTab === groupId ? 'all' : prev.activeDecorationTab;
      return { groups, activeTab, activeDecorationTab };
    });
    persistCurrentState();
  },

  moveGroup(groupId: string, direction: -1 | 1): void {
    useSubToolGroupStore.setState((prev) => {
      const idx = prev.groups.findIndex((g) => g.id === groupId);
      if (idx < 0) return prev;
      const targetScope = isDecorationCustomGroup(prev.groups[idx]);
      let swapIdx = idx + direction;
      while (
        swapIdx >= 0 &&
        swapIdx < prev.groups.length &&
        isDecorationCustomGroup(prev.groups[swapIdx]) !== targetScope
      ) {
        swapIdx += direction;
      }
      if (swapIdx < 0 || swapIdx >= prev.groups.length) return prev;
      const copy = [...prev.groups];
      const [moved] = copy.splice(idx, 1);
      copy.splice(swapIdx, 0, moved);
      return { groups: copy };
    });
    persistCurrentState();
  },

  reorderGroup(draggedGroupId: string, targetGroupId: string): void {
    if (!draggedGroupId || !targetGroupId || draggedGroupId === targetGroupId) return;
    useSubToolGroupStore.setState((prev) => {
      const fromIdx = prev.groups.findIndex((g) => g.id === draggedGroupId);
      const toIdx = prev.groups.findIndex((g) => g.id === targetGroupId);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const copy = [...prev.groups];
      const [moved] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, moved);
      return { groups: copy };
    });
    persistCurrentState();
  },

  /**
   * Moves ANY brush (built-in or custom) into ANY target group — whether a user Custom SubTool Group
   * OR a built-in group ('pen', 'sketch', 'brush', 'blend', 'natural-paint', 'custom').
   */
  moveBrushToGroup(
    presetId: BrushPresetId,
    targetGroupId: string,
    insertIndex?: number,
    existingTargetOrder?: readonly BrushPresetId[]
  ): boolean {
    const norm = normalizeBrushIdForGroup(presetId);
    if (!norm) return false;
    const resolvedTargetGroupId = targetGroupId === 'texture-fx' ? 'brush' : targetGroupId;
    const state = useSubToolGroupStore.getState();

    // Case 1: Target is a built-in / Imported group
    if (isBuiltinTargetGroupId(resolvedTargetGroupId)) {
      const nextGroups = stripBrushFromCustomGroups(state.groups, norm);
      const nextOverrides: BrushGroupOverridesMap = { ...state.brushGroupOverrides };
      const factoryGroup = getFactoryGroupIdForBrush(norm);
      if (resolvedTargetGroupId === factoryGroup) {
        delete nextOverrides[norm];
      } else {
        nextOverrides[norm] = resolvedTargetGroupId;
      }

      let nextBuiltinOrders = stripBrushFromBuiltinOrders(
        state.builtinGroupOrders,
        norm,
        resolvedTargetGroupId
      );
      const baseList = existingTargetOrder
        ? existingTargetOrder
            .map((id) => normalizeBrushIdForGroup(id))
            .filter((id): id is BrushPresetId => Boolean(id && id !== norm))
        : (nextBuiltinOrders[resolvedTargetGroupId] ?? []).filter((id) => id !== norm);

      if (insertIndex !== undefined && Number.isFinite(insertIndex)) {
        const clamped = Math.max(0, Math.min(baseList.length, Math.round(insertIndex)));
        baseList.splice(clamped, 0, norm);
        nextBuiltinOrders = { ...nextBuiltinOrders, [resolvedTargetGroupId]: baseList };
      } else if (existingTargetOrder || nextBuiltinOrders[resolvedTargetGroupId]) {
        baseList.push(norm);
        nextBuiltinOrders = { ...nextBuiltinOrders, [resolvedTargetGroupId]: baseList };
      }

      useSubToolGroupStore.setState({
        groups: nextGroups,
        brushGroupOverrides: nextOverrides,
        builtinGroupOrders: nextBuiltinOrders,
      });
      persistCurrentState();
      return true;
    }

    // Case 2: Target is a Custom SubTool Group
    if (!state.groups.some((g) => g.id === targetGroupId)) return false;

    const nextOverrides: BrushGroupOverridesMap = { ...state.brushGroupOverrides };
    delete nextOverrides[norm];
    const nextBuiltinOrders = stripBrushFromBuiltinOrders(state.builtinGroupOrders, norm);

    const nextGroups = state.groups.map((g) => {
      const brushIds = Array.isArray(g.brushIds) ? g.brushIds : [];
      const without = brushIds.filter((id) => id !== norm);
      if (g.id !== targetGroupId) {
        if (without.length === brushIds.length) return g;
        return {
          ...g,
          brushIds: without,
          lastActiveBrushId:
            g.lastActiveBrushId && without.includes(g.lastActiveBrushId)
              ? g.lastActiveBrushId
              : without[0],
        };
      }
      const nextIds = [...without];
      if (insertIndex !== undefined && Number.isFinite(insertIndex)) {
        const clamped = Math.max(0, Math.min(nextIds.length, Math.round(insertIndex)));
        nextIds.splice(clamped, 0, norm);
      } else {
        nextIds.push(norm);
      }
      return {
        ...g,
        brushIds: nextIds,
        lastActiveBrushId: g.lastActiveBrushId ?? norm,
      };
    });

    useSubToolGroupStore.setState({
      groups: nextGroups,
      brushGroupOverrides: nextOverrides,
      builtinGroupOrders: nextBuiltinOrders,
    });
    persistCurrentState();
    return true;
  },

  /**
   * Moves & places `draggedBrushId` right before or after `targetBrushId` inside ANY group
   * (custom SubTool group OR built-in / Imported section).
   */
  reorderBrushInGroup(
    groupId: string,
    draggedBrushId: BrushPresetId,
    targetBrushId: BrushPresetId,
    position?: 'before' | 'after',
    visibleGroupBrushIds?: readonly BrushPresetId[]
  ): void {
    const fromId = normalizeBrushIdForGroup(draggedBrushId);
    const toId = normalizeBrushIdForGroup(targetBrushId);
    if (!fromId || !toId || fromId === toId) return;

    const state = useSubToolGroupStore.getState();

    // Case 1: Built-in / Imported group
    if (isBuiltinTargetGroupId(groupId)) {
      const currentOrder = (visibleGroupBrushIds ?? state.builtinGroupOrders[groupId] ?? [])
        .map((id) => normalizeBrushIdForGroup(id))
        .filter((id): id is BrushPresetId => Boolean(id));
      const origFromIdx = currentOrder.indexOf(fromId);
      const origToIdx = currentOrder.indexOf(toId);
      const without = currentOrder.filter((id) => id !== fromId);
      const adjustedToIdx = without.indexOf(toId);
      let insertIdx: number;
      if (adjustedToIdx < 0) {
        insertIdx = without.length;
      } else if (position === 'before') {
        insertIdx = adjustedToIdx;
      } else if (position === 'after') {
        insertIdx = adjustedToIdx + 1;
      } else {
        insertIdx = origFromIdx >= 0 && origFromIdx < origToIdx ? adjustedToIdx + 1 : adjustedToIdx;
      }
      subToolGroupStoreActions.moveBrushToGroup(fromId, groupId, insertIdx, currentOrder);
      return;
    }

    // Case 2: Custom group
    const targetGroup = state.groups.find((g) => g.id === groupId);
    if (!targetGroup || !Array.isArray(targetGroup.brushIds)) return;
    const origFromIdx = targetGroup.brushIds.indexOf(fromId);
    const origToIdx = targetGroup.brushIds.indexOf(toId);
    if (origToIdx < 0) return;

    const without = targetGroup.brushIds.filter((id) => id !== fromId);
    const adjustedToIdx = without.indexOf(toId);
    let insertIdx: number;
    if (adjustedToIdx < 0) {
      insertIdx = without.length;
    } else if (position === 'before') {
      insertIdx = adjustedToIdx;
    } else if (position === 'after') {
      insertIdx = adjustedToIdx + 1;
    } else {
      insertIdx = origFromIdx >= 0 && origFromIdx < origToIdx ? adjustedToIdx + 1 : adjustedToIdx;
    }

    subToolGroupStoreActions.moveBrushToGroup(fromId, groupId, insertIdx);
  },

  /**
   * Removes a brush from all custom groups AND clears any built-in group override,
   * returning it to its original factory section (or cleaning up on brush deletion).
   */
  removeBrushFromAllGroups(presetId: BrushPresetId): boolean {
    const norm = normalizeBrushIdForGroup(presetId);
    if (!norm) return false;
    const prev = useSubToolGroupStore.getState();

    let changed = false;
    const nextGroups = prev.groups.map((g) => {
      const brushIds = Array.isArray(g.brushIds) ? g.brushIds : [];
      const filtered = brushIds.filter((id) => id !== norm && id !== presetId);
      if (filtered.length === brushIds.length) return g;
      changed = true;
      return {
        ...g,
        brushIds: filtered,
        lastActiveBrushId:
          g.lastActiveBrushId && filtered.includes(g.lastActiveBrushId)
            ? g.lastActiveBrushId
            : filtered[0],
      };
    });

    const nextOverrides = { ...prev.brushGroupOverrides };
    if (Object.prototype.hasOwnProperty.call(nextOverrides, norm)) {
      delete nextOverrides[norm];
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(nextOverrides, presetId)) {
      delete nextOverrides[presetId];
      changed = true;
    }

    const nextOrders = stripBrushFromBuiltinOrders(prev.builtinGroupOrders, norm);
    if (nextOrders !== prev.builtinGroupOrders) {
      changed = true;
    }

    if (changed) {
      useSubToolGroupStore.setState({
        groups: nextGroups,
        brushGroupOverrides: nextOverrides,
        builtinGroupOrders: nextOrders,
      });
      persistCurrentState();
    }
    return changed;
  },

  recordActiveBrush(presetId: BrushPresetId): void {
    const norm = normalizeBrushIdForGroup(presetId);
    if (!norm) return;
    const state = useSubToolGroupStore.getState();
    const owner = state.groups.find((g) => Array.isArray(g.brushIds) && g.brushIds.includes(norm));
    if (!owner || owner.lastActiveBrushId === norm) return;
    useSubToolGroupStore.setState({
      groups: state.groups.map((g) =>
        g.id === owner.id ? { ...g, lastActiveBrushId: norm } : g
      ),
    });
    persistCurrentState();
  },

  reloadFromStorage(): void {
    const loaded = loadSubToolGroupsState();
    useSubToolGroupStore.setState({
      groups: loaded.groups,
      activeTab: loaded.activeTab,
      activeDecorationTab: loaded.activeDecorationTab ?? 'all',
      brushGroupOverrides: loaded.brushGroupOverrides ?? {},
      builtinGroupOrders: loaded.builtinGroupOrders ?? {},
    });
  },

  resetAllGroups(): void {
    useSubToolGroupStore.setState({
      groups: [],
      activeTab: 'all',
      activeDecorationTab: 'all',
      brushGroupOverrides: {},
      builtinGroupOrders: {},
    });
    persistCurrentState();
  },
};
