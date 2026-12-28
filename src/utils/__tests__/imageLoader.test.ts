import { expect, it, vi } from 'vitest';

vi.mock('../nativeEngineBridge', () => ({
  fromNativeLayerNodeMeta: (meta: unknown) => meta,
  openNativeDocumentBytes: async () => ({
    doc: { name: 'cover', dimensions: { width: 1, height: 1, dpi: 72 }, colorMode: 'color', layers: [] },
    previewDataUrl: null,
    sourceFormat: 'clip',
    skippedCorrectionLayers: 3,
  }),
}));

import { openFile } from '../imageLoader';

it('passes on how many correction layers were left out', async () => {
  const doc = await openFile(new File([new Uint8Array([1])], 'cover.clip'));
  expect(doc.skippedCorrectionLayers).toBe(3);
});
