import React, { useEffect, useRef, useState } from 'react';
import { LayoutGrid, Maximize2 } from 'lucide-react';
import type { MenuItem, MenuSection } from '../types/editor';
import type {
  NotebookGridSize,
  NotebookLayoutDirection,
  NotebookLayoutMode,
} from '../utils/notebookContracts';
import { useI18n, type I18nHookValue } from '../i18n';

type TranslateFn = I18nHookValue['t'];

/**
 * Continuous Scroll — Notebook Layout quick switcher (Focus Cross UX task).
 *
 * A compact top-bar button (next to the zoom controls) opening a popover with
 * 1-tap layout picks — Linear (Vertical/Horizontal), Focus Cross (+), Spread
 * (2-Page), Grid (3×3 / 5×5) — plus a "Fit Current Page" action that snaps
 * zoom/pan back to the active focus page. Rendered ONLY while a Notebook
 * document is active (single-page Canvas mode never shows it).
 *
 * The same options are exposed in the View menu via
 * {@link buildNotebookLayoutMenuItems} / {@link injectNotebookLayoutMenuItems}.
 */
export interface NotebookLayoutSwitcherProps {
  layoutMode: NotebookLayoutMode;
  centerSize: NotebookGridSize;
  direction: NotebookLayoutDirection;
  onLayoutModeChange: (mode: NotebookLayoutMode) => void;
  onCenterSizeChange: (size: NotebookGridSize) => void;
  onDirectionChange: (direction: NotebookLayoutDirection) => void;
  onFitCurrentPage: () => void;
}

interface LayoutOption {
  id: string;
  label: string;
  checked: boolean;
  pick: () => void;
}

function buildLayoutOptions(props: NotebookLayoutSwitcherProps, t: TranslateFn): LayoutOption[] {
  const { layoutMode, centerSize, direction } = props;
  return [
    {
      id: 'linear-vertical',
      label: t('Linear — Vertical'),
      checked: layoutMode === 'linear' && direction === 'vertical',
      pick: () => {
        props.onLayoutModeChange('linear');
        props.onDirectionChange('vertical');
      },
    },
    {
      id: 'linear-horizontal',
      label: t('Linear — Horizontal'),
      checked: layoutMode === 'linear' && direction === 'horizontal',
      pick: () => {
        props.onLayoutModeChange('linear');
        props.onDirectionChange('horizontal');
      },
    },
    {
      id: 'cross',
      label: t('Focus Cross (+)'),
      checked: layoutMode === 'cross',
      pick: () => props.onLayoutModeChange('cross'),
    },
    {
      id: 'spread',
      label: t('Spread (2-Page)'),
      checked: layoutMode === 'spread',
      pick: () => props.onLayoutModeChange('spread'),
    },
    {
      id: 'grid-3',
      label: t('Grid 3×3'),
      checked: layoutMode === 'grid' && centerSize === 3,
      pick: () => {
        props.onLayoutModeChange('grid');
        props.onCenterSizeChange(3);
      },
    },
    {
      id: 'grid-5',
      label: t('Grid 5×5'),
      checked: layoutMode === 'grid' && centerSize === 5,
      pick: () => {
        props.onLayoutModeChange('grid');
        props.onCenterSizeChange(5);
      },
    },
  ];
}

function activeLayoutLabel(
  layoutMode: NotebookLayoutMode,
  centerSize: NotebookGridSize,
  direction: NotebookLayoutDirection,
  t: TranslateFn
): string {
  switch (layoutMode) {
    case 'cross':
      return t('Focus Cross');
    case 'spread':
      return t('Spread');
    case 'grid':
      // NOTE: the project i18n `interpolate` matches SINGLE-brace `{param}`
      // tokens (not i18next `{{param}}`), so use `{size}` here.
      return t('Grid {size}×{size}', { size: centerSize });
    case 'linear':
    default:
      return direction === 'horizontal' ? t('Linear ↔') : t('Linear ↕');
  }
}

export const NotebookLayoutSwitcher: React.FC<NotebookLayoutSwitcherProps> = React.memo((props) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Close on outside pointerdown / Escape.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const options = buildLayoutOptions(props, t);
  const label = activeLayoutLabel(props.layoutMode, props.centerSize, props.direction, t);

  return (
    <div ref={containerRef} className="relative" data-testid="notebook-layout-switcher">
      <button
        type="button"
        data-testid="notebook-layout-switcher-button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t('Notebook Layout')}
        className="h-6 px-1.5 rounded-ui-sm bg-ui-input hover:bg-ui-control-hover border border-ui-subtle text-[11px] font-ui-mono text-ui-muted hover:text-ui-primary flex items-center gap-1 transition-colors cursor-pointer"
      >
        <LayoutGrid className="w-3 h-3" />
        <span data-testid="notebook-layout-switcher-label">{label}</span>
      </button>
      {open && (
        <div
          role="menu"
          data-testid="notebook-layout-switcher-menu"
          className="absolute right-0 top-full mt-1 min-w-[184px] rounded-ui-md bg-ui-elevated border border-ui-default p-1 z-[9998] text-[11px] text-ui-primary shadow-lg"
        >
          {options.map((option) => (
            <button
              key={option.id}
              type="button"
              role="menuitemradio"
              aria-checked={option.checked}
              data-testid={`notebook-layout-option-${option.id}`}
              onClick={() => {
                option.pick();
                setOpen(false);
              }}
              className="w-full px-2 py-1 rounded-ui-xs flex items-center justify-between gap-2 text-left hover:bg-ui-control-hover transition-colors cursor-pointer"
            >
              <span>{option.label}</span>
              {option.checked && <CheckMark />}
            </button>
          ))}
          <div className="my-1 border-t border-ui-default" />
          <button
            type="button"
            role="menuitem"
            data-testid="notebook-layout-fit-button"
            onClick={() => {
              props.onFitCurrentPage();
              setOpen(false);
            }}
            className="w-full px-2 py-1 rounded-ui-xs flex items-center gap-1.5 text-left hover:bg-ui-control-hover transition-colors cursor-pointer"
          >
            <Maximize2 className="w-3 h-3" />
            <span>{t('Fit Current Page')}</span>
          </button>
        </div>
      )}
    </div>
  );
});
NotebookLayoutSwitcher.displayName = 'NotebookLayoutSwitcher';

const CheckMark: React.FC = () => (
  <svg viewBox="0 0 12 12" className="w-3 h-3 text-ui-accent" aria-hidden="true">
    <path d="M2.5 6.5L4.5 8.5L9.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/**
 * View-menu representation of the switcher: a single "Notebook Layout" item
 * whose submenu carries the same quick picks + Fit Current Page (MenuBar
 * supports one submenu level with checkable items). Hook-free — `t` is passed
 * in so callers can build items inside useMemo/render.
 */
export function buildNotebookLayoutMenuItems(props: NotebookLayoutSwitcherProps, t: TranslateFn): MenuItem[] {
  const options = buildLayoutOptions(props, t);
  return [
    {
      id: 'notebook-layout',
      label: t('Notebook Layout'),
      submenu: [
        ...options.map((option) => ({
          id: `notebook-layout-${option.id}`,
          label: option.label,
          checked: option.checked,
          onClick: option.pick,
        })),
        {
          id: 'notebook-layout-fit',
          label: t('Fit Current Page'),
          divider: true,
          onClick: props.onFitCurrentPage,
        },
      ],
    },
  ];
}

/**
 * Inject the Notebook Layout items into the View menu section (no-op when the
 * section is absent). Returns a new array; the input is not mutated.
 */
export function injectNotebookLayoutMenuItems(sections: MenuSection[], items: MenuItem[]): MenuSection[] {
  if (items.length === 0) return sections;
  return sections.map((section) =>
    section.id === 'view' ? { ...section, items: [...section.items, ...items] } : section
  );
}