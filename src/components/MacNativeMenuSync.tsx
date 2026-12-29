/**
 * Native macOS top menu bar (`NSApp.mainMenu`) synchronization bridge.
 *
 * Active ONLY inside the Tauri macOS WKWebView runtime (`isMacWkWebViewRuntime()`).
 * Renders nothing and performs no work on Windows, Linux, or plain web browsers.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MenuItem, MenuSection } from '../types/editor';
import { isMacWkWebViewRuntime } from '../utils/interfaceScale';
import { matchesKeyboardEvent, shortcutManager } from '../utils/shortcutManager';
import { requestAppClose } from '../utils/appCloseFlow';
import { isEditableTarget } from './GlobalShortcutListener';
import { uiStoreActions, useUiStore } from '../stores';
import { useI18n } from '../i18n';

export const EVENT_MACOS_MENU_ACTION = 'macos-menu://action';
export const MAC_APP_ABOUT_ID = 'mac-app-about';
export const MAC_APP_SETTINGS_ID = 'mac-app-settings';
export const MAC_APP_QUIT_ID = 'mac-app-quit';
const HELP_CHECK_UPDATES_ID = 'help-check-updates';
const HELP_ABOUT_ID = 'help-about';

const SYNC_DEBOUNCE_MS = 40;

/**
 * Menu actions that remain allowed while a Free Transform session is active
 * (mirrors `TRANSFORM_ALLOWED_SHORTCUT_IDS` in `GlobalShortcutListener`).
 */
const TRANSFORM_ALLOWED_MENU_IDS = new Set<string>([
  'edit-undo',
  'view-zoom-in',
  'view-zoom-out',
  'view-reset-zoom',
  'view-actual-size',
  'view-reset-rotation',
  'view-rotate-left',
  'view-rotate-right',
  'view-flip-h',
  'view-flip-v',
  MAC_APP_ABOUT_ID,
  MAC_APP_QUIT_ID,
]);

export interface MacMenuItemPayload {
  id: string;
  label: string;
  shortcut?: string;
  disabled: boolean;
  divider: boolean;
  checked?: boolean;
  submenu?: MacMenuItemPayload[];
}

export interface MacMenuSectionPayload {
  id: string;
  label: string;
  items: MacMenuItemPayload[];
}

export interface MacAppMenuLabels {
  about: string;
  checkForUpdates?: string;
  settings: string;
  services: string;
  hide: string;
  hideOthers: string;
  showAll: string;
  quit: string;
  minimize: string;
  zoom: string;
  fullscreen: string;
}

export interface MacMenuSyncPayload {
  sections: MacMenuSectionPayload[];
  appLabels: MacAppMenuLabels;
  textInputFocused: boolean;
  suppressCustomAccelerators: boolean;
}

function serializeMenuItems(items: MenuItem[], stripHelpAppMenuItems: boolean): MacMenuItemPayload[] {
  const out: MacMenuItemPayload[] = [];
  for (const item of items) {
    if (
      stripHelpAppMenuItems &&
      (item.id === HELP_ABOUT_ID || item.id === HELP_CHECK_UPDATES_ID)
    ) {
      continue;
    }
    const serialized: MacMenuItemPayload = {
      id: item.id,
      label: item.label || '',
      disabled: Boolean(item.disabled),
      divider: Boolean(item.divider),
    };
    if (item.shortcut) {
      serialized.shortcut = item.shortcut;
    }
    if (item.checked !== undefined) {
      serialized.checked = Boolean(item.checked);
    }
    if (item.submenu && item.submenu.length > 0) {
      serialized.submenu = serializeMenuItems(item.submenu, false);
    }
    out.push(serialized);
  }
  return out;
}

export function buildMenuItemLookup(sections: MenuSection[]): Map<string, MenuItem> {
  const map = new Map<string, MenuItem>();
  const visit = (items: MenuItem[]) => {
    for (const item of items) {
      if (item.id && !item.divider) {
        map.set(item.id, item);
      }
      if (item.submenu && item.submenu.length > 0) {
        visit(item.submenu);
      }
    }
  };
  for (const section of sections) {
    visit(section.items);
  }
  return map;
}

export function buildMacMenuSyncPayload(
  sections: MenuSection[],
  options: {
    appLabels: Omit<MacAppMenuLabels, 'checkForUpdates'>;
    textInputFocused: boolean;
    suppressCustomAccelerators: boolean;
  }
): MacMenuSyncPayload {
  const helpSection = sections.find((s) => s.id === 'help');
  const checkUpdatesItem = helpSection?.items.find((it) => it.id === HELP_CHECK_UPDATES_ID);

  return {
    sections: sections.map((section) => ({
      id: section.id,
      label: section.label,
      items: serializeMenuItems(section.items, section.id === 'help'),
    })),
    appLabels: {
      ...options.appLabels,
      ...(checkUpdatesItem?.label ? { checkForUpdates: checkUpdatesItem.label } : {}),
    },
    textInputFocused: options.textInputFocused,
    suppressCustomAccelerators: options.suppressCustomAccelerators,
  };
}

export function dispatchMacMenuAction(
  actionId: string,
  itemLookup: Map<string, MenuItem>,
  options: {
    isTransformActive?: boolean;
    onTransformBlocked?: () => void;
    onAbout?: () => void;
    onSettings?: () => void;
    onQuit?: () => void;
  } = {}
): boolean {
  if (options.isTransformActive && !TRANSFORM_ALLOWED_MENU_IDS.has(actionId)) {
    options.onTransformBlocked?.();
    return false;
  }

  if (actionId === MAC_APP_ABOUT_ID) {
    (options.onAbout ?? (() => uiStoreActions.setAboutModalOpen(true)))();
    return true;
  }
  if (actionId === MAC_APP_SETTINGS_ID) {
    (options.onSettings ?? (() => uiStoreActions.setSettingsModalOpen(true)))();
    return true;
  }
  if (actionId === MAC_APP_QUIT_ID) {
    (options.onQuit ?? (() => requestAppClose()))();
    return true;
  }

  const item = itemLookup.get(actionId);
  if (!item || item.disabled || item.divider) {
    return false;
  }
  item.onClick?.();
  return true;
}

export type MacWindowCommand = 'quit' | 'minimize';

/**
 * Cmd+Q / Cmd+M pressed while the web view has the keyboard focus. These two exist only in the
 * menu bar, so without this they depend on WebKit handing the key press back to AppKit.
 * Returns `null` when something else already took the key or the user bound it to a command.
 */
export function resolveMacWindowCommand(e: KeyboardEvent): MacWindowCommand | null {
  if (e.defaultPrevented) return null;
  const command = matchesKeyboardEvent(e, 'OS+Q')
    ? 'quit'
    : matchesKeyboardEvent(e, 'OS+M')
      ? 'minimize'
      : null;
  if (!command) return null;
  return shortcutManager.matchEvent(e, useUiStore.getState().appSettings.shortcuts)
    ? null
    : command;
}

export interface MacNativeMenuSyncProps {
  menuSections: MenuSection[];
  isTransformActive?: boolean;
  onTransformBlocked?: () => void;
}

export const MacNativeMenuSync: React.FC<MacNativeMenuSyncProps> = React.memo(
  ({ menuSections, isTransformActive = false, onTransformBlocked }) => {
    const [enabled] = useState(() => isMacWkWebViewRuntime());
    const { t } = useI18n();
    const isSettingsModalOpen = useUiStore((s) => s.isSettingsModalOpen);
    const [textInputFocused, setTextInputFocused] = useState(false);

    const itemLookup = useMemo(() => buildMenuItemLookup(menuSections), [menuSections]);
    const itemLookupRef = useRef(itemLookup);
    itemLookupRef.current = itemLookup;

    const transformStateRef = useRef({ isTransformActive, onTransformBlocked });
    transformStateRef.current = { isTransformActive, onTransformBlocked };

    const lastSentSignatureRef = useRef<string>('');

    // Track editable focus so standard Edit shortcuts (Cmd+C/V/X/A/Z) seamlessly use AppKit's
    // First Responder inside modals, rename fields, search boxes, and text inputs.
    useEffect(() => {
      if (!enabled || typeof document === 'undefined') return;
      const updateFocus = () => {
        const next = isEditableTarget(document.activeElement);
        setTextInputFocused((prev) => (prev === next ? prev : next));
      };
      updateFocus();
      document.addEventListener('focusin', updateFocus, true);
      document.addEventListener('focusout', updateFocus, true);
      window.addEventListener('blur', updateFocus);
      return () => {
        document.removeEventListener('focusin', updateFocus, true);
        document.removeEventListener('focusout', updateFocus, true);
        window.removeEventListener('blur', updateFocus);
      };
    }, [enabled]);

    // Subscribe to native macOS menu activation events emitted by Rust.
    useEffect(() => {
      if (!enabled) return;
      let disposed = false;
      let unlisten: (() => void) | undefined;

      void (async () => {
        try {
          const { listen } = await import('@tauri-apps/api/event');
          const off = await listen<string>(EVENT_MACOS_MENU_ACTION, (event) => {
            if (typeof event.payload !== 'string') return;
            const { isTransformActive: locked, onTransformBlocked: notifyBlocked } =
              transformStateRef.current;
            dispatchMacMenuAction(event.payload, itemLookupRef.current, {
              isTransformActive: locked,
              onTransformBlocked: notifyBlocked,
            });
          });
          if (disposed) off();
          else unlisten = off;
        } catch (err) {
          console.warn('Failed to listen for macOS menu events:', err);
        }
      })();

      return () => {
        disposed = true;
        unlisten?.();
      };
    }, [enabled]);

    useEffect(() => {
      if (!enabled) return;
      const handleKeyDown = (e: KeyboardEvent) => {
        const command = resolveMacWindowCommand(e);
        if (!command) return;
        // Also keeps WebKit from passing the key on, so the menu item does not run it again.
        e.preventDefault();
        if (e.repeat) return;
        if (command === 'quit') {
          requestAppClose();
          return;
        }
        void import('@tauri-apps/api/window')
          .then(({ getCurrentWindow }) => getCurrentWindow().minimize())
          .catch((err) => console.warn('Failed to minimize window:', err));
      };
      window.addEventListener('keydown', handleKeyDown);
      return () => window.removeEventListener('keydown', handleKeyDown);
    }, [enabled]);

    // Synchronize the dynamic menu tree to the native macOS menu bar.
    useEffect(() => {
      if (!enabled) return;

      const payload = buildMacMenuSyncPayload(menuSections, {
        appLabels: {
          about: t('About Ink Studio'),
          settings: t('Preferences...'),
          services: t('Services'),
          hide: t('Hide Ink Studio'),
          hideOthers: t('Hide Others'),
          showAll: t('Show All'),
          quit: t('Quit Ink Studio'),
          minimize: t('Minimize'),
          zoom: t('Zoom'),
          fullscreen: t('Toggle Full Screen'),
        },
        textInputFocused,
        suppressCustomAccelerators: isSettingsModalOpen,
      });

      const signature = JSON.stringify(payload);
      if (signature === lastSentSignatureRef.current) return;

      const timer = window.setTimeout(() => {
        if (signature === lastSentSignatureRef.current) return;
        lastSentSignatureRef.current = signature;
        void (async () => {
          try {
            const { invoke } = await import('@tauri-apps/api/core');
            await invoke('sync_macos_menu', { payload });
          } catch (err) {
            lastSentSignatureRef.current = '';
            console.warn('Failed to sync macOS native menu:', err);
          }
        })();
      }, SYNC_DEBOUNCE_MS);

      return () => window.clearTimeout(timer);
    }, [enabled, isSettingsModalOpen, menuSections, t, textInputFocused]);

    return null;
  }
);

MacNativeMenuSync.displayName = 'MacNativeMenuSync';
