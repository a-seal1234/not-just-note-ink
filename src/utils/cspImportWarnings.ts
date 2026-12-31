import { tMessage } from '../i18n';

/**
 * Notices attached to an imported Clip Studio Paint brush. They are stored with the brush in
 * English and translated when shown, so they follow a later change of the UI language.
 */
export const CSP_IMPORT_WARNINGS = {
  unsupportedCategory:
    'Unsupported CSP non-brush sub-tool detected ({category}): imported with fallback brush parameters.',
  missingPaperTexture:
    'Missing external paper texture material ({materials}): not embedded in MaterialFile; paper grain disabled.',
  missingBrushTip:
    'Missing external brush tip material ({materials}): not embedded in MaterialFile; using procedural tip fallback.',
  missingDualTip:
    'Missing external dual brush tip material ({materials}): not embedded in MaterialFile; using procedural fallback.',
} as const;

const TEMPLATES = Object.values(CSP_IMPORT_WARNINGS);

export function localizeCspImportWarning(warning: string): string {
  return tMessage(warning, TEMPLATES);
}
