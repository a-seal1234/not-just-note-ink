import React, { useMemo, useRef, useState } from 'react';
import { Crop, FlipVertical2, FolderOpen, Loader2, Pencil, Trash2 } from 'lucide-react';
import type { BrushSettings } from '../../types/editor';
import { DEFAULT_BRISTLE_SETTINGS } from '../../types/editor';
import { getPreloadedBuiltinTipImage } from '../../utils/presetBrushes';
import {
  BUILTIN_TIP_TILES,
  MAX_USER_TIPS,
  MAX_USER_TIP_NAME_LENGTH,
  UserBrushTip,
  addUserTip,
  createTipFromImageDataUrl,
  invertTipDataUrl,
  nextUserTipName,
  removeUserTip,
  renameUserTip,
  useUserTips,
} from '../../utils/brushTipLibrary';
import { startCanvasTipCapture } from '../../utils/canvasTipCapture';
import { selectHasOpenDocument, uiStoreActions, useDocumentStore } from '../../stores';
import { readImageFileAsDataUrl, StudioSection } from './BrushStudioControls';
import { isImeComposing, useI18n } from '../../i18n';

export interface BrushStudioTipTabProps {
  bs: BrushSettings;
  onPatch: (patch: Partial<BrushSettings>) => void;
}

const TILE_CLASS =
  'relative flex flex-col items-center gap-1 p-1 rounded-ui-sm border transition-colors cursor-pointer text-left';

const TipTile: React.FC<{
  label: string;
  selected: boolean;
  onClick: () => void;
  children: React.ReactNode;
  testId: string;
  onDelete?: () => void;
  deleteLabel?: string;
  onRename?: (name: string) => void;
  renameLabel?: string;
}> = ({
  label,
  selected,
  onClick,
  children,
  testId,
  onDelete,
  deleteLabel,
  onRename,
  renameLabel,
}) => {
  const [draftName, setDraftName] = useState<string | null>(null);
  const renameCancelledRef = useRef(false);
  const isRenaming = draftName !== null;
  const commitRename = () => {
    if (draftName !== null && !renameCancelledRef.current) onRename?.(draftName);
    setDraftName(null);
  };

  return (
    <div className="group relative">
      <button
        type="button"
        data-testid={testId}
        aria-pressed={selected}
        title={label}
        onClick={onClick}
        className={`${TILE_CLASS} w-full ${
          selected
            ? 'border-ui-accent bg-ui-accent-subtle'
            : 'border-ui-subtle bg-ui-input hover:border-ui-default hover:bg-ui-control-hover'
        }`}
      >
        <span className="w-full aspect-square rounded-ui-xs bg-neutral-950 border border-ui-default flex items-center justify-center overflow-hidden">
          {children}
        </span>
        <span
          className={`w-full text-center text-[10px] truncate ${isRenaming ? 'invisible' : ''} ${
            selected ? 'text-ui-primary font-medium' : 'text-ui-secondary'
          }`}
        >
          {label}
        </span>
      </button>
      {isRenaming && (
        <input
          autoFocus
          type="text"
          data-testid={`${testId}-name-input`}
          aria-label={renameLabel}
          value={draftName}
          maxLength={MAX_USER_TIP_NAME_LENGTH}
          onChange={(e) => setDraftName(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (isImeComposing(e.nativeEvent)) return;
            // Keep Escape from closing Brush Studio and letters from triggering shortcuts.
            e.stopPropagation();
            if (e.key === 'Enter') commitRename();
            else if (e.key === 'Escape') {
              // Removing the focused field can still fire blur, which would save the name.
              renameCancelledRef.current = true;
              setDraftName(null);
            }
          }}
          className="absolute inset-x-0.5 bottom-0.5 h-5 px-1 rounded-ui-xs bg-ui-input border border-ui-accent text-center text-[10px] text-ui-primary focus:outline-none"
        />
      )}
      {onRename && !isRenaming && (
        <button
          type="button"
          data-testid={`${testId}-rename`}
          onClick={() => {
            renameCancelledRef.current = false;
            setDraftName(label);
          }}
          aria-label={renameLabel}
          title={renameLabel}
          className="absolute top-0.5 left-0.5 w-5 h-5 rounded-ui-xs flex items-center justify-center bg-ui-elevated/90 border border-ui-subtle text-ui-muted hover:text-ui-primary opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
        >
          <Pencil className="w-3 h-3" />
        </button>
      )}
      {onDelete && (
        <button
          type="button"
          onClick={onDelete}
          aria-label={deleteLabel}
          title={deleteLabel}
          className="absolute top-0.5 right-0.5 w-5 h-5 rounded-ui-xs flex items-center justify-center bg-ui-elevated/90 border border-ui-subtle text-ui-muted hover:text-ui-danger opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
        >
          <Trash2 className="w-3 h-3" />
        </button>
      )}
    </div>
  );
};

/**
 * Brush Studio "Tip" section: a tile gallery of ready-made tips, the artist's own sampled tips
 * (imported pictures or boxes captured from the canvas), turned into ink masks automatically.
 */
export const BrushStudioTipTab: React.FC<BrushStudioTipTabProps> = ({ bs, onPatch }) => {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const userTips = useUserTips();
  const hasOpenDocument = useDocumentStore(selectHasOpenDocument);
  const [busy, setBusy] = useState<null | 'import' | 'capture' | 'invert'>(null);

  const builtinUrls = useMemo(
    () => BUILTIN_TIP_TILES.map((tile) => ({ tile, url: tile.generate() })),
    []
  );

  const currentTip = bs.customTipDataUrl || '';
  const bristle = { ...DEFAULT_BRISTLE_SETTINGS, ...(bs.bristle || {}) };

  const applyTip = (dataUrl: string) => {
    if (!dataUrl) {
      onPatch({
        customTipDataUrl: undefined,
        customTipImage: undefined,
        subTips: undefined,
        subTipImages: undefined,
        isColorTip: false,
        isDualToneTip: false,
        ...(bristle.profile === 'custom' ? { bristle: { ...bristle, profile: 'round' } } : {}),
      });
      return;
    }
    onPatch({
      customTipDataUrl: dataUrl,
      customTipImage: getPreloadedBuiltinTipImage(dataUrl),
      subTips: undefined,
      subTipImages: undefined,
      isColorTip: false,
      isDualToneTip: false,
      bristle: { ...bristle, profile: 'custom' },
    });
  };

  const storeAndApply = (dataUrl: string, source: UserBrushTip['source'], fileName?: string) => {
    const saved = addUserTip({ name: nextUserTipName(source, fileName), dataUrl, source });
    if (!saved) {
      uiStoreActions.showToast(t('Tip applied, but the tip library is full — delete a few tips to keep new ones'));
    }
    applyTip(dataUrl);
  };

  const handleImport = async (file: File) => {
    setBusy('import');
    try {
      const res = await readImageFileAsDataUrl(file);
      const tip = await createTipFromImageDataUrl(res.dataUrl);
      if (!tip) {
        uiStoreActions.showToast(t('That picture has no ink to turn into a tip'));
        return;
      }
      storeAndApply(tip, 'import', file.name);
    } catch {
      uiStoreActions.showToast(t('Unsupported or corrupted image file.'));
    } finally {
      setBusy(null);
    }
  };

  const handleCapture = async () => {
    setBusy('capture');
    try {
      const tip = await startCanvasTipCapture();
      if (tip) storeAndApply(tip, 'canvas');
    } finally {
      setBusy(null);
    }
  };

  const handleInvert = async () => {
    if (!currentTip) return;
    setBusy('invert');
    try {
      const inverted = await invertTipDataUrl(currentTip);
      if (inverted) applyTip(inverted);
      else uiStoreActions.showToast(t('Nothing left after inverting this tip'));
    } catch {
      // ignore unreadable tip
    } finally {
      setBusy(null);
    }
  };

  const sampledSelected = Boolean(currentTip) && userTips.some((tip) => tip.dataUrl === currentTip);

  return (
    <div className="divide-y divide-ui-subtle">
      <StudioSection
        title={t('Tip')}
        summary={
          !currentTip
            ? t('Round')
            : sampledSelected
              ? t('Sampled')
              : (() => {
                  const hit = builtinUrls.find((b) => b.url && b.url === currentTip);
                  return hit ? t(hit.tile.label) : t('Custom');
                })()
        }
        summaryTone={currentTip ? 'accent' : 'muted'}
        divider={false}
        defaultOpen
      >
        <div className="grid grid-cols-4 gap-1.5" data-testid="brush-tip-gallery">
          {builtinUrls.map(({ tile, url }) => (
            <TipTile
              key={tile.id}
              testId={`brush-tip-${tile.id}`}
              label={t(tile.label)}
              selected={tile.id === 'round' ? !currentTip : Boolean(url) && url === currentTip}
              onClick={() => applyTip(url)}
            >
              {url ? (
                <img src={url} alt="" className="w-[78%] h-[78%] object-contain" draggable={false} />
              ) : (
                <span className="w-[54%] h-[54%] rounded-full bg-white/90" />
              )}
            </TipTile>
          ))}

          {userTips.map((tip) => (
            <TipTile
              key={tip.id}
              testId={`brush-tip-user-${tip.id}`}
              label={tip.name}
              selected={tip.dataUrl === currentTip}
              onClick={() => applyTip(tip.dataUrl)}
              onDelete={() => removeUserTip(tip.id)}
              deleteLabel={t('Delete tip {name}', { name: tip.name })}
              onRename={(name) => renameUserTip(tip.id, name)}
              renameLabel={t('Rename tip {name}', { name: tip.name })}
            >
              <img src={tip.dataUrl} alt="" className="w-[78%] h-[78%] object-contain" draggable={false} />
            </TipTile>
          ))}

          {userTips.length === 0 && (
            <TipTile
              testId="brush-tip-sampled-empty"
              label={t('Sampled')}
              selected={false}
              onClick={() => fileInputRef.current?.click()}
            >
              <span className="w-[60%] h-[60%] rounded-ui-xs border border-dashed border-white/35" />
            </TipTile>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="brush-tip-import"
            disabled={busy !== null}
            onClick={() => fileInputRef.current?.click()}
            title={t('Import an image as a tip')}
            aria-label={t('Import an image as a tip')}
            className="h-7 w-8 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-default text-ui-primary flex items-center justify-center cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
          >
            {busy === 'import' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FolderOpen className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            data-testid="brush-tip-capture"
            disabled={busy !== null || !hasOpenDocument}
            onClick={() => void handleCapture()}
            title={
              hasOpenDocument
                ? t('Drag a box over your canvas and use it as the tip')
                : t('Open a canvas to capture a tip from it')
            }
            className="h-7 px-2.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-default text-[10.5px] text-ui-primary flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Crop className="w-3.5 h-3.5 text-ui-accent" />
            <span>{t('Capture from Canvas')}</span>
          </button>
          {currentTip && (
            <button
              type="button"
              data-testid="brush-tip-invert"
              disabled={busy !== null}
              onClick={() => void handleInvert()}
              title={t('Swap ink and empty areas of the current tip')}
              className="h-7 px-2.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-default text-[10.5px] text-ui-primary flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <FlipVertical2 className="w-3.5 h-3.5 text-ui-muted" />
              <span>{t('Invert')}</span>
            </button>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/webp,image/jpeg,image/bmp,image/gif"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleImport(f);
              e.target.value = '';
            }}
          />
        </div>

        <p className="text-[10.5px] leading-snug text-ui-muted">
          {userTips.length === 0
            ? t('Import an image to create a sampled tip.')
            : t('Dark ink becomes the tip, paper becomes empty. Saved tips: {count}/{max}', {
                count: userTips.length,
                max: MAX_USER_TIPS,
              })}
        </p>
      </StudioSection>
    </div>
  );
};
