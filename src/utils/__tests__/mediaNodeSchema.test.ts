/**
 * D3.2 — PlayableMediaNode schema round-trip & discriminated union (4 payload kinds).
 */
import { describe, it, expect } from 'vitest';
import type {
  PlayableMediaNode,
  MediaPayload,
  MediaBounds,
  MediaLoopMode,
} from '../../types/editor';

const baseBounds: MediaBounds = { x: 0, y: 0, width: 100, height: 200 };

describe('PlayableMediaNode schema', () => {
  it('round-trips all four payload kinds with posterAssetHash', () => {
    const nodes: PlayableMediaNode[] = [
      {
        id: 'n1',
        layerId: 'l1',
        bounds: baseBounds,
        posterAssetHash: 'poster1',
        payload: { kind: 'html', entryAssetHash: 'html1', sandboxFlags: ['allow-scripts'] },
        visible: true,
        locked: false,
        opacity: 1.0,
        rev: 0,
      },
      {
        id: 'n2',
        layerId: 'l1',
        bounds: baseBounds,
        posterAssetHash: 'poster2',
        payload: { kind: 'gif', assetHash: 'gif1', loopMode: 'ping_pong', fpsOverride: 24 },
        visible: true,
        locked: false,
        opacity: 1.0,
        rev: 0,
      },
      {
        id: 'n3',
        layerId: 'l1',
        bounds: baseBounds,
        posterAssetHash: 'poster3',
        payload: { kind: 'vector_anim', dslAssetHash: 'dsl1', durationMs: 5000, fps: 30 },
        visible: true,
        locked: false,
        opacity: 1.0,
        rev: 0,
      },
      {
        id: 'n4',
        layerId: 'l1',
        bounds: baseBounds,
        posterAssetHash: 'poster4',
        payload: { kind: 'scene_3d', sceneAssetHash: 'scene1', cameraState: {} },
        visible: true,
        locked: false,
        opacity: 1.0,
        rev: 0,
      },
    ];

    for (const node of nodes) {
      const json = JSON.parse(JSON.stringify(node));
      const restored: PlayableMediaNode = json;
      expect(restored).toEqual(node);
      expect(restored.posterAssetHash).toBeDefined();
      expect(restored.payload.kind).toBe(node.payload.kind);
    }
  });

  it('discriminated union narrows each kind', () => {
    const html: MediaPayload = { kind: 'html', entryAssetHash: 'h1' };
    const gif: MediaPayload = { kind: 'gif', assetHash: 'g1' };
    const vecAnim: MediaPayload = { kind: 'vector_anim', durationMs: 1000 };
    const scene3d: MediaPayload = { kind: 'scene_3d', sceneAssetHash: 's1' };

    if (html.kind === 'html') expect(html.entryAssetHash).toBe('h1');
    if (gif.kind === 'gif') expect(gif.assetHash).toBe('g1');
    if (vecAnim.kind === 'vector_anim') expect(vecAnim.durationMs).toBe(1000);
    if (scene3d.kind === 'scene_3d') expect(scene3d.sceneAssetHash).toBe('s1');
  });

  it('posterAssetHash is optional', () => {
    const node: PlayableMediaNode = {
      id: 'n5',
      layerId: 'l1',
      bounds: baseBounds,
      payload: { kind: 'gif', assetHash: 'g2', loopMode: 'loop' },
      rev: 1,
    };
    expect(node.posterAssetHash).toBeUndefined();
  });
});
