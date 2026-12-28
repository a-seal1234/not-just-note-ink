import { t } from '../i18n';
import { subToolGroupStoreActions, toolStoreActions, useSubToolGroupStore, useToolStore } from '../stores';
import type { CspBrush } from '../types/editor';
import { NEUTRAL_BRUSH_DEFAULTS, deleteSavedBrushSettings } from './brushPresetManager';
import {
  getCachedCustomBrushes,
  hydrateCustomBrush,
  prepareBrushSettingsForCsp,
  sanitizeBrushForIndexedDb,
  saveCustomBrushes,
} from './brushStorage';
import {
  parseSutSqliteNative,
  readClipStudioFileNative,
  readClipStudioGroupNative,
  type ClipStudioGroup,
  type ClipStudioScan,
  type ClipStudioSource,
} from './nativeBackend';
import { isDecorationCustomGroup, type CustomSubToolGroup } from './subToolGroups';
import {
  hasCoreBrushParams,
  importSourceOfNode,
  parseSutExtractedData,
  parseSutgExtractedData,
  parseSutgFile,
  type ParsedSutGroup,
} from './sutParser';

/** Length limit of the sub tool group names. */
const MAX_GROUP_NAME = 32;
/** Group for a picked `.sut`, which has no group name of its own. */
const SINGLE_BRUSH_GROUP = 'Clip Studio';

type BrushBatch = Omit<ParsedSutGroup, 'groupName'>;
/** One file or database group, in batches that keep the memory use low. */
type BrushPart = { file: string; load: () => AsyncGenerator<BrushBatch> };

/** One line of the dialog. Its brushes go into the sub tool group `name`. */
export interface BrushItem {
  key: string;
  name: string;
  /** Brushes known before the import; can be empty. */
  brushes: ClipStudioGroup['brushes'];
  /** Sub tools that are not brushes. */
  skipped: number;
  parts: BrushPart[];
}

export interface BrushItemSection {
  /** Tool database of an installation; `null` for the section of the brush files. */
  database: ClipStudioSource | null;
  items: BrushItem[];
  /** Files that cannot be read. */
  failures: ImportFailure[];
}

export interface ImportFailure {
  name: string;
  /** Code of the search or the message of an error. */
  reason: string;
}

export interface BrushImportReport {
  imported: number;
  groups: string[];
  alreadyThere: number;
  otherTools: number;
  unreadable: number;
  withoutImages: number;
  failures: ImportFailure[];
  isCanceled: boolean;
}

const fileNameOf = (path: string) => path.split(/[\\/]/).pop() || path;
const folderNameOf = (path: string) => path.split(/[\\/]/).slice(-2, -1)[0] ?? '';

const toGroupName = (name: string) => name.slice(0, MAX_GROUP_NAME).trim();

/** Group names of one section: unlike in Clip Studio, the names have to tell the groups apart. */
function uniqueGroupNames(groups: Array<{ name: string; tool: string | null }>): string[] {
  const fullNames = groups.map(({ name, tool }) => {
    const isShared = groups.filter((g) => g.name === name).length > 1;
    return isShared && tool && tool !== name ? `${tool} - ${name}` : name;
  });
  const used = new Set<string>();
  return fullNames.map((fullName) => {
    const base = toGroupName(fullName) || SINGLE_BRUSH_GROUP;
    let unique = base;
    for (let n = 2; used.has(unique); n++) unique = `${base.slice(0, 26).trim()} (${n})`;
    used.add(unique);
    return unique;
  });
}

async function* loadDatabaseGroup(sourceId: string, groupId: string): AsyncGenerator<BrushBatch> {
  let start = 0;
  do {
    const { group, next } = await readClipStudioGroupNative(sourceId, groupId, start);
    yield await parseSutgExtractedData(group);
    start = next;
  } while (start > 0);
}

async function* loadPack(sourceId: string, file: string): AsyncGenerator<BrushBatch> {
  yield await parseSutgFile(await readClipStudioFileNative(sourceId), file);
}

async function* loadBrush(sourceId: string, file: string): AsyncGenerator<BrushBatch> {
  const extracted = await parseSutSqliteNative(await readClipStudioFileNative(sourceId));
  yield hasCoreBrushParams(extracted.variantValues)
    ? { brushes: [await parseSutExtractedData(extracted, file)], skippedCount: 0 }
    : { brushes: [], skippedCount: 1 };
}

/** What a search found, as lines to choose from. Loose `.sut` files form one line per folder. */
export function listBrushItems(scan: ClipStudioScan): BrushItemSection[] {
  const sections: BrushItemSection[] = [];
  const files: BrushItemSection = { database: null, items: [], failures: [] };
  const looseBrushes = new Map<string, BrushItem>();

  for (const source of scan.sources) {
    const { id, path, kind, error } = source;
    if (kind === 'database') {
      const names = uniqueGroupNames(source.groups);
      sections.push({
        database: source,
        failures: error ? [{ name: fileNameOf(path), reason: error }] : [],
        items: source.groups.map((group, i) => ({
          key: `${id}|${group.id}`,
          name: names[i],
          brushes: group.brushes,
          skipped: group.skipped,
          parts: [{ file: names[i], load: () => loadDatabaseGroup(id, group.id) }],
        })),
      });
      continue;
    }
    if (error || source.groups.length === 0) {
      files.failures.push({ name: fileNameOf(path), reason: error ?? 'damaged' });
      continue;
    }
    const [group] = source.groups;
    const file = fileNameOf(path);
    const hasNoBrush = group.brushes.length === 0 && group.skipped > 0;
    if (kind === 'pack') {
      if (hasNoBrush) {
        files.failures.push({ name: file, reason: 'no-brushes' });
        continue;
      }
      files.items.push({
        key: id,
        name: toGroupName(group.name) || SINGLE_BRUSH_GROUP,
        brushes: group.brushes,
        skipped: 0,
        parts: [{ file, load: () => loadPack(id, file) }],
      });
      continue;
    }
    const folder = path.slice(0, path.length - file.length);
    let item = looseBrushes.get(folder);
    if (!item) {
      const name = scan.folders.length > 0 ? toGroupName(folderNameOf(path)) : '';
      item = {
        key: folder,
        name: name || SINGLE_BRUSH_GROUP,
        brushes: [],
        skipped: 0,
        parts: [],
      };
      looseBrushes.set(folder, item);
      files.items.push(item);
    }
    item.skipped += group.skipped;
    if (hasNoBrush) continue;
    item.brushes.push(...group.brushes);
    item.parts.push({ file, load: () => loadBrush(id, file) });
  }
  // Folders where every file is a fill, selection or text tool
  for (const [folder, item] of looseBrushes) {
    if (item.parts.length > 0) continue;
    const name = scan.folders.length > 0 ? folder : fileNameOf(scan.sources[0].path);
    files.failures.push({ name, reason: 'no-brushes' });
  }
  files.items = files.items.filter((item) => item.parts.length > 0);
  if (files.items.length > 0 || files.failures.length > 0) sections.push(files);
  return sections;
}

function findGroup(name: string): CustomSubToolGroup | undefined {
  return useSubToolGroupStore
    .getState()
    .groups.find((g) => !isDecorationCustomGroup(g) && g.name === name);
}

function brushesInGroup(groupName: string): CspBrush[] {
  const ids = new Set<string>(findGroup(groupName)?.brushIds ?? []);
  return getCachedCustomBrushes().filter((b) => ids.has(b.id));
}

/**
 * How many brushes of the item are in its group already. Without a UUID, or for a brush from before
 * `importSource`, only the import itself can tell.
 */
export function countExistingBrushes(item: BrushItem): number {
  if (item.brushes.length === 0) return 0;
  const existing = new Set(brushesInGroup(item.name).map((b) => b.importSource));
  return item.brushes.filter(({ uuid, name }) => {
    const source = importSourceOfNode(uuid, name);
    return source !== null && existing.has(source);
  }).length;
}

/** Everything that makes up a brush, without what differs from import to import. */
function brushContent(brush: CspBrush): string {
  const {
    id: _id,
    importedAt: _importedAt,
    importSource: _importSource,
    previewTipDataUrl: _preview,
    deferredAssetsId: _deferred,
    ...content
  } = sanitizeBrushForIndexedDb(brush);
  return JSON.stringify(content, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value
  );
}

/** The brushes of one sub tool group during an import. The names say nothing about identity. */
class ImportGroup {
  private bySource = new Map<string, CspBrush>();
  /** Imported before `importSource` existed, or made by the user. */
  private unmarked: CspBrush[] = [];
  private names = new Set<string>();
  private handled = new Set<string>();

  constructor(private name: string) {
    for (const brush of brushesInGroup(name)) {
      this.names.add(brush.name.toLowerCase());
      if (!brush.importSource) this.unmarked.push(brush);
      else if (!this.bySource.has(brush.importSource)) this.bySource.set(brush.importSource, brush);
    }
  }

  private async findExisting(brush: CspBrush): Promise<CspBrush | undefined> {
    const known = this.bySource.get(brush.importSource!);
    if (known) return known;
    for (const candidate of this.unmarked) {
      if (candidate.name.toLowerCase() !== brush.name.toLowerCase()) continue;
      const stored = (await hydrateCustomBrush(candidate.id)) ?? candidate;
      if (brushContent({ ...stored, name: brush.name }) !== brushContent(brush)) continue;
      this.unmarked = this.unmarked.filter((b) => b !== candidate);
      return candidate;
    }
    return undefined;
  }

  /**
   * Saves the brushes and returns the ones that were saved. A brush that is there already stays, or
   * is overwritten in place with `replace`. A new one gets a number when its name is taken.
   */
  async save(brushes: CspBrush[], replace: boolean): Promise<CspBrush[]> {
    const replaced: CspBrush[] = [];
    const added: CspBrush[] = [];
    for (const brush of brushes) {
      // The latest installation comes first, so nothing in one import overwrites it
      if (this.handled.has(brush.importSource!)) continue;
      this.handled.add(brush.importSource!);
      const existing = await this.findExisting(brush);
      if (existing) {
        if (replace) replaced.push({ ...brush, id: existing.id, name: existing.name });
        continue;
      }
      let name = brush.name;
      for (let n = 2; this.names.has(name.toLowerCase()); n++) name = `${brush.name} (${n})`;
      this.names.add(name.toLowerCase());
      added.push({ ...brush, name });
    }

    const saved = [...replaced, ...added];
    if (saved.length === 0) return saved;
    await saveCustomBrushes(saved);
    const addedIds = added.map((b) => b.id);
    const group = findGroup(this.name);
    if (group) {
      for (const id of addedIds) subToolGroupStoreActions.moveBrushToGroup(id, group.id);
    } else {
      subToolGroupStoreActions.createGroup({
        name: this.name,
        initialBrushIds: addedIds,
        selectTab: false,
      });
    }
    for (const brush of replaced) await applyReplacedBrush(brush);
    return saved;
  }
}

/** Drops the adjustments made to the old version of a brush, also where it is in use. */
async function applyReplacedBrush(brush: CspBrush): Promise<void> {
  deleteSavedBrushSettings(brush.id);
  const withoutOld = <T extends { preset?: string } | null>(settings: T) =>
    settings?.preset === brush.id ? null : settings;
  const { lastBrushSettings, lastDecorationSettings, lastEraserSettings, brushSettings } =
    useToolStore.getState();
  useToolStore.setState({
    lastBrushSettings: withoutOld(lastBrushSettings),
    lastDecorationSettings: withoutOld(lastDecorationSettings),
    lastEraserSettings: withoutOld(lastEraserSettings),
  });
  if (brushSettings.preset !== brush.id) return;
  toolStoreActions.updateBrushSettings({
    ...NEUTRAL_BRUSH_DEFAULTS,
    ...(await prepareBrushSettingsForCsp(brush)),
    preset: brush.id,
  });
}

/**
 * Imports the items one after the other. A file that fails does not stop the others.
 */
export async function importBrushItems(
  items: BrushItem[],
  options: {
    replace: boolean;
    signal: AbortSignal;
    onProgress: (done: number, total: number, name: string) => void;
  }
): Promise<BrushImportReport> {
  const report: BrushImportReport = {
    imported: 0,
    groups: [],
    alreadyThere: 0,
    otherTools: 0,
    unreadable: 0,
    withoutImages: 0,
    failures: [],
    isCanceled: false,
  };
  const total = items.reduce((sum, item) => sum + item.parts.length, 0);
  const groups = new Map<string, ImportGroup>();
  let done = 0;

  const save = async (item: BrushItem, brushes: CspBrush[]) => {
    if (brushes.length === 0) return;
    let group = groups.get(item.name);
    if (!group) {
      group = new ImportGroup(item.name);
      groups.set(item.name, group);
    }
    const saved = await group.save(brushes, options.replace);
    report.alreadyThere += brushes.length - saved.length;
    if (saved.length === 0) return;
    report.imported += saved.length;
    report.withoutImages += saved.filter((b) =>
      b.importWarnings?.some((w) => w.startsWith('Missing external'))
    ).length;
    if (!report.groups.includes(item.name)) report.groups.push(item.name);
  };

  for (const item of items) {
    report.otherTools += item.skipped;
    for (const part of item.parts) {
      options.onProgress(done++, total, part.file);
      let read = 0;
      try {
        if (!options.signal.aborted) {
          for await (const { brushes, skippedCount } of part.load()) {
            read += brushes.length + skippedCount;
            report.otherTools += skippedCount;
            await save(item, brushes);
            if (options.signal.aborted) break;
          }
        }
        if (options.signal.aborted) {
          report.isCanceled = true;
          return report;
        }
        if (item.parts.length === 1) {
          report.unreadable += Math.max(0, item.brushes.length - read);
        }
      } catch (err) {
        report.failures.push({
          name: part.file,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return report;
}

export function describeImportFailure(reason: string): string {
  switch (reason) {
    case 'damaged':
      return t('The file is damaged or in use. Close Clip Studio Paint and search again.');
    case 'layout':
      return t(
        'Ink Studio does not know how the tools are stored in this file. Export the sub tools in Clip Studio Paint from the menu of the Sub Tool palette, then choose the folder with the exported files here.'
      );
    case 'no-brushes':
      return t('There are no brushes in it, only other tools.');
    case 'kind':
      return t('This is not a brush file of Clip Studio Paint.');
    case 'too-large':
      return t('The file is too large.');
    default:
      return reason;
  }
}
