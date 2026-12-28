import type { CanvasDimensions, LayerItem } from '../../types/editor';
import { useDocumentStore } from '../../stores';
import { deepEqualWireValue } from '../../utils/collabSyncUtils';
import { ensureTextFont, getPrivateFonts } from '../../utils/privateFonts';
import { syncVectorObjectLayerToGrid } from '../../utils/vectorLayerRenderer';
import type { LayerManagerContext } from './types';

const lastDrawings = new Map<string, Promise<void>>();

/** A drawing is several commands, which must not mix with those of another drawing of the layer. */
function inTurn(key: string, draw: (isLate: boolean) => Promise<void>): Promise<void> {
  const before = lastDrawings.get(key);
  const run = before ? before.then(() => draw(true)) : draw(false);
  const done: Promise<void> = run
    .catch(() => {})
    .then(() => {
      if (lastDrawings.get(key) === done) lastDrawings.delete(key);
    });
  lastDrawings.set(key, done);
  return run;
}

/**
 * Draws a text that does not come from the editor. An added font that is not loaded yet does not
 * hold it up: the text is drawn with a substitute, and again once the font is there if the layer
 * still uses it.
 */
export function drawText(
  { layersRef, dimensionsRef, activeSessionIdRef }: Pick<
    LayerManagerContext,
    'layersRef' | 'dimensionsRef' | 'activeSessionIdRef'
  >,
  layer: LayerItem,
  dims: CanvasDimensions,
  docId: string
): Promise<void> {
  const { version } = getPrivateFonts();
  const key = `${docId}/${layer.id}`;
  const font = layer.textData?.fontFamily;
  const liveText = () => {
    const doc =
      docId === activeSessionIdRef.current
        ? { layers: layersRef.current, dimensions: dimensionsRef.current }
        : useDocumentStore.getState().documents.find((d) => d.id === docId);
    const live = doc?.layers.find((l) => l.id === layer.id && l.type === 'text');
    return doc && live ? { layer: live, dims: doc.dimensions } : null;
  };
  /** Once more if the text or the canvas changes meanwhile: neither waits for these commands. */
  const drawLive = async () => {
    for (let text = liveText(); text; ) {
      await syncVectorObjectLayerToGrid(text.layer, text.dims, docId);
      const now = liveText();
      const isSameSize = now?.dims.width === text.dims.width && now.dims.height === text.dims.height;
      if (!now || (isSameSize && deepEqualWireValue(now.layer.textData, text.layer.textData))) return;
      text = now;
    }
  };
  const drawn = inTurn(key, (isLate) =>
    isLate ? drawLive() : syncVectorObjectLayerToGrid(layer, dims, docId)
  );
  void ensureTextFont(font)
    ?.then(() => {
      if (getPrivateFonts().version === version) return undefined;
      return inTurn(key, async () => {
        if (liveText()?.layer.textData?.fontFamily === font) await drawLive();
      });
    })
    .catch((err) => console.warn('[Layers] Drawing a text again failed:', err));
  return drawn;
}
