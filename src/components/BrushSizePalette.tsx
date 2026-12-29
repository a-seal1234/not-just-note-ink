import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  Menu,
  Pencil,
  Paintbrush,
  Square,
  Eraser,
  Sparkles,
  RotateCcw,
} from 'lucide-react';
import { ToolType } from '../types/editor';
import { ThemePreset } from '../types/settings';
import { BRUSH_SIZE_PRESETS } from '../utils/brushPresetManager';
import { useI18n } from '../i18n';
import { getActiveCssZoom } from '../utils/interfaceScale';

const MENU_WIDTH = 176;
const MENU_HEIGHT = 92;

export interface BrushSizePaletteProps {
  currentSize: number;
  onSelectSize: (size: number) => void;
  activeBrushName: string;
  tool: ToolType;
  presetId?: string;
  onResetSizeToDefault?: () => void;
  onResetAllSettings?: () => void;
  className?: string;
  hideHeader?: boolean;
  themePreset?: ThemePreset;
}

export const BrushSizePalette: React.FC<BrushSizePaletteProps> = React.memo(({
  currentSize,
  onSelectSize,
  activeBrushName,
  tool,
  presetId,
  onResetSizeToDefault,
  onResetAllSettings,
  className = '',
  hideHeader = false,
  themePreset = 'modern',
}) => {
  const { t, td } = useI18n();
  // The menu is wider than a narrow panel, which would cut it off, so it opens on top of the page
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const showMenu = menuPos !== null;
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const displayBrushName = activeBrushName ? td(activeBrushName) : t('Brush');

  useEffect(() => {
    if (!showMenu) return;
    const close = () => setMenuPos(null);
    const handleOutsidePress = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!menuRef.current?.contains(target) && !menuBtnRef.current?.contains(target)) close();
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    // Panels and the canvas keep their presses to themselves, so look at them first
    window.addEventListener('pointerdown', handleOutsidePress, true);
    window.addEventListener('keydown', handleKey);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePress, true);
      window.removeEventListener('keydown', handleKey);
      window.removeEventListener('resize', close);
    };
  }, [showMenu]);

  const toggleMenu = () => {
    const rect = menuBtnRef.current?.getBoundingClientRect();
    if (showMenu || !rect) {
      setMenuPos(null);
      return;
    }
    // The web build scales the interface with CSS zoom, which scales `left` and `top` again
    const zoom = getActiveCssZoom();
    setMenuPos({
      left: Math.max(8, Math.min(rect.left / zoom, window.innerWidth / zoom - MENU_WIDTH - 8)),
      top: Math.max(8, Math.min(rect.bottom / zoom + 2, window.innerHeight / zoom - MENU_HEIGHT - 8)),
    });
  };

  const renderToolIcon = () => {
    if (tool === 'eraser') {
      return <Eraser className="w-3.5 h-3.5 text-ui-danger shrink-0" />;
    }
    if (tool === 'decoration') {
      return <Sparkles className="w-3.5 h-3.5 text-ui-accent shrink-0" />;
    }
    if (presetId?.startsWith('pencil')) {
      return <Pencil className="w-3.5 h-3.5 text-ui-warning shrink-0" />;
    }
    if (presetId === 'square-digital') {
      return <Square className="w-3.5 h-3.5 text-ui-success shrink-0" />;
    }
    return <Paintbrush className="w-3.5 h-3.5 shrink-0 text-ui-accent" />;
  };

  const renderSizeCircle = (size: number) => {
    const dotClass = 'bg-ui-primary';
    const smallMap: Array<[number, number]> = [
      [0.7, 1.5],
      [1, 2],
      [1.5, 2.5],
      [2, 3],
      [2.5, 3.5],
      [3, 4],
      [4, 5],
      [5, 6],
      [6, 7],
      [7, 8],
      [8, 9.5],
      [10, 11.5],
      [12, 13.5],
      [15, 15.5],
      [17, 17.5],
      [20, 19.5],
    ];
    for (const [maxSize, px] of smallMap) {
      if (size <= maxSize) {
        return (
          <div
            className={`rounded-full ${dotClass}`}
            style={{ width: `${px}px`, height: `${px}px` }}
          />
        );
      }
    }
    if (size <= 30) {
      const d = size <= 25 ? 22 : 24;
      const top = size <= 25 ? 3 : 4;
      return (
        <div
          className="h-[16px] overflow-hidden flex items-end justify-center relative"
          style={{ width: `${d}px` }}
        >
          <div
            className={`rounded-full ${dotClass} relative`}
            style={{ width: `${d}px`, height: `${d}px`, top: `${top}px` }}
          />
          <div className="absolute bottom-0 w-full h-[1px] bg-ui-strong" />
        </div>
      );
    }

    const domeDiameter = Math.min(30, 22 + Math.min(8, Math.log10(size / 30) * 4));
    return (
      <div className="w-[26px] h-[16px] overflow-hidden flex items-end justify-center relative">
        <div
          className={`rounded-full ${dotClass} relative`}
          style={{
            width: `${domeDiameter}px`,
            height: `${domeDiameter}px`,
            top: `${domeDiameter * 0.22}px`,
          }}
        />
        <div className="absolute bottom-0 w-full h-[1px] bg-ui-strong" />
      </div>
    );
  };

  return (
    <div
      data-testid="brush-size-palette"
      data-theme-preset={themePreset}
      className={`@container flex flex-col h-full min-h-0 select-none bg-ui-panel text-ui-primary ${className}`}
    >
      {!hideHeader && (
        <div className="h-7 px-2 @max-[7rem]:px-0.5 flex items-center justify-between shrink-0 relative bg-ui-header border-b border-ui-subtle text-ui-primary">
          <div className="flex items-center space-x-1.5 min-w-0">
            <div className="relative">
              <button
                ref={menuBtnRef}
                type="button"
                onClick={toggleMenu}
                title={t('Brush Size Options')}
                className="p-1 rounded-ui-xs transition-colors cursor-pointer text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover"
              >
                <Menu className="w-3.5 h-3.5" />
              </button>

              {menuPos && createPortal(
                <div
                  ref={menuRef}
                  data-testid="brush-size-menu"
                  style={{ left: menuPos.left, top: menuPos.top, width: MENU_WIDTH }}
                  className="fixed rounded-ui-md shadow-ui-popover py-1 z-50 text-[11px] bg-ui-elevated border border-ui-default text-ui-secondary">
                  {onResetSizeToDefault && (
                    <button
                      type="button"
                      onClick={() => {
                        onResetSizeToDefault();
                        setMenuPos(null);
                      }}
                      className="w-full px-3 py-1.5 text-left hover:bg-ui-control-hover hover:text-ui-primary flex items-center space-x-2 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3 text-ui-accent" />
                      <span>{t('Reset Size to Default')}</span>
                    </button>
                  )}
                  {onResetAllSettings && (
                    <button
                      type="button"
                      onClick={() => {
                        onResetAllSettings();
                        setMenuPos(null);
                      }}
                      className="w-full px-3 py-1.5 text-left hover:bg-ui-danger/15 hover:text-ui-danger flex items-center space-x-2 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3 text-ui-danger" />
                      <span>{t('Reset All Brush Settings')}</span>
                    </button>
                  )}
                  <div className="px-3 py-1 text-[10px] font-ui-mono tabular-nums text-ui-muted border-t border-ui-subtle mt-1">
                    {t('Current: {size} px', { size: currentSize })}
                  </div>
                </div>,
                document.body
              )}
            </div>

            {/* A single column of sizes only has room for the menu and the size */}
            <span className="contents @max-[7rem]:hidden">{renderToolIcon()}</span>

            <span
              className="text-[11px] font-medium tracking-tight truncate @max-[7rem]:hidden"
              title={t('Brush size [{name}]', { name: displayBrushName })}
            >
              {displayBrushName}
            </span>
          </div>

          <span className="text-[10px] font-ui-mono tabular-nums px-1.5 @max-[7rem]:px-0.5 py-0.5 rounded-ui-xs shrink-0 bg-ui-input text-ui-accent">
            {currentSize}px
          </span>
        </div>
      )}

      {/* Responsive CSP-style grid of brush size presets */}
      <div className="px-2 @max-[7rem]:px-1 py-1 flex-1 min-h-0 overflow-y-auto">
        <div className="grid grid-cols-[repeat(auto-fill,minmax(32px,1fr))] gap-px">
          {BRUSH_SIZE_PRESETS.map((preset) => {
            const isSelected = Math.abs(currentSize - preset) < 0.05;

            return (
              <button
                key={preset}
                type="button"
                onClick={() => onSelectSize(preset)}
                title={`${preset} px`}
                aria-pressed={isSelected}
                className={`h-10 flex flex-col items-center justify-between py-1 px-0.5 rounded-ui-xs transition-colors cursor-pointer relative ${
                  isSelected
                    ? 'bg-ui-accent-subtle text-ui-accent font-semibold'
                    : 'hover:bg-ui-control-hover text-ui-muted hover:text-ui-primary'
                }`}
              >
                <div className="w-full h-4 flex items-center justify-center overflow-hidden">
                  {renderSizeCircle(preset)}
                </div>

                <span className="text-[9px] font-ui-mono tabular-nums tracking-tight leading-none text-center">
                  {preset}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
});

BrushSizePalette.displayName = 'BrushSizePalette';
