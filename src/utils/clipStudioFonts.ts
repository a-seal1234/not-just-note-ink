import type { ClipStudioFont } from './nativeBackend';
import { addPrivateFontPaths, type PrivateFontError } from './privateFonts';

/** One line to choose from: all files of a font family. */
export interface FontItem {
  key: string;
  name: string;
  files: ClipStudioFont[];
}

export interface FontImportReport {
  imported: number;
  /** In Ink Studio or installed in the system. */
  alreadyThere: number;
  failures: Array<{ name: string; error: PrivateFontError | null }>;
  isCanceled: boolean;
}

const fileNameOf = (path: string) => path.split(/[\\/]/).pop() || path;

export function listFontItems(fonts: ClipStudioFont[]): FontItem[] {
  const items = new Map<string, FontItem>();
  for (const font of fonts) {
    const name = font.families.join(', ');
    const key = `font|${name.toLowerCase()}`;
    const item = items.get(key) ?? { key, name, files: [] };
    item.files.push(font);
    items.set(key, item);
  }
  return [...items.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Adds the files one after the other. `onKnown` tells which ones are there by now. */
export async function importFontItems(
  items: FontItem[],
  options: {
    signal: AbortSignal;
    onProgress: (done: number, name: string) => void;
    onKnown: (path: string, known: NonNullable<ClipStudioFont['known']>) => void;
  }
): Promise<FontImportReport> {
  const report: FontImportReport = { imported: 0, alreadyThere: 0, failures: [], isCanceled: false };
  const paths = items.flatMap((item) => item.files.map((file) => file.path));
  for (const [done, path] of paths.entries()) {
    if (options.signal.aborted) {
      report.isCanceled = true;
      break;
    }
    options.onProgress(done, fileNameOf(path));
    const [{ font, error }] = await addPrivateFontPaths([path]);
    if (font) report.imported += 1;
    else if (error === 'duplicate' || error === 'installed') report.alreadyThere += 1;
    else report.failures.push({ name: fileNameOf(path), error });
    if (font || error === 'duplicate') options.onKnown(path, 'duplicate');
    else if (error === 'installed') options.onKnown(path, 'installed');
  }
  return report;
}
