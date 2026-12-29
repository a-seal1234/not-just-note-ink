/**
 * Continuous Scroll — Focus Cross UX: Notebook Layout quick switcher.
 *
 * Static-markup smoke tests (repo convention: no jsdom) for the top-bar
 * switcher button + per-mode label, plus pure-function coverage of the
 * View-menu item builder (checked states, quick-pick handlers, Fit Current
 * Page) and the View-section injection helper.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MenuSection } from '../../types/editor';
import {
  NotebookLayoutSwitcher,
  buildNotebookLayoutMenuItems,
  injectNotebookLayoutMenuItems,
  type NotebookLayoutSwitcherProps,
} from '../NotebookLayoutSwitcher';

// Identity translator with {param} interpolation (the project i18n matches
// SINGLE-brace tokens, not i18next `{{param}}`).
const identityT = ((key: string, params?: Record<string, unknown>) =>
  params
    ? key.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ''))
    : key) as Parameters<typeof buildNotebookLayoutMenuItems>[1];

function baseProps(over: Partial<NotebookLayoutSwitcherProps> = {}): NotebookLayoutSwitcherProps {
  return {
    layoutMode: 'linear',
    centerSize: 3,
    direction: 'vertical',
    onLayoutModeChange: vi.fn(),
    onCenterSizeChange: vi.fn(),
    onDirectionChange: vi.fn(),
    onFitCurrentPage: vi.fn(),
    ...over,
  };
}

describe('NotebookLayoutSwitcher (top bar)', () => {
  it('renders the switcher button with the active layout label', () => {
    const cases: Array<[NotebookLayoutSwitcherProps, string]> = [
      [baseProps({ layoutMode: 'linear', direction: 'vertical' }), 'Linear ↕'],
      [baseProps({ layoutMode: 'linear', direction: 'horizontal' }), 'Linear ↔'],
      [baseProps({ layoutMode: 'cross' }), 'Focus Cross'],
      [baseProps({ layoutMode: 'spread' }), 'Spread'],
      [baseProps({ layoutMode: 'grid', centerSize: 3 }), 'Grid 3×3'],
      [baseProps({ layoutMode: 'grid', centerSize: 5 }), 'Grid 5×5'],
    ];
    for (const [props, label] of cases) {
      const html = renderToStaticMarkup(<NotebookLayoutSwitcher {...props} />);
      expect(html).toContain('notebook-layout-switcher-button');
      expect(html).toContain('notebook-layout-switcher-label');
      expect(html).toContain(label);
      // The popover is closed initially — no menu in the markup.
      expect(html).not.toContain('notebook-layout-switcher-menu');
    }
  });

  it('exposes menu semantics on the trigger (aria-haspopup/expanded)', () => {
    const html = renderToStaticMarkup(<NotebookLayoutSwitcher {...baseProps()} />);
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
  });
});

describe('buildNotebookLayoutMenuItems (View menu)', () => {
  it('builds one submenu item with all quick picks + Fit Current Page', () => {
    const items = buildNotebookLayoutMenuItems(baseProps(), identityT);
    expect(items).toHaveLength(1);
    const parent = items[0];
    expect(parent.id).toBe('notebook-layout');
    expect(parent.label).toBe('Notebook Layout');
    const submenu = parent.submenu ?? [];
    expect(submenu.map((item) => item.id)).toEqual([
      'notebook-layout-linear-vertical',
      'notebook-layout-linear-horizontal',
      'notebook-layout-cross',
      'notebook-layout-spread',
      'notebook-layout-grid-3',
      'notebook-layout-grid-5',
      'notebook-layout-fit',
    ]);
    // Fit is separated by a divider.
    expect(submenu[submenu.length - 1].divider).toBe(true);
  });

  it('marks exactly the active arrangement as checked', () => {
    const checkedIds = (props: NotebookLayoutSwitcherProps): string[] => {
      const submenu = buildNotebookLayoutMenuItems(props, identityT)[0].submenu ?? [];
      return submenu.filter((item) => item.checked).map((item) => item.id);
    };
    expect(checkedIds(baseProps({ layoutMode: 'linear', direction: 'vertical' }))).toEqual([
      'notebook-layout-linear-vertical',
    ]);
    expect(checkedIds(baseProps({ layoutMode: 'linear', direction: 'horizontal' }))).toEqual([
      'notebook-layout-linear-horizontal',
    ]);
    expect(checkedIds(baseProps({ layoutMode: 'cross' }))).toEqual(['notebook-layout-cross']);
    expect(checkedIds(baseProps({ layoutMode: 'spread' }))).toEqual(['notebook-layout-spread']);
    expect(checkedIds(baseProps({ layoutMode: 'grid', centerSize: 3 }))).toEqual([
      'notebook-layout-grid-3',
    ]);
    expect(checkedIds(baseProps({ layoutMode: 'grid', centerSize: 5 }))).toEqual([
      'notebook-layout-grid-5',
    ]);
  });

  it('quick picks write the right settings', () => {
    const props = baseProps();
    const submenu = buildNotebookLayoutMenuItems(props, identityT)[0].submenu ?? [];
    const byId = new Map(submenu.map((item) => [item.id, item]));

    byId.get('notebook-layout-cross')!.onClick?.();
    expect(props.onLayoutModeChange).toHaveBeenCalledWith('cross');

    byId.get('notebook-layout-linear-horizontal')!.onClick?.();
    expect(props.onLayoutModeChange).toHaveBeenCalledWith('linear');
    expect(props.onDirectionChange).toHaveBeenCalledWith('horizontal');

    byId.get('notebook-layout-grid-5')!.onClick?.();
    expect(props.onLayoutModeChange).toHaveBeenCalledWith('grid');
    expect(props.onCenterSizeChange).toHaveBeenCalledWith(5);

    byId.get('notebook-layout-fit')!.onClick?.();
    expect(props.onFitCurrentPage).toHaveBeenCalledTimes(1);
  });
});

describe('injectNotebookLayoutMenuItems', () => {
  const sections: MenuSection[] = [
    { id: 'file', label: 'File', items: [] },
    { id: 'view', label: 'View', items: [{ id: 'zoom-in', label: 'Zoom In' }] },
    { id: 'help', label: 'Help', items: [] },
  ];

  it('injects into the View section only, leaving others untouched', () => {
    const items = buildNotebookLayoutMenuItems(baseProps(), identityT);
    const result = injectNotebookLayoutMenuItems(sections, items);
    expect(result).toHaveLength(3);
    expect(result[0].items).toHaveLength(0); // file untouched
    expect(result[1].items).toHaveLength(2); // view: zoom-in + notebook-layout
    expect(result[1].items[1].id).toBe('notebook-layout');
    expect(result[2].items).toHaveLength(0); // help untouched
    // Input sections are not mutated.
    expect(sections[1].items).toHaveLength(1);
  });

  it('is a no-op for empty items', () => {
    expect(injectNotebookLayoutMenuItems(sections, [])).toBe(sections);
  });
});