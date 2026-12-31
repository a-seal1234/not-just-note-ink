import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDocumentLifecycle } from '../../components/DocumentLifecycleManager';
import { useCollabSync } from '../../hooks/useCollabSync';
import type { UseMultiplayerProps } from '../../hooks/useMultiplayer';
import { recoveryService } from '../../services/recoveryService';
import { documentStoreActions, getDocumentEditCount, useDocumentStore } from '../../stores';
import type { DocumentTab, LayerItem } from '../../types/editor';
import type { StrokeFinishMessage } from '../../types/multiplayer';
import {
  nativeRasterizeVectorLayer,
  runSerializedNativeCollabOp,
  whenNativeCollabOpsIdle,
} from '../nativeEngineBridge';

const save = vi.hoisted(() => vi.fn());
const remote = vi.hoisted(() => ({
  props: null as unknown,
  isHost: false,
  pixelsChanged: null as null | ((event: { docId: string; layerIds: string[] }) => void),
}));

vi.mock('../../hooks/useMultiplayer', () => ({
  useMultiplayer: (props: unknown) => {
    remote.props = props;
    return { hasPendingTilesForLayer: () => false, peers: [], myPeer: { id: 'me' }, isHost: remote.isHost, connectionStatus: 'connected' };
  },
}));
vi.mock('../recentDocumentsManager', () => ({ saveRecentDocument: vi.fn(async () => undefined) }));
vi.mock('../saveManager', async (original) => ({
  ...(await original<object>()),
  promptSaveAs: save,
}));
vi.mock('../nativeEngineBridge', async (original) => ({
  ...(await original<object>()),
  isNativeCanvasActive: () => true,
  syncNativeDocumentMeta: vi.fn(async () => undefined),
  nativeRasterizeVectorLayer: vi.fn(async () => undefined),
  setNativeCollabPointsEnabled: vi.fn(async () => undefined),
  subscribeNativeDocPixelsChanged: (listener: typeof remote.pixelsChanged) => {
    remote.pixelsChanged = listener;
    return () => (remote.pixelsChanged = null);
  },
  saveNativeInkDocument: save,
  saveNativeInkDocumentIncremental: save,
}));

const own = { name: 'own.ink', path: '/art/own.ink', extension: '.ink' };
const size = { width: 100, height: 100, dpi: 300 };
const layer = { id: 'v', name: 'V', type: 'vector', visible: true, opacity: 1, vectorStrokes: [] } as unknown as LayerItem;

function open(id: string, savedFileInfo: typeof own | null, isDirty: boolean) {
  const tab = { id, name: 'own.ink', dimensions: size, colorMode: 'color', layers: [layer], savedFileInfo, isDirty };
  documentStoreActions.commitDocumentState({
    documents: [tab as unknown as DocumentTab],
    activeDocumentId: id,
    savedFileInfo,
  });
}

/** Runs a hook once and returns what it gave. */
function run<T>(hook: () => T): T {
  let result!: T;
  function Harness() {
    result = hook();
    return null;
  }
  renderToStaticMarkup(<Harness />);
  return result;
}

/** Every callback that a test does not look at does nothing. */
const withDefaults = <T extends object>(params: Partial<T>) =>
  new Proxy(params, {
    get: (target, key) => (key in target ? target[key as keyof T] : vi.fn()),
  }) as T;

const tab = () => useDocumentStore.getState().documents[0];

beforeEach(() => {
  useDocumentStore.reset();
  save.mockReset();
  remote.isHost = false;
  vi.restoreAllMocks();
});

describe('Edits that arrive while a file is saved', () => {
  const paths = ['handleSave', 'handleSaveAs', 'handleSaveIncremental'] as const;

  it.each(paths)('%s keeps the document unsaved when one did, and only then', async (path) => {
    const markClean = vi.spyOn(recoveryService, 'markCleanSaved').mockResolvedValue(undefined);
    open('doc', own, true);
    type Params = Parameters<typeof useDocumentLifecycle>[0];
    const lifecycle = run(() =>
      useDocumentLifecycle(withDefaults<Params>({ layers: [layer], activeLayer: layer, activeLayerId: 'v' }))
    );
    save.mockImplementationOnce(async () => {
      documentStoreActions.markDocumentDirty('doc', true);
      return { ...own, bytesWritten: 1 };
    });
    await lifecycle[path]();
    expect(save).toHaveBeenCalledTimes(1);
    expect(tab().isDirty).toBe(true);
    expect(markClean).not.toHaveBeenCalled();

    save.mockResolvedValueOnce({ ...own, bytesWritten: 1 });
    await lifecycle[path]();
    expect(save).toHaveBeenCalledTimes(2);
    expect(tab().isDirty).toBe(false);
    expect(markClean).toHaveBeenCalledWith('doc');
  });
});

describe('Files of shared sessions', () => {
  const params = withDefaults<Parameters<typeof useCollabSync>[0]>({
    dimensions: size,
    colorMode: 'color',
    layers: [layer],
    activeLayerId: 'v',
    selectedLayerIds: [],
    perspectiveRuler: null,
    straightRuler: null,
    animationTimeline: null,
    viewportRef: undefined,
    navigation: undefined,
    pushHistoryStepRef: { current: null },
    selectiveUndoRef: { current: () => ({ layerId: 'v' }) },
  });
  const session = () => {
    run(() => useCollabSync(params));
    return remote.props as Required<UseMultiplayerProps>;
  };
  const receive = (on: Required<UseMultiplayerProps>, isReconnect: boolean) =>
    on.onRemoteDocSync(size, 'color', [], undefined, 'Room', null, null, null, isReconnect);
  const join = (isReconnect: boolean) => receive(session(), isReconnect);
  /** A guest in a session whose document has this file and state. */
  const joined = (savedFileInfo: typeof own | null, isDirty: boolean) => {
    vi.stubGlobal('requestAnimationFrame', vi.fn());
    const on = session();
    receive(on, false);
    vi.unstubAllGlobals();
    const { id } = tab();
    open(id, savedFileInfo, isDirty);
    return { on, id };
  };

  it('does not give the own file of a guest to the session that they join', () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn());
    open('doc', own, false);
    join(false);
    expect(useDocumentStore.getState().activeDocumentId).toMatch(/^doc-collab-/);
    expect(useDocumentStore.getState().savedFileInfo).toBeNull();
    expect(tab().isDirty).toBeFalsy();
    vi.unstubAllGlobals();
  });

  it.each([
    ['saved', own, false, true],
    ['never saved', null, false, false],
    ['never saved but drawn on', null, true, true],
  ])('a session that was %s comes back after a lost connection', (_, file, before, after) => {
    const { on, id } = joined(file, before);
    receive(on, true);
    expect(useDocumentStore.getState().activeDocumentId).toBe(id);
    expect(useDocumentStore.getState().savedFileInfo).toEqual(file);
    expect(tab().isDirty).toBe(after);
  });

  it('does not give a session the file of another tab that is active when the room sends it all', () => {
    open('doc', own, false);
    remote.isHost = true;
    const host = session();
    open('other', { ...own, path: '/art/other.ink' }, false);
    receive(host, true);
    expect(useDocumentStore.getState().savedFileInfo).toBeNull();
    expect(tab().savedFileInfo).toBeUndefined();
    expect(tab().isDirty).toBe(true);
  });

  it.each([
    ['saved', own, false, true],
    ['drawn on', null, true, true],
    ['only looked at', null, false, false],
  ])('a session that was %s comes back while another tab is active', (_, file, before, after) => {
    const { on } = joined(file, before);
    documentStoreActions.setDocuments((tabs) => [...tabs, { ...tabs[0], id: 'other', isDirty: false }]);
    documentStoreActions.commitDocumentState({ activeDocumentId: 'other', savedFileInfo: own });
    receive(on, true);
    expect(useDocumentStore.getState().savedFileInfo).toBeNull();
    expect(tab().isDirty).toBe(after);
  });

  it('does not give a new session the file of the one before it', () => {
    open('doc-collab-1', own, false);
    join(true);
    expect(useDocumentStore.getState().savedFileInfo).toBeNull();
  });

  it('counts a changed timeline of others, but not the frame they look at', async () => {
    const timeline = { enabled: true, fps: 12, totalFrames: 5, currentFrame: 0, isPlaying: false, cels: [] };
    open('doc', own, false);
    documentStoreActions.setAnimationTimeline(timeline as never);
    const on = session();
    on.onRemoteAnimationSync({ ...timeline, currentFrame: 3 } as never);
    await new Promise((resolve) => setTimeout(resolve));
    expect(useDocumentStore.getState().animationTimeline?.currentFrame).toBe(3);
    expect(tab().isDirty).toBe(false);
    on.onRemoteAnimationSync({ ...timeline, currentFrame: 3, totalFrames: 6 } as never);
    await vi.waitFor(() => expect(tab().isDirty).toBe(true));
  });

  it('counts the drawing that the room sends again while a save runs', () => {
    const { on, id } = joined(own, false);
    const before = getDocumentEditCount(id);
    receive(on, true);
    expect(getDocumentEditCount(id)).toBeGreaterThan(before);
  });

  it('counts the drawing that the room sends once more when the engine has it', async () => {
    const { on, id } = joined(null, false);
    await whenNativeCollabOpsIdle();
    let finish!: () => void;
    void runSerializedNativeCollabOp(() => new Promise<void>((resolve) => (finish = resolve)));
    receive(on, true);
    // A first save that starts and ends while the engine is still loading
    const atSaveStart = getDocumentEditCount(id);
    open(id, own, false);
    await new Promise((resolve) => setTimeout(resolve));
    expect(getDocumentEditCount(id)).toBe(atSaveStart);
    finish();
    await vi.waitFor(() => expect(tab().isDirty).toBe(true));
    expect(getDocumentEditCount(id)).toBeGreaterThan(atSaveStart);
  });

  it('marks what others draw for a host who never saved, also after the room sent it all again', async () => {
    open('doc', null, false);
    remote.isHost = true;
    join(true);
    expect(tab().isDirty).toBe(true);
    documentStoreActions.markDocumentDirty(tab().id, false);
    session().onRemoteStraightRuler(null);
    await vi.waitFor(() => expect(tab().isDirty).toBe(true));
  });

  it('counts a canvas size from others when all layers are drawn', async () => {
    open('doc', own, false);
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    run(() => useCollabSync(withDefaults({ ...params, resizeCanvas: () => ({ finished }) })));
    (remote.props as Required<UseMultiplayerProps>).onRemoteCanvasResize(size, {} as never);
    await new Promise((resolve) => setTimeout(resolve));
    expect(tab().isDirty).toBe(false);
    finish();
    await vi.waitFor(() => expect(tab().isDirty).toBe(true));
  });

  it('a host keeps the own file when the room sends the whole drawing after a lost connection', () => {
    open('doc', own, false);
    remote.isHost = true;
    join(true);
    expect(useDocumentStore.getState().activeDocumentId).toMatch(/^doc-collab-/);
    expect(useDocumentStore.getState().savedFileInfo).toEqual(own);
    expect(tab().savedFileInfo).toEqual(own);
    expect(tab().isDirty).toBe(true);
  });

  it.each(['a vector stroke', 'a canvas size', 'an undone stroke'])(
    '%s from others marks its own document when another tab is active by then',
    async (edit) => {
      open('doc', own, false);
      let finish!: (value?: unknown) => void;
      const wait = new Promise<never>((resolve) => (finish = resolve as typeof finish));
      vi.mocked(nativeRasterizeVectorLayer).mockReturnValueOnce(wait);
      run(() =>
        useCollabSync(
          withDefaults({
            ...params,
            resizeCanvas: () => ({ finished: wait }),
            selectiveUndoRef: { current: () => wait } as never,
          })
        )
      );
      const on = remote.props as Required<UseMultiplayerProps>;
      if (edit === 'a vector stroke') on.onRemoteStrokeFinish(stroke as unknown as StrokeFinishMessage);
      else if (edit === 'a canvas size') on.onRemoteCanvasResize(size, {} as never);
      else on.onRemoteSelectiveUndo('s', 'p');

      documentStoreActions.setDocuments((tabs) => [...tabs, { ...tabs[0], id: 'other' }]);
      documentStoreActions.setActiveDocumentId('other');
      finish({ layerId: 'v' });
      await vi.waitFor(() => expect(tab().isDirty).toBe(true));
      expect(useDocumentStore.getState().documents[1].isDirty).toBe(false);
      vi.mocked(nativeRasterizeVectorLayer).mockReset().mockResolvedValue(undefined as never);
    }
  );

  it('looks at the file of the session, not at the one of the active tab', async () => {
    open('doc-collab-1', own, false);
    session().onRemoteStraightRuler(null);
    documentStoreActions.setDocuments((tabs) => [...tabs, { ...tabs[0], id: 'other' }]);
    documentStoreActions.commitDocumentState({ activeDocumentId: 'other', savedFileInfo: null });
    await vi.waitFor(() => expect(tab().isDirty).toBe(true));
  });

  const stroke = { strokeId: 's', peerId: 'p', layerId: 'v', vectorStroke: { id: 's', knots: [] } };
  const edits: Array<[string, (on: Required<UseMultiplayerProps>) => void]> = [
    ['a vector stroke', (on) => on.onRemoteStrokeFinish(stroke as unknown as StrokeFinishMessage)],
    ['a layer setting', (on) => on.onRemoteLayerAction({ type: 'LAYER_UPDATE', layerId: 'v', patch: {} } as never)],
    ['the layer order', (on) => on.onRemoteLayerAction({ type: 'LAYER_TREE_SYNC', layers: [] } as never)],
    ['a renamed layer', (on) => on.onRemoteLayerAction({ type: 'LAYER_RENAME', layerId: 'v', newName: 'x' } as never)],
    ['a mask', (on) => on.onRemoteMaskData({ layerId: 'v' } as never)],
    ['a perspective ruler', (on) => on.onRemotePerspectiveRuler(null)],
    ['a straight ruler', (on) => on.onRemoteStraightRuler(null)],
    ['the timeline', (on) => on.onRemoteAnimationSync(null)],
    ['the canvas size', (on) => on.onRemoteCanvasResize(size, {} as never)],
    ['an undone stroke', (on) => on.onRemoteSelectiveUndo('s', 'p')],
  ];

  it.each(edits)('%s from others makes a saved document unsaved', async (_, edit) => {
    open('doc', own, false);
    edit(session());
    await vi.waitFor(() => expect(tab().isDirty).toBe(true));
  });

  it('counts an edit of others only when the engine has it', async () => {
    open('doc', own, false);
    let finish!: () => void;
    void runSerializedNativeCollabOp(() => new Promise<void>((resolve) => (finish = resolve)));
    session().onRemoteStraightRuler(null);
    await Promise.resolve();
    expect(tab().isDirty).toBe(false);
    finish();
    await vi.waitFor(() => expect(tab().isDirty).toBe(true));
  });

  it('follows the engine for pixels of others, and asks no guest who only looks on', async () => {
    const document = Object.assign(new EventTarget(), { nodeType: 9, defaultView: globalThis });
    const container = Object.assign(new EventTarget(), {
      nodeType: 1,
      nodeName: 'DIV',
      tagName: 'DIV',
      ownerDocument: document,
    });
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLIFrameElement', class {});
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const root = createRoot(container as unknown as HTMLElement);
    const Session = () => {
      useCollabSync(params);
      return null;
    };
    await act(async () => root.render(<Session />));

    open('doc', own, false);
    remote.pixelsChanged!({ docId: 'doc', layerIds: ['v'] });
    expect(tab().isDirty).toBe(true);

    // The first save of the guest can be running, so the edit counts all the same
    open('doc-collab-1', null, false);
    const before = getDocumentEditCount('doc-collab-1');
    remote.pixelsChanged!({ docId: 'doc-collab-1', layerIds: ['v'] });
    expect(tab().isDirty).toBe(false);
    expect(getDocumentEditCount('doc-collab-1')).toBe(before + 1);

    await act(async () => root.unmount());
    expect(remote.pixelsChanged).toBeNull();
    vi.unstubAllGlobals();
  });
});
