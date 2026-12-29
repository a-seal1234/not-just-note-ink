/**
 * TASK-214 Slice 3 — PdfLinked layer controls (layers panel).
 *
 * Shown in the RightSidebar when the active layer is a `pdf-linked` layer.
 * Exposes the DESIGN.md Rev. 2 §2.2 contract fields:
 *   - source page index (pageIndex)
 *   - cropRect [x, y, w, h] in PDF points (null = full page)
 *   - renderBg: 'opaque' (render the PDF page as background) vs
 *     'transparent' (overlay only)
 *   - stacking (move up / down in the layer stack)
 *
 * LayerCapability mismatch guard: pdf-linked layers are metadata-only
 * (`has_tiles() == false`) and are NOT directly drawable — the panel shows an
 * explicit notice instead of paint controls. Ink goes on a raster layer.
 */

import React, { useCallback } from 'react';
import { ArrowDown, ArrowUp, Crop, FileText, Info } from 'lucide-react';
import type { LayerItem, PdfLinkedMeta, PdfLinkedRenderBg } from '../types/editor';
import { getPdfLinkedMeta } from '../types/editor';
import { useI18n } from '../i18n';

export interface PdfLinkedLayerControlsProps {
  layer: LayerItem;
  /** Total pages of the referenced source (clamps pageIndex); undefined = unknown. */
  sourcePageCount?: number;
  onUpdate?: (layerId: string, patch: Partial<PdfLinkedMeta>) => void;
  onMoveLayer?: (id: string, direction: 'up' | 'down') => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
}

function NumberField({
  label,
  value,
  min,
  max,
  step,
  disabled,
  onChange,
  testId,
}: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  onChange: (value: number) => void;
  testId?: string;
}) {
  return (
    <label className="flex items-center gap-1 min-w-0" data-testid={testId ? `${testId}-label` : undefined}>
      <span className="text-[9.5px] text-ui-muted w-3.5 shrink-0 text-right font-ui-mono">
        {label}
      </span>
      <input
        type="number"
        data-testid={testId}
        value={Number.isFinite(value) ? value : 0}
        min={min}
        max={max}
        step={step ?? 1}
        disabled={disabled}
        onChange={(e) => {
          const next = Number(e.target.value);
          if (Number.isFinite(next)) onChange(next);
        }}
        className="w-full min-w-0 h-5 px-1 rounded-ui-xs bg-ui-input border border-ui-subtle text-[10px] font-ui-mono text-ui-primary focus:border-ui-focus focus:outline-none disabled:opacity-50"
      />
    </label>
  );
}

export const PdfLinkedLayerControls: React.FC<PdfLinkedLayerControlsProps> = ({
  layer,
  sourcePageCount,
  onUpdate,
  onMoveLayer,
  canMoveUp = false,
  canMoveDown = false,
}) => {
  const { t } = useI18n();
  const meta = getPdfLinkedMeta(layer);

  const patch = useCallback(
    (partial: Partial<PdfLinkedMeta>) => {
      onUpdate?.(layer.id, partial);
    },
    [layer.id, onUpdate]
  );

  if (!meta) return null;

  const crop = meta.cropRect ?? null;
  const cropEnabled = crop != null;
  const [cx, cy, cw, chh] = crop ?? [0, 0, 0, 0];
  const maxPage =
    typeof sourcePageCount === 'number' && sourcePageCount > 0
      ? Math.max(0, sourcePageCount - 1)
      : undefined;
  const renderBg: PdfLinkedRenderBg = meta.renderBg === 'transparent' ? 'transparent' : 'opaque';

  return (
    <div
      data-testid="pdf-linked-layer-controls"
      data-pdf-source-id={meta.sourceId}
      data-render-bg={renderBg}
      className="shrink-0 px-2 py-1.5 space-y-1.5 bg-ui-panel border-b border-ui-subtle"
    >
      {/* Header: source + page index */}
      <div className="flex items-center gap-1.5">
        <FileText className="w-3 h-3 text-ui-accent shrink-0" />
        <span className="text-[10px] font-medium text-ui-primary truncate flex-1">
          {t('PDF Page')}
        </span>
        <NumberField
          label="#"
          testId="pdf-linked-page-index"
          value={meta.pageIndex}
          min={0}
          max={maxPage}
          disabled={!onUpdate}
          onChange={(v) => patch({ pageIndex: Math.max(0, Math.floor(v)) })}
        />
        {typeof maxPage === 'number' && (
          <span className="text-[9px] font-ui-mono text-ui-muted shrink-0">
            /{sourcePageCount}
          </span>
        )}
      </div>

      {/* renderBg: opaque page background vs transparent overlay */}
      <div className="flex items-center gap-1">
        <span className="text-[9.5px] text-ui-muted w-14 shrink-0">{t('Render')}</span>
        <div
          className="inline-flex bg-ui-input border border-ui-subtle p-0.5 rounded-ui-sm gap-0.5 flex-1"
          role="radiogroup"
          aria-label={t('Render mode')}
        >
          <button
            type="button"
            role="radio"
            aria-checked={renderBg === 'opaque'}
            data-testid="pdf-linked-render-opaque"
            disabled={!onUpdate}
            onClick={() => patch({ renderBg: 'opaque' })}
            className={`flex-1 px-1 py-0.5 rounded-ui-xs text-[9.5px] transition-colors cursor-pointer disabled:cursor-not-allowed ${
              renderBg === 'opaque'
                ? 'bg-ui-control-active text-ui-primary font-medium'
                : 'text-ui-muted hover:text-ui-primary'
            }`}
          >
            {t('Page')}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={renderBg === 'transparent'}
            data-testid="pdf-linked-render-transparent"
            disabled={!onUpdate}
            onClick={() => patch({ renderBg: 'transparent' })}
            className={`flex-1 px-1 py-0.5 rounded-ui-xs text-[9.5px] transition-colors cursor-pointer disabled:cursor-not-allowed ${
              renderBg === 'transparent'
                ? 'bg-ui-control-active text-ui-primary font-medium'
                : 'text-ui-muted hover:text-ui-primary'
            }`}
          >
            {t('Overlay')}
          </button>
        </div>
      </div>

      {/* cropRect controls (PDF points) */}
      <div className="space-y-1">
        <div className="flex items-center gap-1">
          <Crop className="w-3 h-3 text-ui-muted shrink-0" />
          <span className="text-[9.5px] text-ui-muted flex-1">
            {t('Crop (PDF pts)')}
          </span>
          <button
            type="button"
            data-testid="pdf-linked-crop-toggle"
            aria-pressed={cropEnabled}
            disabled={!onUpdate}
            onClick={() =>
              patch({
                cropRect: cropEnabled
                  ? null
                  : [0, 0, Math.max(1, Math.round(cx || 100)), Math.max(1, Math.round(chh || 100))],
              })
            }
            className={`px-1.5 py-0.5 rounded-ui-xs text-[9px] border transition-colors cursor-pointer disabled:cursor-not-allowed ${
              cropEnabled
                ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent-border'
                : 'bg-ui-input text-ui-muted border-ui-subtle hover:text-ui-primary'
            }`}
          >
            {cropEnabled ? t('Cropped') : t('Full page')}
          </button>
        </div>
        {cropEnabled && (
          <div className="grid grid-cols-2 gap-1" data-testid="pdf-linked-crop-fields">
            <NumberField
              label="x"
              testId="pdf-linked-crop-x"
              value={cx}
              disabled={!onUpdate}
              onChange={(v) => patch({ cropRect: [v, cy, cw, chh] })}
            />
            <NumberField
              label="y"
              testId="pdf-linked-crop-y"
              value={cy}
              disabled={!onUpdate}
              onChange={(v) => patch({ cropRect: [cx, v, cw, chh] })}
            />
            <NumberField
              label="w"
              testId="pdf-linked-crop-w"
              value={cw}
              min={0}
              disabled={!onUpdate}
              onChange={(v) => patch({ cropRect: [cx, cy, Math.max(0, v), chh] })}
            />
            <NumberField
              label="h"
              testId="pdf-linked-crop-h"
              value={chh}
              min={0}
              disabled={!onUpdate}
              onChange={(v) => patch({ cropRect: [cx, cy, cw, Math.max(0, v)] })}
            />
          </div>
        )}
      </div>

      {/* Stacking + capability notice */}
      <div className="flex items-center gap-1 pt-0.5">
        <button
          type="button"
          data-testid="pdf-linked-move-up"
          disabled={!onMoveLayer || !canMoveUp}
          onClick={() => onMoveLayer?.(layer.id, 'up')}
          title={t('Move Layer Up')}
          aria-label={t('Move Layer Up')}
          className="w-5 h-5 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <ArrowUp className="w-3 h-3" />
        </button>
        <button
          type="button"
          data-testid="pdf-linked-move-down"
          disabled={!onMoveLayer || !canMoveDown}
          onClick={() => onMoveLayer?.(layer.id, 'down')}
          title={t('Move Layer Down')}
          aria-label={t('Move Layer Down')}
          className="w-5 h-5 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <ArrowDown className="w-3 h-3" />
        </button>
        <span className="flex items-center gap-1 text-[9px] text-ui-muted min-w-0">
          <Info className="w-2.5 h-2.5 shrink-0" />
          <span className="truncate">{t('Not directly drawable — paint on a raster layer')}</span>
        </span>
      </div>
    </div>
  );
};