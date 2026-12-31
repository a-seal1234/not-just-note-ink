import React, { useState } from 'react';
import { Box, Copy, Eye, EyeOff, PersonStanding, Trash2 } from 'lucide-react';
import { scene3DBridge, toolStoreActions, use3DStore } from '../stores';
import { Primitive3DIcon } from './Primitive3DIcon';
import { isImeComposing, useI18n } from '../i18n';

const ICON_BUTTON =
  'p-1 rounded-ui-xs text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer shrink-0';

/** The models on the 3D stage as a layer list, newest on top. */
export const Objects3DPanel: React.FC = () => {
  const { t, td } = useI18n();
  const objects = use3DStore((s) => s.objects);
  const activeId = use3DStore((s) => s.activeObjectId);
  const [renaming, setRenaming] = useState<{ id: string; text: string } | null>(null);

  const finishRename = () => {
    if (!renaming) return;
    const name = renaming.text.trim();
    if (name) scene3DBridge.updateObject?.(renaming.id, { name });
    setRenaming(null);
  };

  const rows = objects.map((obj, i) => {
    // Numbers tell models with the same name apart: Cube, Cube 2, Cube 3
    const n = objects.slice(0, i + 1).filter((o) => o.name === obj.name).length;
    return { ...obj, label: n > 1 ? `${td(obj.name)} ${n}` : td(obj.name) };
  });

  return (
    <div
      data-testid="objects-3d-panel"
      className="flex flex-col h-full min-h-0 overflow-y-auto p-1.5 gap-0.5 text-ui-primary"
    >
      {rows.length === 0 && (
        <p className="p-2 text-[10px] leading-relaxed text-ui-muted">
          {t('No 3D models on the canvas yet. Drag one in from the 3D Materials panel.')}
        </p>
      )}
      {rows.reverse().map((obj) => (
        <div
          key={obj.id}
          data-testid={`objects-3d-row-${obj.id}`}
          className={`flex items-center gap-1 px-1 py-1 rounded-ui-sm border ${
            obj.id === activeId
              ? 'border-ui-accent bg-ui-accent-subtle'
              : 'border-transparent hover:bg-ui-control-hover'
          } ${obj.visible ? '' : 'opacity-60'}`}
        >
          <button
            type="button"
            onClick={() => scene3DBridge.updateObject?.(obj.id, { visible: !obj.visible })}
            title={obj.visible ? t('Hide') : t('Show')}
            aria-label={obj.visible ? t('Hide') : t('Show')}
            className={ICON_BUTTON}
          >
            {obj.visible ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          </button>
          {renaming?.id === obj.id ? (
            <input
              autoFocus
              value={renaming.text}
              aria-label={t('Rename')}
              onFocus={(e) => e.target.select()}
              onChange={(e) => setRenaming({ id: obj.id, text: e.target.value })}
              onBlur={finishRename}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') finishRename();
                if (e.key === 'Escape') setRenaming(null);
              }}
              className="flex-1 min-w-0 px-1 py-0.5 rounded-ui-xs bg-ui-input border border-ui-focus text-[11px] outline-none"
            />
          ) : (
            <button
              type="button"
              onClick={() => {
                toolStoreActions.selectTool('3d');
                scene3DBridge.selectObject?.(obj.id);
              }}
              onDoubleClick={() => setRenaming({ id: obj.id, text: obj.label })}
              title={t('Click to select, double-click to rename')}
              className="flex flex-1 min-w-0 items-center gap-1.5 py-0.5 text-left text-[11px] cursor-pointer"
            >
              {obj.primitiveType ? (
                <Primitive3DIcon type={obj.primitiveType} className="w-3.5 h-3.5 shrink-0" />
              ) : obj.posable ? (
                <PersonStanding className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <Box className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="truncate">{obj.label}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => scene3DBridge.duplicateObject?.(obj.id)}
            title={t('Duplicate')}
            aria-label={t('Duplicate')}
            className={ICON_BUTTON}
          >
            <Copy className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => scene3DBridge.removeObject?.(obj.id)}
            title={t('Delete')}
            aria-label={t('Delete')}
            className={ICON_BUTTON}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
};
