import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type React from 'react';
import type { LayerItem, TextSettings } from '../../../types/editor';

vi.mock('react', async (importOriginal) =>
  (await import('../../../utils/__tests__/hookRunner')).mockReact(await importOriginal())
);

import { useDocumentStore, useToolStore } from '../../../stores';
import { renderHook, resetHooks } from '../../../utils/__tests__/hookRunner';
import { DEFAULT_TEXT_SETTINGS } from '../../../utils/textSettings';
import { useShapeAndFillTools, type UseShapeAndFillToolsParams } from '../useShapeAndFillTools';

const initialTool = useToolStore.getState();
const upsertTextLayer = vi.fn();
const setActiveLayerId = vi.fn();
let layers: LayerItem[] = [];
const layer = {
  id: 't',
  type: 'text',
  locked: false,
  textData: { ...DEFAULT_TEXT_SETTINGS, text: 'hello', x: 1, y: 2 },
} as LayerItem;

const render = () =>
  renderHook(() =>
    useShapeAndFillTools({
      dimensions: { width: 100, height: 100, dpi: 300 },
      layers,
      activeLayerId: 't',
      isLayerEffectivelyVisible: () => true,
      getCanvasCoords: () => ({ x: 90, y: 90 }),
      setActiveLayerId,
      upsertTextLayer,
    } as unknown as UseShapeAndFillToolsParams)
  );
const edit = (settings: Partial<TextSettings>) =>
  render().setTextSession((prev) => prev && { ...prev, settings: { ...prev.settings, ...settings } });

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
  vi.stubGlobal('window', new EventTarget());
  useToolStore.setState({ tool: 'text' });
  useDocumentStore.setState({ activeDocumentId: 'a' });
  layers = [layer];
});
afterEach(() => {
  render().handleCancelText();
  render();
  vi.unstubAllGlobals();
  useToolStore.setState(initialTool);
  useDocumentStore.reset();
});

it('stores an open text once and closes the editor when the tool changes', () => {
  render().openLayerForEditing(layer);
  edit({ text: 'changed', fontSize: 77 });
  expect(render().textSession).not.toBeNull();
  useToolStore.setState({ tool: 'brush' });
  expect(upsertTextLayer).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ text: 'changed', fontSize: 77 }),
    't'
  );
  expect(render().textSession).toBeNull();
  useToolStore.setState({ tool: 'eraser' });
  expect(upsertTextLayer).toHaveBeenCalledOnce();
});

it('leaves the pixels of a text alone that was only opened', () => {
  render().openLayerForEditing(layer);
  render();
  useToolStore.setState({ tool: 'brush' });
  expect(upsertTextLayer).not.toHaveBeenCalled();
  expect(render().textSession).toBeNull();
});

it('does not bring back a text whose layer is gone', () => {
  render().openLayerForEditing(layer);
  edit({ text: 'changed' });
  layers = [];
  render();
  useToolStore.setState({ tool: 'brush' });
  expect(upsertTextLayer).not.toHaveBeenCalled();
  expect(render().textSession).toBeNull();
});

it('keeps a text open when another document is active', () => {
  render().openLayerForEditing(layer);
  edit({ text: 'changed' });
  render();
  useDocumentStore.setState({ activeDocumentId: 'b' });
  useToolStore.setState({ tool: 'brush' });
  expect(upsertTextLayer).not.toHaveBeenCalled();
  expect(render().textSession?.settings.text).toBe('changed');
  useDocumentStore.setState({ activeDocumentId: 'a' });
  useToolStore.setState({ tool: 'eraser' });
  expect(upsertTextLayer).toHaveBeenCalledOnce();
});

it('stores an open text before it opens another one', () => {
  const other = { ...layer, id: 'u', textData: { ...layer.textData, text: 'other' } } as LayerItem;
  layers = [layer, other];
  render().openLayerForEditing(layer);
  edit({ text: 'changed', fontSize: 77 });
  render().openLayerForEditing(other);
  expect(upsertTextLayer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'changed' }), 't');
  expect(render().textSession).toMatchObject({ editingLayerId: 'u', settings: { text: 'other' } });
  expect(render().textSession?.settings.fontSize).toBe(DEFAULT_TEXT_SETTINGS.fontSize);
});

it('stores a text once when a click with the text tool opens another one', () => {
  const other = { ...layer, id: 'u', textData: { ...layer.textData, text: 'other', x: 60, y: 60 } } as LayerItem;
  layers = [layer, other];
  render().openLayerForEditing(layer);
  edit({ text: 'changed' });
  const pointer = { preventDefault() {}, pointerId: 1 } as unknown as React.PointerEvent<HTMLElement>;
  render().handleShapeFillPointerDown(pointer, { x: 65, y: 65 });
  expect(upsertTextLayer).toHaveBeenCalledOnce();
  expect(render().textSession?.editingLayerId).toBe('u');
});

it('keeps the edits when the same text is opened again', () => {
  render().openLayerForEditing(layer);
  edit({ text: 'changed' });
  setActiveLayerId.mockClear();
  expect(render().openLayerForEditing(layer)).toBe(true);
  expect(setActiveLayerId).toHaveBeenCalledWith('t');
  expect(upsertTextLayer).not.toHaveBeenCalled();
  expect(render().textSession?.settings.text).toBe('changed');
});

it('opens the text of a duplicated page, whose layers have the same ids', () => {
  render().openLayerForEditing(layer);
  edit({ text: 'changed' });
  useDocumentStore.setState({ activeDocumentId: 'b' });
  layers = [{ ...layer, textData: { ...layer.textData, text: 'page 2' } } as LayerItem];
  render().openLayerForEditing(layers[0]);
  expect(upsertTextLayer).not.toHaveBeenCalled();
  expect(render().textSession?.settings.text).toBe('page 2');
});
