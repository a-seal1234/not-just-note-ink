import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FolderPlus } from 'lucide-react';
import { usePrivateFonts, useTextFont } from '../hooks/usePrivateFonts';
import { useI18n } from '../i18n';
import { interactiveToolBridge } from '../stores/useToolStore';
import { uiStoreActions } from '../stores/useUiStore';
import {
  canUsePrivateFonts,
  ensureTextFont,
  isTextFontReady,
  privateFontFamilies,
} from '../utils/privateFonts';
import {
  getTextFontOptions,
  isFontFamilyMissing,
  queryInstalledSystemFonts,
} from '../utils/textSettings';

interface FontFamilySelectProps {
  value: string;
  onChange: (fontFamily: string) => void;
  className: string;
}

/** Font picker of the text tool with a button for the fonts added to the app. */
export const FontFamilySelect: React.FC<FontFamilySelectProps> = ({ value, onChange, className }) => {
  const { t, td } = useI18n();
  const [systemFonts, setSystemFonts] = useState<string[] | null>(null);
  const privateFonts = usePrivateFonts();
  const version = useTextFont(value);

  const loadSystemFonts = useCallback(() => {
    if (!systemFonts?.length) void queryInstalledSystemFonts().then(setSystemFonts);
  }, [systemFonts]);

  const options = useMemo(
    () => getTextFontOptions(value, systemFonts ?? [], privateFontFamilies(privateFonts)),
    [value, systemFonts, privateFonts]
  );
  // The answer changes when a font was loaded or the installed fonts are known
  const looksMissing = useMemo(
    () => isFontFamilyMissing(value),
    [value, version, privateFonts, systemFonts]
  );
  useEffect(() => {
    if (looksMissing && !systemFonts) loadSystemFonts();
  }, [looksMissing, systemFonts, loadSystemFonts]);
  const isMissing = looksMissing && systemFonts !== null;

  /** The chosen font while it is loaded. */
  const [pending, setPending] = useState<string | null>(null);

  const choose = async (fontFamily: string) => {
    const choice = {};
    interactiveToolBridge.fontChoice = choice;
    const { openText, textsStored } = interactiveToolBridge;
    const font = ensureTextFont(fontFamily);
    setPending(font ? fontFamily : null);
    if (font) {
      await font;
      setPending((current) => (current === fontFamily ? null : current));
      if (interactiveToolBridge.fontChoice !== choice) return;
      // The choice was for the text that was open then, or for new text
      const current = interactiveToolBridge.openText;
      const isOtherText = current !== openText && (openText || current?.isNew === false);
      if (isOtherText || interactiveToolBridge.textsStored !== textsStored) {
        uiStoreActions.showToast(t('The font was still loading and was not applied'));
      }
      if (isOtherText) return;
    }
    if (isTextFontReady(fontFamily)) onChange(fontFamily);
    else uiStoreActions.showToast(t('The app cannot draw with this font'));
  };

  return (
    <>
      <select
        aria-label={t('Font Family')}
        aria-busy={pending !== null}
        value={pending ?? value}
        title={
          pending !== null
            ? t('Loading font...')
            : isMissing
              ? t('This font is not on this computer. New text uses a substitute.')
              : undefined
        }
        onFocus={loadSystemFonts}
        onChange={(e) => void choose(e.target.value)}
        className={pending === null ? className : `${className} opacity-60 animate-pulse`}
        style={{ fontFamily: value }}
      >
        {options.map((f) => (
          <option
            key={f.value}
            value={f.value}
            className="bg-ui-elevated text-ui-primary"
            style={{ fontFamily: f.value }}
          >
            {isMissing && f.value === value ? t('{font} (missing)', { font: td(f.label) }) : td(f.label)}
          </option>
        ))}
      </select>
      {canUsePrivateFonts() && (
        <button
          type="button"
          onClick={() => uiStoreActions.setFontsModalOpen(true)}
          title={t('Add font files...')}
          aria-label={t('Add font files...')}
          data-testid="open-fonts-btn"
          className="w-6 h-6 shrink-0 rounded-ui-xs inline-flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
        >
          <FolderPlus className="w-3.5 h-3.5" />
        </button>
      )}
    </>
  );
};
