import { afterEach, expect, it, vi } from 'vitest';
import { uiStoreActions, useUiStore } from '../useUiStore';

afterEach(() => useUiStore.reset());

it('shows a waiting alert after all dialogs of the running action', async () => {
  const title = () => useUiStore.getState().appDialog.title;
  const action = (async () => {
    await uiStoreActions.confirmDialog({ title: 'First', message: '' });
    await uiStoreActions.confirmDialog({ title: 'Second', message: '' });
  })();
  const seen = vi.fn();
  const notice = uiStoreActions.alertDialogInTurn({ title: 'Notice', message: '' }).then(seen);
  uiStoreActions.resolveAppDialog(true);
  await vi.waitFor(() => expect(title()).toBe('Second'));
  uiStoreActions.resolveAppDialog(true);
  await action;
  await vi.waitFor(() => expect(title()).toBe('Notice'));
  expect(seen).not.toHaveBeenCalled();
  uiStoreActions.resolveAppDialog(true);
  await notice;
});
