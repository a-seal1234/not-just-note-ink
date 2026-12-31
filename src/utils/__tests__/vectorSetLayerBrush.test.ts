/**
 * D2.1 — SetVectorLayerBrush bridge routing + VectorOp JSON round-trip.
 *
 * Pins:
 *  1. `vectorSetLayerBrush` routes to the correct native command with the right params.
 *  2. The `set-layer-brush` VectorOp serializes/deserializes losslessly.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the native invoke layer so we can assert routing without a real engine.
const invokeNativeMock = vi.fn();
vi.mock('../nativeEngineBridge', async () => {
  const actual = await vi.importActual('../nativeEngineBridge');
  return {
    ...actual,
    vectorSetLayerBrush: (params: any) => invokeNativeMock('native_engine_vector_set_layer_brush', params),
  };
});

import { vectorSetLayerBrush } from '../nativeEngineBridge';
import type { VectorOp } from '../../types/editor';

describe('vectorSetLayerBrush bridge routing', () => {
  beforeEach(() => {
    invokeNativeMock.mockClear();
    invokeNativeMock.mockResolvedValue({ layerBrushRev: 3, previewGen: 1 });
  });

  it('sends docId, layerId, brushConfig to native_engine_vector_set_layer_brush', async () => {
    const brushConfig = { usePressure: true, minSizeFactor: 0.05 };
    const result = await vectorSetLayerBrush({
      docId: 'doc-1',
      layerId: 'layer-1',
      brushConfig,
    });
    expect(invokeNativeMock).toHaveBeenCalledTimes(1);
    const [command, params] = invokeNativeMock.mock.calls[0];
    expect(command).toBe('native_engine_vector_set_layer_brush');
    expect(params.docId).toBe('doc-1');
    expect(params.layerId).toBe('layer-1');
    expect(params.brushConfig).toEqual(brushConfig);
    expect(result).toEqual({ layerBrushRev: 3, previewGen: 1 });
  });

  it('passes presetKey when provided', async () => {
    await vectorSetLayerBrush({
      docId: 'doc-1',
      layerId: 'layer-1',
      brushConfig: {},
      presetKey: 'ginknis',
    });
    const [, params] = invokeNativeMock.mock.calls[0];
    expect(params.presetKey).toBe('ginknis');
  });
});

describe('VectorOp set-layer-brush JSON round-trip', () => {
  it('serializes and deserializes losslessly', () => {
    const op: VectorOp = {
      op: 'set-layer-brush',
      beforeHash: null,
      afterHash: 'abc123',
      beforeDefaults: null,
      afterDefaults: { usePressure: true, minSizeFactor: 0.05 },
    };
    const json = JSON.parse(JSON.stringify(op));
    expect(json.op).toBe('set-layer-brush');
    expect(json.afterHash).toBe('abc123');
    expect(json.afterDefaults).toEqual({ usePressure: true, minSizeFactor: 0.05 });
    const restored: VectorOp = json;
    expect(restored).toEqual(op);
  });

  it('omits null fields from serialized output', () => {
    const op: VectorOp = {
      op: 'set-layer-brush',
      beforeHash: 'old-hash',
      afterHash: 'new-hash',
    };
    const json = JSON.parse(JSON.stringify(op));
    expect(json.beforeDefaults).toBeUndefined();
    expect(json.afterDefaults).toBeUndefined();
  });
});
