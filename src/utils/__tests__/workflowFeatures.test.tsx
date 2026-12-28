import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_APP_SETTINGS,
  DEFAULT_QUICK_PALETTE_CONFIG,
  loadAppSettings,
  sanitizeQuickPaletteConfig,
  sanitizeStartupMode,
  saveAppSettings,
} from '../../types/settings';
import { LayerItem } from '../../types/editor';
import { COMMAND_CATALOG } from '../../types/workspace';
import {
  DEFAULT_COMMAND_BAR_IDS,
  loadWorkspaceState,
  WORKSPACE_STORAGE_KEY,
} from '../workspacePresets';
import {
  buildNextIncrementalFileName,
  buildNextIncrementalStem,
} from '../saveManager/fileNameUtils';
import { DEFAULT_COMMANDS, findShortcutConflicts } from '../shortcutManager';
import { executeWorkspaceCommand, WorkspaceCommandHandlers } from '../../components/CommandBar';
import { RightSidebar } from '../../components/RightSidebar';
import { SettingsModal } from '../../components/SettingsModal';
import { QuickPalettePopover } from '../../components/canvasArea/QuickPalettePopover';
import { DocumentLifecycleManager } from '../../components/DocumentLifecycleManager';
import {
  documentStoreActions,
  toolStoreActions,
  uiStoreActions,
  useToolStore,
  useUiStore,
} from '../../stores';

class MiniText {
  nodeType = 3;
  nodeName = '#text';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniComment {
  nodeType = 8;
  nodeName = '#comment';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniStyle {
  private map = new Map<string, string>();
  [key: string]: unknown;
  setProperty(k: string, v: string) {
    this.map.set(k, String(v));
    this[k] = String(v);
  }
  getPropertyValue(k: string): string {
    return this.map.get(k) ?? '';
  }
  removeProperty(k: string) {
    this.map.delete(k);
    delete this[k];
  }
}

class MiniEl extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: MiniEl | null = null;
  childNodes: Array<MiniEl | MiniText | MiniComment> = [];
  style = new MiniStyle();
  className = '';
  disabled = false;
  type = '';
  checked = false;
  lang = '';
  attrs = new Map<string, string>();
  private _value = '';

  constructor(
    tag: string,
    public ownerDocument: MiniDoc
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v);
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.childNodes
      .map((c) =>
        c instanceof MiniText ? c.nodeValue : c instanceof MiniEl ? c.textContent : ''
      )
      .join('');
  }
  set textContent(val: string) {
    this.childNodes = val ? [new MiniText(val, this.ownerDocument)] : [];
  }
  getBoundingClientRect() {
    return {
      left: 100,
      top: 100,
      right: 140,
      bottom: 124,
      width: 40,
      height: 24,
      x: 100,
      y: 100,
      toJSON: () => ({}),
    };
  }
  focus() {}
  blur() {}
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'class') this.className = String(v);
    if (k === 'lang') this.lang = String(v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  appendChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniEl | MiniText | MiniComment>(
    child: T,
    ref: MiniEl | MiniText | MiniComment | null
  ): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  contains(node: unknown): boolean {
    if (node === this) return true;
    for (const c of this.childNodes) {
      if (c === node) return true;
      if (c instanceof MiniEl && c.contains(node)) return true;
    }
    return false;
  }
  getByTestId(id: string): MiniEl | null {
    if (this.attrs.get('data-testid') === id) return this;
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        const hit = c.getByTestId(id);
        if (hit) return hit;
      }
    }
    return null;
  }
  dispatchEvent(event: Event): boolean {
    if (!event.target) {
      Object.defineProperty(event, 'target', { value: this, configurable: true });
    }
    let cur: MiniEl | null = this;
    while (cur) {
      Object.defineProperty(event, 'currentTarget', { value: cur, configurable: true });
      EventTarget.prototype.dispatchEvent.call(cur, event);
      if (!event.bubbles || event.cancelBubble) break;
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }
  click() {
    this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
  }
}

class MiniDoc extends EventTarget {
  nodeType = 9;
  documentElement: MiniEl;
  body: MiniEl;
  head: MiniEl;
  activeElement: MiniEl | null = null;
  defaultView: unknown;

  constructor() {
    super();
    this.documentElement = new MiniEl('html', this);
    this.head = new MiniEl('head', this);
    this.body = new MiniEl('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) {
    return new MiniEl(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new MiniEl(tag, this);
  }
  createTextNode(text: string) {
    return new MiniText(text, this);
  }
  createComment(text: string) {
    return new MiniComment(text, this);
  }
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  };
}

describe('Workflow Features: Background Color, Startup Mode, Incremental Save & Editable Quick Palette', () => {
  describe('Pure helpers: Incremental Save filenames, Shortcuts, Startup Mode & Quick Palette sanitization', () => {
    it('builds clean incremented filenames across styles without corrupting dots', () => {
      expect(buildNextIncrementalStem('Artwork')).toBe('Artwork_001');
      expect(buildNextIncrementalStem('Artwork_001')).toBe('Artwork_002');
      expect(buildNextIncrementalStem('Artwork_009')).toBe('Artwork_010');
      expect(buildNextIncrementalStem('Artwork_999')).toBe('Artwork_1000');
      expect(buildNextIncrementalStem('Artwork_01')).toBe('Artwork_02');
      expect(buildNextIncrementalStem('Artwork-5')).toBe('Artwork-6');
      expect(buildNextIncrementalStem('Artwork_v02')).toBe('Artwork_v03');
      expect(buildNextIncrementalStem('Artwork v4')).toBe('Artwork v5');
      expect(buildNextIncrementalStem('Chapter 1.2')).toBe('Chapter 1.2_001');
      expect(buildNextIncrementalFileName('Hero.ink.ink*', '.ink')).toBe('Hero_001.ink');
      expect(buildNextIncrementalFileName('Hero_002.psd', '.psd')).toBe('Hero_003.psd');
    });

    it('registers file.saveIncremental shortcut with zero conflicts and exposes Command Bar button', () => {
      const cmd = DEFAULT_COMMANDS.find((c) => c.id === 'file.saveIncremental');
      expect(cmd).toBeDefined();
      expect(cmd?.defaultShortcut).toBe('Ctrl+Alt+S');
      const conflicts = findShortcutConflicts('file.saveIncremental', 'Ctrl+Alt+S', {}, DEFAULT_COMMANDS);
      expect(conflicts).toEqual([]);

      expect(COMMAND_CATALOG.some((c) => c.id === 'save-incremental')).toBe(true);
      expect(DEFAULT_COMMAND_BAR_IDS).toEqual(['save', 'undo', 'redo']);

      const onSaveIncremental = vi.fn();
      const handlers: WorkspaceCommandHandlers = {
        onUndo: () => {},
        onRedo: () => {},
        canUndo: false,
        canRedo: false,
        onSaveIncremental,
        hasOpenDocument: true,
      };
      executeWorkspaceCommand('save-incremental', handlers);
      expect(onSaveIncremental).toHaveBeenCalledTimes(1);
    });

    it('moves an untouched command bar to the short default and keeps a customized one', () => {
      const oldDefault = [
        'save', 'save-incremental', 'undo', 'redo', 'flip-h', 'flip-v',
        'clear-layer', 'merge-down', 'toggle-palettes', 'toggle-quick-brushes',
      ];
      const stored = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
        removeItem: (key: string) => void stored.delete(key),
      });
      const load = (commandBarIds: string[]) => {
        stored.set(
          WORKSPACE_STORAGE_KEY,
          JSON.stringify({ commandBarIds, migratedCommandBarSaveIncremental: true })
        );
        return loadWorkspaceState();
      };

      expect(load(oldDefault).commandBarIds).toEqual(['save', 'undo', 'redo']);
      expect(load(['undo', 'merge-down']).commandBarIds).toEqual(['undo', 'merge-down']);
      expect(load(oldDefault).headerButtonIds).toEqual(['flip-h']);
      vi.unstubAllGlobals();
    });

    it('defaults Startup Mode to home and persists/sanitizes Startup Mode & Quick Palette config', () => {
      expect(DEFAULT_APP_SETTINGS.startupMode).toBe('home');
      expect(sanitizeStartupMode('home')).toBe('home');
      expect(sanitizeStartupMode('new-canvas')).toBe('new-canvas');
      expect(sanitizeStartupMode('workspace')).toBe('workspace');
      expect(sanitizeStartupMode('invalid')).toBe('home');

      const sanitizedQp = sanitizeQuickPaletteConfig({
        showColors: true,
        colorMode: 'custom',
        customColors: ['#FF0000', 'not-a-color', '#ff0000', '#00ff88'],
        showSizeSlider: false,
        showOpacitySlider: true,
        actionIds: ['undo', 'save-incremental', 'bogus-id', 'undo'],
      });
      expect(sanitizedQp).toEqual({
        showColors: true,
        colorMode: 'custom',
        customColors: ['#ff0000', '#00ff88'],
        showSizeSlider: false,
        showOpacitySlider: true,
        actionIds: ['undo', 'save-incremental'],
      });

      const prevStorage = globalThis.localStorage;
      (globalThis as unknown as { localStorage: Storage }).localStorage = createMemoryStorage();
      try {
        saveAppSettings({
          ...DEFAULT_APP_SETTINGS,
          startupMode: 'new-canvas',
          quickPalette: sanitizedQp,
        });
        const loaded = loadAppSettings();
        expect(loaded.startupMode).toBe('new-canvas');
        expect(loaded.quickPalette).toEqual(sanitizedQp);
      } finally {
        (globalThis as unknown as { localStorage: Storage }).localStorage = prevStorage;
      }
    });
  });

  describe('UI integration (Background color picker, Startup Mode, Editable Quick Palette)', () => {
    let miniDoc: MiniDoc;
    let host: MiniEl;
    let root: Root | null = null;
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevStorage = globalThis.localStorage;
    const prevHTMLEl = (globalThis as unknown as Record<string, unknown>).HTMLElement;
    const prevEl = (globalThis as unknown as Record<string, unknown>).Element;
    const prevNode = (globalThis as unknown as Record<string, unknown>).Node;
    const prevReactAct = (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;

    beforeEach(() => {
      (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
        true;
      const memStorage = createMemoryStorage();
      (globalThis as unknown as { localStorage: Storage }).localStorage = memStorage;

      miniDoc = new MiniDoc();
      class MockIFrame extends MiniEl {}
      const fakeWin = Object.assign(new EventTarget(), {
        document: miniDoc,
        innerWidth: 1280,
        innerHeight: 800,
        HTMLElement: MiniEl,
        HTMLIFrameElement: MockIFrame,
        Element: MiniEl,
        Node: MiniEl,
        localStorage: memStorage,
        navigator: { userAgent: 'Mozilla/5.0', platform: 'Win32', language: 'en-US' },
        matchMedia: () => ({
          matches: false,
          addEventListener: () => {},
          removeEventListener: () => {},
        }),
        requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
        cancelAnimationFrame: (id: number) => clearTimeout(id),
      });
      miniDoc.defaultView = fakeWin;
      (globalThis as unknown as { document: unknown }).document = miniDoc;
      (globalThis as unknown as { window: unknown }).window = fakeWin;
      (globalThis as unknown as Record<string, unknown>).HTMLElement = MiniEl;
      (globalThis as unknown as Record<string, unknown>).Element = MiniEl;
      (globalThis as unknown as Record<string, unknown>).Node = MiniEl;
      host = miniDoc.createElement('div');
      miniDoc.body.appendChild(host);

      uiStoreActions.updateAppSettings({
        ...DEFAULT_APP_SETTINGS,
        startupMode: 'home',
        quickPalette: {
          ...DEFAULT_QUICK_PALETTE_CONFIG,
          customColors: [...DEFAULT_QUICK_PALETTE_CONFIG.customColors],
          actionIds: [...DEFAULT_QUICK_PALETTE_CONFIG.actionIds],
        },
      });
      uiStoreActions.setAppView('home');
      documentStoreActions.commitDocumentState({
        documents: [],
        activeDocumentId: '',
        activeLayerId: '',
      });
      toolStoreActions.setPrimaryColor('#2563eb', true);
    });

    afterEach(() => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      (globalThis as unknown as { document: unknown }).document = prevDoc;
      (globalThis as unknown as { window: unknown }).window = prevWin;
      (globalThis as unknown as { localStorage: Storage }).localStorage = prevStorage;
      (globalThis as unknown as Record<string, unknown>).HTMLElement = prevHTMLEl;
      (globalThis as unknown as Record<string, unknown>).Element = prevEl;
      (globalThis as unknown as Record<string, unknown>).Node = prevNode;
      (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
        prevReactAct;
    });

    it('lets the user quickly recolor a locked Background layer from the Layers panel', async () => {
      const onSetBackgroundColor = vi.fn();
      const layers: LayerItem[] = [
        {
          id: 'layer-1-doc1',
          name: 'Layer 1',
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          parentId: null,
        },
        {
          id: 'layer-bg-doc1',
          name: 'Background',
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: true,
          parentId: null,
          backgroundColor: '#ffffff',
        },
      ];

      await act(async () => {
        root = createRoot(host as unknown as Element);
        root.render(
          <RightSidebar
            dockedMode="layers"
            primaryColor="#e11d48"
            historyList={[]}
            historyIndex={0}
            onJumpToHistory={() => {}}
            canUndo={false}
            canRedo={false}
            onUndo={() => {}}
            onRedo={() => {}}
            layers={layers}
            activeLayerId="layer-1-doc1"
            onSelectLayer={() => {}}
            onAddLayer={() => {}}
            onDuplicateLayer={() => {}}
            onDeleteLayer={() => {}}
            onToggleVisibility={() => {}}
            onSetBackgroundColor={onSetBackgroundColor}
            onSetOpacity={() => {}}
            onSetBlendMode={() => {}}
            onToggleLock={() => {}}
            onToggleCollapse={() => {}}
            onRenameLayer={() => {}}
            onMoveLayerToFolder={() => {}}
          />
        );
        await Promise.resolve();
      });

      const swatchBtn = host.getByTestId('bg-layer-color-btn');
      expect(swatchBtn).not.toBeNull();

      await act(async () => {
        swatchBtn!.click();
        await Promise.resolve();
      });

      expect(host.getByTestId('bg-color-popover')).not.toBeNull();

      // Click Warm Paper preset
      await act(async () => {
        host.getByTestId('bg-preset-warm-paper')!.click();
        await Promise.resolve();
      });
      expect(onSetBackgroundColor).toHaveBeenCalledWith('layer-bg-doc1', '#f7f3e8');

      // Click Transparent preset
      await act(async () => {
        host.getByTestId('bg-preset-transparent')!.click();
        await Promise.resolve();
      });
      expect(onSetBackgroundColor).toHaveBeenCalledWith('layer-bg-doc1', 'transparent');

      // Click Use Current Color
      await act(async () => {
        host.getByTestId('bg-color-use-primary')!.click();
        await Promise.resolve();
      });
      expect(onSetBackgroundColor).toHaveBeenCalledWith('layer-bg-doc1', '#e11d48');
    });

    it('lets the user pick Startup Mode in SettingsModal and applies it in DocumentLifecycleManager', async () => {
      const onUpdateSettings = vi.fn((next) => uiStoreActions.updateAppSettings(next));

      await act(async () => {
        root = createRoot(host as unknown as Element);
        root.render(
          <SettingsModal
            isOpen
            onClose={() => {}}
            settings={{ ...DEFAULT_APP_SETTINGS, startupMode: 'home' }}
            onUpdateSettings={onUpdateSettings}
            onShowToast={() => {}}
          />
        );
        await Promise.resolve();
      });

      expect(host.getByTestId('settings-startup-mode-section')).not.toBeNull();
      expect(host.getByTestId('settings-startup-mode-home')?.getAttribute('aria-pressed')).toBe('true');

      await act(async () => {
        host.getByTestId('settings-startup-mode-new-canvas')!.click();
        await Promise.resolve();
      });

      expect(useUiStore.getState().appSettings.startupMode).toBe('new-canvas');

      // Mounting DocumentLifecycleManager with startupMode='new-canvas' auto-creates a canvas using defaults
      const onCreateNewCanvas = vi.fn();
      await act(async () => {
        root!.render(
          <DocumentLifecycleManager
            layers={[]}
            activeLayerId=""
            resetToNewCanvas={() => ({ layers: [], activeLayerId: '' })}
            onSelectDocument={() => {}}
            onCreateNewCanvas={onCreateNewCanvas}
          />
        );
        await Promise.resolve();
      });

      expect(onCreateNewCanvas).toHaveBeenCalledWith(
        expect.objectContaining({
          width: DEFAULT_APP_SETTINGS.defaultWidth,
          height: DEFAULT_APP_SETTINGS.defaultHeight,
          dpi: DEFAULT_APP_SETTINGS.defaultDpi,
          colorMode: DEFAULT_APP_SETTINGS.defaultColorMode,
          backgroundColor: DEFAULT_APP_SETTINGS.defaultBgColor,
        })
      );
    });

    it('lets the user edit Quick Palette colors, sliders, and actions inline and execute added commands', async () => {
      const onClose = vi.fn();
      const onSaveIncremental = vi.fn();
      const onUpdateBrushSettings = vi.fn();
      const handlers: WorkspaceCommandHandlers = {
        onUndo: vi.fn(),
        onRedo: vi.fn(),
        canUndo: true,
        canRedo: true,
        onFlipHorizontal: vi.fn(),
        onSaveIncremental,
        hasOpenDocument: true,
      };

      await act(async () => {
        root = createRoot(host as unknown as Element);
        root.render(
          <QuickPalettePopover
            pos={{ x: 100, y: 100 }}
            onClose={onClose}
            brushSettings={useToolStore.getState().brushSettings}
            onUpdateBrushSettings={onUpdateBrushSettings}
            commandHandlers={handlers}
            hasOpenDocument
          />
        );
        await Promise.resolve();
      });

      // Default Quick Palette renders Undo, Redo, Flip H & Size slider (no opacity slider yet)
      expect(host.getByTestId('quick-palette-action-undo')).not.toBeNull();
      expect(host.getByTestId('quick-palette-action-redo')).not.toBeNull();
      expect(host.getByTestId('quick-palette-action-flip-h')).not.toBeNull();
      expect(host.getByTestId('quick-palette-size-slider')).not.toBeNull();
      expect(host.getByTestId('quick-palette-opacity-slider')).toBeNull();

      // Enter Edit mode
      await act(async () => {
        host.getByTestId('quick-palette-edit-btn')!.click();
        await Promise.resolve();
      });
      expect(host.getByTestId('quick-palette-editor')).not.toBeNull();

      // Switch to Custom colors and add current primary color (#2563eb)
      await act(async () => {
        host.getByTestId('quick-palette-mode-custom')!.click();
        await Promise.resolve();
      });
      await act(async () => {
        host.getByTestId('quick-palette-add-current-color-btn')!.click();
        await Promise.resolve();
      });
      expect(useUiStore.getState().appSettings.quickPalette.colorMode).toBe('custom');
      expect(useUiStore.getState().appSettings.quickPalette.customColors).toContain('#2563eb');

      // Enable Opacity slider and add Save Incremental action
      await act(async () => {
        uiStoreActions.updateQuickPalette({ showOpacitySlider: true });
        host.getByTestId('quick-palette-add-action-save-incremental')!.click();
        await Promise.resolve();
      });
      expect(useUiStore.getState().appSettings.quickPalette.actionIds).toContain('save-incremental');

      // Exit Edit mode
      await act(async () => {
        host.getByTestId('quick-palette-done-btn')!.click();
        await Promise.resolve();
      });

      expect(host.getByTestId('quick-palette-opacity-slider')).not.toBeNull();
      const incBtn = host.getByTestId('quick-palette-action-save-incremental');
      expect(incBtn).not.toBeNull();

      await act(async () => {
        incBtn!.click();
        await Promise.resolve();
      });
      expect(onSaveIncremental).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});
