import { DocumentTab } from '../types/editor';
import { isTauriEnvironment } from '../hooks/useMultiplayer';
import { projectManager } from '../services/projectManager';
import { recoveryService } from '../services/recoveryService';
import { globalTimelapseManager } from './timelapseEngine';
import {
  AppClosePromptState,
  uiStoreActions,
  useDocumentStore,
  useUiStore,
} from '../stores';
import { flushPendingBrushSettingsSave } from './brushPresetManager';
import { t } from '../i18n';

export type SaveDocumentResult = 'saved' | 'canceled' | 'error';

const RECOVERY_CLEANUP_TIMEOUT_MS = 1500;

let finalizingAppClose = false;

export function getUnsavedDocumentIds(documents: readonly DocumentTab[]): string[] {
  return documents.filter((d) => Boolean(d.isDirty)).map((d) => d.id);
}

export function formatCanvasDisplayName(name: string | undefined | null): string {
  const cleaned = (name || '').replace(/\*+$/, '').trim();
  return cleaned || t('Untitled');
}

export function computeInitialClosePromptState(dirtyDocIds: string[]): AppClosePromptState {
  if (dirtyDocIds.length === 0) {
    return {
      isOpen: true,
      step: 'confirm-quit',
      pendingDocIds: [],
      currentIndex: 0,
      isBusy: false,
    };
  }
  if (dirtyDocIds.length === 1) {
    return {
      isOpen: true,
      step: 'per-canvas',
      pendingDocIds: [dirtyDocIds[0]],
      currentIndex: 0,
      isBusy: false,
    };
  }
  return {
    isOpen: true,
    step: 'summary',
    pendingDocIds: [...dirtyDocIds],
    currentIndex: 0,
    isBusy: false,
  };
}

export function computeDocumentClosePromptState(docId: string): AppClosePromptState {
  return {
    isOpen: true,
    mode: 'document',
    step: 'per-canvas',
    pendingDocIds: [docId],
    currentIndex: 0,
    isBusy: false,
  };
}

export function findNextPendingDirtyIndex(
  pendingDocIds: readonly string[],
  afterIndex: number,
  documents: readonly DocumentTab[]
): number {
  for (let i = afterIndex + 1; i < pendingDocIds.length; i++) {
    const id = pendingDocIds[i];
    const doc = documents.find((d) => d.id === id);
    if (doc && doc.isDirty) {
      return i;
    }
  }
  return -1;
}

export function isFinalizingAppClose(): boolean {
  return finalizingAppClose;
}

/**
 * Resets internal shutdown guard (for tests).
 */
export function _resetAppCloseFlowForTests(): void {
  finalizingAppClose = false;
}

/**
 * Initiates the app-close confirmation workflow.
 * No-ops if a close prompt is already open or shutdown is already underway.
 * When there are no unsaved canvases and the user opted out of the quit confirmation dialog
 * (`confirmBeforeCloseApp === false`), skips the modal and closes immediately.
 */
export function requestAppClose(deps?: FinalizeAppCloseDeps): boolean {
  if (finalizingAppClose) return false;
  const uiState = useUiStore.getState();
  if (uiState.appClosePrompt.isOpen) return false;

  const dirtyIds = getUnsavedDocumentIds(useDocumentStore.getState().documents);
  if (dirtyIds.length === 0 && uiState.appSettings.confirmBeforeCloseApp === false) {
    void finalizeAppClose(deps);
    return true;
  }

  uiStoreActions.setAppClosePrompt(computeInitialClosePromptState(dirtyIds));
  return true;
}

/**
 * Prompts the user to Save / Do Not Save / Cancel before closing a single unsaved document tab.
 * No-ops if a close prompt is already open or app shutdown is underway.
 */
export function requestDocumentClosePrompt(docId: string): boolean {
  if (finalizingAppClose || !docId) return false;
  if (useUiStore.getState().appClosePrompt.isOpen) return false;
  uiStoreActions.setAppClosePrompt(computeDocumentClosePromptState(docId));
  return true;
}

export function cancelAppClose(): boolean {
  if (finalizingAppClose) return false;
  if (useUiStore.getState().appClosePrompt.isBusy) return false;
  uiStoreActions.resetAppClosePrompt();
  return true;
}

export interface FinalizeAppCloseDeps {
  isTauri?: () => boolean;
  destroyTauriWindow?: () => Promise<void>;
  closeBrowserWindow?: () => void;
  closeRecoverySession?: (docId: string) => Promise<void>;
  closeTimelapseSession?: (docId: string) => Promise<void>;
  flushBrushSettings?: () => void;
}

async function destroyNativeWindow(): Promise<void> {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().destroy();
}

/**
 * Performs clean shutdown: flushes brush settings, stops a running page export, closes active recovery sessions
 * (so intentionally closed/discarded canvases do not trigger crash recovery next launch),
 * and destroys the window.
 */
export async function finalizeAppClose(deps: FinalizeAppCloseDeps = {}): Promise<void> {
  if (finalizingAppClose) return;
  finalizingAppClose = true;

  uiStoreActions.setAppClosePrompt((prev) => ({ ...prev, isBusy: true }));

  const flushBrush = deps.flushBrushSettings ?? flushPendingBrushSettingsSave;
  const closeRecovery =
    deps.closeRecoverySession ?? ((id: string) => recoveryService.closeSession(id));
  const closeTimelapse =
    deps.closeTimelapseSession ?? ((id: string) => globalTimelapseManager.detachSession(id));
  const checkTauri = deps.isTauri ?? isTauriEnvironment;

  try {
    flushBrush();
    await Promise.all([projectManager.stopExport(), projectManager.stopImport()]);

    const openDocIds = useDocumentStore.getState().documents.map((d) => d.id);
    if (openDocIds.length > 0) {
      let timerId: ReturnType<typeof setTimeout> | null = null;
      const cleanupAll = Promise.allSettled(
        openDocIds.flatMap((id) => [closeRecovery(id), closeTimelapse(id)])
      );
      const timeout = new Promise<void>((resolve) => {
        timerId = setTimeout(resolve, RECOVERY_CLEANUP_TIMEOUT_MS);
      });
      await Promise.race([cleanupAll, timeout]);
      if (timerId !== null) clearTimeout(timerId);
    }

    if (checkTauri()) {
      const destroy = deps.destroyTauriWindow ?? destroyNativeWindow;
      await destroy();
    } else {
      uiStoreActions.resetAppClosePrompt();
      const closeWin = deps.closeBrowserWindow ?? (() => window.close());
      closeWin();
      // In browsers where window.close() is blocked for user-opened tabs, allow future attempts.
      finalizingAppClose = false;
    }
  } catch (err) {
    console.error('Failed to close application window:', err);
    finalizingAppClose = false;
    uiStoreActions.setAppClosePrompt((prev) => ({ ...prev, isBusy: false }));
    uiStoreActions.showToast(t('Failed to close window'));
  }
}
