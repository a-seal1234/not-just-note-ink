import React from 'react';
import { CopyPlus, Pencil, Plus, Shapes, Trash2 } from 'lucide-react';
import { useI18n } from '../i18n';
import type { LayerSymbol } from '../types/editor';
import { removeKey } from '../utils/animationKeys';
import { getKeyedDrawing } from '../utils/layerSymbols';
import { KeyToggle, trackButtonCls } from './AnimationKeyTrack';

interface SymbolControlsProps {
  symbol: LayerSymbol;
  layerName: string;
  /** From bottom to top */
  drawings: ReadonlyArray<{ id: string; name: string }>;
  /** What the canvas shows: another drawing than that of the frame while one draws on it */
  shownId: string | null;
  frame: number;
  onChoose: (drawing: string | null) => void;
  onAdd: () => void;
  onDuplicate: (drawing: string) => void;
  onChange: (symbol: LayerSymbol) => void;
  onDelete: () => void;
}

/** The drawings of a symbol, shown in place of the cel settings: click the one for this frame. */
export const SymbolControls: React.FC<SymbolControlsProps> = ({
  symbol,
  layerName,
  drawings,
  shownId,
  frame,
  onChoose,
  onAdd,
  onDuplicate,
  onChange,
  onDelete,
}) => {
  const { t } = useI18n();
  const keyed = getKeyedDrawing(symbol, frame);
  const chipCls = (isOn: boolean) =>
    `max-w-28 flex items-center gap-1 px-1.5 py-0.5 rounded-ui-sm border transition-colors cursor-pointer ${
      isOn
        ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent-border'
        : 'bg-ui-input text-ui-secondary border-ui-subtle hover:text-ui-primary hover:bg-ui-control-hover'
    }`;

  return (
    <>
      <span className="flex items-center gap-1 text-ui-accent font-medium">
        <Shapes className="w-3 h-3 shrink-0" />
        <span className="max-w-32 truncate">{layerName}</span>
      </span>
      <KeyToggle
        testId="animation-symbol-key-toggle"
        track={symbol}
        frame={frame}
        addLabel={t('Keep showing this drawing from this frame on')}
        removeLabel={t('Remove Drawing from This Frame (Delete)')}
        lastKeyLabel={t('The symbol needs at least one key')}
        onAdd={() => onChoose(shownId)}
        onRemove={() => onChange(removeKey(symbol, frame))}
      />
      <div className="flex flex-wrap items-center gap-1 max-h-12 overflow-y-auto">
        {drawings.map(({ id, name }) => {
          const isEdited = id === shownId && id !== keyed;
          return (
            <button
              key={id}
              type="button"
              data-testid={`animation-symbol-drawing-${id}`}
              aria-pressed={id === keyed}
              title={
                isEdited
                  ? `${name}\n${t('Shown because its layer is active. Click to use it on this frame')}`
                  : `${name}\n${t('Show this drawing from this frame on')}`
              }
              onClick={() => onChoose(id)}
              className={chipCls(id === keyed)}
            >
              {isEdited && <Pencil className="w-2.5 h-2.5 shrink-0" />}
              <span className="truncate">{name}</span>
            </button>
          );
        })}
        <button
          type="button"
          data-testid="animation-symbol-nothing"
          aria-pressed={keyed === null}
          title={t('Hide the symbol from this frame on')}
          onClick={() => onChoose(null)}
          className={`${chipCls(keyed === null)} italic`}
        >
          {t('Nothing')}
        </button>
      </div>
      <button
        type="button"
        data-testid="animation-symbol-add"
        title={t('Add an empty drawing and show it from this frame on')}
        onClick={onAdd}
        className={`${chipCls(false)} shrink-0`}
      >
        <Plus className="w-2.5 h-2.5 shrink-0" />
        <span>{t('Drawing')}</span>
      </button>
      <button
        type="button"
        data-testid="animation-symbol-duplicate"
        aria-label={t('Copy this drawing and show the copy from this frame on')}
        title={t('Copy this drawing and show the copy from this frame on')}
        disabled={shownId === null}
        onClick={() => shownId !== null && onDuplicate(shownId)}
        className={trackButtonCls(false)}
      >
        <CopyPlus className="w-3 h-3" />
      </button>
      <button
        type="button"
        data-testid="animation-symbol-delete"
        aria-label={t('Turn the symbol back into a folder')}
        title={t('Turn the symbol back into a folder')}
        onClick={onDelete}
        className={trackButtonCls(false)}
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </>
  );
};
