import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type React from 'react';
import type { LayerItem } from '../../../types/editor';

vi.mock('react', async (importOriginal) =>
  (await import('../../../utils/__tests__/hookRunner')).mockReact(await importOriginal())
);
const font = vi.hoisted(() => ({ loading: null as Promise<void> | null }));
vi.mock('../../../utils/privateFonts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureTextFont: () => font.loading,
}));

import { interactiveToolBridge, toolStoreActions, useDocumentStore, useToolStore } from '../../../stores';
import { renderHook, resetHooks } from '../../../utils/__tests__/hookRunner';
import { DEFAULT_TEXT_SETTINGS } from '../../../utils/textSettings';
import { usePenTool, type UsePenToolParams } from '../usePenTool';
import { useShapeAndFillTools, type UseShapeAndFillToolsParams } from '../useShapeAndFillTools';

const initialTool = useToolStore.getState();
const upsertTextLayer = vi.fn();
let load = () => {};
let layers: LayerItem[] = [];
let activeLayerId = 't';

const render = () =>
  renderHook(() =>
    useShapeAndFillTools({
      dimensions: { width: 100, height: 100, dpi: 300 },
      layers,
      activeLayerId,
      isLayerEffectivelyVisible: () => true,
      getCanvasCoords: () => ({ x: 90, y: 90 }),
      setActiveLayerId: (id: string) => {
        activeLayerId = id;
      },
      upsertTextLayer,
    } as unknown as UseShapeAndFillToolsParams)
  );
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const textLayer = (text: string) =>
  ({ id: 't', type: 'text', locked: false, textData: { ...DEFAULT_TEXT_SETTINGS, text, x: 1, y: 2 } }) as LayerItem;
const editor = () => render().textSession?.settings.text;
const texts = () => upsertTextLayer.mock.calls.map(([data]) => data.text);
const pointer = { preventDefault() {}, pointerId: 1 } as unknown as React.PointerEvent<HTMLElement>;
/** Node removes a capture listener only when the options are an object. */
class TestWindow extends EventTarget {
  removeEventListener(type: string, listener: EventListener, capture?: boolean) {
    super.removeEventListener(type, listener, { capture });
  }
}
const press = (key: string) => {
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};
const startLoading = () => {
  font.loading = new Promise((resolve) => {
    load = resolve;
  });
};

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
  vi.stubGlobal('window', new TestWindow());
  useToolStore.setState({ tool: 'text' });
  useDocumentStore.setState({ activeDocumentId: 'doc' });
  layers = [textLayer('hello')];
  activeLayerId = 'art';
  font.loading = null;
});
afterEach(() => {
  render().handleCancelText();
  render();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useToolStore.setState(initialTool);
  useDocumentStore.reset();
});

it('opens the editor at once when there is no font to load', () => {
  expect(render().openLayerForEditing(layers[0])).toBe(true);
  expect(editor()).toBe('hello');
});

it('opens the editor when the font of a text is loaded', async () => {
  startLoading();
  render().openLayerForEditing(layers[0]);
  await settle();
  expect(editor()).toBeUndefined();
  // A copy of the layer with the same text is still the same text
  layers = [textLayer('hello')];
  render();
  load();
  await settle();
  expect(editor()).toBe('hello');
});

it('opens the editor of a new text when its font is loaded', async () => {
  layers = [];
  startLoading();
  const api = render();
  api.handleShapeFillPointerDown(pointer, { x: 90, y: 90 });
  api.handleShapeFillPointerUp(pointer, { x: 90, y: 90 });
  await settle();
  expect(editor()).toBeUndefined();
  load();
  await settle();
  expect(editor()).toBe('');
});

it('gives a new text the style chosen while its font was loaded', async () => {
  layers = [];
  startLoading();
  render().handleShapeFillPointerDown(pointer, { x: 90, y: 90 });
  render().handleShapeFillPointerUp(pointer, { x: 90, y: 90 });
  toolStoreActions.updateTextSettings({ fontFamily: 'Chosen' });
  load();
  await settle();
  expect(render().textSession?.settings.fontFamily).toBe('Chosen');
  expect(interactiveToolBridge.openText).toEqual({ isNew: true });
});

it('tells other code which text is open', () => {
  const open = () => {
    render();
    return interactiveToolBridge.openText;
  };
  expect(open()).toBeUndefined();
  render().openLayerForEditing(layers[0]);
  const first = open();
  expect(first).toEqual({ isNew: false });
  toolStoreActions.updateTextSettings({ bold: true });
  expect(render().textSession?.settings.bold).toBe(true);
  expect(open()).toBe(first);
  render().openLayerForEditing(layers[0]);
  expect(open()).toBe(first);
  render().openLayerForEditing({ ...layers[0], id: 'u' });
  expect(open()).toBeDefined();
  expect(open()).not.toBe(first);
  const { textsStored } = interactiveToolBridge;
  render().handleConfirmText();
  expect(open()).toBeUndefined();
  expect(interactiveToolBridge.textsStored).toBe(textsStored + 1);
});

it('keeps the pen path while a text opens', () => {
  useToolStore.setState({ tool: 'pen' });
  const pen = () =>
    renderHook(() =>
      usePenTool({
        activeLayer: { id: 'art', type: 'raster' },
        isLayerEffectivelyVisible: () => true,
        zoomRef: { current: 1 },
      } as unknown as UsePenToolParams)
    );
  pen().handlePenPointerDown(pointer, { x: 5, y: 5 });
  pen();
  interactiveToolBridge.cancelTextOpening = () => {};
  press('Delete');
  expect(pen().penSession?.knots).toHaveLength(1);
  interactiveToolBridge.cancelTextOpening = undefined;
  press('Delete');
  expect(pen().penSession).toBeNull();
  resetHooks();
});

it('opens the editor with a substitute when the font takes too long', async () => {
  vi.useFakeTimers();
  startLoading();
  render().openLayerForEditing(layers[0]);
  await vi.advanceTimersByTimeAsync(2900);
  expect(editor()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(200);
  expect(editor()).toBe('hello');
});

it('leaves the editor closed when the user went on in the meantime', async () => {
  const changes: Record<string, () => void> = {
    tool: () => useToolStore.setState({ tool: 'brush' }),
    tab: () => useDocumentStore.setState({ activeDocumentId: 'other' }),
    text: () => (layers = [textLayer('from a peer')]),
    lock: () => (layers = [{ ...textLayer('hello'), locked: true }]),
    deletion: () => (layers = []),
    click: () => window.dispatchEvent(new Event('pointerdown')),
    escape: () => press('Escape'),
  };
  for (const [name, change] of Object.entries(changes)) {
    resetHooks();
    layers = [textLayer('hello')];
    useToolStore.setState({ tool: 'text' });
    useDocumentStore.setState({ activeDocumentId: 'doc' });
    startLoading();
    render().openLayerForEditing(layers[0]);
    render();
    change();
    render();
    load();
    await settle();
    expect(editor(), name).toBeUndefined();
  }
});

it('holds keys back until the editor opens or is given up', async () => {
  const shortcut = vi.fn();
  const listen = vi.spyOn(window, 'addEventListener');
  const ends = [() => load(), () => press('Escape'), () => window.dispatchEvent(new Event('pointerdown'))];
  for (const end of ends) {
    startLoading();
    render().openLayerForEditing(layers[0]);
    expect(listen).toHaveBeenLastCalledWith('keydown', expect.any(Function), true);
    // Node calls the listeners of one target in order, browsers those with capture first
    window.addEventListener('keydown', shortcut);
    expect(press('b')).toBe(true);
    end();
    await settle();
    expect(shortcut).not.toHaveBeenCalled();
    expect(press('b')).toBe(false);
    expect(shortcut).toHaveBeenCalledTimes(1);
    shortcut.mockClear();
    window.removeEventListener('keydown', shortcut);
    render().handleCancelText();
  }
});

it('replaces an open text at once and takes over the next one when its editor opens', async () => {
  const next = { ...textLayer('next'), id: 'n' };
  next.textData = { ...next.textData!, fontSize: 77 };
  layers = [textLayer('hello'), next];
  render().openLayerForEditing(layers[0]);
  render();
  const { textSettings } = useToolStore.getState();
  startLoading();
  render().openLayerForEditing(next);
  expect(editor()).toBeUndefined();
  expect(activeLayerId).toBe('t');
  expect(useToolStore.getState().textSettings).toBe(textSettings);
  load();
  await settle();
  expect(editor()).toBe('next');
  expect(activeLayerId).toBe('n');
  expect(useToolStore.getState().textSettings.fontSize).toBe(77);
});

it('stores an open new text with its own style before the clicked one opens', async () => {
  const next = { ...textLayer('next'), id: 'n' };
  next.textData = { ...next.textData!, fontSize: 77, x: 50, y: 50 };
  layers = [next];
  render().handleShapeFillPointerDown(pointer, { x: 5, y: 5 });
  render().handleShapeFillPointerUp(pointer, { x: 5, y: 5 });
  render().setTextSession((prev) => prev && { ...prev, settings: { ...prev.settings, text: 'typed' } });
  // The stored text becomes the active layer
  upsertTextLayer.mockImplementationOnce(() => (activeLayerId = 'new'));
  startLoading();
  render().handleShapeFillPointerDown(pointer, { x: 60, y: 60 });
  expect(texts()).toEqual(['typed']);
  expect(upsertTextLayer.mock.calls[0][0].fontSize).not.toBe(77);
  expect(editor()).toBeUndefined();
  load();
  await settle();
  expect(editor()).toBe('next');
  expect(activeLayerId).toBe('n');
});

it('opens only the newest text', async () => {
  startLoading();
  render().openLayerForEditing(layers[0]);
  const loadFirst = load;
  startLoading();
  render().openLayerForEditing(layers[0]);
  loadFirst();
  await settle();
  expect(editor()).toBeUndefined();
  load();
  await settle();
  expect(editor()).toBe('hello');
});

it('never waits for a font when a text is finished', async () => {
  const type = () => {
    font.loading = null;
    render().openLayerForEditing(layers[0]);
    render().setTextSession((prev) => prev && { ...prev, settings: { ...prev.settings, text: 'typed' } });
    startLoading();
    return render();
  };
  type().handleConfirmText();
  expect(texts()).toEqual(['typed']);
  expect(editor()).toBeUndefined();

  type().handleCancelText();
  expect(editor()).toBeUndefined();

  // The editor stays as it is in another tab
  type();
  useDocumentStore.setState({ activeDocumentId: 'other' });
  expect(editor()).toBe('typed');
  load();
  await settle();
  expect(editor()).toBe('typed');
  expect(texts()).toHaveLength(1);
});
