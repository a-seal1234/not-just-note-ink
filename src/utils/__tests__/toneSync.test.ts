import { expect, it } from 'vitest';
import type { LayerItem } from '../../types/editor';
import { sanitizeWireLayerPatch, serializeLayerForWire } from '../collabSyncUtils';
import { findSameToneLayer, sanitizeTonePatch } from '../toneCatalog';

it('shares the white between tone dots with collaborators', () => {
  const layer = { id: 'a', name: 'A', type: 'raster', toneEnabled: true, toneWhite: true } as LayerItem;
  expect(serializeLayerForWire(layer).toneWhite).toBe(true);
  expect(sanitizeWireLayerPatch({ toneWhite: false }).toneWhite).toBe(false);
  expect(sanitizeWireLayerPatch({ toneWhite: 'yes' }).toneWhite).toBeUndefined();
});

it('keeps imported frequencies and angles when a layer is shared or pasted', () => {
  for (const [toneFrequency, toneAngle] of [[42.5, 135], [10, 0], [120.25, 359]]) {
    const tone = { toneFrequency, toneAngle };
    expect(sanitizeWireLayerPatch(tone)).toMatchObject(tone);
    expect(sanitizeTonePatch(tone)).toEqual(tone);
  }
  expect(sanitizeWireLayerPatch({ toneFrequency: 1e9, toneAngle: -5 })).toMatchObject({
    toneFrequency: 1200,
    toneAngle: 355,
  });
});

it('keeps only usable posterization steps', () => {
  const tonePosterize = [[54, 30], [77.4, 50], ['a', 1], [54, 20], [200, -5], null];
  const expected = [[100, 0], [77, 50], [54, 20]];
  expect(sanitizeWireLayerPatch({ tonePosterize }).tonePosterize).toEqual(expected);
  const layer = { id: 'a', tonePosterize: [[77, 50]] } as LayerItem;
  expect(serializeLayerForWire(layer).tonePosterize).toEqual([[77, 50]]);
  // Empty is off, and it has to reach the others too
  expect(sanitizeTonePatch({ tonePosterize: [] }).tonePosterize).toEqual([]);
});

it('finds the tone layer that a selection can be added to', () => {
  const tone: LayerItem = {
    id: 'tone', name: 'Tone', type: 'raster', visible: true, opacity: 1, blendMode: 'normal',
    locked: false, parentId: null, isToneLayer: true, toneEnabled: true, toneDensityType: 'specified',
    toneFrequency: 60, toneAngle: 45, toneDotShape: 'circle', toneDensity: 40,
  };
  const wanted = { toneFrequency: 60, toneAngle: 45, toneDensity: 40 };
  expect(findSameToneLayer([{ ...tone, id: 'plain', toneEnabled: false }, tone], wanted)).toBe(tone);
  // What the shape does not use makes no difference
  expect(findSameToneLayer([tone], { ...wanted, toneNoiseSize: 9 })).toBe(tone);
  for (const change of [
    { toneDensity: 30 }, { toneAngle: 0 }, { toneOffsetX: 3 }, { toneDotShape: 'star' as const },
    { locked: true }, { visible: false }, { hasMask: true }, { clipped: true }, { opacity: 0.5 },
    { isToneLayer: false, toneDensityType: 'image' as const },
  ]) {
    expect(findSameToneLayer([{ ...tone, ...change }], wanted), JSON.stringify(change)).toBeUndefined();
  }
});
