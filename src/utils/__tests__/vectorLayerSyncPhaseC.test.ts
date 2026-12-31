/**
 * Phase C — collab sync wire equality for content-addressed stroke refs.
 * `brushHash` / `assetHash` / `activeMaskHash` / `seed` / `brushId` must invalidate
 * the O(1) vector-stroke equality fast path so peers resync changed references.
 */
import { describe, expect, it } from 'vitest';
import { areVectorStrokesEqual } from '../collabSyncUtils';
import type { VectorStroke } from '../../types/editor';

function stroke(overrides?: Partial<VectorStroke>): VectorStroke {
  return {
    vecNum: 1,
    layerId: 'L1',
    visible: true,
    locked: false,
    tool: 'brush',
    curveType: 'catmull-rom',
    closed: false,
    color: '#000000',
    baseWidth: 4,
    opacity: 1,
    capStyle: 'round',
    joinStyle: 'round',
    transform: [1, 0, 0, 1, 0, 0],
    bounds: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
    rev: 0,
    knots: [{ x: 0, y: 0, pressure: 1, width: 4, timestamp: 0 }],
    ...overrides,
  };
}

describe('Phase C — areVectorStrokesEqual detects content ref changes', () => {
  it('treats identical content refs as equal', () => {
    const a = stroke({ brushHash: 'a'.repeat(64), assetHash: 'b'.repeat(64), seed: 7 });
    const b = stroke({ brushHash: 'a'.repeat(64), assetHash: 'b'.repeat(64), seed: 7 });
    expect(areVectorStrokesEqual([a], [b])).toBe(true);
  });

  it('detects brushHash change', () => {
    const a = stroke({ brushHash: 'a'.repeat(64) });
    const b = stroke({ brushHash: 'c'.repeat(64) });
    expect(areVectorStrokesEqual([a], [b])).toBe(false);
  });

  it('detects assetHash and activeMaskHash change', () => {
    expect(areVectorStrokesEqual([stroke({ assetHash: 'a'.repeat(64) })], [stroke({ assetHash: 'b'.repeat(64) })])).toBe(false);
    expect(
      areVectorStrokesEqual(
        [stroke({ activeMaskHash: 'a'.repeat(64) })],
        [stroke({ activeMaskHash: 'b'.repeat(64) })]
      )
    ).toBe(false);
  });

  it('detects seed and brushId change', () => {
    expect(areVectorStrokesEqual([stroke({ seed: 1 })], [stroke({ seed: 2 })])).toBe(false);
    expect(areVectorStrokesEqual([stroke({ brushId: 'g-pen' })], [stroke({ brushId: 'pencil' })])).toBe(false);
  });
});
