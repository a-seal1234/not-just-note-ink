import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { parseSutgSqliteNative, parseSutSqliteNative } from '../nativeBackend';

describe('Clip Studio brush parser errors', () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it.each([
    ['.sut', parseSutSqliteNative],
    ['.sutg', parseSutgSqliteNative],
  ])('turns the string a failed %s command rejects with into an Error', async (_ext, parse) => {
    invoke.mockRejectedValue('No sub tools found in this .sutg file');
    const err = await parse(new Uint8Array([1])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('No sub tools found in this .sutg file');
  });
});
