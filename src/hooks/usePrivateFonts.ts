import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { LayerItem } from '../types/editor';
import {
  ensureTextFont,
  getPrivateFonts,
  loadPrivateFontList,
  subscribePrivateFonts,
} from '../utils/privateFonts';

const getFonts = () => getPrivateFonts().fonts;
const getVersion = () => getPrivateFonts().version;

/** The fonts that the user added to the app. */
export function usePrivateFonts() {
  const fonts = useSyncExternalStore(subscribePrivateFonts, getFonts, getFonts);
  useEffect(() => void loadPrivateFontList(), []);
  return fonts;
}

/** Loads the font of a text. The result changes when the text has to be measured again. */
export function useTextFont(fontFamily: string): number {
  const fonts = useSyncExternalStore(subscribePrivateFonts, getFonts, getFonts);
  const version = useSyncExternalStore(subscribePrivateFonts, getVersion, getVersion);
  useEffect(() => void ensureTextFont(fontFamily), [fontFamily, fonts]);
  return version;
}

/** Loads the fonts of all text layers, so that clicks find a text at its real size. */
export function useTextLayerFonts(layers: ReadonlyArray<LayerItem>): void {
  const fonts = useSyncExternalStore(subscribePrivateFonts, getFonts, getFonts);
  const families = useMemo(
    () => [...new Set(layers.map((l) => l.textData?.fontFamily).filter(Boolean))].join(','),
    [layers]
  );
  // Without text the list is read as well, so that the first text does not wait for it
  useEffect(() => void loadPrivateFontList(), []);
  useEffect(() => void ensureTextFont(families), [families, fonts]);
}
