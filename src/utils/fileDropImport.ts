export type ExternalDropZoneKind = 'layers' | 'canvas' | '3d-stage';
export type ExternalFileDropPayloadKind = 'image' | '3d-model' | 'any-3d';
export type LayerDropPosition = 'above' | 'below' | 'inside';

export interface LayerInsertTarget {
  targetLayerId?: string;
  position?: LayerDropPosition;
}

export interface ExternalFileDropTarget extends LayerInsertTarget {
  zone: ExternalDropZoneKind;
  payloadKind?: ExternalFileDropPayloadKind;
}

export const MAX_DROPPED_IMAGE_BYTES = 100 * 1024 * 1024; // 100 MB safety ceiling per image
export const MAX_DROPPED_IMAGE_FILES = 32;
export const MAX_DROPPED_3D_MODEL_BYTES = 250 * 1024 * 1024; // 250 MB safety ceiling per 3D model

const EXTENSION_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
};

const MODEL_3D_EXTENSION_TO_MIME: Record<string, string> = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.obj': 'text/plain',
};

const ALLOWED_MIME_TYPES = new Set<string>([
  ...Object.values(EXTENSION_TO_MIME),
  'image/vnd.microsoft.icon',
  'image/pjpeg',
]);

const ALLOWED_3D_MODEL_MIME_TYPES = new Set<string>([
  'model/gltf-binary',
  'model/gltf+json',
]);

const INTERNAL_DOCK_MIME = 'application/x-inkstudio-dock-panel';

export function extractFilenameFromPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function getExtensionLower(filenameOrPath: string): string {
  const name = extractFilenameFromPath(filenameOrPath);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot).toLowerCase();
}

export function isSupportedImageExtension(filenameOrPath: string): boolean {
  const ext = getExtensionLower(filenameOrPath);
  return ext !== '' && Object.prototype.hasOwnProperty.call(EXTENSION_TO_MIME, ext);
}

export function getMimeTypeForFilename(filenameOrPath: string): string {
  const ext = getExtensionLower(filenameOrPath);
  return EXTENSION_TO_MIME[ext] || 'application/octet-stream';
}

export function isSupportedImageFile(file: File): boolean {
  if (!file || typeof file.name !== 'string') return false;
  if (isSupportedImageExtension(file.name)) return true;
  if (file.type && ALLOWED_MIME_TYPES.has(file.type.toLowerCase())) return true;
  return false;
}

export function isSupported3DModelExtension(filenameOrPath: string): boolean {
  const ext = getExtensionLower(filenameOrPath);
  return ext !== '' && Object.prototype.hasOwnProperty.call(MODEL_3D_EXTENSION_TO_MIME, ext);
}

export function get3DModelMimeTypeForFilename(filenameOrPath: string): string {
  const ext = getExtensionLower(filenameOrPath);
  return MODEL_3D_EXTENSION_TO_MIME[ext] || 'application/octet-stream';
}

export function isSupported3DModelFile(file: File): boolean {
  if (!file || typeof file.name !== 'string') return false;
  if (isSupported3DModelExtension(file.name)) return true;
  if (file.type && ALLOWED_3D_MODEL_MIME_TYPES.has(file.type.toLowerCase())) return true;
  return false;
}

export function inferHtml5DragPayloadKind(
  dataTransfer: DataTransfer | null | undefined,
  is3DModeActive: boolean
): ExternalFileDropPayloadKind {
  if (dataTransfer) {
    const files = dataTransfer.files;
    if (files && files.length > 0) {
      let has3D = false;
      let hasImage = false;
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (isSupported3DModelFile(f)) has3D = true;
        else if (isSupportedImageFile(f)) hasImage = true;
      }
      if (has3D) return '3d-model';
      if (hasImage) return 'image';
    }

    const items = dataTransfer.items;
    if (items && items.length > 0) {
      let fileItemCount = 0;
      let allKnownImages = true;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind !== 'file') continue;
        fileItemCount++;
        const mime = (item.type || '').toLowerCase();
        if (mime && ALLOWED_3D_MODEL_MIME_TYPES.has(mime)) {
          return '3d-model';
        }
        if (!mime || !ALLOWED_MIME_TYPES.has(mime)) {
          allKnownImages = false;
        }
      }
      if (fileItemCount > 0 && allKnownImages) {
        return 'image';
      }
    }
  }

  return is3DModeActive ? 'any-3d' : 'image';
}

export function sanitizeImportedLayerName(filenameOrPath: string): string {
  const base = extractFilenameFromPath(filenameOrPath);
  const withoutExt = base.replace(/\.[^/.]+$/, '');
  let cleaned = '';
  for (let i = 0; i < withoutExt.length; i++) {
    const code = withoutExt.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += withoutExt[i];
    }
  }
  const trimmed = cleaned.trim().slice(0, 80);
  return trimmed || 'Imported Image';
}

export function isExternalFileDrag(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  const types = Array.from(dataTransfer.types || []);
  if (types.includes(INTERNAL_DOCK_MIME)) return false;
  if (types.includes('Files')) return true;
  return Boolean(dataTransfer.files && dataTransfer.files.length > 0);
}

export interface FilteredFilesResult {
  accepted: File[];
  rejectedCount: number;
  oversizedCount: number;
  truncatedCount: number;
}

export function filterDroppedImageFiles(files: Iterable<File>): FilteredFilesResult {
  const accepted: File[] = [];
  let rejectedCount = 0;
  let oversizedCount = 0;
  let truncatedCount = 0;

  for (const file of files) {
    if (!isSupportedImageFile(file)) {
      rejectedCount++;
      continue;
    }
    if (file.size === 0) {
      rejectedCount++;
      continue;
    }
    if (file.size > MAX_DROPPED_IMAGE_BYTES) {
      oversizedCount++;
      continue;
    }
    if (accepted.length >= MAX_DROPPED_IMAGE_FILES) {
      truncatedCount++;
      continue;
    }
    accepted.push(file);
  }

  return { accepted, rejectedCount, oversizedCount, truncatedCount };
}

export interface FilteredPathsResult {
  accepted: string[];
  rejectedCount: number;
  truncatedCount: number;
}

export function filterDroppedImagePaths(paths: readonly string[]): FilteredPathsResult {
  const accepted: string[] = [];
  let rejectedCount = 0;
  let truncatedCount = 0;

  for (const rawPath of paths) {
    if (!rawPath || rawPath.includes('\0') || !isSupportedImageExtension(rawPath)) {
      rejectedCount++;
      continue;
    }
    if (accepted.length >= MAX_DROPPED_IMAGE_FILES) {
      truncatedCount++;
      continue;
    }
    accepted.push(rawPath);
  }

  return { accepted, rejectedCount, truncatedCount };
}

export function filterDropped3DModelFiles(files: Iterable<File>): FilteredFilesResult {
  const accepted: File[] = [];
  let rejectedCount = 0;
  let oversizedCount = 0;
  let truncatedCount = 0;

  for (const file of files) {
    if (!isSupported3DModelFile(file)) {
      rejectedCount++;
      continue;
    }
    if (file.size === 0) {
      rejectedCount++;
      continue;
    }
    if (file.size > MAX_DROPPED_3D_MODEL_BYTES) {
      oversizedCount++;
      continue;
    }
    if (accepted.length >= 1) {
      truncatedCount++;
      continue;
    }
    accepted.push(file);
  }

  return { accepted, rejectedCount, oversizedCount, truncatedCount };
}

export function filterDropped3DModelPaths(paths: readonly string[]): FilteredPathsResult {
  const accepted: string[] = [];
  let rejectedCount = 0;
  let truncatedCount = 0;

  for (const rawPath of paths) {
    if (!rawPath || rawPath.includes('\0') || !isSupported3DModelExtension(rawPath)) {
      rejectedCount++;
      continue;
    }
    if (accepted.length >= 1) {
      truncatedCount++;
      continue;
    }
    accepted.push(rawPath);
  }

  return { accepted, rejectedCount, truncatedCount };
}

function resolveLayerRowTarget(
  element: Element,
  clientY: number
): LayerInsertTarget {
  const row = element.closest('[data-layer-id]') as HTMLElement | null;
  if (!row) return {};
  const targetLayerId = row.dataset.layerId;
  if (!targetLayerId) return {};

  const isFolder = row.dataset.layerFolder === 'true';
  const isExpandedFolder = row.dataset.layerExpanded === 'true';
  const rect = row.getBoundingClientRect();
  if (rect.height <= 0) {
    return { targetLayerId, position: isFolder ? 'inside' : 'above' };
  }

  const ratio = (clientY - rect.top) / rect.height;
  if (isFolder) {
    if (ratio < 0.25) return { targetLayerId, position: 'above' };
    if (!isExpandedFolder && ratio > 0.75) return { targetLayerId, position: 'below' };
    return { targetLayerId, position: 'inside' };
  }
  return { targetLayerId, position: ratio < 0.5 ? 'above' : 'below' };
}

export function resolveDropZoneFromElement(
  element: Element | null,
  clientY: number
): ExternalFileDropTarget | null {
  if (!element) return null;
  if (
    element.closest('[data-testid="sub-view-panel"]') ||
    element.closest('[data-testid="color-sets-panel"]')
  ) {
    return null;
  }

  const zoneEl = element.closest('[data-drop-zone]') as HTMLElement | null;
  if (!zoneEl) return null;

  const zone = zoneEl.dataset.dropZone;
  if (zone === 'layers') {
    const rowTarget = resolveLayerRowTarget(element, clientY);
    return { zone: 'layers', ...rowTarget };
  }
  if (zone === 'canvas') {
    return { zone: 'canvas' };
  }
  if (zone === '3d-stage') {
    return { zone: '3d-stage' };
  }
  return null;
}

export function resolveDropZoneAtPoint(
  clientX: number,
  clientY: number
): ExternalFileDropTarget | null {
  if (typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') {
    return null;
  }
  const el = document.elementFromPoint(clientX, clientY);
  return resolveDropZoneFromElement(el, clientY);
}

export function isSameDropTarget(
  a: ExternalFileDropTarget | null,
  b: ExternalFileDropTarget | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.zone === b.zone &&
    a.targetLayerId === b.targetLayerId &&
    a.position === b.position &&
    a.payloadKind === b.payloadKind
  );
}

export async function readTauriFileBytes(path: string): Promise<Uint8Array> {
  const { invoke } = await import('@tauri-apps/api/core');
  try {
    const buf = await invoke<ArrayBuffer>('read_file_binary', { path });
    return buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  } catch (err) {
    // Fallback for older backend binaries that only expose read_file_from_disk
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.toLowerCase().includes('not found') || msg.toLowerCase().includes('unknown')) {
      const arr = await invoke<number[]>('read_file_from_disk', { path });
      return new Uint8Array(arr);
    }
    throw err;
  }
}

export async function readTauriDroppedImageFile(path: string): Promise<File> {
  if (!path || path.includes('\0') || !isSupportedImageExtension(path)) {
    throw new Error('Unsupported image path');
  }
  const bytes = await readTauriFileBytes(path);

  if (bytes.byteLength === 0) {
    throw new Error('Image file is empty');
  }
  if (bytes.byteLength > MAX_DROPPED_IMAGE_BYTES) {
    throw new Error('Image file exceeds 100 MB safety limit');
  }

  const filename = extractFilenameFromPath(path);
  const mime = getMimeTypeForFilename(filename);
  let buf: ArrayBuffer;
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    buf = bytes.buffer;
  } else {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    buf = copy.buffer;
  }
  return new File([buf], filename, { type: mime });
}

export async function readTauriDropped3DModelFile(path: string): Promise<File> {
  if (!path || path.includes('\0') || !isSupported3DModelExtension(path)) {
    throw new Error('Unsupported 3D model path');
  }
  const bytes = await readTauriFileBytes(path);

  if (bytes.byteLength === 0) {
    throw new Error('3D model file is empty');
  }
  if (bytes.byteLength > MAX_DROPPED_3D_MODEL_BYTES) {
    throw new Error('3D model file exceeds 250 MB safety limit');
  }

  const filename = extractFilenameFromPath(path);
  const mime = get3DModelMimeTypeForFilename(filename);
  let buf: ArrayBuffer;
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    buf = bytes.buffer;
  } else {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    buf = copy.buffer;
  }
  return new File([buf], filename, { type: mime });
}
