import React, { useRef } from 'react';
import {
  Paintbrush,
  Eraser,
  PanelLeftClose,
  PanelLeftOpen,
  ArrowLeftRight,
  PaintBucket,
  PaintRoller,
  Type,
  Frame,
  Scaling,
  Pipette,
  MousePointer2,
  Shapes,
  Ruler,
  Blend,
  Droplets,
  Feather,
  Box,
  Sparkles,
} from 'lucide-react';
import { ToolType, isSelectionTool } from '../types/editor';
import { FINGER_ASSIGNABLE_TOOLS } from '../types/touch';
import { LiquifyIcon } from './LiquifyIcon';
import { SelectionToolIcon } from './SelectionToolIcon';
import {
  useToolStore,
  toolStoreActions,
  useUiStore,
  uiStoreActions,
  workspaceStoreActions,
  useDocumentStore,
  documentStoreActions,
  selectHasOpenDocument,
} from '../stores';
import { useI18n } from '../i18n';
import { SHOW_DECORATION_TOOL } from '../utils/decorationBrushes';

export interface ToolStripProps {
  onTransformSelection?: () => void;
  onToggleTransparentColor?: () => void;
  fluid?: boolean;
}

export const ToolStrip: React.FC<ToolStripProps> = React.memo(
  ({ onTransformSelection, onToggleTransparentColor, fluid = false }) => {
    const { t } = useI18n();
    const currentTool = useToolStore((s) => s.tool);
    const lastSelectionTool = useToolStore((s) => s.lastSelectionTool);
    const selectionTool = isSelectionTool(currentTool) ? currentTool : lastSelectionTool;
    const primaryColor = useToolStore((s) => s.primaryColor);
    const secondaryColor = useToolStore((s) => s.secondaryColor);
    const isTransparentColor = useToolStore((s) => s.isTransparentColor);
    const isHidden = useUiStore((s) => s.isLeftPanelHidden);
    const touchGestures = useUiStore((s) => s.appSettings.touchGestures);
    const hasOpenDocument = useDocumentStore(selectHasOpenDocument);
    const straightRulerEnabled = useDocumentStore((s) => Boolean(s.straightRuler?.enabled));
    const lastPointerTypeRef = useRef<string>('mouse');
    const isDualFingerToolMode =
      touchGestures.useToolsWithFinger && touchGestures.singleSwipe === 'different-tool';

    const handleToggleTransparent = () => {
      if (onToggleTransparentColor) {
        onToggleTransparentColor();
      } else {
        const next = toolStoreActions.toggleTransparentColor();
        uiStoreActions.showToast(
          next ? t('Transparent ink mode active') : t('Color ink mode active')
        );
      }
    };

    const toolItems: Array<{
      id: ToolType;
      testId?: string;
      label: string;
      icon: React.ReactNode;
      dividerAfter?: boolean;
      hidden?: boolean;
      onClick?: () => void;
    }> = [
      {
        id: 'brush',
        label: t('Brush (B)'),
        icon: <Paintbrush className="w-3.5 h-3.5" />,
        onClick: () => {
          toolStoreActions.selectTool('brush');
          if (isHidden) uiStoreActions.toggleLeftPanelHidden();
        },
      },
      {
        id: 'decoration',
        label: t('Decoration'),
        icon: <Sparkles className="w-3.5 h-3.5" />,
        hidden: !SHOW_DECORATION_TOOL,
        onClick: () => {
          toolStoreActions.selectTool('decoration');
          if (isHidden) uiStoreActions.toggleLeftPanelHidden();
        },
      },
      { id: 'eraser', label: t('Eraser (E)'), icon: <Eraser className="w-3.5 h-3.5" /> },
      { id: 'pipette', label: t('Eyedropper (I)'), icon: <Pipette className="w-3.5 h-3.5" /> },
      {
        id: 'liquify',
        label: t('Liquify (J)'),
        icon: <LiquifyIcon className="w-3.5 h-3.5" />,
      },
      {
        id: 'retouch',
        label: t('Retouch: Smudge / Blur / Dodge / Burn / Clone (S)'),
        icon: <Droplets className="w-3.5 h-3.5" />,
        dividerAfter: true,
      },
      {
        id: 'transform',
        label: t('Transform (Ctrl+T)'),
        icon: <Scaling className="w-3.5 h-3.5" />,
        onClick: () => {
          onTransformSelection?.();
        },
      },
      {
        id: selectionTool,
        testId: 'selection',
        label: t('Selection: Marquee (M) / Lasso (L) / Magic Wand (W) / Pen'),
        icon: <SelectionToolIcon tool={selectionTool} className="w-3.5 h-3.5" />,
        dividerAfter: true,
      },
      { id: 'fill', label: t('Fill (G)'), icon: <PaintBucket className="w-3.5 h-3.5" /> },
      { id: 'easy-fill', label: t('Easy Fill Brush'), icon: <PaintRoller className="w-3.5 h-3.5" /> },
      { id: 'gradient', label: t('Gradient: Linear / Radial / Mesh (Shift+G)'), icon: <Blend className="w-3.5 h-3.5" /> },
      { id: 'shape', label: t('Shapes (U)'), icon: <Shapes className="w-3.5 h-3.5" /> },
      { id: 'pen', label: t('Bézier Pen (P)'), icon: <Feather className="w-3.5 h-3.5" /> },
      { id: 'object', label: t('Object'), icon: <MousePointer2 className="w-3.5 h-3.5" /> },
      { id: 'text', label: t('Text (T)'), icon: <Type className="w-3.5 h-3.5" /> },
      { id: 'frame', label: t('Frame Border (F)'), icon: <Frame className="w-3.5 h-3.5" /> },
      {
        id: '3d',
        label: t('3D Object & Camera Tool (K)'),
        icon: <Box className="w-3.5 h-3.5" />,
        onClick: () => {
          toolStoreActions.selectTool('3d');
          if (isHidden) uiStoreActions.toggleLeftPanelHidden();
        },
      },
    ];

    return (
      <aside
        className={
          fluid
            ? 'w-full h-full bg-ui-panel flex flex-col items-center py-1.5 overflow-y-auto no-scrollbar'
            : 'w-[44px] bg-ui-panel border-r border-ui-subtle flex flex-col items-center py-1.5 z-20 shrink-0'
        }
      >
        <div
          className={
            fluid
              ? 'flex flex-wrap items-center justify-center gap-0.5 w-full px-1'
              : 'flex flex-col items-center gap-0.5 w-full px-1'
          }
        >
          {toolItems
            .filter((item) => !item.hidden)
            .map((item) => {
            const isActive = currentTool === item.id;
            const isFingerAssigned =
              isDualFingerToolMode &&
              (touchGestures.fingerTool === item.id ||
                (item.testId === 'selection' && isSelectionTool(touchGestures.fingerTool)));
            return (
              <React.Fragment key={item.testId ?? item.id}>
                <button
                  type="button"
                  data-testid={`toolstrip-${item.testId ?? item.id}-btn`}
                  data-finger-tool={isFingerAssigned ? 'true' : undefined}
                  onPointerDown={(e) => {
                    lastPointerTypeRef.current = e.pointerType || 'mouse';
                  }}
                  onClick={() => {
                    const ptrType = lastPointerTypeRef.current;
                    lastPointerTypeRef.current = 'mouse';
                    if (
                      isDualFingerToolMode &&
                      ptrType === 'touch' &&
                      FINGER_ASSIGNABLE_TOOLS.includes(item.id)
                    ) {
                      uiStoreActions.updateTouchGestures({ fingerTool: item.id });
                      uiStoreActions.showToast(
                        t('Finger tool: {tool}', { tool: item.label.replace(/\s*\([^)]*\)$/, '') })
                      );
                      return;
                    }
                    if (item.onClick) item.onClick();
                    else toolStoreActions.selectTool(item.id);
                  }}
                  title={
                    isFingerAssigned
                      ? `${item.label} — ${t('Finger tool')}`
                      : item.label
                  }
                  className={`relative w-8 h-7 rounded-ui-sm flex items-center justify-center transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-ui-control-active text-ui-accent'
                      : 'text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover'
                  }`}
                >
                  {isActive && (
                    <span className="absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-full bg-ui-accent" />
                  )}
                  {item.icon}
                  {isFingerAssigned && (
                    <span
                      data-testid={`toolstrip-finger-badge-${item.testId ?? item.id}`}
                      className="absolute right-0.5 bottom-0.5 w-1.5 h-1.5 rounded-full bg-ui-accent ring-1 ring-ui-panel"
                    />
                  )}
                </button>
                {item.dividerAfter && <div className="w-4 border-t border-ui-subtle my-1" />}
              </React.Fragment>
            );
          })}
          <div className="w-4 border-t border-ui-subtle my-1" />
          <button
            type="button"
            disabled={!hasOpenDocument}
            onClick={() => {
              if (!hasOpenDocument) return;
              const next = documentStoreActions.toggleStraightRuler();
              uiStoreActions.showToast(next.enabled ? t('Straight Ruler: ON') : t('Straight Ruler: OFF'));
            }}
            title={t('Straight Ruler (R)')}
            data-testid="toolstrip-straight-ruler-btn"
            className={`relative w-8 h-7 rounded-ui-sm flex items-center justify-center transition-colors ${
              !hasOpenDocument
                ? 'text-ui-disabled opacity-40 cursor-not-allowed'
                : straightRulerEnabled
                ? 'bg-ui-control-active text-ui-accent cursor-pointer'
                : 'text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer'
            }`}
          >
            {straightRulerEnabled && hasOpenDocument && (
              <span className="absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-full bg-ui-accent" />
            )}
            <Ruler className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Bottom Color Swatches & Collapse Toggle */}
        <div className="mt-auto flex flex-col items-center gap-1.5 pt-2 pb-1 w-full">
          <div className="relative w-6 h-6">
            <div
              onClick={() => toolStoreActions.swapColors()}
              title={t('Secondary: {color} (X to swap, D to reset)', { color: secondaryColor })}
              className="absolute bottom-0 right-0 w-4 h-4 rounded-ui-xs cursor-pointer ring-1 ring-ui-strong"
              style={{ backgroundColor: secondaryColor }}
            />
            <div
              onClick={() => {
                if (isTransparentColor) handleToggleTransparent();
                else toolStoreActions.swapColors();
              }}
              title={t('Primary: {color}', { color: primaryColor })}
              className={`absolute top-0 left-0 w-4 h-4 rounded-ui-xs cursor-pointer z-10 ${
                !isTransparentColor
                  ? 'ring-[1.5px] ring-ui-accent'
                  : 'opacity-70 ring-1 ring-ui-strong'
              }`}
              style={{ backgroundColor: primaryColor }}
            />
          </div>

          <div
            onClick={handleToggleTransparent}
            title={t('Transparent Ink (C)')}
            className={`w-6 h-2.5 rounded-ui-xs cursor-pointer transition-all ${
              isTransparentColor
                ? 'ring-[1.5px] ring-ui-accent'
                : 'ring-1 ring-ui-default opacity-75 hover:opacity-100'
            }`}
            style={{
              backgroundImage: 'repeating-conic-gradient(#777 0% 25%, #ccc 0% 50%)',
              backgroundSize: '4px 4px',
            }}
          />

          <button
            type="button"
            onClick={() => toolStoreActions.swapColors()}
            title={t('Swap Colors (X)')}
            className="w-7 h-6 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
          >
            <ArrowLeftRight className="w-3 h-3" />
          </button>

          <button
            type="button"
            onClick={() =>
              fluid
                ? workspaceStoreActions.togglePalettesHidden()
                : uiStoreActions.toggleLeftPanelHidden()
            }
            title={fluid ? t('Hide/Show Palettes (Tab)') : isHidden ? t('Show Panel (Shift+Tab)') : t('Hide Panel (Shift+Tab)')}
            className="w-7 h-7 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
          >
            {isHidden ? (
              <PanelLeftOpen className="w-3.5 h-3.5" />
            ) : (
              <PanelLeftClose className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
      </aside>
    );
  }
);

ToolStrip.displayName = 'ToolStrip';
