import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../types/editor';

const native = vi.hoisted(() => ({
  log: [] as string[],
  /** Holds checkpoints back until it resolves. */
  gate: Promise.resolve(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (
    cmd: string,
    args: { sessionId?: string; manifestJson?: string },
    options?: { headers: Record<string, string> }
  ) => {
    if (cmd.endsWith('is_active')) return true;
    const session = args.sessionId ?? options?.headers['x-session-id'];
    if (cmd.endsWith('recovery_checkpoint')) {
      native.log.push(`checkpoint ${session} ${JSON.parse(args.manifestJson!).layers[0].name}`);
      await native.gate;
    } else if (/append|close/.test(cmd)) {
      native.log.push(`${cmd.includes('append') ? 'entry' : 'close'} ${session}`);
    }
    return null;
  },
}));

import { initNativeEngineBridge } from '../../utils/nativeEngineBridge';
import {
  CHECKPOINT_AFTER_RESIZE_MS,
  CHECKPOINT_IDLE_TIMEOUT_MS,
  recoveryService,
  type DocumentManifest,
} from '../recoveryService';

const layers = (name: string) => [{ id: 'l', name, type: 'raster' }] as LayerItem[];
const open = (id: string) =>
  recoveryService.initSession(id, () => ({ layers: layers(`of-${id}`) }) as DocumentManifest);
const log = (id: string) => recoveryService.logLayerMutation(id, 'update', layers('new'));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than the wait before a layer entry is written */
const ENTRY_MS = 200;
const CHECKPOINT_MS = CHECKPOINT_AFTER_RESIZE_MS + 100;

beforeEach(async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  native.gate = Promise.resolve();
  await initNativeEngineBridge();
  await open('a');
  native.log = [];
});
afterEach(async () => {
  await recoveryService.closeSession('a');
  await recoveryService.closeSession('b');
  vi.unstubAllGlobals();
});

it('leaves out layer entries until the resize is in a checkpoint', async () => {
  let finish = () => {};
  recoveryService.notifyCanvasResized('a', new Promise<void>((resolve) => (finish = resolve)));
  await wait(CHECKPOINT_MS);
  expect(native.log).toEqual([]);
  log('a');
  finish();
  await wait(CHECKPOINT_MS);
  expect(native.log).toEqual(['checkpoint a of-a']);
  log('a');
  await wait(ENTRY_MS);
  expect(native.log).toEqual(['checkpoint a of-a', 'entry a']);
});

it('writes another checkpoint soon for a layer change during the first', async () => {
  let written = () => {};
  native.gate = new Promise((resolve) => (written = resolve));
  recoveryService.notifyCanvasResized('a', Promise.resolve());
  await wait(CHECKPOINT_MS);
  log('a');
  await wait(ENTRY_MS);
  written();
  await wait(CHECKPOINT_MS);
  expect(native.log).toEqual(['checkpoint a of-a', 'checkpoint a of-a']);
});

it('waits for its own tab and leaves other documents alone', async () => {
  recoveryService.notifyCanvasResized('a', Promise.resolve());
  await open('b');
  log('b');
  await wait(CHECKPOINT_MS);
  expect(native.log).toEqual(['entry b']);
  await open('a');
  await wait(CHECKPOINT_MS);
  expect(native.log).toEqual(['entry b', 'checkpoint a of-a']);
});

it('does not bring back a session closed after a resize', async () => {
  let finish = () => {};
  recoveryService.notifyCanvasResized('a', new Promise<void>((resolve) => (finish = resolve)));
  await recoveryService.closeSession('a');
  finish();
  await wait(CHECKPOINT_MS);
  expect(native.log).toEqual(['close a']);
});

/** Starts a checkpoint of 'a' that lasts until the returned function is called. */
async function runningCheckpoint() {
  let written = () => {};
  native.gate = new Promise((resolve) => (written = resolve));
  recoveryService.notifyCanvasResized('a', Promise.resolve());
  await wait(CHECKPOINT_MS);
  native.gate = Promise.resolve();
  return written;
}

it.each<[string, () => unknown, string[]]>([
  ['removes a session closed', () => recoveryService.closeSession('a'), ['close a', 'close a']],
  ['removes a session saved', () => recoveryService.markCleanSaved('a'), ['close a', 'close a']],
  [
    'keeps a session closed and opened again',
    () => recoveryService.closeSession('a').then(() => open('a')),
    ['close a'],
  ],
  [
    'keeps a session saved and changed again',
    () => recoveryService.markCleanSaved('a').then(() => log('a')),
    ['close a', 'entry a'],
  ],
])('%s during its checkpoint', async (_, change, expected) => {
  const written = await runningCheckpoint();
  await change();
  await wait(ENTRY_MS);
  written();
  await wait(ENTRY_MS);
  expect(native.log).toEqual(['checkpoint a of-a', ...expected]);
});

it('writes the checkpoint of a tab opened again while that of another one runs', async () => {
  await open('b');
  recoveryService.notifyCanvasResized('b', Promise.resolve());
  await open('a');
  const written = await runningCheckpoint();
  await open('b');
  await wait(CHECKPOINT_MS);
  expect(native.log).toEqual(['checkpoint a of-a']);
  written();
  await wait(CHECKPOINT_MS);
  expect(native.log).toEqual(['checkpoint a of-a', 'checkpoint b of-b']);
});

it('keeps the checkpoint and the entries of the open tab when another one is saved or closed', async () => {
  await open('b');
  log('b');
  await recoveryService.markCleanSaved('a');
  await wait(ENTRY_MS);
  recoveryService.notifyCanvasResized('b', Promise.resolve());
  await wait(ENTRY_MS);
  await recoveryService.closeSession('a');
  await wait(CHECKPOINT_MS);
  expect(native.log).toEqual(['close a', 'entry b', 'close a', 'checkpoint b of-b']);
});

it('never writes a checkpoint of a tab that is not open', async () => {
  await open('b');
  recoveryService.notifyCanvasResized('b', Promise.resolve());
  // A stroke of the other tab arrives late
  recoveryService.notifyNativeStrokeCommitted('a');
  recoveryService.setDrawingActive(false);
  recoveryService.notifyNativeStrokeCommitted('a');
  recoveryService.setDrawingActive(false);
  await recoveryService.triggerCheckpoint('a');
  await wait(CHECKPOINT_MS);
  expect(native.log).toEqual(['checkpoint b of-b']);
});

it('writes no checkpoint when the tab changes just before it', async () => {
  recoveryService.notifyCanvasResized('a', Promise.resolve());
  await Promise.resolve();
  const checkpoint = recoveryService.triggerCheckpoint('a');
  await Promise.all([checkpoint, open('b')]);
  expect(native.log).toEqual([]);
});

it('keeps the entries and the timer of a tab opened while the checkpoint of another one runs', async () => {
  const written = await runningCheckpoint();
  // Changed after the capture, so that the running checkpoint is not the last one of 'a'
  log('a');
  await open('b');
  log('b');
  written();
  await wait(ENTRY_MS);
  expect(native.log).toEqual(['checkpoint a of-a', 'entry b']);
  vi.useFakeTimers();
  log('b');
  await vi.advanceTimersByTimeAsync(CHECKPOINT_IDLE_TIMEOUT_MS);
  vi.useRealTimers();
  await wait(ENTRY_MS);
  expect(native.log.filter((line) => line.startsWith('checkpoint'))).toEqual([
    'checkpoint a of-a',
    'checkpoint b of-b',
  ]);
});
