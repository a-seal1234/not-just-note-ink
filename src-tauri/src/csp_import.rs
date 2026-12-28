//! Finds the brushes of a Clip Studio Paint installation for File > Import from Clip Studio:
//! exported sub tools (`.sut`), tool groups (`.sutg`) and the tool database
//! (`Tool/EditImageTool.todb`).
//!
//! The database has the `Node` and `Variant` tables of a `.sut`, but no `MaterialFile`: brush tips
//! and paper stay in `CLIPStudioCommon/Material/<2>/<2>/<uuid>`. Sources (not from CELSYS):
//! <https://kenevans.net/opensource/CSPBrushInfo/Help/Overview.html> and
//! <https://github.com/nanikasheila/CLIP_STUDIO_PAINT_Format/blob/main/docs/assets/spec/formats.md>.
//!
//! Nothing here writes to the files of Clip Studio: the database is read into memory, or through a
//! copy when it has a journal.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use rusqlite::types::Value;
use rusqlite::{Connection, DatabaseName, OpenFlags};
use serde::{Deserialize, Serialize};
use tauri::Manager;

use crate::clip_parser::{
    find_sqlite_data, format_node_uuid, get_case_insensitive_opt_i64, get_table_names,
    harden_sqlite, is_brush_node, open_readonly_mem_sqlite, ordered_sut_nodes, parse_csp_chunks,
    query_table, sut_node_name, write_sutg_wire, RawSutMaterial, SqlRow, DUAL_VARIANT_ID_COLUMNS,
    MAX_SQLITE_BYTES, MAX_SUTG_BRUSHES, MAX_SUTG_MATERIALS, MAX_TAR_ENTRY_BYTES,
    NODE_VARIANT_ID_COLUMNS,
};
use crate::csp_fonts::{find_fonts, FontScan};
use crate::file_open::normalize_display_path;
use crate::private_fonts::KnownFonts;

const TOOL_DATABASE: &str = "EditImageTool.todb";
const MAX_BRUSH_FILE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_DEPTH: usize = 8;
const MAX_ENTRIES: usize = 50_000;
const MAX_SOURCES: usize = 2_000;
const MAX_INDEXED_MATERIALS: usize = 200_000;
/// Tips and papers that are sent to the app at once. Larger groups come in several batches.
const BATCH_MATERIAL_BYTES: usize = 64 * 1024 * 1024;
/// Tips and papers of one brush.
const MAX_BRUSH_MATERIAL_BYTES: usize = 256 * 1024 * 1024;

/// Reasons shown to the user; the texts are in `clipStudioImport.ts`.
const ERR_DAMAGED: &str = "damaged";
const ERR_LAYOUT: &str = "layout";
const ERR_TOO_LARGE: &str = "too-large";
const ERR_KIND: &str = "kind";

/// Files found by a scan, by the id that the UI knows. The import reads nothing else.
static FOUND: Mutex<Option<HashMap<String, PathBuf>>> = Mutex::new(None);

/// Folders of all materials by their UUID, for the last material folder that needed it.
/// `None` for a UUID that more than one folder has.
type MaterialIndex = HashMap<String, Option<PathBuf>>;
static MATERIAL_INDEX: Mutex<Option<(PathBuf, MaterialIndex)>> = Mutex::new(None);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    Brush,
    Pack,
    Database,
}

#[derive(Debug, Serialize)]
pub struct BrushEntry {
    /// Empty when the tool has no name.
    pub name: String,
    /// Tells brushes of the same name apart.
    pub uuid: Option<String>,
}

impl BrushEntry {
    fn new(node: &SqlRow) -> Self {
        Self {
            name: sut_node_name(node).unwrap_or_default(),
            uuid: format_node_uuid(node),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushGroup {
    pub id: String,
    pub name: String,
    /// The tool that holds the group. Several tools can have a group of the same name.
    pub tool: Option<String>,
    pub brushes: Vec<BrushEntry>,
    /// Sub tools that are not brushes.
    pub skipped: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushSource {
    pub id: String,
    /// For display: a file name does not have to be valid Unicode.
    pub path: String,
    pub kind: SourceKind,
    /// Last change in milliseconds since 1970.
    pub modified: u64,
    pub groups: Vec<BrushGroup>,
    pub error: Option<&'static str>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushScan {
    /// Folders that were searched.
    pub folders: Vec<String>,
    pub sources: Vec<BrushSource>,
    /// The search stopped at its limits.
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Pick {
    Folder,
    File,
}

// ---------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------

fn source_kind(path: &Path) -> Option<SourceKind> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "sut" => Some(SourceKind::Brush),
        "sutg" => Some(SourceKind::Pack),
        "todb" => Some(SourceKind::Database),
        _ => None,
    }
}

/// A folder to search is chosen on purpose, so it can be a link. Links inside of it are not
/// followed.
pub fn resolve_root(root: &Path) -> PathBuf {
    let is_link = fs::symlink_metadata(root).is_ok_and(|m| m.is_symlink());
    let target = is_link.then(|| fs::canonicalize(root).ok()).flatten();
    target.unwrap_or_else(|| root.to_path_buf())
}

/// Of the databases only the one with the tools counts.
fn is_brush_file(path: &Path) -> bool {
    match source_kind(path) {
        Some(SourceKind::Database) => path
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(TOOL_DATABASE)),
        kind => kind.is_some(),
    }
}

/// Wanted files below `root`. Links are not followed. The material folder is left out: it holds
/// thousands of files, but no brush file and no font.
pub fn find_files(
    root: &Path,
    truncated: &mut bool,
    is_wanted: impl Fn(&Path) -> bool,
) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut entries = 0usize;
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(items) = fs::read_dir(&dir) else {
            continue;
        };
        for item in items.flatten() {
            entries += 1;
            if entries > MAX_ENTRIES || found.len() >= MAX_SOURCES {
                *truncated = true;
                return found;
            }
            let Ok(file_type) = item.file_type() else {
                continue;
            };
            let path = item.path();
            if file_type.is_dir() {
                let is_material = item.file_name() == "Material"
                    && dir.file_name().is_some_and(|n| n == "CLIPStudioCommon");
                if is_material {
                    continue;
                }
                if depth < MAX_DEPTH {
                    stack.push((path, depth + 1));
                } else {
                    *truncated = true;
                }
            } else if file_type.is_file() && is_wanted(&path) {
                found.push(path);
            }
        }
    }
    found
}

fn describe_source(path: &Path) -> Option<BrushSource> {
    let kind = source_kind(path)?;
    let meta = fs::symlink_metadata(path).ok().filter(|m| m.is_file())?;
    let stem = path.file_stem()?.to_string_lossy().trim().to_string();
    let limit = if kind == SourceKind::Database {
        MAX_SQLITE_BYTES as u64
    } else {
        MAX_BRUSH_FILE_BYTES
    };
    let by_file_name = |brushes, skipped| BrushGroup {
        id: String::new(),
        name: stem.clone(),
        tool: None,
        brushes,
        skipped,
    };
    let groups = if meta.len() > limit {
        Err(ERR_TOO_LARGE)
    } else {
        match kind {
            SourceKind::Brush => Ok(vec![match list_pack(path) {
                // A fill, selection or text tool
                Some(tools) if tools.brushes.is_empty() => by_file_name(Vec::new(), tools.skipped),
                Some(tools) if tools.brushes.len() == 1 && !tools.brushes[0].name.is_empty() => {
                    by_file_name(tools.brushes, 0)
                }
                _ => {
                    let name = stem.clone();
                    by_file_name(vec![BrushEntry { name, uuid: None }], 0)
                }
            }]),
            // The names only tell what exists already, so a pack without them can be imported
            SourceKind::Pack => Ok(vec![
                list_pack(path).unwrap_or_else(|| by_file_name(Vec::new(), 0))
            ]),
            SourceKind::Database => open_database(path).and_then(|conn| list_groups(&conn)),
        }
    };
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64);
    let (groups, error) = match groups {
        Ok(groups) => (groups, None),
        Err(code) => (Vec::new(), Some(code)),
    };
    Some(BrushSource {
        id: register(path),
        path: normalize_display_path(path),
        kind,
        modified,
        groups,
        error,
    })
}

/// The id of a found file: its path, with a number when two paths read the same.
fn register(path: &Path) -> String {
    let mut guard = FOUND.lock().unwrap_or_else(|e| e.into_inner());
    let found = guard.get_or_insert_with(HashMap::new);
    let name = path.to_string_lossy();
    let mut id = name.to_string();
    let mut n = 2;
    while found.get(&id).is_some_and(|known| known != path) {
        id = format!("{name}#{n}");
        n += 1;
    }
    found.insert(id.clone(), path.to_path_buf());
    id
}

/// Searches the folders and describes the files.
fn scan(roots: &[PathBuf]) -> BrushScan {
    *MATERIAL_INDEX.lock().unwrap_or_else(|e| e.into_inner()) = None;
    let mut result = BrushScan::default();
    let mut paths = Vec::new();
    for root in roots {
        let root = resolve_root(root);
        if root.is_dir() {
            result.folders.push(normalize_display_path(&root));
            paths.extend(find_files(&root, &mut result.truncated, is_brush_file));
        } else if let Some(source) = describe_source(&root) {
            result.sources.push(source);
        } else {
            let is_file = root.is_file();
            result.sources.push(BrushSource {
                id: String::new(),
                path: normalize_display_path(&root),
                kind: SourceKind::Brush,
                modified: 0,
                groups: Vec::new(),
                error: Some(if is_file { ERR_KIND } else { ERR_DAMAGED }),
            });
        }
    }
    paths.sort();
    paths.dedup();
    result
        .sources
        .extend(paths.iter().filter_map(|p| describe_source(p)));
    // The database in use comes first
    result.sources.sort_by_key(|s| {
        (
            s.kind != SourceKind::Database,
            if s.kind == SourceKind::Database {
                u64::MAX - s.modified
            } else {
                0
            },
        )
    });
    result
}

/// The file with this id when it is of a wanted kind and still a plain file.
fn found_file(id: &str, kinds: &[SourceKind]) -> Result<PathBuf, String> {
    let path = FOUND
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|found| found.get(id).cloned())
        .filter(|path| source_kind(path).is_some_and(|kind| kinds.contains(&kind)))
        .ok_or("Access denied: the file was not part of the search")?;
    if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) {
        return Err("The file does not exist any more".to_string());
    }
    Ok(path)
}

fn read_limited(path: &Path, limit: u64) -> Result<Vec<u8>, &'static str> {
    let file = fs::File::open(path).map_err(|_| ERR_DAMAGED)?;
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ERR_DAMAGED)?;
    if bytes.len() as u64 > limit {
        return Err(ERR_TOO_LARGE);
    }
    Ok(bytes)
}

// ---------------------------------------------------------------------------------------------
// Tool database
// ---------------------------------------------------------------------------------------------

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> std::io::Result<Self> {
        let mut id = [0u8; 16];
        getrandom::getrandom(&mut id).map_err(|e| std::io::Error::other(e.to_string()))?;
        let path = std::env::temp_dir().join(format!("inkstudio-csp-{}", hex::encode(id)));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// `-wal` or `-journal` file with changes that are not in the database file yet.
fn sidecar(path: &Path, suffix: &str) -> Option<PathBuf> {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    let sidecar = PathBuf::from(name);
    fs::symlink_metadata(&sidecar)
        .is_ok_and(|m| m.is_file() && m.len() > 0)
        .then_some(sidecar)
}

/// The database with the changes of its journal, applied to a copy.
fn read_with_journals(path: &Path, sidecars: &[(&str, PathBuf)]) -> Result<Vec<u8>, &'static str> {
    // A journal can name a further file, which SQLite may delete
    const SUPER_JOURNAL_MAGIC: [u8; 8] = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];
    let limit = MAX_SQLITE_BYTES as u64;
    let dir = TempDir::new().map_err(|_| ERR_DAMAGED)?;
    let copy = dir.0.join("tools.db");
    fs::write(&copy, read_limited(path, limit)?).map_err(|_| ERR_DAMAGED)?;
    for (suffix, sidecar) in sidecars {
        let bytes = read_limited(sidecar, limit)?;
        if *suffix == "-journal" && bytes.ends_with(&SUPER_JOURNAL_MAGIC) {
            return Err(ERR_DAMAGED);
        }
        fs::write(dir.0.join(format!("tools.db{suffix}")), bytes).map_err(|_| ERR_DAMAGED)?;
    }
    let conn = Connection::open(&copy).map_err(|_| ERR_DAMAGED)?;
    // Writes everything into the main file of the copy
    conn.query_row("PRAGMA journal_mode = DELETE", [], |_| Ok(()))
        .map_err(|_| ERR_DAMAGED)?;
    let bytes = conn
        .serialize(DatabaseName::Main)
        .map_err(|_| ERR_DAMAGED)?
        .to_vec();
    Ok(bytes)
}

fn open_database(path: &Path) -> Result<Connection, &'static str> {
    let sidecars: Vec<_> = ["-wal", "-journal"]
        .into_iter()
        .filter_map(|suffix| Some((suffix, sidecar(path, suffix)?)))
        .collect();
    let mut bytes = if sidecars.is_empty() {
        read_limited(path, MAX_SQLITE_BYTES as u64)?
    } else {
        read_with_journals(path, &sidecars)?
    };
    // SQLite opens no database in WAL mode from memory. Its WAL file is empty or applied by now.
    if bytes.get(18..20) == Some(&[2, 2]) {
        bytes[18..20].fill(1);
    }
    let conn = open_readonly_mem_sqlite(&bytes).map_err(|_| ERR_DAMAGED)?;
    let check: String = conn
        .query_row("PRAGMA quick_check(1)", [], |r| r.get(0))
        .map_err(|_| ERR_DAMAGED)?;
    if check != "ok" {
        return Err(ERR_DAMAGED);
    }
    has_known_layout(&conn).then_some(conn).ok_or(ERR_LAYOUT)
}

fn column_names(conn: &Connection, table: &str) -> HashSet<String> {
    let Ok(mut stmt) = conn.prepare("SELECT lower(name) FROM pragma_table_info(?1)") else {
        return HashSet::new();
    };
    let names = stmt.query_map([table], |r| r.get::<_, String>(0));
    names
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default()
}

/// Whether the tables have the columns that the `.sutg` reader needs. Anything else is refused.
fn has_known_layout(conn: &Connection) -> bool {
    let has = |table: &str, wanted: &[&str]| {
        let columns = column_names(conn, table);
        wanted.iter().all(|c| columns.contains(*c))
    };
    has(
        "Node",
        &[
            "nodeuuid",
            "nodename",
            "nodevariantid",
            "nodefirstchilduuid",
            "nodenextuuid",
        ],
    ) && has("Variant", &["variantid", "brushsize"])
}

fn variant_id(node: &SqlRow) -> Option<i64> {
    get_case_insensitive_opt_i64(node, NODE_VARIANT_ID_COLUMNS).filter(|&v| v > 0)
}

/// Variants that only serve as the dual brush of a tool. Leftover variants do not count.
fn dual_variant_ids(conn: &Connection, nodes: &[SqlRow]) -> HashSet<i64> {
    let used: HashSet<i64> = nodes.iter().filter_map(variant_id).collect();
    let columns = column_names(conn, "Variant");
    let mut ids = HashSet::new();
    for column in DUAL_VARIANT_ID_COLUMNS
        .iter()
        .filter(|c| columns.contains(**c))
    {
        let sql = format!("SELECT VariantID, \"{column}\" FROM Variant");
        if let Ok(mut stmt) = conn.prepare(&sql) {
            let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)));
            ids.extend(
                rows.into_iter()
                    .flatten()
                    .flatten()
                    .filter_map(|(own, dual)| {
                        (dual > 0 && dual != own && used.contains(&own)).then_some(dual)
                    }),
            );
        }
    }
    ids
}

struct Group {
    /// Row of the group; `None` for sub tools outside of any group.
    row: Option<usize>,
    tool: Option<usize>,
    children: Vec<usize>,
}

/// Groups with their sub tools, in the order of the palette.
fn groups_of(nodes: &[SqlRow], dual: &HashSet<i64>) -> Vec<Group> {
    let ordered = ordered_sut_nodes(nodes);
    let parents: HashMap<usize, Option<usize>> = ordered.iter().copied().collect();
    let mut groups: Vec<Group> = Vec::new();
    let mut by_row = HashMap::new();
    for (idx, parent) in ordered {
        if !variant_id(&nodes[idx]).is_some_and(|v| !dual.contains(&v)) {
            continue;
        }
        let slot = *by_row.entry(parent).or_insert_with(|| {
            groups.push(Group {
                row: parent,
                tool: parent.and_then(|p| parents.get(&p).copied().flatten()),
                children: Vec::new(),
            });
            groups.len() - 1
        });
        groups[slot].children.push(idx);
    }
    groups
}

/// Groups of the tool database. Sub tools outside of the tree are leftovers that Clip Studio does
/// not show either.
fn list_groups(conn: &Connection) -> Result<Vec<BrushGroup>, &'static str> {
    let nodes = query_table(conn, &get_table_names(conn), "Node");
    let name_of = |idx: usize| sut_node_name(&nodes[idx]);
    let groups: Vec<BrushGroup> = groups_of(&nodes, &dual_variant_ids(conn, &nodes))
        .into_iter()
        .filter_map(|group| {
            let row = group.row?;
            let tool = group.tool.and_then(name_of);
            let brushes: Vec<BrushEntry> = group
                .children
                .iter()
                .filter(|&&idx| is_brush_node(&nodes[idx]))
                .map(|&idx| BrushEntry::new(&nodes[idx]))
                .collect();
            (!brushes.is_empty()).then(|| BrushGroup {
                id: format_node_uuid(&nodes[row]).unwrap_or_default(),
                name: name_of(row).or_else(|| tool.clone()).unwrap_or_default(),
                tool,
                skipped: group.children.len() - brushes.len(),
                brushes,
            })
        })
        .collect();
    if groups.is_empty() {
        Err(ERR_LAYOUT)
    } else {
        Ok(groups)
    }
}

/// Opens a `.sut` or `.sutg` for its names. A plain database is opened in place, without reading
/// its large materials; one inside of a Clip Studio container has to be unpacked.
fn open_pack(path: &Path) -> Option<Connection> {
    let mut header = [0u8; 20];
    fs::File::open(path).ok()?.read_exact(&mut header).ok()?;
    if !header.starts_with(b"SQLite format 3\0") {
        let bytes = read_limited(path, MAX_SQLITE_BYTES as u64).ok()?;
        let database = find_sqlite_data(&parse_csp_chunks(&bytes), &bytes)?;
        return open_readonly_mem_sqlite(database).ok();
    }
    // SQLite would write files next to one in WAL mode
    if header[18] != 1 {
        return None;
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    harden_sqlite(&conn);
    Some(conn)
}

/// Name and brushes of a `.sut` or `.sutg`; `None` when its tools cannot be listed.
fn list_pack(path: &Path) -> Option<BrushGroup> {
    let conn = open_pack(path)?;
    let nodes = query_table(&conn, &get_table_names(&conn), "Node");
    let groups = groups_of(&nodes, &dual_variant_ids(&conn, &nodes));
    let stem = path.file_stem()?.to_string_lossy().trim().to_string();
    let name = groups.iter().find_map(|g| sut_node_name(&nodes[g.row?]));
    let tools: Vec<usize> = groups.iter().flat_map(|g| g.children.clone()).collect();
    let brushes: Vec<BrushEntry> = tools
        .iter()
        .filter(|&&idx| is_brush_node(&nodes[idx]))
        .map(|&idx| BrushEntry::new(&nodes[idx]))
        .collect();
    (!tools.is_empty()).then(|| BrushGroup {
        id: String::new(),
        name: name.unwrap_or(stem),
        tool: None,
        skipped: tools.len() - brushes.len(),
        brushes,
    })
}

/// Settings of the given ids. A database has hundreds of columns for every tool, so only the rows
/// of one group are loaded.
fn query_variants(conn: &Connection, ids: &HashSet<i64>) -> Vec<SqlRow> {
    if ids.is_empty() {
        return Vec::new();
    }
    let list = ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
    let Ok(mut stmt) = conn.prepare(&format!(
        "SELECT * FROM Variant WHERE VariantID IN ({list})"
    )) else {
        return Vec::new();
    };
    let names: Vec<String> = stmt.column_names().into_iter().map(String::from).collect();
    let rows = stmt.query_map([], |row| {
        Ok(names
            .iter()
            .enumerate()
            .filter_map(|(i, name)| Some((name.clone(), row.get::<_, Value>(i).ok()?)))
            .collect::<SqlRow>())
    });
    rows.map(|rows| rows.flatten().collect())
        .unwrap_or_default()
}

/// The brushes of a group from position `start` on, in the wire format of a `.sutg`, as many as fit
/// into one batch. In front of it stands the position of the next batch (`u32` LE, 0 = none left).
fn read_group(
    path: &Path,
    group_id: &str,
    start: usize,
    batch_bytes: usize,
) -> Result<Vec<u8>, String> {
    let conn = open_database(path)?;
    let nodes = query_table(&conn, &get_table_names(&conn), "Node");
    let (row, children) = groups_of(&nodes, &dual_variant_ids(&conn, &nodes))
        .into_iter()
        .filter_map(|g| Some((g.row?, g.children)))
        .find(|(row, _)| format_node_uuid(&nodes[*row]).as_deref() == Some(group_id))
        .ok_or("The group does not exist any more")?;
    let brushes: Vec<usize> = children
        .into_iter()
        .filter(|&idx| is_brush_node(&nodes[idx]))
        .collect();
    let batch: Vec<usize> = brushes
        .iter()
        .skip(start)
        .take(MAX_SUTG_BRUSHES)
        .copied()
        .collect();

    let dual_id = |variant: &SqlRow| get_case_insensitive_opt_i64(variant, DUAL_VARIANT_ID_COLUMNS);
    let ids: HashSet<i64> = batch
        .iter()
        .filter_map(|&idx| variant_id(&nodes[idx]))
        .collect();
    let mut variants = query_variants(&conn, &ids);
    let dual: HashSet<i64> = variants
        .iter()
        .filter_map(dual_id)
        .filter(|id| *id > 0 && !ids.contains(id))
        .collect();
    variants.extend(query_variants(&conn, &dual));
    let index: HashMap<i64, usize> = variants
        .iter()
        .enumerate()
        .filter_map(|(i, v)| Some((get_case_insensitive_opt_i64(v, &["variantid"])?, i)))
        .collect();

    let mut materials = MaterialLoader::new(path);
    let mut selected: Vec<(&SqlRow, usize)> = Vec::new();
    let mut read = 0;
    for &idx in &batch {
        if let Some(&variant) = variant_id(&nodes[idx]).and_then(|id| index.get(&id)) {
            let dual = dual_id(&variants[variant]).and_then(|id| index.get(&id));
            let refs: Vec<_> = std::iter::once(&variant)
                .chain(dual)
                .flat_map(|&v| material_refs(&variants[v]))
                .collect();
            match materials.add(
                &refs,
                if selected.is_empty() {
                    usize::MAX
                } else {
                    batch_bytes
                },
            ) {
                Added::Fits => selected.push((&nodes[idx], variant)),
                Added::BatchFull => break,
                // The app counts it as not readable
                Added::TooLarge => {}
            }
        }
        read += 1;
    }
    let next = start + read;
    let next = if next < brushes.len() { next as u32 } else { 0 };
    let group = write_sutg_wire(
        sut_node_name(&nodes[row]),
        &selected,
        &variants,
        materials.loaded,
    )?;
    Ok([&next.to_le_bytes()[..], &group].concat())
}

// ---------------------------------------------------------------------------------------------
// Brush tips and paper
// ---------------------------------------------------------------------------------------------

/// References in the image lists of a variant, split into their parts up to the UUID:
/// `.:12:34:<uuid>` names a folder below `Material`, `.:Paint003:<uuid>` only the UUID.
fn material_refs(variant: &SqlRow) -> Vec<Vec<String>> {
    let mut refs = Vec::new();
    for (column, value) in variant {
        let column = column.to_ascii_lowercase();
        let Value::Blob(blob) = value else { continue };
        if !column.contains("patternimage") && !column.contains("textureimage") {
            continue;
        }
        // UTF-16 in either byte order; the paths are ASCII
        let text: String = blob
            .iter()
            .filter(|&&b| b != 0)
            .map(|&b| b as char)
            .collect();
        for reference in text.split(".:").skip(1) {
            let parts: Vec<&str> = reference
                .split(|c: char| c != '-' && !c.is_ascii_alphanumeric())
                .take(4)
                .take_while(|part| !part.is_empty())
                .collect();
            let uuid = parts
                .iter()
                .position(|part| (16..=64).contains(&part.len()));
            if let Some(uuid) = uuid.filter(|&at| at > 0) {
                refs.push(parts[..=uuid].iter().map(|p| p.to_string()).collect());
            }
        }
    }
    refs
}

/// All `<2>/<2>/<uuid>` folders below `Material`.
fn index_materials(materials: &Path) -> MaterialIndex {
    let subfolders = |dir: &Path| -> Vec<PathBuf> {
        let items = fs::read_dir(dir).into_iter().flatten().flatten();
        items
            .filter(|item| item.file_type().is_ok_and(|t| t.is_dir()))
            .map(|item| item.path())
            .collect()
    };
    let mut index = MaterialIndex::new();
    for second in subfolders(materials)
        .iter()
        .flat_map(|first| subfolders(first))
    {
        for folder in subfolders(&second) {
            if index.len() >= MAX_INDEXED_MATERIALS {
                return index;
            }
            if let Some(uuid) = folder.file_name().and_then(|n| n.to_str()) {
                index
                    .entry(uuid.to_ascii_lowercase())
                    .and_modify(|known| *known = None)
                    .or_insert(Some(folder.clone()));
            }
        }
    }
    index
}

/// The folder of a material. It is searched by its UUID when the reference does not name it.
fn material_folder(materials: &Path, parts: &[String]) -> Option<PathBuf> {
    if let [first, second, uuid] = parts {
        let folder = materials.join(first).join(second).join(uuid);
        if first.len() == 2 && second.len() == 2 && folder.is_dir() {
            return Some(folder);
        }
    }
    let mut guard = MATERIAL_INDEX.lock().unwrap_or_else(|e| e.into_inner());
    if !guard
        .as_ref()
        .is_some_and(|(indexed, _)| indexed == materials)
    {
        *guard = Some((materials.to_path_buf(), index_materials(materials)));
    }
    let (_, index) = guard.as_ref()?;
    index.get(&parts.last()?.to_ascii_lowercase())?.clone()
}

fn push_tar_entry(tar: &mut Vec<u8>, name: &str, data: &[u8]) {
    let mut header = [0u8; 512];
    header[..name.len()].copy_from_slice(name.as_bytes());
    let size = format!("{:011o}", data.len());
    header[124..124 + size.len()].copy_from_slice(size.as_bytes());
    header[156] = b'0';
    header[257..262].copy_from_slice(b"ustar");
    tar.extend_from_slice(&header);
    tar.extend_from_slice(data);
    tar.resize(tar.len().next_multiple_of(512), 0);
}

/// The files of a material that a `.sut` carries as well, in the same form. Protected image data
/// stays as it is; the reader then takes the thumbnail.
fn material_tar(materials: &Path, parts: &[String]) -> Option<Vec<u8>> {
    let dir = fs::canonicalize(material_folder(materials, parts)?).ok()?;
    if !dir.starts_with(materials) {
        return None;
    }
    let mut layers: Vec<String> = fs::read_dir(dir.join("data"))
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.to_ascii_lowercase().ends_with(".layer") && n.len() < 90)
        .collect();
    layers.sort_by_key(|n| (!n.eq_ignore_ascii_case("material_0.layer"), n.clone()));
    let files = layers
        .into_iter()
        .take(1)
        .map(|n| format!("data/{n}"))
        .chain(["thumbnail/thumbnail.png", "icedata/layerData.xml"].map(str::to_string));
    let mut tar = Vec::new();
    for name in files {
        let path = dir.join(&name);
        let is_inside = fs::canonicalize(&path).is_ok_and(|p| p.starts_with(&dir) && p.is_file());
        if !is_inside {
            continue;
        }
        if let Ok(data) = read_limited(&path, MAX_TAR_ENTRY_BYTES as u64) {
            push_tar_entry(&mut tar, &name, &data);
        }
    }
    (!tar.is_empty()).then_some(tar)
}

enum Added {
    Fits,
    BatchFull,
    TooLarge,
}

/// Tips and papers of one batch. The app reports the ones that are missing here.
struct MaterialLoader {
    folder: Option<PathBuf>,
    seen: HashSet<Vec<String>>,
    bytes: usize,
    loaded: Vec<RawSutMaterial>,
}

impl MaterialLoader {
    fn new(database: &Path) -> Self {
        let folder = database
            .ancestors()
            .skip(1)
            .take(4)
            .filter_map(|dir| fs::canonicalize(dir.join("CLIPStudioCommon").join("Material")).ok())
            .find(|dir| dir.is_dir());
        Self {
            folder,
            seen: HashSet::new(),
            bytes: 0,
            loaded: Vec::new(),
        }
    }

    /// Adds all materials of one brush, or none of them.
    fn add(&mut self, refs: &[Vec<String>], batch_bytes: usize) -> Added {
        let Some(folder) = &self.folder else {
            return Added::Fits;
        };
        let mut seen = HashSet::new();
        let mut loaded = Vec::new();
        let mut bytes = 0;
        for parts in refs {
            if self.seen.contains(parts) || !seen.insert(parts.clone()) {
                continue;
            }
            let Some(tar) = material_tar(folder, parts) else {
                continue;
            };
            bytes += tar.len();
            let path = format!(".:{}", parts.join(":"));
            loaded.push((String::new(), path.clone(), tar, path));
            if self.bytes.saturating_add(bytes) > batch_bytes
                || (!self.loaded.is_empty()
                    && self.loaded.len() + loaded.len() > MAX_SUTG_MATERIALS)
            {
                return Added::BatchFull;
            }
            if bytes > MAX_BRUSH_MATERIAL_BYTES || loaded.len() > MAX_SUTG_MATERIALS {
                return Added::TooLarge;
            }
        }
        self.seen.extend(seen);
        self.bytes += bytes;
        self.loaded.extend(loaded);
        Added::Fits
    }
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

/// User data folders of Clip Studio on Windows, from its support pages: the Documents folder
/// before 1.10.13, the application data after it.
fn user_data_folders(app: &tauri::AppHandle) -> Vec<PathBuf> {
    if !cfg!(target_os = "windows") {
        return Vec::new();
    }
    let data = app.path().data_dir().ok().map(|d| d.join("CELSYSUserData"));
    let documents = app.path().document_dir().ok();
    let old = documents
        .into_iter()
        .flat_map(|d| [d.join("CELSYS"), d.join("CELSYS_EN")]);
    data.into_iter().chain(old).filter(|d| d.is_dir()).collect()
}

/// Where the user chose last to search.
static CHOSEN: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

fn chosen_roots() -> Vec<PathBuf> {
    CHOSEN.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Sets where the next searches look: in the known folders, or in what the user picks. False when
/// the dialog was canceled.
#[tauri::command]
pub async fn csp_import_choose(
    app: tauri::AppHandle,
    pick: Option<Pick>,
    title: Option<String>,
) -> Result<bool, String> {
    let roots = match pick {
        None => user_data_folders(&app),
        Some(Pick::Folder) => match crate::save_dialog::pick_folder_with_dialog(&app, title).await?
        {
            Some(folder) => vec![folder],
            None => return Ok(false),
        },
        Some(Pick::File) => {
            let filter = crate::save_dialog::SaveFilterSpec {
                name: "Clip Studio".to_string(),
                extensions: ["sut", "sutg", "todb"].map(str::to_string).to_vec(),
            };
            let picked =
                crate::save_dialog::pick_open_path_with_dialog(&app, vec![filter], 0, title, None)
                    .await?;
            match picked.path {
                Some(path) => vec![PathBuf::from(path)],
                None => return Ok(false),
            }
        }
    };
    *CHOSEN.lock().unwrap_or_else(|e| e.into_inner()) = roots;
    Ok(true)
}

#[tauri::command]
pub async fn csp_import_scan() -> Result<BrushScan, String> {
    let roots = chosen_roots();
    tokio::task::spawn_blocking(move || scan(&roots))
        .await
        .map_err(|e| format!("Brush search failed: {e}"))
}

/// The fonts are compared with those of the system, which can take longer than the brushes. So
/// they have a search of their own.
#[tauri::command]
pub async fn csp_import_scan_fonts(app: tauri::AppHandle) -> Result<Option<FontScan>, String> {
    let roots = chosen_roots();
    crate::with_private_fonts(app, move |dir| {
        let known = KnownFonts::read(dir, crate::system_fonts::list_system_font_families());
        find_fonts(&roots, &known)
    })
    .await
}

/// Bytes of a `.sut` or `.sutg` from the last searches.
#[tauri::command]
pub async fn csp_import_read_file(id: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tokio::task::spawn_blocking(move || {
        let path = found_file(&id, &[SourceKind::Brush, SourceKind::Pack])?;
        read_limited(&path, MAX_BRUSH_FILE_BYTES).map_err(str::to_string)
    })
    .await
    .map_err(|e| format!("Brush file worker failed: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// A batch of one group of the tool database, see [`read_group`].
#[tauri::command]
pub async fn csp_import_read_group(
    id: String,
    group_id: String,
    start: usize,
) -> Result<tauri::ipc::Response, String> {
    let wire = tokio::task::spawn_blocking(move || {
        let path = found_file(&id, &[SourceKind::Database])?;
        read_group(&path, &group_id, start, BATCH_MATERIAL_BYTES)
    })
    .await
    .map_err(|e| format!("Brush group worker failed: {e}"))??;
    Ok(tauri::ipc::Response::new(wire))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    const TIP: &str = "aaaaaaaaaa-bbbb-cccc-dddd-eeeeeeeeee";
    const LOST: &str = "ffffffffff-bbbb-cccc-dddd-eeeeeeeeee";
    const NODE_TABLE: &str = "CREATE TABLE Node (_PW_ID INTEGER PRIMARY KEY, NodeName TEXT, NodeUuid BLOB,
        NodeNextUuid BLOB, NodeFirstChildUuid BLOB, NodeVariantID INTEGER, NodeInitVariantID INTEGER,
        NodeInputOp INTEGER, NodeOutputOp INTEGER);";
    const VARIANT_TABLE: &str =
        "CREATE TABLE Variant (_PW_ID INTEGER PRIMARY KEY, VariantID INTEGER,
        BrushSize REAL, BrushPatternImageArray BLOB, TextureImage BLOB);";

    /// Image list as in Clip Studio: numbers, then the path as UTF-16.
    fn image_list(uuid: &str) -> Vec<u8> {
        let mut blob = vec![0, 0, 0, 8, 0, 0, 0, 1, 0, 0, 0, 90];
        let path = format!(".:12:34:{uuid}:data:material_0.layer");
        blob.extend(path.encode_utf16().flat_map(u16::to_be_bytes));
        blob.extend([0, 0, 0, 0, 0, 3]);
        blob
    }

    /// Root > Pen > (Pen: G-pen, Lasso; Marker: Milli) and Eraser > Pen: Hard. One leftover node.
    fn write_tools(path: &Path) -> Connection {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(&format!("{NODE_TABLE}{VARIANT_TABLE}"))
            .unwrap();
        for (name, node, next, child, variant, output) in [
            ("", 1u8, 0u8, 2u8, 0, 0),
            ("Pen", 2, 3, 4, 0, 0),
            ("Eraser", 3, 0, 9, 0, 0),
            ("Pen", 4, 5, 6, 0, 0),
            ("Marker", 5, 0, 8, 0, 0),
            ("G-pen", 6, 7, 0, 10, 10),
            ("Lasso", 7, 0, 0, 20, 20),
            ("Milli", 8, 0, 0, 30, 11),
            ("Pen", 9, 0, 11, 0, 0),
            ("Hard", 11, 0, 0, 40, 12),
            ("Leftover", 12, 0, 0, 50, 10),
        ] {
            let uuid = |n: u8| if n == 0 { vec![0] } else { vec![n; 16] };
            conn.execute(
                "INSERT INTO Node VALUES (NULL, ?1, ?2, ?3, ?4, ?5, 0, 1, ?6)",
                params![name, uuid(node), uuid(next), uuid(child), variant, output],
            )
            .unwrap();
        }
        for (variant, size, tip, paper) in [
            (10, 12.0, Some(image_list(TIP)), Some(image_list(LOST))),
            (20, 5.0, None, None),
            (30, 8.0, None, None),
            (40, 40.0, None, None),
            (50, 1.0, None, None),
        ] {
            conn.execute(
                "INSERT INTO Variant VALUES (NULL, ?1, ?2, ?3, ?4)",
                params![variant, size, tip, paper],
            )
            .unwrap();
        }
        conn
    }

    fn names(brushes: &[BrushEntry]) -> Vec<String> {
        brushes.iter().map(|b| b.name.clone()).collect()
    }

    fn group_id(node: u8) -> String {
        let row = SqlRow::from([("NodeUuid".to_string(), Value::Blob(vec![node; 16]))]);
        format_node_uuid(&row).unwrap()
    }

    fn read_whole(path: &Path, group_id: &str) -> Result<serde_json::Value, String> {
        let batch = read_group(path, group_id, 0, BATCH_MATERIAL_BYTES)?;
        assert_eq!(batch[..4], [0; 4]);
        Ok(meta(&batch[4..]))
    }

    fn meta(wire: &[u8]) -> serde_json::Value {
        assert_eq!(&wire[..4], b"SUTG");
        let len = u32::from_le_bytes(wire[4..8].try_into().unwrap()) as usize;
        serde_json::from_slice(&wire[8..8 + len]).unwrap()
    }

    fn png() -> Vec<u8> {
        let mut out = Vec::new();
        out.extend(b"\x89PNG\r\n\x1a\n");
        for (kind, data) in [
            (b"IHDR", vec![0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]),
            (b"IDAT", vec![0x78, 0x9c, 0x63, 0x60, 0, 0, 0, 2, 0, 1]),
            (b"IEND", vec![]),
        ] {
            out.extend((data.len() as u32).to_be_bytes());
            let start = out.len();
            out.extend(kind);
            out.extend(data);
            out.extend(crc32fast::hash(&out[start..]).to_be_bytes());
        }
        out
    }

    /// `CELSYS` folder with a tool database and one tip in the material folder.
    fn install(root: &Path) -> PathBuf {
        let tools = root.join("CLIPStudioPaintVer1_5_0/Tool");
        fs::create_dir_all(&tools).unwrap();
        let material = root.join("CLIPStudioCommon/Material/12/34").join(TIP);
        for dir in ["data", "thumbnail"] {
            fs::create_dir_all(material.join(dir)).unwrap();
        }
        fs::write(material.join("data/material_0.layer"), b"protected").unwrap();
        fs::write(material.join("thumbnail/thumbnail.png"), png()).unwrap();
        let database = tools.join(TOOL_DATABASE);
        write_tools(&database).close().unwrap();
        database
    }

    #[test]
    fn lists_and_reads_the_groups_of_the_tool_database() {
        let dir = TempDir::new().unwrap();
        let database = install(&dir.0);
        let before = fs::read(&database).unwrap();

        let found = scan(&[dir.0.clone()]);
        assert_eq!(found.sources.len(), 1);
        let source = &found.sources[0];
        assert_eq!((source.kind, source.error), (SourceKind::Database, None));
        let groups: Vec<_> = source
            .groups
            .iter()
            .map(|g| {
                (
                    g.tool.as_deref().unwrap(),
                    g.name.as_str(),
                    names(&g.brushes).join(","),
                    g.skipped,
                )
            })
            .collect();
        assert_eq!(
            groups,
            [
                ("Pen", "Pen", "G-pen".to_string(), 1),
                ("Pen", "Marker", "Milli".to_string(), 0),
                ("Eraser", "Pen", "Hard".to_string(), 0),
            ]
        );

        let pen = read_whole(&database, &source.groups[0].id).unwrap();
        assert_eq!(pen["groupName"], "Pen");
        assert_eq!(pen["brushes"].as_array().unwrap().len(), 1);
        assert_eq!(pen["brushes"][0]["nodeName"], "G-pen");
        assert_eq!(pen["brushes"][0]["variantScalars"]["BrushSize"], 12.0);
        // The tip comes from its thumbnail; the lost paper is not invented
        let materials = pen["materials"].as_array().unwrap();
        assert_eq!(materials.len(), 1);
        assert_eq!(materials[0]["catalogPath"], format!(".:12:34:{TIP}"));
        assert_eq!(materials[0]["decodedFromLayer"], false);
        assert_eq!(materials[0]["width"], 1);
        assert_eq!(pen["brushes"][0]["isBrush"], true);
        assert_eq!(
            pen["brushes"][0]["nodeUuid"],
            source.groups[0].brushes[0].uuid.as_deref().unwrap()
        );
        // Same name, other tool
        let eraser = read_whole(&database, &source.groups[2].id).unwrap();
        assert_eq!(eraser["brushes"][0]["nodeName"], "Hard");
        assert!(read_whole(&database, &group_id(99)).is_err());

        assert_eq!(fs::read(&database).unwrap(), before);
        assert_eq!(fs::read_dir(database.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn reads_changes_that_are_still_in_the_wal_file() {
        let dir = TempDir::new().unwrap();
        let live = dir.0.join("live.todb");
        let conn = write_tools(&live);
        conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))
            .unwrap();
        conn.execute(
            "UPDATE Node SET NodeName = 'Renamed' WHERE NodeName = 'G-pen'",
            [],
        )
        .unwrap();
        let copy = dir.0.join(TOOL_DATABASE);
        let wal = dir.0.join(format!("{TOOL_DATABASE}-wal"));
        fs::copy(&live, &copy).unwrap();
        fs::copy(dir.0.join("live.todb-wal"), &wal).unwrap();
        let before = (fs::read(&copy).unwrap(), fs::read(&wal).unwrap());

        let groups = list_groups(&open_database(&copy).unwrap()).unwrap();
        assert_eq!(names(&groups[0].brushes), ["Renamed"]);
        assert_eq!((fs::read(&copy).unwrap(), fs::read(&wal).unwrap()), before);
        assert!(!dir.0.join(format!("{TOOL_DATABASE}-shm")).exists());

        // Without the WAL file the older state is still readable
        fs::remove_file(&wal).unwrap();
        assert_eq!(
            names(&list_groups(&open_database(&copy).unwrap()).unwrap()[0].brushes),
            ["G-pen"]
        );
    }

    #[test]
    fn refuses_a_journal_that_names_another_file() {
        let dir = TempDir::new().unwrap();
        let database = dir.0.join(TOOL_DATABASE);
        write_tools(&database).close().unwrap();
        let journal = dir.0.join(format!("{TOOL_DATABASE}-journal"));
        // Not a journal at all: SQLite ignores it
        fs::write(&journal, [0u8; 64]).unwrap();
        assert!(open_database(&database).is_ok());
        fs::write(
            &journal,
            [
                &[1u8; 64][..],
                &[0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7],
            ]
            .concat(),
        )
        .unwrap();
        assert_eq!(open_database(&database).err(), Some(ERR_DAMAGED));
        assert!(journal.exists());
    }

    #[test]
    fn says_why_a_database_cannot_be_read() {
        let dir = TempDir::new().unwrap();
        let path = dir.0.join(TOOL_DATABASE);
        let error = || scan(std::slice::from_ref(&path)).sources[0].error;

        for schema in [
            "CREATE TABLE Tools (a);".to_string(),
            NODE_TABLE.to_string(),
            format!("{NODE_TABLE}CREATE TABLE Variant (VariantID INTEGER, Size REAL);"),
            // Right tables, no tools
            format!("{NODE_TABLE}{VARIANT_TABLE}"),
        ] {
            let _ = fs::remove_file(&path);
            Connection::open(&path)
                .unwrap()
                .execute_batch(&schema)
                .unwrap();
            assert_eq!(error(), Some(ERR_LAYOUT), "{schema}");
        }

        fs::remove_file(&path).unwrap();
        let conn = write_tools(&path);
        conn.execute_batch("ALTER TABLE Variant RENAME COLUMN BrushSize TO Size")
            .unwrap();
        conn.close().unwrap();
        assert_eq!(error(), Some(ERR_LAYOUT));

        fs::remove_file(&path).unwrap();
        write_tools(&path).close().unwrap();
        let good = fs::read(&path).unwrap();
        fs::write(&path, &good[..good.len() / 2]).unwrap();
        assert_eq!(error(), Some(ERR_DAMAGED));
        for junk in [&b""[..], b"no database", &good[..16]] {
            fs::write(&path, junk).unwrap();
            assert_eq!(error(), Some(ERR_DAMAGED));
        }
        fs::File::create(&path)
            .unwrap()
            .set_len(MAX_SQLITE_BYTES as u64 + 1)
            .unwrap();
        assert_eq!(error(), Some(ERR_TOO_LARGE));
    }

    #[test]
    fn finds_brush_files_and_opens_nothing_else() {
        let dir = TempDir::new().unwrap();
        let root = dir.0.join("picked");
        let database = install(&root);
        let nested = root.join("packs").join("inks");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("Dry Ink.sut"), b"brush").unwrap();
        fs::write(nested.join("notes.txt"), b"no brush").unwrap();
        fs::write(database.with_file_name("MixPaletteTool.todb"), b"palette").unwrap();
        fs::write(root.join("CLIPStudioCommon/Material/hidden.sut"), b"brush").unwrap();
        let pack = nested.join("file name.SUTG");
        write_tools(&pack).close().unwrap();
        #[cfg(unix)]
        {
            let outside = dir.0.join("outside");
            fs::create_dir(&outside).unwrap();
            fs::write(outside.join("Secret.sut"), b"brush").unwrap();
            std::os::unix::fs::symlink(&outside, nested.join("link")).unwrap();
            std::os::unix::fs::symlink(outside.join("Secret.sut"), nested.join("Link.sut"))
                .unwrap();
        }

        let found = scan(&[root]);
        let names: Vec<_> = found
            .sources
            .iter()
            .map(|s| (s.kind, s.groups[0].name.as_str(), s.groups[0].brushes.len()))
            .collect();
        assert_eq!(
            names,
            [
                (SourceKind::Database, "Pen", 1),
                (SourceKind::Brush, "Dry Ink", 1),
                (SourceKind::Pack, "Pen", 4),
            ]
        );
        assert!(!found.truncated);

        let files = [SourceKind::Brush, SourceKind::Pack];
        assert!(found_file(&nested.join("Dry Ink.sut").to_string_lossy(), &files).is_ok());
        assert!(found_file(&database.to_string_lossy(), &files).is_err());
        assert!(found_file(&dir.0.join("outside/Secret.sut").to_string_lossy(), &files).is_err());
        // Replaced by something else after the search
        fs::remove_file(nested.join("Dry Ink.sut")).unwrap();
        assert!(found_file(&nested.join("Dry Ink.sut").to_string_lossy(), &files).is_err());
    }

    #[test]
    fn a_pack_says_which_tools_are_brushes() {
        let dir = TempDir::new().unwrap();
        let path = dir.0.join("mixed.sutg");
        write_tools(&path).close().unwrap();
        let wire = crate::clip_parser::extract_sutg_sqlite_binary(&fs::read(&path).unwrap());
        let others: Vec<String> = meta(&wire.unwrap())["brushes"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|b| b["isBrush"] == false)
            .map(|b| b["nodeName"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(others, ["Lasso"]);
    }

    #[test]
    fn finds_materials_that_are_named_by_uuid_only() {
        let dir = TempDir::new().unwrap();
        let database = install(&dir.0);
        let conn = Connection::open(&database).unwrap();
        let blob: Vec<u8> = format!(".:Paint003:{}:data:material.layer", TIP.to_uppercase())
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        conn.execute(
            "UPDATE Variant SET BrushPatternImageArray = ?1",
            params![blob],
        )
        .unwrap();
        conn.close().unwrap();
        let images = || {
            scan(&[dir.0.clone()]);
            let pen = read_whole(&database, &group_id(4)).unwrap();
            pen["materials"].as_array().unwrap().clone()
        };
        let found = images();
        assert_eq!(found.len(), 1);
        assert_eq!(
            found[0]["catalogPath"],
            format!(".:Paint003:{}", TIP.to_uppercase())
        );

        // Two folders with this UUID: no guess
        let materials = dir.0.join("CLIPStudioCommon/Material");
        fs::create_dir_all(materials.join("56/78").join(TIP)).unwrap();
        assert!(images().is_empty());
    }

    #[test]
    fn material_paths_stay_inside_the_material_folder() {
        let variant = |text: &str| {
            let blob = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
            SqlRow::from([("DualPatternImageArray".to_string(), Value::Blob(blob))])
        };
        assert_eq!(
            material_refs(&variant(&format!("x.:12:34:{TIP}:data"))),
            [["12", "34", TIP].map(str::to_string)]
        );
        assert_eq!(
            material_refs(&variant(&format!(".:Paint003:{TIP}:data:material.layer"))),
            [["Paint003", TIP].map(str::to_string)]
        );
        for text in [
            ".:..:..:aaaaaaaaaaaaaaaaaaaa".to_string(),
            ".:12:34:../../../../../etc/passwd".to_string(),
            format!(".:{TIP}"),
            ".:12".to_string(),
        ] {
            assert!(material_refs(&variant(&text)).is_empty(), "{text}");
        }

        #[cfg(unix)]
        {
            let dir = TempDir::new().unwrap();
            let materials = fs::canonicalize(&dir.0).unwrap().join("Material");
            let outside = materials.with_file_name("outside");
            fs::create_dir_all(outside.join("thumbnail")).unwrap();
            fs::write(outside.join("thumbnail/thumbnail.png"), png()).unwrap();
            fs::create_dir_all(materials.join("12/34")).unwrap();
            let parts = ["12", "34", TIP].map(str::to_string);
            std::os::unix::fs::symlink(&outside, materials.join("12/34").join(TIP)).unwrap();
            assert!(material_tar(&materials, &parts).is_none());
            fs::remove_file(materials.join("12/34").join(TIP)).unwrap();
            fs::create_dir_all(materials.join("12/34").join(TIP).join("thumbnail")).unwrap();
            std::os::unix::fs::symlink(
                outside.join("thumbnail/thumbnail.png"),
                materials
                    .join("12/34")
                    .join(TIP)
                    .join("thumbnail/thumbnail.png"),
            )
            .unwrap();
            assert!(material_tar(&materials, &parts).is_none());
        }
    }

    /// `INK_TEST_CSP=<folder or .todb> cargo test -p ink-studio --lib reads_a_real -- --ignored --nocapture`
    #[test]
    #[ignore = "needs the files of a Clip Studio installation"]
    fn reads_a_real_installation() {
        let found = scan(&[PathBuf::from(std::env::var("INK_TEST_CSP").unwrap())]);
        assert!(!found.sources.is_empty());
        for source in &found.sources {
            println!(
                "{} {:?}: {} groups",
                source.path,
                source.error,
                source.groups.len()
            );
            for group in source
                .groups
                .iter()
                .filter(|_| source.kind == SourceKind::Database)
            {
                let (mut brushes, mut images, mut start) = (0, 0, 0);
                loop {
                    let path = Path::new(&source.path);
                    let batch = read_group(path, &group.id, start, BATCH_MATERIAL_BYTES).unwrap();
                    let wire = meta(&batch[4..]);
                    brushes += wire["brushes"].as_array().unwrap().len();
                    images += wire["materials"].as_array().unwrap().len();
                    start = u32::from_le_bytes(batch[..4].try_into().unwrap()) as usize;
                    if start == 0 {
                        break;
                    }
                }
                println!(
                    "  {} / {}: {} of {} brushes, {} images, {} other tools",
                    group.tool.as_deref().unwrap_or("-"),
                    group.name,
                    brushes,
                    group.brushes.len(),
                    images,
                    group.skipped
                );
            }
        }
    }

    #[test]
    fn tells_tools_that_are_no_brushes_from_files_it_cannot_list() {
        let dir = TempDir::new().unwrap();
        let path = dir.0.join("Lasso fill.sut");
        let single = |output: i64| {
            let _ = fs::remove_file(&path);
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(&format!(
                "{NODE_TABLE}{VARIANT_TABLE}
                 INSERT INTO Node VALUES (NULL, 'Inside', x'01', x'00', x'00', 1, 0, 1, {output});
                 INSERT INTO Variant VALUES (NULL, 1, 5.0, NULL, NULL);"
            ))
            .unwrap();
        };
        let listed = || {
            let mut found = scan(std::slice::from_ref(&path));
            let group = found.sources.remove(0).groups.remove(0);
            (names(&group.brushes), group.skipped)
        };
        single(20);
        assert_eq!(listed(), (vec![], 1));
        single(10);
        assert_eq!(listed(), (vec!["Inside".to_string()], 0));

        // The same file inside of a Clip Studio container
        single(20);
        let database = fs::read(&path).unwrap();
        let mut wrapped = b"CSFCHUNK".to_vec();
        wrapped.extend((24 + 16 + database.len() as u64).to_be_bytes());
        wrapped.extend(24u64.to_be_bytes());
        wrapped.extend(b"CHNKSQLi");
        wrapped.extend((database.len() as u64).to_be_bytes());
        wrapped.extend(&database);
        fs::write(&path, wrapped).unwrap();
        assert_eq!(listed(), (vec![], 1));

        fs::write(&path, b"unknown").unwrap();
        assert_eq!(listed(), (vec!["Lasso fill".to_string()], 0));
    }

    #[test]
    fn only_dual_brushes_of_tools_are_left_out() {
        let dir = TempDir::new().unwrap();
        let path = dir.0.join(TOOL_DATABASE);
        let conn = write_tools(&path);
        // 10 names itself, the leftover variant 99 names 30, and 40 is the dual brush of 10's tool
        conn.execute_batch(
            "ALTER TABLE Variant ADD COLUMN DualBrushVariantID INTEGER;
             UPDATE Variant SET DualBrushVariantID = 10 WHERE VariantID = 10;
             INSERT INTO Variant (VariantID, BrushSize, DualBrushVariantID) VALUES (99, 1, 30);",
        )
        .unwrap();
        let listed = |conn: &Connection| -> Vec<String> {
            let groups = list_groups(conn).unwrap();
            groups.iter().flat_map(|g| names(&g.brushes)).collect()
        };
        assert_eq!(listed(&conn), ["G-pen", "Milli", "Hard"]);
        conn.execute_batch("UPDATE Variant SET DualBrushVariantID = 40 WHERE VariantID = 10;")
            .unwrap();
        assert_eq!(listed(&conn), ["G-pen", "Milli"]);
    }

    #[test]
    fn large_groups_come_in_batches_with_all_their_tips() {
        let dir = TempDir::new().unwrap();
        let database = install(&dir.0);
        let conn = Connection::open(&database).unwrap();
        // Four brushes in the group "Pen", each with a tip of its own; the last one has no settings
        let uuid = |n: u8| format!("{n:010x}-bbbb-cccc-dddd-eeeeeeeeee");
        for n in 0..4u8 {
            let (node, variant) = (20 + n, 200 + n as i64);
            let next = if n == 3 { vec![0] } else { vec![node + 1; 16] };
            conn.execute(
                "INSERT INTO Node VALUES (NULL, ?1, ?2, ?3, x'00', ?4, 0, 1, 10)",
                params![format!("Tip {n}"), vec![node; 16], next, variant],
            )
            .unwrap();
            if n < 3 {
                conn.execute(
                    "INSERT INTO Variant VALUES (NULL, ?1, 5, ?2, NULL)",
                    params![variant, image_list(&uuid(n))],
                )
                .unwrap();
            }
            let tip = dir.0.join("CLIPStudioCommon/Material/12/34").join(uuid(n));
            fs::create_dir_all(tip.join("thumbnail")).unwrap();
            fs::write(tip.join("thumbnail/thumbnail.png"), png()).unwrap();
        }
        conn.execute(
            "UPDATE Node SET NodeFirstChildUuid = ?1 WHERE NodeUuid = ?2",
            params![vec![20u8; 16], vec![4u8; 16]],
        )
        .unwrap();
        conn.close().unwrap();

        let mut start = 0;
        let mut batches = Vec::new();
        loop {
            // Room for two tips: a tar of one has a header and a block for the picture
            let batch = read_group(&database, &group_id(4), start, 2048).unwrap();
            let wire = meta(&batch[4..]);
            let brushes: Vec<String> = wire["brushes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|b| b["nodeName"].as_str().unwrap().to_string())
                .collect();
            batches.push((
                brushes.join(","),
                wire["materials"].as_array().unwrap().len(),
            ));
            start = u32::from_le_bytes(batch[..4].try_into().unwrap()) as usize;
            if start == 0 {
                break;
            }
        }
        assert_eq!(
            batches,
            [("Tip 0,Tip 1".to_string(), 2), ("Tip 2".to_string(), 1)]
        );
        // Even without any room every batch makes progress
        let batch = read_group(&database, &group_id(4), 0, 0).unwrap();
        assert_eq!(batch[..4], 1u32.to_le_bytes());
    }

    #[test]
    fn a_picked_file_never_vanishes_without_a_reason() {
        let dir = TempDir::new().unwrap();
        let error = |path: PathBuf| {
            let found = scan(&[path]);
            assert_eq!(found.sources.len(), 1);
            found.sources[0].error
        };
        fs::write(dir.0.join("notes.txt"), b"text").unwrap();
        assert_eq!(error(dir.0.join("notes.txt")), Some(ERR_KIND));
        assert_eq!(error(dir.0.join("gone.sut")), Some(ERR_DAMAGED));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let real = dir.0.join("real");
            fs::create_dir(&real).unwrap();
            fs::write(real.join("Ink.sut"), b"brush").unwrap();
            symlink(real.join("Ink.sut"), dir.0.join("Link.sut")).unwrap();
            symlink(&real, dir.0.join("folder")).unwrap();
            for picked in ["Link.sut", "folder"] {
                let found = scan(&[dir.0.join(picked)]);
                assert_eq!(found.sources.len(), 1, "{picked}");
                assert_eq!(names(&found.sources[0].groups[0].brushes), ["Ink"]);
                assert!(found_file(&found.sources[0].id, &[SourceKind::Brush]).is_ok());
            }
            // Found while walking: still refused
            let found = scan(&[dir.0.clone()]);
            assert_eq!(found.sources.len(), 1);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn files_whose_names_read_the_same_are_not_mixed_up() {
        use std::os::unix::ffi::OsStrExt;
        let dir = TempDir::new().unwrap();
        for (name, content) in [(&b"Ink\xff.sut"[..], b"one"), (&b"Ink\xfe.sut"[..], b"two")] {
            fs::write(dir.0.join(std::ffi::OsStr::from_bytes(name)), content).unwrap();
        }
        let ids = || -> Vec<String> {
            let found = scan(&[dir.0.clone()]);
            assert_eq!(found.sources[0].path, found.sources[1].path);
            found.sources.into_iter().map(|s| s.id).collect()
        };
        let first = ids();
        let contents: HashSet<Vec<u8>> = first
            .iter()
            .map(|id| fs::read(found_file(id, &[SourceKind::Brush]).unwrap()).unwrap())
            .collect();
        assert_eq!(contents, HashSet::from([b"one".to_vec(), b"two".to_vec()]));
        // A second search gives the same ids
        assert_eq!(ids(), first);
    }
}
