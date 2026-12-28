import { expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import {
  readClipStudioFileNative,
  readClipStudioGroupNative,
  chooseClipStudioFoldersNative,
  scanClipStudioFontsNative,
  scanClipStudioNative,
} from '../nativeBackend';

it('calls the Clip Studio commands with their arguments and reads the answers', async () => {
  invoke.mockResolvedValueOnce(false);
  expect(await chooseClipStudioFoldersNative()).toBe(false);
  expect(invoke).toHaveBeenLastCalledWith('csp_import_choose', { pick: null, title: null });
  invoke.mockResolvedValue(null);
  await scanClipStudioNative();
  expect(invoke).toHaveBeenLastCalledWith('csp_import_scan', {});
  await scanClipStudioFontsNative();
  expect(invoke).toHaveBeenLastCalledWith('csp_import_scan_fonts', {});

  invoke.mockResolvedValueOnce(new Uint8Array([1, 2]).buffer);
  expect(await readClipStudioFileNative('a')).toEqual(new Uint8Array([1, 2]));
  expect(invoke).toHaveBeenLastCalledWith('csp_import_read_file', { id: 'a' });

  const meta = new TextEncoder().encode(
    JSON.stringify({
      groupName: 'Pen',
      materials: [],
      brushes: [{ nodeName: 'G-pen', variantId: 1, variantScalars: { BrushSize: 9 }, variantBlobs: {} }],
    })
  );
  const wire = new Uint8Array(8 + meta.length);
  wire.set(new TextEncoder().encode('SUTG'));
  new DataView(wire.buffer).setUint32(4, meta.length, true);
  wire.set(meta, 8);
  // In front: the position of the next batch
  invoke.mockResolvedValueOnce(new Uint8Array([7, 1, 0, 0, ...wire]).buffer);
  const { group, next } = await readClipStudioGroupNative('t', 'g', 5);
  expect(next).toBe(263);
  expect(invoke).toHaveBeenLastCalledWith('csp_import_read_group', { id: 't', groupId: 'g', start: 5 });
  expect(group.brushes[0].nodeName).toBe('G-pen');

  // Tauri rejects with a plain text
  invoke.mockRejectedValueOnce('layout');
  await expect(readClipStudioGroupNative('t', 'g', 0)).rejects.toThrow('layout');
  invoke.mockResolvedValueOnce(new Uint8Array(2).buffer);
  await expect(readClipStudioGroupNative('t', 'g', 0)).rejects.toThrow('Truncated');
});
