import React, { useState, useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import {
  LayerStyles,
  LayerStyleStroke,
  LayerStyleDropShadow,
  LayerStyleOuterGlow,
} from '../types/editor';
import { isImeComposing, useI18n } from '../i18n';
import { useDraggableDialog } from '../hooks/useDraggableDialog';

export interface LayerStylesModalProps {
  isOpen: boolean;
  initialStyles?: LayerStyles;
  layerName?: string;
  onClose: () => void;
  onApply: (styles: LayerStyles) => void;
  /** Shows the styles on the canvas; `null` brings back what the layer had before. */
  onPreview?: (styles: LayerStyles | null) => void;
}

export const DEFAULT_STROKE: LayerStyleStroke = {
  enabled: false,
  size: 4,
  color: '#000000',
  position: 'outside',
  opacity: 1,
};

export const DEFAULT_DROP_SHADOW: LayerStyleDropShadow = {
  enabled: false,
  color: '#000000',
  opacity: 0.75,
  angle: 120,
  distance: 8,
  blur: 10,
  spread: 0,
};

export const DEFAULT_OUTER_GLOW: LayerStyleOuterGlow = {
  enabled: false,
  color: '#ffe600',
  opacity: 0.75,
  blur: 15,
  spread: 10,
};

type StyleTab = 'stroke' | 'dropShadow' | 'outerGlow';

export const LayerStylesModal: React.FC<LayerStylesModalProps> = ({
  isOpen,
  initialStyles,
  layerName,
  onClose,
  onApply,
  onPreview,
}) => {
  const { t, tc, td } = useI18n();
  const resolvedLayerName = layerName ? td(layerName) : t('Layer');
  const [activeTab, setActiveTab] = useState<StyleTab>('stroke');

  const [stroke, setStroke] = useState<LayerStyleStroke>(() => ({
    ...DEFAULT_STROKE,
    ...(initialStyles?.stroke || {}),
  }));

  const [dropShadow, setDropShadow] = useState<LayerStyleDropShadow>(() => ({
    ...DEFAULT_DROP_SHADOW,
    ...(initialStyles?.dropShadow || {}),
  }));

  const [outerGlow, setOuterGlow] = useState<LayerStyleOuterGlow>(() => ({
    ...DEFAULT_OUTER_GLOW,
    ...(initialStyles?.outerGlow || {}),
  }));

  const { handleProps, dialogStyle } = useDraggableDialog();

  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // Show every change on the canvas, except for the untouched styles the dialog opens with
  const isUntouchedRef = useRef(true);
  const onPreviewRef = useRef(onPreview);
  onPreviewRef.current = onPreview;
  useEffect(() => {
    if (isUntouchedRef.current) {
      isUntouchedRef.current = false;
      return;
    }
    const frame = requestAnimationFrame(() =>
      onPreviewRef.current?.({ stroke, dropShadow, outerGlow })
    );
    return () => cancelAnimationFrame(frame);
  }, [stroke, dropShadow, outerGlow]);

  // Closing without OK brings the layer back; after OK there is nothing left to bring back
  useEffect(() => () => onPreviewRef.current?.(null), []);

  // Live Swatch Preview Renderer
  useEffect(() => {
    if (!isOpen) return;
    const canvas = previewCanvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Checkerboard background (resolved from active theme surface tokens)
    const rootStyle = typeof window !== 'undefined' ? getComputedStyle(document.documentElement) : null;
    const checkerA = rootStyle?.getPropertyValue('--ui-bg-control').trim() || 'rgb(39, 39, 39)';
    const checkerB = rootStyle?.getPropertyValue('--ui-bg-input').trim() || 'rgb(24, 24, 24)';
    const tileSize = 8;
    for (let y = 0; y < h; y += tileSize) {
      for (let x = 0; x < w; x += tileSize) {
        ctx.fillStyle = ((x / tileSize + y / tileSize) % 2 === 0) ? checkerA : checkerB;
        ctx.fillRect(x, y, tileSize, tileSize);
      }
    }

    ctx.save();
    const cx = w / 2;
    const cy = h / 2;

    // Draw Drop Shadow
    if (dropShadow.enabled && dropShadow.opacity > 0) {
      ctx.save();
      const rad = ((dropShadow.angle || 0) * Math.PI) / 180;
      ctx.shadowColor = dropShadow.color || '#000000';
      ctx.shadowBlur = dropShadow.blur || 0;
      ctx.shadowOffsetX = Math.cos(rad) * (dropShadow.distance || 0);
      ctx.shadowOffsetY = Math.sin(rad) * (dropShadow.distance || 0);
      ctx.globalAlpha = dropShadow.opacity;
      drawPreviewShape(ctx, cx, cy);
      ctx.restore();
    }

    // Draw Outer Glow
    if (outerGlow.enabled && outerGlow.opacity > 0) {
      ctx.save();
      ctx.shadowColor = outerGlow.color || '#ffe600';
      ctx.shadowBlur = outerGlow.blur || 0;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
      ctx.globalAlpha = outerGlow.opacity;
      drawPreviewShape(ctx, cx, cy);
      ctx.restore();
    }

    // Draw Outside Stroke
    if (stroke.enabled && stroke.size > 0 && stroke.opacity > 0 && stroke.position === 'outside') {
      ctx.save();
      ctx.strokeStyle = stroke.color || '#000000';
      ctx.lineWidth = stroke.size * 2;
      ctx.lineJoin = 'round';
      ctx.globalAlpha = stroke.opacity;
      strokePreviewShape(ctx, cx, cy);
      ctx.restore();
    }

    // Draw Center Stroke under shape
    if (stroke.enabled && stroke.size > 0 && stroke.opacity > 0 && stroke.position === 'center') {
      ctx.save();
      ctx.strokeStyle = stroke.color || '#000000';
      ctx.lineWidth = stroke.size;
      ctx.lineJoin = 'round';
      ctx.globalAlpha = stroke.opacity;
      strokePreviewShape(ctx, cx, cy);
      ctx.restore();
    }

    // Draw Shape Body
    ctx.save();
    ctx.fillStyle = '#3b82f6';
    drawPreviewShape(ctx, cx, cy);
    ctx.restore();

    // Draw Inside Stroke
    if (stroke.enabled && stroke.size > 0 && stroke.opacity > 0 && stroke.position === 'inside') {
      ctx.save();
      ctx.clip();
      ctx.strokeStyle = stroke.color || '#000000';
      ctx.lineWidth = stroke.size * 2;
      ctx.lineJoin = 'round';
      ctx.globalAlpha = stroke.opacity;
      strokePreviewShape(ctx, cx, cy);
      ctx.restore();
    }

    ctx.restore();
  }, [isOpen, stroke, dropShadow, outerGlow]);

  function drawPreviewShape(ctx: CanvasRenderingContext2D, cx: number, cy: number) {
    ctx.beginPath();
    ctx.arc(cx, cy, 28, 0, Math.PI * 2);
    ctx.fill();
  }

  function strokePreviewShape(ctx: CanvasRenderingContext2D, cx: number, cy: number) {
    ctx.beginPath();
    ctx.arc(cx, cy, 28, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Keyboard shortcut handlers (Escape = Close, Enter = OK)
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (
        e.key === 'Enter' &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !(e.target instanceof HTMLButtonElement) &&
        !(e.target instanceof HTMLTextAreaElement) &&
        !(e.target instanceof HTMLSelectElement)
      ) {
        e.preventDefault();
        onApply({
          stroke,
          dropShadow,
          outerGlow,
        });
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, stroke, dropShadow, outerGlow, onApply, onClose]);

  const handleResetDefaults = () => {
    if (activeTab === 'stroke') setStroke(DEFAULT_STROKE);
    else if (activeTab === 'dropShadow') setDropShadow(DEFAULT_DROP_SHADOW);
    else if (activeTab === 'outerGlow') setOuterGlow(DEFAULT_OUTER_GLOW);
  };

  const handleConfirm = () => {
    onApply({
      stroke,
      dropShadow,
      outerGlow,
    });
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="layer-styles-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 select-none"
    >
      <div
        className="w-[640px] max-w-[95vw] bg-ui-panel border border-ui-default rounded-ui-lg shadow-ui-popover flex flex-col text-ui-primary overflow-hidden"
        style={dialogStyle}
      >
        {/* Header / Title Bar */}
        <div
          {...handleProps}
          className="h-10 flex items-center justify-between px-4 bg-ui-header border-b border-ui-subtle cursor-move text-xs font-medium"
        >
          <span id="layer-styles-modal-title" className="text-ui-primary">
            {t('Layer Style — {name}', { name: resolvedLayerName })}
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label={tc('action', 'Close')}
            title={t('Cancel (Esc)')}
            className="w-6 h-6 flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover rounded-ui-sm transition-colors cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Modal Body: Left category sidebar + Right parameter panel */}
        <div className="flex flex-1 min-h-[380px] text-xs">
          {/* Left Column: Styles Checklist */}
          <div className="w-48 bg-ui-header border-r border-ui-subtle p-2 flex flex-col justify-between">
            <div className="space-y-1">
              <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-ui-muted">
                {t('Styles')}
              </div>

              {/* Stroke Item */}
              <div
                onClick={() => setActiveTab('stroke')}
                className={`flex items-center space-x-2 px-2.5 py-2 rounded-ui-sm cursor-pointer transition-colors border ${
                  activeTab === 'stroke'
                    ? 'bg-ui-control text-ui-primary border-ui-default font-medium'
                    : 'hover:bg-ui-control-hover text-ui-muted hover:text-ui-primary border-transparent'
                }`}
              >
                <input
                  type="checkbox"
                  checked={stroke.enabled}
                  onChange={(e) => {
                    e.stopPropagation();
                    setStroke((s) => ({ ...s, enabled: e.target.checked }));
                  }}
                  className="cursor-pointer"
                />
                <span className="flex-1 truncate">{tc('layerStyle', 'Stroke')}</span>
              </div>

              {/* Drop Shadow Item */}
              <div
                onClick={() => setActiveTab('dropShadow')}
                className={`flex items-center space-x-2 px-2.5 py-2 rounded-ui-sm cursor-pointer transition-colors border ${
                  activeTab === 'dropShadow'
                    ? 'bg-ui-control text-ui-primary border-ui-default font-medium'
                    : 'hover:bg-ui-control-hover text-ui-muted hover:text-ui-primary border-transparent'
                }`}
              >
                <input
                  type="checkbox"
                  checked={dropShadow.enabled}
                  onChange={(e) => {
                    e.stopPropagation();
                    setDropShadow((s) => ({ ...s, enabled: e.target.checked }));
                  }}
                  className="cursor-pointer"
                />
                <span className="flex-1 truncate">{tc('layerStyle', 'Drop Shadow')}</span>
              </div>

              {/* Outer Glow Item */}
              <div
                onClick={() => setActiveTab('outerGlow')}
                className={`flex items-center space-x-2 px-2.5 py-2 rounded-ui-sm cursor-pointer transition-colors border ${
                  activeTab === 'outerGlow'
                    ? 'bg-ui-control text-ui-primary border-ui-default font-medium'
                    : 'hover:bg-ui-control-hover text-ui-muted hover:text-ui-primary border-transparent'
                }`}
              >
                <input
                  type="checkbox"
                  checked={outerGlow.enabled}
                  onChange={(e) => {
                    e.stopPropagation();
                    setOuterGlow((s) => ({ ...s, enabled: e.target.checked }));
                  }}
                  className="cursor-pointer"
                />
                <span className="flex-1 truncate">{tc('layerStyle', 'Outer Glow')}</span>
              </div>
            </div>

            {/* Interactive Swatch Preview Canvas */}
            <div className="pt-2 border-t border-ui-subtle flex flex-col items-center">
              <span className="text-[10px] text-ui-muted mb-1 font-ui-mono">{t('Preview')}</span>
              <canvas
                ref={previewCanvasRef}
                width={100}
                height={100}
                className="w-24 h-24 rounded-ui-sm border border-ui-default bg-ui-input"
              />
            </div>
          </div>

          {/* Right Column: Parameters for the selected category */}
          <div className="flex-1 p-5 overflow-y-auto space-y-4">
            {/* --- STROKE OPTIONS --- */}
            {activeTab === 'stroke' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between pb-2 border-b border-ui-subtle">
                  <span className="font-medium text-ui-primary">{t('Stroke Options')}</span>
                  <label className="flex items-center space-x-1.5 cursor-pointer text-ui-secondary">
                    <input
                      type="checkbox"
                      checked={stroke.enabled}
                      onChange={(e) => setStroke((s) => ({ ...s, enabled: e.target.checked }))}
                    />
                    <span className="text-xs">{t('Enable Stroke')}</span>
                  </label>
                </div>

                {/* Structure / Size */}
                <div className="space-y-1">
                  <div className="flex justify-between">
                    <span className="text-ui-muted">{t('Size')}</span>
                    <span className="font-ui-mono tabular-nums text-ui-primary">{stroke.size} px</span>
                  </div>
                  <input
                    type="range"
                    min="1"
                    max="100"
                    value={stroke.size}
                    onChange={(e) => setStroke((s) => ({ ...s, size: Number(e.target.value) }))}
                    className="w-full"
                  />
                </div>

                {/* Position */}
                <div className="space-y-1">
                  <span className="text-ui-muted block">{t('Position')}</span>
                  <div className="grid grid-cols-3 gap-1 bg-ui-input p-1 rounded-ui-sm border border-ui-subtle">
                    {(['outside', 'inside', 'center'] as const).map((pos) => (
                      <button
                        key={pos}
                        type="button"
                        onClick={() => setStroke((s) => ({ ...s, position: pos }))}
                        className={`py-1 text-center capitalize rounded-ui-xs transition-colors cursor-pointer ${
                          stroke.position === pos
                            ? 'bg-ui-accent text-ui-accent-contrast font-medium'
                            : 'hover:bg-ui-control-hover text-ui-secondary hover:text-ui-primary'
                        }`}
                      >
                        {tc('strokePos', pos)}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Opacity */}
                <div className="space-y-1">
                  <div className="flex justify-between">
                    <span className="text-ui-muted">{t('Opacity')}</span>
                    <span className="font-ui-mono tabular-nums text-ui-primary">{Math.round(stroke.opacity * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    value={stroke.opacity}
                    onChange={(e) => setStroke((s) => ({ ...s, opacity: Number(e.target.value) }))}
                    className="w-full"
                  />
                </div>

                {/* Color */}
                <div className="space-y-1">
                  <span className="text-ui-muted block">{t('Color')}</span>
                  <div className="flex items-center space-x-2">
                    <input
                      type="color"
                      value={stroke.color}
                      onChange={(e) => setStroke((s) => ({ ...s, color: e.target.value }))}
                      className="w-7 h-7 rounded-ui-xs border border-ui-default bg-transparent cursor-pointer"
                    />
                    <input
                      type="text"
                      value={stroke.color}
                      onChange={(e) => setStroke((s) => ({ ...s, color: e.target.value }))}
                      className="w-24 px-2 py-1 bg-ui-input border border-ui-default rounded-ui-sm font-ui-mono text-xs text-ui-primary"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* --- DROP SHADOW OPTIONS --- */}
            {activeTab === 'dropShadow' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between pb-2 border-b border-ui-subtle">
                  <span className="font-medium text-ui-primary">{t('Drop Shadow Options')}</span>
                  <label className="flex items-center space-x-1.5 cursor-pointer text-ui-secondary">
                    <input
                      type="checkbox"
                      checked={dropShadow.enabled}
                      onChange={(e) => setDropShadow((s) => ({ ...s, enabled: e.target.checked }))}
                    />
                    <span className="text-xs">{t('Enable Shadow')}</span>
                  </label>
                </div>

                {/* Color & Opacity */}
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <span className="text-ui-muted block">{t('Color')}</span>
                    <div className="flex items-center space-x-2">
                      <input
                        type="color"
                        value={dropShadow.color}
                        onChange={(e) => setDropShadow((s) => ({ ...s, color: e.target.value }))}
                        className="w-7 h-7 rounded-ui-xs border border-ui-default bg-transparent cursor-pointer"
                      />
                      <input
                        type="text"
                        value={dropShadow.color}
                        onChange={(e) => setDropShadow((s) => ({ ...s, color: e.target.value }))}
                        className="w-20 px-2 py-1 bg-ui-input border border-ui-default rounded-ui-sm font-ui-mono text-xs text-ui-primary"
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="flex justify-between">
                      <span className="text-ui-muted">{t('Opacity')}</span>
                      <span className="font-ui-mono tabular-nums text-ui-primary">{Math.round(dropShadow.opacity * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min="0"
                      max="1"
                      step="0.01"
                      value={dropShadow.opacity}
                      onChange={(e) => setDropShadow((s) => ({ ...s, opacity: Number(e.target.value) }))}
                      className="w-full"
                    />
                  </div>
                </div>

                {/* Angle */}
                <div className="space-y-1">
                  <div className="flex justify-between">
                    <span className="text-ui-muted">{t('Angle')}</span>
                    <span className="font-ui-mono tabular-nums text-ui-primary">{dropShadow.angle}°</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="360"
                    value={dropShadow.angle}
                    onChange={(e) => setDropShadow((s) => ({ ...s, angle: Number(e.target.value) }))}
                    className="w-full"
                  />
                </div>

                {/* Distance */}
                <div className="space-y-1">
                  <div className="flex justify-between">
                    <span className="text-ui-muted">{t('Distance')}</span>
                    <span className="font-ui-mono tabular-nums text-ui-primary">{dropShadow.distance} px</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    value={dropShadow.distance}
                    onChange={(e) => setDropShadow((s) => ({ ...s, distance: Number(e.target.value) }))}
                    className="w-full"
                  />
                </div>

                {/* Spread */}
                <div className="space-y-1">
                  <div className="flex justify-between">
                    <span className="text-ui-muted">{t('Spread')}</span>
                    <span className="font-ui-mono tabular-nums text-ui-primary">{dropShadow.spread}%</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    value={dropShadow.spread}
                    onChange={(e) => setDropShadow((s) => ({ ...s, spread: Number(e.target.value) }))}
                    className="w-full"
                  />
                </div>

                {/* Size / Blur */}
                <div className="space-y-1">
                  <div className="flex justify-between">
                    <span className="text-ui-muted">{t('Size (Blur)')}</span>
                    <span className="font-ui-mono tabular-nums text-ui-primary">{dropShadow.blur} px</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    value={dropShadow.blur}
                    onChange={(e) => setDropShadow((s) => ({ ...s, blur: Number(e.target.value) }))}
                    className="w-full"
                  />
                </div>
              </div>
            )}

            {/* --- OUTER GLOW OPTIONS --- */}
            {activeTab === 'outerGlow' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between pb-2 border-b border-ui-subtle">
                  <span className="font-medium text-ui-primary">{t('Outer Glow Options')}</span>
                  <label className="flex items-center space-x-1.5 cursor-pointer text-ui-secondary">
                    <input
                      type="checkbox"
                      checked={outerGlow.enabled}
                      onChange={(e) => setOuterGlow((s) => ({ ...s, enabled: e.target.checked }))}
                    />
                    <span className="text-xs">{t('Enable Glow')}</span>
                  </label>
                </div>

                {/* Color & Opacity */}
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <span className="text-ui-muted block">{t('Color')}</span>
                    <div className="flex items-center space-x-2">
                      <input
                        type="color"
                        value={outerGlow.color}
                        onChange={(e) => setOuterGlow((s) => ({ ...s, color: e.target.value }))}
                        className="w-7 h-7 rounded-ui-xs border border-ui-default bg-transparent cursor-pointer"
                      />
                      <input
                        type="text"
                        value={outerGlow.color}
                        onChange={(e) => setOuterGlow((s) => ({ ...s, color: e.target.value }))}
                        className="w-20 px-2 py-1 bg-ui-input border border-ui-default rounded-ui-sm font-ui-mono text-xs text-ui-primary"
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="flex justify-between">
                      <span className="text-ui-muted">{t('Opacity')}</span>
                      <span className="font-ui-mono tabular-nums text-ui-primary">{Math.round(outerGlow.opacity * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min="0"
                      max="1"
                      step="0.01"
                      value={outerGlow.opacity}
                      onChange={(e) => setOuterGlow((s) => ({ ...s, opacity: Number(e.target.value) }))}
                      className="w-full"
                    />
                  </div>
                </div>

                {/* Spread */}
                <div className="space-y-1">
                  <div className="flex justify-between">
                    <span className="text-ui-muted">{t('Spread')}</span>
                    <span className="font-ui-mono tabular-nums text-ui-primary">{outerGlow.spread}%</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    value={outerGlow.spread}
                    onChange={(e) => setOuterGlow((s) => ({ ...s, spread: Number(e.target.value) }))}
                    className="w-full"
                  />
                </div>

                {/* Size / Blur */}
                <div className="space-y-1">
                  <div className="flex justify-between">
                    <span className="text-ui-muted">{t('Size (Blur)')}</span>
                    <span className="font-ui-mono tabular-nums text-ui-primary">{outerGlow.blur} px</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    value={outerGlow.blur}
                    onChange={(e) => setOuterGlow((s) => ({ ...s, blur: Number(e.target.value) }))}
                    className="w-full"
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer Actions */}
        <div className="flex items-center justify-between px-4 py-2.5 bg-ui-header border-t border-ui-subtle">
          <button
            type="button"
            onClick={handleResetDefaults}
            className="px-3 py-1.5 text-xs text-ui-secondary hover:text-ui-primary bg-ui-control hover:bg-ui-control-hover rounded-ui-sm border border-ui-subtle transition-colors cursor-pointer"
          >
            {t('Reset Category')}
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 text-xs font-medium text-ui-primary bg-ui-control hover:bg-ui-control-hover border border-ui-default rounded-ui-sm transition-colors cursor-pointer"
            >
              {t('Cancel')}
            </button>
            <button
              type="button"
              onClick={handleConfirm}
              className="px-4 py-1.5 text-xs font-medium bg-ui-accent text-ui-accent-contrast hover:opacity-90 rounded-ui-sm transition-opacity cursor-pointer"
            >
              {t('OK')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
