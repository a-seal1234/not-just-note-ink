/**
 * Unified "Save As" File Dialog Utility
 *
 * Lets the user choose the exact destination folder & filename whenever saving/exporting
 * brushes (.inkb), workspaces (.inkworkspace), themes (.inktheme), color sets (.inkcolorset.json),
 * auto actions (.json), time-lapses (.mp4/.webm), animations, etc.
 *
 * Priority chain:
 * 1. Tauri Desktop native OS Save As dialog (`native_save_file_with_dialog`) — supports arbitrary
 *    custom extensions, never expires user-gesture activation, and remembers the last chosen folder
 *    per asset category.
 * 2. Browser File System Access API (`window.showSaveFilePicker`) with sanitized single-dot
 *    extensions and per-category picker IDs so Chromium/Edge also remember folders per type.
 * 3. Standard anchor `<a download>` fallback when neither picker is supported.
 */

import { safeLocalStorageGetItem, safeLocalStorageSetItem } from './safeStorage';
import { t, td } from '../i18n';

export type ExportFileCategory =
  | 'brush'
  | 'workspace'
  | 'theme'
  | 'color-set'
  | 'auto-action'
  | 'timelapse'
  | 'animation'
  | 'project'
  | 'project-export'
  | 'other';

export interface SaveFileDialogOptions {
  data: Blob | Uint8Array | ArrayBuffer | string;
  suggestedName: string;
  mimeType?: string;
  description: string;
  extensions: string[];
  category?: ExportFileCategory;
  title?: string;
  /** Allow anchor download fallback if picker APIs are unavailable (defaults to true). */
  fallbackToDownload?: boolean;
}

export interface SaveFileDialogResult {
  saved: boolean;
  canceled: boolean;
  fileName: string;
  path?: string;
  directory?: string;
  method: 'native-dialog' | 'web-picker' | 'download';
}

interface NativeSaveDialogResponse {
  saved: boolean;
  canceled: boolean;
  fileName?: string;
  path?: string | null;
  directory?: string | null;
}

interface FilePickerAcceptType {
  description?: string;
  accept: Record<string, string[]>;
}

interface SaveFilePickerHandle {
  name?: string;
  createWritable: () => Promise<{
    write: (data: Blob | Uint8Array | ArrayBuffer | string) => Promise<void>;
    close: () => Promise<void>;
  }>;
}

interface PickerCapableWindow extends Window {
  __TAURI_INTERNALS__?: unknown;
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    id?: string;
    types?: FilePickerAcceptType[];
    excludeAcceptAllOption?: boolean;
  }) => Promise<SaveFilePickerHandle>;
}

const REMEMBERED_DIRS_LS_KEY = 'inkstudio_export_dirs_v1';

let cachedInvokePromise: Promise<typeof import('@tauri-apps/api/core').invoke> | null = null;

function getTauriInvoke(): Promise<typeof import('@tauri-apps/api/core').invoke> {
  if (!cachedInvokePromise) {
    cachedInvokePromise = import('@tauri-apps/api/core').then((m) => m.invoke);
  }
  return cachedInvokePromise;
}

function isTauriDesktop(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as PickerCapableWindow).__TAURI_INTERNALS__)
  );
}

function readRememberedDirs(): Record<string, string> {
  try {
    const raw = safeLocalStorageGetItem(REMEMBERED_DIRS_LS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim()) {
        out[k] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function getRememberedSaveDir(category: ExportFileCategory): string | null {
  const dirs = readRememberedDirs();
  return dirs[category] ?? null;
}

export function rememberSaveDir(category: ExportFileCategory, dir: string | null | undefined): void {
  if (!dir || !dir.trim()) return;
  const dirs = readRememberedDirs();
  dirs[category] = dir.trim();
  safeLocalStorageSetItem(REMEMBERED_DIRS_LS_KEY, JSON.stringify(dirs), 'export folder memory');
}

/**
 * Normalizes extensions for browser `showSaveFilePicker` `accept` map (Chromium requires each
 * extension to begin with `.` and contain only a single leading dot — e.g. `.inkcolorset.json` -> `.json`).
 */
export function normalizePickerExtensions(extensions: string[]): string[] {
  const out: string[] = [];
  for (const raw of extensions) {
    const trimmed = (raw || '').trim().toLowerCase();
    if (!trimmed) continue;
    const lastDot = trimmed.lastIndexOf('.');
    const tail = lastDot >= 0 ? trimmed.slice(lastDot + 1) : trimmed;
    const clean = tail.replace(/[^a-z0-9_-]/g, '');
    if (!clean) continue;
    const ext = `.${clean}`;
    if (!out.includes(ext)) out.push(ext);
  }
  return out;
}

/**
 * Sanitizes a MIME type for File System Access API `accept` keys (`type/subtype` without parameters).
 */
function sanitizeAcceptMime(mimeType: string | undefined): string {
  const base = (mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  if (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base)) {
    return base;
  }
  return 'application/octet-stream';
}

async function payloadToUint8Array(
  data: Blob | Uint8Array | ArrayBuffer | string
): Promise<Uint8Array> {
  if (typeof data === 'string') {
    return new TextEncoder().encode(data);
  }
  if (data instanceof Uint8Array) {
    return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data
      : data.slice();
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  const buf = await data.arrayBuffer();
  return new Uint8Array(buf);
}

function payloadToBlob(
  data: Blob | Uint8Array | ArrayBuffer | string,
  mimeType: string
): Blob {
  if (data instanceof Blob) return data;
  if (typeof data === 'string') return new Blob([data], { type: mimeType });
  if (data instanceof Uint8Array) return new Blob([data as BlobPart], { type: mimeType });
  return new Blob([data], { type: mimeType });
}

function triggerAnchorDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Prompts the user to choose where to save a file (native OS dialog in Tauri Desktop,
 * File System Access API `showSaveFilePicker` in supported browsers, or anchor download fallback).
 */
export async function saveFileWithDialog(
  options: SaveFileDialogOptions
): Promise<SaveFileDialogResult> {
  const category: ExportFileCategory = options.category ?? 'other';
  const mimeType = options.mimeType || 'application/octet-stream';
  const suggestedName = options.suggestedName.trim() || 'export';
  const normalizedExts = normalizePickerExtensions(options.extensions);

  // 1. Native OS Save As dialog in Tauri Desktop (supports custom extensions & remembers folder per category)
  if (isTauriDesktop()) {
    try {
      const bytes = await payloadToUint8Array(options.data);
      const invoke = await getTauriInvoke();
      const headers: Record<string, string> = {
        'x-suggested-name': encodeURIComponent(suggestedName),
        'x-filter-name': encodeURIComponent(options.description ? td(options.description) : t('File')),
        'x-extensions': encodeURIComponent(
          normalizedExts.map((e) => e.replace(/^\./, '')).join(',')
        ),
      };
      if (options.title) {
        headers['x-dialog-title'] = encodeURIComponent(td(options.title));
      }
      const rememberedDir = getRememberedSaveDir(category);
      if (rememberedDir) {
        headers['x-initial-dir'] = encodeURIComponent(rememberedDir);
      }

      const res = await invoke<NativeSaveDialogResponse>(
        'native_save_file_with_dialog',
        bytes,
        { headers }
      );
      if (res?.canceled) {
        return {
          saved: false,
          canceled: true,
          fileName: suggestedName,
          method: 'native-dialog',
        };
      }
      if (res?.saved) {
        if (res.directory) {
          rememberSaveDir(category, res.directory);
        }
        return {
          saved: true,
          canceled: false,
          fileName: res.fileName || suggestedName,
          path: res.path ?? undefined,
          directory: res.directory ?? undefined,
          method: 'native-dialog',
        };
      }
    } catch {
      // Fall through to web File System Access API or download fallback
    }
  }

  // 2. Browser File System Access API (`showSaveFilePicker`) with per-category ID
  const pickerWin =
    typeof window !== 'undefined' ? (window as unknown as PickerCapableWindow) : undefined;
  if (pickerWin && typeof pickerWin.showSaveFilePicker === 'function') {
    const pickerTypes: FilePickerAcceptType[] =
      normalizedExts.length > 0
        ? [
            {
              description: td(options.description),
              accept: {
                [sanitizeAcceptMime(mimeType)]: normalizedExts,
              },
            },
          ]
        : [];
    const pickerId = `inkstudio-${category}`.replace(/[^a-z0-9_-]/gi, '-').slice(0, 32);

    try {
      const handle = await pickerWin.showSaveFilePicker({
        suggestedName,
        id: pickerId,
        ...(pickerTypes.length > 0 ? { types: pickerTypes } : {}),
      });
      const blob = payloadToBlob(options.data, mimeType);
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return {
        saved: true,
        canceled: false,
        fileName: handle.name || suggestedName,
        method: 'web-picker',
      };
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'AbortError') {
        return {
          saved: false,
          canceled: true,
          fileName: suggestedName,
          method: 'web-picker',
        };
      }
      // Retry without restrictive MIME/extension filter if Chromium rejected a custom extension
      if (pickerTypes.length > 0) {
        try {
          const handle = await pickerWin.showSaveFilePicker({
            suggestedName,
            id: pickerId,
          });
          const blob = payloadToBlob(options.data, mimeType);
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          return {
            saved: true,
            canceled: false,
            fileName: handle.name || suggestedName,
            method: 'web-picker',
          };
        } catch (retryErr: unknown) {
          if (
            retryErr &&
            typeof retryErr === 'object' &&
            'name' in retryErr &&
            (retryErr as { name?: string }).name === 'AbortError'
          ) {
            return {
              saved: false,
              canceled: true,
              fileName: suggestedName,
              method: 'web-picker',
            };
          }
        }
      }
    }
  }

  // 3. Fallback anchor download
  if (options.fallbackToDownload === false) {
    throw new Error(t('Save dialog is not available in this environment'));
  }

  const blob = payloadToBlob(options.data, mimeType);
  triggerAnchorDownload(blob, suggestedName);
  return {
    saved: true,
    canceled: false,
    fileName: suggestedName,
    method: 'download',
  };
}
