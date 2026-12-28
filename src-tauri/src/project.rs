//! Comic projects: a folder with one `.inkproj` file (settings and page order) and a `pages/`
//! folder of ordinary `.ink` documents.
//!
//! Every operation reads the project file, changes it and writes it back atomically, so the disk
//! stays the only source of truth. Reordering never renames page files. Removed pages move to
//! `removed/`.

use crate::{file_open::normalize_display_path, page_canvas, save_dialog::write_file_atomic};
use ink_engine::{
    document::Point2D,
    io::{
        copy_ink_as_new_document, parse_ink_document, read_ink_preview_from_file,
        write_ink_document_to_file,
    },
    CanvasColorMode, CanvasDimensions, ComicFrame, Document, LayerNode, LayerNodeMeta, LayerType,
    TileFormat,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

pub const PROJECT_EXT: &str = "inkproj";
const PROJECT_FORMAT: &str = "inkstudio-project";
const PROJECT_VERSION: u32 = 1;
const PAGES_DIR: &str = "pages";
const REMOVED_DIR: &str = "removed";
const MAX_PROJECT_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PAGES: usize = 500;
pub(crate) const MAX_PAGE_DIM: u32 = 32_768;
/// Same limit as `MAX_CANVAS_DIM` in src/utils/canvasResizeCrop.ts.
const MAX_SPREAD_WIDTH: u32 = 20_000;
pub(crate) const MM_PER_INCH: f64 = 25.4;
const DEFAULT_FRAME_MARGIN_MM: f64 = 15.0;
// Same limits as in src/utils/pageNumbers.ts.
const MAX_START_NUMBER: u32 = 9999;
const MAX_NUMBER_SIZE_MM: f64 = 20.0;
const MAX_NUMBER_MARGIN_MM: f64 = 500.0;
const MAX_FONT_FAMILY_BYTES: usize = 500;

/// Serializes read-modify-write cycles on project files.
static PROJECT_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Left,
    Right,
}

/// Print guides, centered on the paper. Drawn as an overlay only.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintGuides {
    pub trim_width_mm: f64,
    pub trim_height_mm: f64,
    pub bleed_mm: f64,
    pub inner_width_mm: f64,
    pub inner_height_mm: f64,
}

/// Settings every new page is created with.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSpec {
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    pub color_mode: CanvasColorMode,
    pub background_color: String,
    pub tone_frequency: f32,
    pub frame_folder: bool,
    #[serde(default)]
    pub guides: Option<PrintGuides>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NumberColor {
    Black,
    White,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NumberEdge {
    Top,
    Bottom,
}

/// Horizontal place, seen from the binding of the book.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NumberPlace {
    Outer,
    Center,
    Inner,
}

/// Page numbers shown over the pages and drawn on export. The page files do not contain them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageNumbers {
    pub enabled: bool,
    /// Number of the first page of the project.
    pub start: u32,
    /// First page that shows its number, counted from 1. A spread counts as two pages.
    pub first_page: u32,
    pub font_family: String,
    /// Height of the digits.
    pub size_mm: f64,
    pub color: NumberColor,
    /// Outline in the opposite color.
    pub outline: bool,
    pub edge: NumberEdge,
    pub place: NumberPlace,
    /// Distances from the trim edge, or from the paper edge without print guides.
    pub margin_x_mm: f64,
    pub margin_y_mm: f64,
}

impl PageNumbers {
    fn validate(&self) -> Result<(), String> {
        let margin_ok = |mm: f64| (0.0..=MAX_NUMBER_MARGIN_MM).contains(&mm);
        let valid = self.start <= MAX_START_NUMBER
            && (1..=2 * MAX_PAGES as u32).contains(&self.first_page)
            && (1.0..=MAX_NUMBER_SIZE_MM).contains(&self.size_mm)
            && margin_ok(self.margin_x_mm)
            && margin_ok(self.margin_y_mm)
            && self.font_family.len() <= MAX_FONT_FAMILY_BYTES;
        valid.then_some(()).ok_or_else(|| "The page number settings are invalid".to_string())
    }
}

/// Reading layout of the project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageLayout {
    /// Show pages in pairs, as in a bound book.
    pub facing: bool,
    pub binding: Side,
    /// Side of the spread the first page is on.
    pub start_side: Side,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct PageEntry {
    id: String,
    /// Path relative to the project folder: `pages/<name>.ink`.
    file: String,
    /// Two pages on one canvas.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    spread: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectFile {
    format: String,
    version: u32,
    title: String,
    layout: PageLayout,
    page: PageSpec,
    #[serde(default)]
    page_numbers: Option<PageNumbers>,
    pages: Vec<PageEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPageSnapshot {
    pub id: String,
    pub path: String,
    pub missing: bool,
    /// Two pages on one canvas.
    pub spread: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSnapshot {
    pub path: String,
    pub title: String,
    pub layout: PageLayout,
    pub page: PageSpec,
    pub page_numbers: Option<PageNumbers>,
    pub pages: Vec<ProjectPageSnapshot>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PagePreview {
    pub id: String,
    pub data_url: Option<String>,
}

impl PageSpec {
    fn validate(&self) -> Result<(), String> {
        let dim_ok = |v: u32| (1..=MAX_PAGE_DIM).contains(&v);
        if !dim_ok(self.width) || !dim_ok(self.height) || !(1..=4800).contains(&self.dpi) {
            return Err("Page size or resolution is out of range".to_string());
        }
        if !self.tone_frequency.is_finite() {
            return Err("Tone frequency is invalid".to_string());
        }
        if let Some(g) = &self.guides {
            let values =
                [g.trim_width_mm, g.trim_height_mm, g.bleed_mm, g.inner_width_mm, g.inner_height_mm];
            if values.iter().any(|v| !v.is_finite() || *v < 0.0) {
                return Err("Print guide sizes are invalid".to_string());
            }
        }
        Ok(())
    }

    /// Frame rectangle: the inner frame guide when it fits on the paper, else a default margin.
    fn frame_rect(&self) -> (f64, f64, f64, f64) {
        let px = |mm: f64| mm * self.dpi as f64 / MM_PER_INCH;
        let (w, h) = (self.width as f64, self.height as f64);
        if let Some(g) = &self.guides {
            let (iw, ih) = (px(g.inner_width_mm), px(g.inner_height_mm));
            if iw >= 1.0 && ih >= 1.0 && iw <= w && ih <= h {
                return ((w - iw) / 2.0, (h - ih) / 2.0, iw, ih);
            }
        }
        let margin = px(DEFAULT_FRAME_MARGIN_MM).min(w / 4.0).min(h / 4.0);
        (margin, margin, w - 2.0 * margin, h - 2.0 * margin)
    }
}

// ---------------------------------------------------------------------------
// Paths and project file access
// ---------------------------------------------------------------------------

fn random_id() -> Result<String, String> {
    let mut bytes = [0u8; 8];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("Failed to create page id: {e}"))?;
    Ok(hex::encode(bytes))
}

fn project_dir(project_path: &Path) -> Result<&Path, String> {
    project_path
        .parent()
        .ok_or_else(|| "Project file has no parent folder".to_string())
}

/// Returns a subfolder of the project, creating it if needed. A symlink is refused, so page
/// access can never leave the project folder.
fn project_subdir(project_path: &Path, name: &str) -> Result<PathBuf, String> {
    let dir = project_dir(project_path)?.join(name);
    match std::fs::symlink_metadata(&dir) {
        Ok(meta) if meta.is_dir() => Ok(dir),
        Ok(_) => Err(format!("\"{name}\" in the project folder is not a regular folder")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(&dir)
                .map_err(|e| format!("Failed to create the \"{name}\" folder: {e}"))?;
            Ok(dir)
        }
        Err(e) => Err(format!("Cannot access the \"{name}\" folder: {e}")),
    }
}

/// Folder the page files live in. The caller grants the app read and write access to it.
pub fn pages_dir(project_path: &Path) -> Result<PathBuf, String> {
    project_subdir(project_path, PAGES_DIR)
}

/// Accepts exactly `pages/<name>.ink` and returns `<name>.ink`.
fn page_file_name(file: &str) -> Option<&str> {
    let name = file.strip_prefix(PAGES_DIR)?.strip_prefix('/')?;
    let mut parts = Path::new(name).components();
    let single = matches!(parts.next(), Some(Component::Normal(_))) && parts.next().is_none();
    let plain = !name.contains(['/', '\\', ':', '\0']);
    (single && plain && name.to_ascii_lowercase().ends_with(".ink")).then_some(name)
}

fn load(project_path: &Path) -> Result<ProjectFile, String> {
    let meta = std::fs::metadata(project_path)
        .map_err(|e| format!("Cannot access the project file: {e}"))?;
    if meta.len() > MAX_PROJECT_FILE_BYTES {
        return Err("Project file is too large".to_string());
    }
    let raw = std::fs::read(project_path)
        .map_err(|e| format!("Failed to read the project file: {e}"))?;
    let project: ProjectFile = serde_json::from_slice(&raw)
        .map_err(|e| format!("The project file is damaged or not supported: {e}"))?;
    if project.format != PROJECT_FORMAT {
        return Err("This is not an Ink Studio comic project".to_string());
    }
    if project.version > PROJECT_VERSION {
        return Err("This project was made with a newer version of Ink Studio".to_string());
    }
    project.page.validate()?;
    if let Some(numbers) = &project.page_numbers {
        numbers.validate()?;
    }
    let mut ids = HashSet::new();
    let mut files = HashSet::new();
    for page in &project.pages {
        let name = page_file_name(&page.file)
            .ok_or_else(|| format!("The project lists an invalid page file: \"{}\"", page.file))?;
        if !ids.insert(page.id.as_str()) || !files.insert(name.to_lowercase()) {
            return Err(format!("The project lists a page twice: \"{}\"", page.file));
        }
    }
    Ok(project)
}

fn store(project_path: &Path, project: &ProjectFile) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(project)
        .map_err(|e| format!("Failed to serialize the project: {e}"))?;
    write_file_atomic(project_path, &json)
}

pub(crate) fn is_regular_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
}

fn snapshot(project_path: &Path, project: ProjectFile) -> Result<ProjectSnapshot, String> {
    let dir = project_dir(project_path)?;
    Ok(ProjectSnapshot {
        path: normalize_display_path(project_path),
        title: project.title,
        layout: project.layout,
        page: project.page,
        page_numbers: project.page_numbers,
        pages: project
            .pages
            .into_iter()
            .map(|p| {
                let path = dir.join(&p.file);
                ProjectPageSnapshot {
                    id: p.id,
                    spread: p.spread,
                    missing: !is_regular_file(&path),
                    path: normalize_display_path(&path),
                }
            })
            .collect(),
    })
}

/// Runs one locked read-modify-write cycle.
fn modify(
    project_path: &Path,
    change: impl FnOnce(&mut ProjectFile) -> Result<(), String>,
) -> Result<ProjectSnapshot, String> {
    let _guard = PROJECT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut project = load(project_path)?;
    change(&mut project)?;
    store(project_path, &project)?;
    snapshot(project_path, project)
}

// ---------------------------------------------------------------------------
// Page files
// ---------------------------------------------------------------------------

/// Hands out unused `page_NNN.ink` names, counting on from the highest number ever used.
struct PageNames {
    next: usize,
}

impl PageNames {
    fn new(pages_dir: &Path, project: Option<&ProjectFile>) -> Self {
        let number = |name: &str| -> Option<usize> {
            name.strip_prefix("page_")?.strip_suffix(".ink")?.parse().ok()
        };
        // Removed pages are named `page_NNN_<id>.ink`
        let removed = |name: &str| -> Option<usize> {
            name.strip_prefix("page_")?.split_once('_')?.0.parse().ok()
        };
        let names_in = |dir: &Path| {
            let entries = std::fs::read_dir(dir).into_iter().flatten().flatten();
            entries.map(|e| e.file_name().to_string_lossy().into_owned()).collect::<Vec<_>>()
        };
        let on_disk = names_in(pages_dir)
            .iter()
            .filter_map(|n| number(n))
            .chain(names_in(&pages_dir.with_file_name(REMOVED_DIR)).iter().filter_map(|n| removed(n)))
            .max();
        let listed = project
            .into_iter()
            .flat_map(|p| &p.pages)
            .filter_map(|p| number(page_file_name(&p.file)?))
            .max();
        Self { next: on_disk.max(listed).unwrap_or(0).saturating_add(1) }
    }

    fn take(&mut self) -> String {
        let name = format!("page_{:03}.ink", self.next);
        self.next += 1;
        name
    }
}

/// Deletes the page files of a failed operation.
struct NewFiles(Vec<PathBuf>);

impl NewFiles {
    fn keep(mut self) {
        self.0.clear();
    }
}

impl Drop for NewFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Builds a blank page outside the document manager, so the open document is not touched.
fn blank_page(id: &str, spec: &PageSpec) -> Document {
    let mut doc = Document::new_blank(
        id,
        id,
        CanvasDimensions { width: spec.width, height: spec.height, dpi: spec.dpi },
        spec.color_mode,
        &spec.background_color,
        spec.tone_frequency,
        1,
    );
    if spec.frame_folder {
        let folder_id = format!("frame-folder-{id}");
        let px = |mm: f64| (mm * spec.dpi as f64 / MM_PER_INCH) as f32;
        let mut meta = LayerNodeMeta::new_raster(&folder_id, "Frame 1");
        meta.layer_type = LayerType::FrameFolder;
        // Same border and gutters as `createRectFrame` in src/utils/frameEngine.ts.
        meta.comic_frames = Some(vec![ComicFrame {
            id: format!("frame-{id}"),
            layer_id: folder_id.clone(),
            polygon: rect_polygon(spec.frame_rect(), 0.0).to_vec(),
            border_width: px(0.5).round().max(2.0),
            gutter_vertical: px(3.0),
            gutter_horizontal: px(5.0),
            clip_children: true,
            fill_background: Some(true),
            fill_color: Some("#ffffff".to_string()),
            stroke_color: Some("#000000".to_string()),
        }]);
        // The drawing layer goes into the frame.
        if let Some(layer) = doc.layers.first_mut() {
            meta.expression_color = layer.meta.expression_color;
            layer.meta.parent_id = Some(folder_id);
        }
        doc.layers.insert(0, LayerNode::new(meta, TileFormat::Color32Bit));
    }
    doc
}

fn write_blank_pages(
    pages_dir: &Path,
    spec: &PageSpec,
    names: &mut PageNames,
    count: usize,
    new_files: &mut NewFiles,
) -> Result<Vec<PageEntry>, String> {
    (0..count)
        .map(|_| {
            let id = random_id()?;
            let name = names.take();
            let path = pages_dir.join(&name);
            new_files.0.push(path.clone());
            write_ink_document_to_file(&blank_page(&id, spec), &path, 1, None)?;
            Ok(PageEntry { id, file: format!("{PAGES_DIR}/{name}"), spread: false })
        })
        .collect()
}

fn check_page_total(total: usize) -> Result<(), String> {
    if (1..=MAX_PAGES).contains(&total) {
        Ok(())
    } else {
        Err(format!("A project can have 1 to {MAX_PAGES} pages"))
    }
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/// Creates `<parent>/<name>/<name>.inkproj` with blank pages, where `target` is the chosen
/// `<parent>/<name>.inkproj`. Returns the path of the new project file too.
pub fn create(
    target: &Path,
    layout: PageLayout,
    page: PageSpec,
    page_count: usize,
) -> Result<(PathBuf, ProjectSnapshot), String> {
    let spec = page.clone();
    create_with(target, layout, page, page_count, |pages_dir, names, new_files| {
        write_blank_pages(pages_dir, &spec, names, page_count, new_files)
    })
}

/// Creates a project with one page per document. `load` gets the page index and returns the
/// document and whether it is a spread; only one is in memory at a time.
pub(crate) fn create_from_documents(
    target: &Path,
    layout: PageLayout,
    page: PageSpec,
    page_count: usize,
    mut load: impl FnMut(usize, &str) -> Result<(Document, bool), String>,
) -> Result<(PathBuf, ProjectSnapshot), String> {
    create_with(target, layout, page, page_count, |pages_dir, names, new_files| {
        (0..page_count)
            .map(|index| {
                let id = random_id()?;
                let (doc, spread) = load(index, &id)?;
                write_page(pages_dir, names, new_files, &doc, id, spread)
            })
            .collect()
    })
}

/// Makes the project folder, lets `write_pages` fill it and removes it again on failure.
fn create_with(
    target: &Path,
    layout: PageLayout,
    page: PageSpec,
    page_count: usize,
    write_pages: impl FnOnce(&Path, &mut PageNames, &mut NewFiles) -> Result<Vec<PageEntry>, String>,
) -> Result<(PathBuf, ProjectSnapshot), String> {
    page.validate()?;
    check_page_total(page_count)?;
    let title = target
        .file_stem()
        .map(|s| s.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Project name is missing".to_string())?;
    let dir = target
        .parent()
        .ok_or_else(|| "Project location is missing".to_string())?
        .join(&title);
    std::fs::create_dir(&dir).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            format!("A folder named \"{title}\" already exists there")
        } else {
            format!("Failed to create the project folder: {e}")
        }
    })?;

    let project_path = dir.join(format!("{title}.{PROJECT_EXT}"));
    let result = (|| {
        let pages_dir = pages_dir(&project_path)?;
        let mut new_files = NewFiles(Vec::new());
        let mut names = PageNames { next: 1 };
        let pages = write_pages(&pages_dir, &mut names, &mut new_files)?;
        let project = ProjectFile {
            format: PROJECT_FORMAT.to_string(),
            version: PROJECT_VERSION,
            title,
            layout,
            page,
            page_numbers: None,
            pages,
        };
        store(&project_path, &project)?;
        new_files.keep();
        snapshot(&project_path, project)
    })();
    match result {
        Ok(snap) => Ok((project_path, snap)),
        Err(e) => {
            // Only removes the folders made above; both are empty after the page cleanup.
            let _ = std::fs::remove_dir(dir.join(PAGES_DIR));
            let _ = std::fs::remove_dir(&dir);
            Err(e)
        }
    }
}

pub fn open(project_path: &Path) -> Result<ProjectSnapshot, String> {
    snapshot(project_path, load(project_path)?)
}

pub fn set_layout(project_path: &Path, layout: PageLayout) -> Result<ProjectSnapshot, String> {
    modify(project_path, |project| {
        project.layout = layout;
        Ok(())
    })
}

pub fn set_page_numbers(project_path: &Path, numbers: PageNumbers) -> Result<ProjectSnapshot, String> {
    numbers.validate()?;
    modify(project_path, |project| {
        project.page_numbers = Some(numbers);
        Ok(())
    })
}

pub fn add_pages(project_path: &Path, index: usize, count: usize) -> Result<ProjectSnapshot, String> {
    let pages_dir = pages_dir(project_path)?;
    let mut new_files = NewFiles(Vec::new());
    let snap = modify(project_path, |project| {
        check_page_total(project.pages.len().saturating_add(count))?;
        let mut names = PageNames::new(&pages_dir, Some(project));
        let added =
            write_blank_pages(&pages_dir, &project.page, &mut names, count, &mut new_files)?;
        let at = index.min(project.pages.len());
        project.pages.splice(at..at, added);
        Ok(())
    })?;
    new_files.keep();
    Ok(snap)
}

/// Copies each page file and puts the copy right after its original.
pub fn duplicate_pages(project_path: &Path, ids: &[String]) -> Result<ProjectSnapshot, String> {
    let pages_dir = pages_dir(project_path)?;
    let mut new_files = NewFiles(Vec::new());
    let snap = modify(project_path, |project| {
        let mut names = PageNames::new(&pages_dir, Some(project));
        let mut pages = Vec::with_capacity(project.pages.len() + ids.len());
        for page in std::mem::take(&mut project.pages) {
            let copy = if ids.contains(&page.id) {
                let source = project_dir(project_path)?.join(&page.file);
                if !is_regular_file(&source) {
                    return Err(format!("Page file is missing: \"{}\"", page.file));
                }
                let name = names.take();
                let target = pages_dir.join(&name);
                new_files.0.push(target.clone());
                let id = random_id()?;
                copy_ink_as_new_document(&source, &target, &format!("tl-{id}"))
                    .map_err(|e| format!("Failed to copy \"{}\": {e}", page.file))?;
                Some(PageEntry { id, file: format!("{PAGES_DIR}/{name}"), spread: page.spread })
            } else {
                None
            };
            pages.push(page);
            pages.extend(copy);
        }
        check_page_total(pages.len())?;
        project.pages = pages;
        Ok(())
    })?;
    new_files.keep();
    Ok(snap)
}

/// Takes pages out of the project and moves their files to `removed/`.
pub fn remove_pages(project_path: &Path, ids: &[String]) -> Result<ProjectSnapshot, String> {
    project_subdir(project_path, REMOVED_DIR)?;
    let mut removed = Vec::new();
    let snap = modify(project_path, |project| {
        let (gone, kept): (Vec<_>, Vec<_>) =
            std::mem::take(&mut project.pages).into_iter().partition(|p| ids.contains(&p.id));
        if kept.is_empty() {
            return Err("A project needs at least one page".to_string());
        }
        project.pages = kept;
        removed = gone;
        Ok(())
    })?;
    retire_files(project_path, &removed)?;
    Ok(snap)
}

/// Takes files out of the project that no page uses any more. The project file is already updated:
/// a file that cannot be moved stays in `pages/`, unlisted.
fn retire_files(project_path: &Path, pages: &[PageEntry]) -> Result<(), String> {
    let removed_dir = project_subdir(project_path, REMOVED_DIR)?;
    let dir = project_dir(project_path)?;
    for page in pages {
        let source = dir.join(&page.file);
        if !is_regular_file(&source) {
            continue;
        }
        let stem = source.file_stem().unwrap_or_default().to_string_lossy().into_owned();
        let target = removed_dir.join(format!("{stem}_{}.ink", page.id));
        if let Err(e) = std::fs::rename(&source, &target) {
            eprintln!("[Project] Failed to move {} to removed: {e}", source.display());
        }
    }
    Ok(())
}

fn read_page(project_path: &Path, page: &PageEntry) -> Result<Document, String> {
    let bytes = std::fs::read(project_dir(project_path)?.join(&page.file))
        .map_err(|e| format!("Failed to read \"{}\": {e}", page.file))?;
    parse_ink_document(&bytes, &page.id, &page.id, 1)
        .map_err(|e| format!("Failed to read \"{}\": {e}", page.file))
}

/// Writes a changed page as a new file, so the old one stays as it is until the project uses the
/// new one.
fn write_page(
    pages_dir: &Path,
    names: &mut PageNames,
    new_files: &mut NewFiles,
    doc: &Document,
    id: String,
    spread: bool,
) -> Result<PageEntry, String> {
    let name = names.take();
    let path = pages_dir.join(&name);
    new_files.0.push(path.clone());
    write_ink_document_to_file(doc, &path, 1, None)?;
    Ok(PageEntry { id, file: format!("{PAGES_DIR}/{name}"), spread })
}

fn rect_polygon((x, y, w, h): (f64, f64, f64, f64), offset: f64) -> [Point2D; 4] {
    [(x, y), (x + w, y), (x + w, y + h), (x, y + h)].map(|(x, y)| Point2D { x: x + offset, y })
}

/// Fits a page to changed settings: the canvas gets the new paper size with the art in the middle,
/// and frames that still are the inner frame follow it. False if there is nothing to change.
fn refit_page(doc: &mut Document, spread: bool, old: &PageSpec, new: &PageSpec) -> Result<bool, String> {
    let sides = if spread { 2 } else { 1 };
    // The user gave this page another size on purpose.
    if (doc.dimensions.width, doc.dimensions.height) != (old.width * sides, old.height) {
        return Ok(false);
    }
    let mut frames = Vec::new();
    for (l, layer) in doc.layers.iter().enumerate() {
        for (f, frame) in layer.meta.comic_frames.iter().flatten().enumerate() {
            for side in 0..sides {
                let before = rect_polygon(old.frame_rect(), (side * old.width) as f64);
                let is_inner_frame = frame.polygon.len() == 4
                    && frame.polygon.iter().zip(&before).all(|(a, b)| {
                        (a.x - b.x).abs() < 0.5 && (a.y - b.y).abs() < 0.5
                    });
                if is_inner_frame {
                    frames.push((l, f, side));
                }
            }
        }
    }
    let is_resized = (old.width, old.height) != (new.width, new.height);
    let is_reframed = !frames.is_empty() && old.frame_rect() != new.frame_rect();
    if !is_resized && !is_reframed {
        return Ok(false);
    }
    if is_resized {
        page_canvas::resize_centered(doc, new.width * sides, new.height)?;
    }
    for (l, f, side) in frames {
        if let Some(frames) = &mut doc.layers[l].meta.comic_frames {
            frames[f].polygon = rect_polygon(new.frame_rect(), (side * new.width) as f64).to_vec();
        }
    }
    Ok(true)
}

/// Changes paper size, print guides and layout of the project, and fits the existing pages to
/// them. The files from before move to `removed/`.
pub fn set_settings(
    project_path: &Path,
    layout: PageLayout,
    page: PageSpec,
) -> Result<ProjectSnapshot, String> {
    page.validate()?;
    let pages_dir = pages_dir(project_path)?;
    let mut new_files = NewFiles(Vec::new());
    let mut replaced = Vec::new();
    let snap = modify(project_path, |project| {
        let old = project.page.clone();
        if (page.dpi, page.color_mode) != (old.dpi, old.color_mode) {
            return Err("Resolution and color mode of a project cannot be changed".to_string());
        }
        if project.pages.iter().any(|p| p.spread) {
            check_spread_width(&page)?;
        }
        if (page.width, page.height) != (old.width, old.height) || page.guides != old.guides {
            let mut names = PageNames::new(&pages_dir, Some(project));
            for entry in &mut project.pages {
                if !is_regular_file(&project_dir(project_path)?.join(&entry.file)) {
                    continue;
                }
                let mut doc = read_page(project_path, entry)?;
                if refit_page(&mut doc, entry.spread, &old, &page)? {
                    let id = entry.id.clone();
                    let next =
                        write_page(&pages_dir, &mut names, &mut new_files, &doc, id, entry.spread)?;
                    replaced.push(std::mem::replace(entry, next));
                }
            }
        }
        project.layout = layout;
        project.page = page;
        Ok(())
    })?;
    new_files.keep();
    if !replaced.is_empty() {
        retire_files(project_path, &replaced)?;
    }
    Ok(snap)
}

fn check_spread_width(page: &PageSpec) -> Result<(), String> {
    if page.width.saturating_mul(2) > MAX_SPREAD_WIDTH {
        return Err(format!("A spread of these pages would be wider than {MAX_SPREAD_WIDTH} px"));
    }
    Ok(())
}

/// Joins a page and the one after it into a single canvas.
pub fn combine_pages(project_path: &Path, first: &str) -> Result<ProjectSnapshot, String> {
    let pages_dir = pages_dir(project_path)?;
    let mut new_files = NewFiles(Vec::new());
    let mut replaced = Vec::new();
    let snap = modify(project_path, |project| {
        let at = project
            .pages
            .iter()
            .position(|p| p.id == first)
            .filter(|&at| at + 1 < project.pages.len())
            .ok_or_else(|| "The page has no page after it".to_string())?;
        if project.pages[at].spread || project.pages[at + 1].spread {
            return Err("A spread cannot be combined with another page".to_string());
        }
        check_spread_width(&project.page)?;
        let number = 1 + project.pages[..at].iter().map(|p| if p.spread { 2 } else { 1 }).sum::<usize>();
        let read = |i: usize| {
            Ok::<_, String>((
                read_page(project_path, &project.pages[at + i])?,
                format!("Page {}", number + i),
            ))
        };
        // In a book bound on the right the earlier page is the right one.
        let (left, right) =
            if project.layout.binding == Side::Left { (read(0)?, read(1)?) } else { (read(1)?, read(0)?) };
        let size = left.0.dimensions;
        if (size.width, size.height) != (project.page.width, project.page.height) {
            return Err("Both pages need the page size of the project".to_string());
        }
        let id = random_id()?;
        let doc = page_canvas::combine(&id, left, right, &project.page.background_color)?;
        let mut names = PageNames::new(&pages_dir, Some(project));
        let spread = write_page(&pages_dir, &mut names, &mut new_files, &doc, id, true)?;
        replaced = project.pages.splice(at..at + 2, [spread]).collect();
        Ok(())
    })?;
    new_files.keep();
    retire_files(project_path, &replaced)?;
    Ok(snap)
}

/// Cuts a spread into its two pages.
pub fn split_spread(project_path: &Path, id: &str) -> Result<ProjectSnapshot, String> {
    let pages_dir = pages_dir(project_path)?;
    let mut new_files = NewFiles(Vec::new());
    let mut replaced = Vec::new();
    let snap = modify(project_path, |project| {
        let at = project
            .pages
            .iter()
            .position(|p| p.id == id && p.spread)
            .ok_or_else(|| "The page is not a spread".to_string())?;
        check_page_total(project.pages.len() + 1)?;
        let mut names = PageNames::new(&pages_dir, Some(project));
        let is_first_left = project.layout.binding == Side::Left;
        let mut halves = Vec::new();
        for is_left in [is_first_left, !is_first_left] {
            let mut doc = read_page(project_path, &project.pages[at])?;
            page_canvas::cut_page(&mut doc, is_left)?;
            let id = random_id()?;
            halves.push(write_page(&pages_dir, &mut names, &mut new_files, &doc, id, false)?);
        }
        replaced = project.pages.splice(at..=at, halves).collect();
        Ok(())
    })?;
    new_files.keep();
    retire_files(project_path, &replaced)?;
    Ok(snap)
}

pub fn reorder_pages(project_path: &Path, ids: &[String]) -> Result<ProjectSnapshot, String> {
    modify(project_path, |project| {
        let mut rest = std::mem::take(&mut project.pages);
        let mut ordered = Vec::with_capacity(rest.len());
        for id in ids {
            let at = rest
                .iter()
                .position(|p| &p.id == id)
                .ok_or_else(|| "The page order does not match the project".to_string())?;
            ordered.push(rest.remove(at));
        }
        if !rest.is_empty() {
            return Err("The page order does not match the project".to_string());
        }
        project.pages = ordered;
        Ok(())
    })
}

pub(crate) struct ExportPage {
    pub id: String,
    /// Page number from 1, that of the first page for a spread.
    pub number: usize,
    pub spread: bool,
    pub path: PathBuf,
}

/// Pages chosen for an export, in reading order.
pub(crate) struct ExportPages {
    pub binding: Side,
    pub guides: Option<PrintGuides>,
    /// Number of pages in the whole project. A spread counts as two.
    pub total: usize,
    pub pages: Vec<ExportPage>,
}

pub(crate) fn export_pages(project_path: &Path, ids: &[String]) -> Result<ExportPages, String> {
    let project = load(project_path)?;
    let dir = pages_dir(project_path)?;
    let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let mut total = 0;
    let mut pages = Vec::new();
    for page in &project.pages {
        let number = total + 1;
        total += if page.spread { 2 } else { 1 };
        if !wanted.contains(page.id.as_str()) {
            continue;
        }
        if let Some(name) = page_file_name(&page.file) {
            pages.push(ExportPage {
                id: page.id.clone(),
                number,
                spread: page.spread,
                path: dir.join(name),
            });
        }
    }
    if pages.is_empty() || pages.len() != wanted.len() {
        return Err("The chosen pages do not match the project".to_string());
    }
    Ok(ExportPages {
        binding: project.layout.binding,
        guides: project.page.guides,
        total,
        pages,
    })
}

pub fn page_previews(project_path: &Path, ids: &[String]) -> Result<Vec<PagePreview>, String> {
    let project = load(project_path)?;
    let dir = project_dir(project_path)?;
    Ok(project
        .pages
        .into_iter()
        .filter(|p| ids.contains(&p.id))
        .map(|p| {
            let path = dir.join(&p.file);
            let png = is_regular_file(&path).then(|| read_ink_preview_from_file(&path)).flatten();
            PagePreview {
                id: p.id,
                data_url: png.map(|b| ink_engine::io::png_bytes_to_data_url(&b)),
            }
        })
        .collect())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) struct TempDir(pub PathBuf);

    impl TempDir {
        pub(crate) fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("inkstudio_project_{}", random_id().unwrap()));
            std::fs::create_dir(&dir).unwrap();
            Self(std::fs::canonicalize(dir).unwrap())
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const LAYOUT: PageLayout =
        PageLayout { facing: true, binding: Side::Right, start_side: Side::Left };

    fn spec() -> PageSpec {
        PageSpec {
            width: 400,
            height: 600,
            dpi: 72,
            color_mode: CanvasColorMode::Monochrome,
            background_color: "#ffffff".to_string(),
            tone_frequency: 60.0,
            frame_folder: true,
            guides: Some(PrintGuides {
                trim_width_mm: 120.0,
                trim_height_mm: 180.0,
                bleed_mm: 3.0,
                inner_width_mm: 100.0,
                inner_height_mm: 150.0,
            }),
        }
    }

    pub(crate) fn make(tmp: &TempDir, count: usize) -> (PathBuf, ProjectSnapshot) {
        create(&tmp.0.join("Manga.inkproj"), LAYOUT, spec(), count).unwrap()
    }

    pub(crate) fn ids(snap: &ProjectSnapshot) -> Vec<String> {
        snap.pages.iter().map(|p| p.id.clone()).collect()
    }

    #[test]
    fn creates_pages_that_open_as_documents() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 3);
        assert_eq!(path, tmp.0.join("Manga").join("Manga.inkproj"));
        assert_eq!(snap.title, "Manga");
        assert_eq!(snap.pages.len(), 3);
        assert!(snap.pages.iter().all(|p| !p.missing));

        let bytes = std::fs::read(&snap.pages[1].path).unwrap();
        let doc = parse_ink_document(&bytes, "doc", "page", 10).unwrap();
        assert_eq!((doc.dimensions.width, doc.dimensions.height), (400, 600));
        assert_eq!(doc.color_mode, CanvasColorMode::Monochrome);
        assert_eq!(doc.layers.len(), 3);
        let folder = &doc.layers[0].meta;
        assert_eq!(folder.layer_type, LayerType::FrameFolder);
        assert_eq!(doc.layers[1].meta.parent_id.as_ref(), Some(&folder.id));
        // The frame follows the inner frame guide: 100 mm at 72 dpi.
        let polygon = &folder.comic_frames.as_ref().unwrap()[0].polygon;
        assert!((polygon[1].x - polygon[0].x - 100.0 * 72.0 / 25.4).abs() < 1e-6);
    }

    #[test]
    fn accepts_the_settings_sent_by_the_dialog() {
        let page: PageSpec = serde_json::from_str(
            r##"{"width":6071,"height":8598,"dpi":600,"colorMode":"monochrome",
                "backgroundColor":"#ffffff","toneFrequency":60,"frameFolder":true,
                "guides":{"trimWidthMm":220,"trimHeightMm":310,"bleedMm":5,
                "innerWidthMm":180,"innerHeightMm":270}}"##,
        )
        .unwrap();
        assert_eq!(page.color_mode, CanvasColorMode::Monochrome);
        assert_eq!(page.guides.unwrap().bleed_mm, 5.0);
        let layout: PageLayout =
            serde_json::from_str(r#"{"facing":true,"binding":"right","startSide":"left"}"#).unwrap();
        assert_eq!(layout, LAYOUT);
    }

    /// Full-size manga pages. Run with `--ignored --nocapture` to see the timing.
    #[test]
    #[ignore]
    fn times_full_size_pages() {
        let tmp = TempDir::new();
        let page = PageSpec { width: 6071, height: 8598, dpi: 600, ..spec() };
        let start = std::time::Instant::now();
        let (path, snap) = create(&tmp.0.join("Big.inkproj"), LAYOUT, page, 24).unwrap();
        println!("24 pages: {:?}", start.elapsed());
        println!("page size: {} bytes", std::fs::metadata(&snap.pages[0].path).unwrap().len());
        let start = std::time::Instant::now();
        page_previews(&path, &ids(&snap)).unwrap();
        println!("24 previews: {:?}", start.elapsed());
    }

    #[test]
    fn refuses_to_reuse_an_existing_folder() {
        let tmp = TempDir::new();
        make(&tmp, 1);
        let before = std::fs::read(tmp.0.join("Manga/Manga.inkproj")).unwrap();
        assert!(create(&tmp.0.join("Manga.inkproj"), LAYOUT, spec(), 1).is_err());
        assert_eq!(before, std::fs::read(tmp.0.join("Manga/Manga.inkproj")).unwrap());
    }

    #[test]
    fn rejects_bad_counts_and_sizes_without_leaving_a_folder() {
        let tmp = TempDir::new();
        let target = tmp.0.join("Manga.inkproj");
        assert!(create(&target, LAYOUT, spec(), 0).is_err());
        assert!(create(&target, LAYOUT, spec(), MAX_PAGES + 1).is_err());
        assert!(create(&target, LAYOUT, PageSpec { width: 0, ..spec() }, 1).is_err());
        assert!(!tmp.0.join("Manga").exists());
    }

    #[test]
    fn adds_duplicates_reorders_and_removes() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 2);
        let first = ids(&snap);

        let added = add_pages(&path, 1, 2).unwrap();
        assert_eq!(added.pages.len(), 4);
        assert_eq!((&added.pages[0].id, &added.pages[3].id), (&first[0], &first[1]));

        let duplicated = duplicate_pages(&path, &[first[0].clone()]).unwrap();
        assert_eq!(duplicated.pages.len(), 5);
        assert_eq!(
            std::fs::read(&duplicated.pages[0].path).unwrap(),
            std::fs::read(&duplicated.pages[1].path).unwrap()
        );

        let mut order = ids(&duplicated);
        order.reverse();
        assert_eq!(ids(&reorder_pages(&path, &order).unwrap()), order);
        assert!(reorder_pages(&path, &order[1..]).is_err());
        assert_eq!(ids(&open(&path).unwrap()), order);

        let gone = duplicated.pages[1].clone();
        let left = remove_pages(&path, &[gone.id.clone()]).unwrap();
        assert_eq!(left.pages.len(), 4);
        assert!(!Path::new(&gone.path).exists());
        assert_eq!(std::fs::read_dir(tmp.0.join("Manga/removed")).unwrap().count(), 1);
        assert!(remove_pages(&path, &ids(&left)).is_err());
        assert_eq!(open(&path).unwrap().pages.len(), 4);
    }

    #[test]
    fn keeps_page_numbers_and_opens_projects_without_them() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 2);
        assert_eq!(snap.page_numbers, None);
        // A project file from before this setting
        let json = std::fs::read_to_string(&path).unwrap();
        let old: String = json.lines().filter(|l| !l.contains("pageNumbers")).collect();
        assert_ne!(json.lines().collect::<String>(), old);
        std::fs::write(&path, old).unwrap();
        assert_eq!(open(&path).unwrap().page_numbers, None);

        // As sent by the dialog
        let numbers: PageNumbers = serde_json::from_str(
            r#"{"enabled":true,"start":0,"firstPage":2,"fontFamily":"Arial, sans-serif",
                "sizeMm":3,"color":"white","outline":true,"edge":"bottom","place":"outer",
                "marginXMm":8,"marginYMm":7.5}"#,
        )
        .unwrap();
        set_page_numbers(&path, numbers.clone()).unwrap();
        let mut order = ids(&snap);
        order.reverse();
        reorder_pages(&path, &order).unwrap();
        assert_eq!(open(&path).unwrap().page_numbers, Some(numbers.clone()));

        for bad in [
            PageNumbers { start: 10_000, ..numbers.clone() },
            PageNumbers { first_page: 0, ..numbers.clone() },
            PageNumbers { size_mm: 0.0, ..numbers.clone() },
            PageNumbers { size_mm: f64::NAN, ..numbers.clone() },
            PageNumbers { margin_x_mm: -1.0, ..numbers.clone() },
            PageNumbers { font_family: "a".repeat(501), ..numbers.clone() },
        ] {
            assert!(set_page_numbers(&path, bad).is_err());
        }
        assert_eq!(open(&path).unwrap().page_numbers, Some(numbers));
    }

    #[test]
    fn a_duplicated_page_gets_its_own_recording() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 1);
        let original = Path::new(&snap.pages[0].path);
        let mut doc = blank_page("recorded", &spec());
        doc.timelapse = Some(serde_json::json!({
            "recordingId": "rec-1", "enabled": true, "frameCount": 7, "nextIndex": 9, "fps": 24
        }));
        write_ink_document_to_file(&doc, original, 1, None).unwrap();
        let before = std::fs::read(original).unwrap();

        let page = duplicate_pages(&path, &ids(&snap)).unwrap().pages[1].clone();
        let copy = page.path;
        assert_eq!(std::fs::read(original).unwrap(), before);
        let read = |bytes: &[u8]| ink_engine::io::parse_ink_document(bytes, "d", "d", 1).unwrap();
        let (first, second) = (read(&before), read(&std::fs::read(&copy).unwrap()));
        assert_eq!(
            second.timelapse,
            Some(serde_json::json!({
                "recordingId": format!("tl-{}", page.id), "enabled": true, "frameCount": 0, "fps": 24
            }))
        );
        assert_eq!(second.layers.len(), first.layers.len());
        assert_eq!(
            read_ink_preview_from_file(Path::new(&copy)),
            read_ink_preview_from_file(original)
        );
    }

    #[test]
    fn an_unreadable_page_is_duplicated_unchanged() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 1);
        let mut bytes = std::fs::read(&snap.pages[0].path).unwrap();
        bytes.truncate(bytes.len() / 2);
        std::fs::write(&snap.pages[0].path, &bytes).unwrap();
        let copy = duplicate_pages(&path, &ids(&snap)).unwrap().pages[1].path.clone();
        assert_eq!(std::fs::read(copy).unwrap(), bytes);
    }

    #[test]
    fn a_new_page_does_not_take_the_name_of_a_removed_one() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 2);
        let last = snap.pages[1].clone();
        remove_pages(&path, &[last.id]).unwrap();
        let added = add_pages(&path, 1, 1).unwrap();
        assert_ne!(added.pages[1].path, last.path);
    }

    #[test]
    fn page_names_are_never_reused() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 3);
        std::fs::remove_file(&snap.pages[2].path).unwrap();
        let added = add_pages(&path, 3, 1).unwrap();
        assert!(added.pages[2].missing);
        assert!(added.pages[3].path.ends_with("page_004.ink"));
    }

    #[test]
    fn rejects_page_paths_outside_the_pages_folder() {
        for bad in [
            "../secret.ink",
            "pages/../../secret.ink",
            "pages/sub/a.ink",
            "/etc/a.ink",
            "pages/..",
            "pages/a.png",
            "pages/a\\b.ink",
            "pages/C:a.ink",
            "pages/",
        ] {
            assert_eq!(page_file_name(bad), None, "{bad}");
        }
        assert_eq!(page_file_name("pages/page_001.ink"), Some("page_001.ink"));

        let tmp = TempDir::new();
        let (path, _) = make(&tmp, 1);
        let json = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, json.replace("pages/page_001.ink", "pages/../../x.ink")).unwrap();
        assert!(open(&path).is_err());
    }

    #[test]
    fn survives_moving_the_project_folder() {
        let tmp = TempDir::new();
        make(&tmp, 2);
        std::fs::rename(tmp.0.join("Manga"), tmp.0.join("Moved")).unwrap();
        let snap = open(&tmp.0.join("Moved/Manga.inkproj")).unwrap();
        assert!(snap.pages.iter().all(|p| !p.missing));
    }

    #[test]
    fn reads_previews_and_reports_missing_ones() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 2);
        std::fs::remove_file(&snap.pages[1].path).unwrap();
        let previews = page_previews(&path, &ids(&snap)).unwrap();
        assert!(previews[0].data_url.as_ref().unwrap().starts_with("data:image/png;base64,"));
        assert_eq!(previews[1].data_url, None);

        // The quick read of the leading entry gives the same picture as the full parser.
        let page = Path::new(&snap.pages[0].path);
        let full = ink_engine::io::extract_ink_preview(&std::fs::read(page).unwrap());
        assert!(full.is_some());
        assert_eq!(read_ink_preview_from_file(page), full);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlinked_pages_folder() {
        let tmp = TempDir::new();
        let (path, _) = make(&tmp, 1);
        let pages = tmp.0.join("Manga/pages");
        std::fs::rename(&pages, tmp.0.join("elsewhere")).unwrap();
        std::os::unix::fs::symlink(tmp.0.join("elsewhere"), &pages).unwrap();
        assert!(pages_dir(&path).is_err());
    }

    fn load_page(page: &ProjectPageSnapshot) -> Document {
        parse_ink_document(&std::fs::read(&page.path).unwrap(), "d", "d", 1).unwrap()
    }

    fn picture(doc: &Document) -> (u32, u32, Vec<u8>) {
        let (w, h, png) = doc.render_flattened_png(4096, true, None).unwrap();
        let (_, _, rgba) = ink_engine::io::decode_png_rgba8(&png).unwrap();
        (w, h, rgba)
    }

    /// Fills a rectangle on the drawing layer of a page and saves it.
    fn draw(page: &ProjectPageSnapshot, rect: (i32, i32, u32, u32), color: [u8; 4]) {
        let mut doc = load_page(page);
        let layer = doc
            .layers
            .iter_mut()
            .find(|l| l.meta.layer_type == LayerType::Raster && !Document::is_background_layer_id(&l.meta.id))
            .unwrap();
        let rect = ink_engine::tiles::RectI32::new(rect.0, rect.1, rect.2, rect.3);
        let px = color.repeat((rect.width * rect.height) as usize);
        layer.grid.write_rgba8_rect(&px, rect, 128, None).unwrap();
        write_ink_document_to_file(&doc, Path::new(&page.path), 1, None).unwrap();
    }

    fn assert_halves(spread: &Document, left: &Document, right: &Document) {
        let ((w, h, all), (lw, _, l), (_, _, r)) = (picture(spread), picture(left), picture(right));
        assert_eq!(w, lw * 2);
        let row = (lw * 4) as usize;
        for y in 0..h as usize {
            let line = &all[y * row * 2..(y + 1) * row * 2];
            assert!(line[..row] == l[y * row..(y + 1) * row], "left page differs in row {y}");
            assert!(line[row..] == r[y * row..(y + 1) * row], "right page differs in row {y}");
        }
    }

    #[test]
    fn combines_two_pages_and_splits_them_again() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 4);
        draw(&snap.pages[1], (80, 100, 200, 90), [0, 0, 0, 255]);
        draw(&snap.pages[2], (100, 300, 150, 120), [255, 0, 0, 255]);
        let (second, third) = (load_page(&snap.pages[1]), load_page(&snap.pages[2]));

        let combined = combine_pages(&path, &snap.pages[1].id).unwrap();
        assert_eq!(combined.pages.iter().map(|p| p.spread).collect::<Vec<_>>(), [false, true, false]);
        let spread = load_page(&combined.pages[1]);
        assert_eq!((spread.dimensions.width, spread.dimensions.height), (800, 600));
        // Bound on the right: the earlier page is on the right.
        assert_halves(&spread, &third, &second);
        let backgrounds = |d: &Document| {
            d.layers.iter().filter(|l| Document::is_background_layer_id(&l.meta.id)).count()
        };
        assert_eq!(backgrounds(&spread), 1);
        assert_eq!(std::fs::read_dir(tmp.0.join("Manga/removed")).unwrap().count(), 2);
        assert!(combine_pages(&path, &combined.pages[0].id).is_err());

        let split = split_spread(&path, &combined.pages[1].id).unwrap();
        assert_eq!(split.pages.len(), 4);
        for (page, before) in [(&split.pages[1], &second), (&split.pages[2], &third)] {
            let after = load_page(page);
            assert!(picture(&after) == picture(before));
            let names = |d: &Document| d.layers.iter().map(|l| l.meta.name.clone()).collect::<Vec<_>>();
            assert_eq!(names(&after), names(before));
        }
        assert!(split_spread(&path, &split.pages[1].id).is_err());
    }

    #[test]
    fn combines_copies_of_a_page_with_the_same_layer_ids() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 1);
        draw(&snap.pages[0], (90, 100, 60, 60), [0, 0, 0, 255]);
        let page = load_page(&snap.pages[0]);
        let snap = duplicate_pages(&path, &ids(&snap)).unwrap();
        let spread = load_page(&combine_pages(&path, &snap.pages[0].id).unwrap().pages[0]);
        assert_halves(&spread, &page, &page);
        let unique: HashSet<_> = spread.layers.iter().map(|l| &l.meta.id).collect();
        assert_eq!(unique.len(), spread.layers.len());
        for l in &spread.layers {
            assert!(l.meta.parent_id.as_ref().is_none_or(|p| unique.contains(p)));
            assert!(l.meta.comic_frames.iter().flatten().all(|f| f.layer_id == l.meta.id));
        }
    }

    #[test]
    fn a_frame_over_the_fold_does_not_cover_the_other_page() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 2);
        let mut doc = load_page(&snap.pages[0]);
        // Page 1 is on the right, and its frame bleeds over both sides.
        let frame = &mut doc.layers[0].meta.comic_frames.as_mut().unwrap()[0];
        frame.polygon = rect_polygon((-30.0, 50.0, 460.0, 400.0), 0.0).to_vec();
        frame.fill_color = Some("#00ff00".to_string());
        write_ink_document_to_file(&doc, Path::new(&snap.pages[0].path), 1, None).unwrap();
        draw(&snap.pages[1], (340, 100, 60, 100), [0, 0, 255, 255]);
        let (first, second) = (load_page(&snap.pages[0]), load_page(&snap.pages[1]));

        let combined = combine_pages(&path, &snap.pages[0].id).unwrap();
        assert_halves(&load_page(&combined.pages[0]), &second, &first);
        let split = split_spread(&path, &combined.pages[0].id).unwrap();
        assert!(picture(&load_page(&split.pages[0])) == picture(&first));
        assert!(picture(&load_page(&split.pages[1])) == picture(&second));
    }

    #[test]
    fn pages_with_different_paper_keep_it() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 2);
        let blue = PageSpec { background_color: "#3060c0".to_string(), ..spec() };
        write_ink_document_to_file(&blank_page("blue", &blue), Path::new(&snap.pages[1].path), 1, None).unwrap();
        let (first, second) = (load_page(&snap.pages[0]), load_page(&snap.pages[1]));
        let combined = combine_pages(&path, &snap.pages[0].id).unwrap();
        assert_halves(&load_page(&combined.pages[0]), &second, &first);
    }

    #[test]
    fn text_and_strokes_move_with_their_page() {
        let mut doc = blank_page("p", &spec());
        doc.layers[1].meta.text_data = Some(serde_json::json!({ "x": 10, "y": 20.5, "text": "a" }));
        doc.layers[1].meta.vector_strokes = Some(serde_json::json!([{
            "layerId": "l", "knots": [{ "x": 1, "y": 2, "handleIn": { "x": 0, "y": 1 }, "handleOut": null }],
            "bounds": { "minX": 1, "minY": 2, "maxX": 3, "maxY": 4 }
        }]));
        assert_eq!(page_canvas::resize_centered(&mut doc, 500, 580).unwrap(), (50, -10));
        let meta = &doc.layers[1].meta;
        assert_eq!(meta.text_data, Some(serde_json::json!({ "x": 60.0, "y": 10.5, "text": "a" })));
        assert_eq!(
            meta.vector_strokes,
            Some(serde_json::json!([{
                "layerId": "l",
                "knots": [{ "x": 51.0, "y": -8.0, "handleIn": { "x": 50.0, "y": -9.0 }, "handleOut": null }],
                "bounds": { "minX": 51.0, "minY": -8.0, "maxX": 53.0, "maxY": -6.0 }
            }]))
        );
    }

    #[test]
    fn new_paper_size_and_margins_reach_existing_pages() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 4);
        draw(&snap.pages[0], (100, 100, 50, 50), [0, 0, 0, 255]);
        let snap = combine_pages(&path, &snap.pages[1].id).unwrap();
        // A page that the user has given another size
        let own_size = blank_page("own", &PageSpec { width: 300, ..spec() });
        write_ink_document_to_file(&own_size, Path::new(&snap.pages[2].path), 1, None).unwrap();

        let mut next = PageSpec { width: 500, height: 700, ..spec() };
        next.guides.as_mut().unwrap().inner_width_mm = 90.0;
        let layout = PageLayout { binding: Side::Left, ..LAYOUT };
        let after = set_settings(&path, layout, next.clone()).unwrap();
        assert_eq!((after.page.clone(), after.layout), (next.clone(), layout));
        assert_eq!(ids(&after), ids(&snap));
        assert_eq!(after.pages[2].path, snap.pages[2].path);

        let page = load_page(&after.pages[0]);
        assert_eq!((page.dimensions.width, page.dimensions.height), (500, 700));
        let same = |a: &[Point2D], b: [Point2D; 4]| {
            a.iter().zip(&b).all(|(a, b)| (a.x - b.x).abs() < 1e-6 && (a.y - b.y).abs() < 1e-6)
        };
        let frame = |l: &LayerNode| l.meta.comic_frames.as_ref().unwrap()[0].polygon.clone();
        assert!(same(&frame(&page.layers[0]), rect_polygon(next.frame_rect(), 0.0)));
        let drawing = &page.layers[1].grid;
        assert_eq!(drawing.get_pixel_rgba8(150, 150, None), [0, 0, 0, 255]);
        assert_eq!(drawing.get_pixel_rgba8(149, 150, None)[3], 0);
        assert_eq!(page.layers[2].grid.get_pixel_rgba8(499, 699, None), [255; 4]);

        let spread = load_page(&after.pages[1]);
        assert_eq!((spread.dimensions.width, spread.dimensions.height), (1000, 700));
        let frames: Vec<_> = spread
            .layers
            .iter()
            .filter(|l| l.meta.layer_type == LayerType::FrameFolder)
            .map(frame)
            .collect();
        assert!(same(&frames[0], rect_polygon(next.frame_rect(), 0.0)));
        assert!(same(&frames[1], rect_polygon(next.frame_rect(), 500.0)));

        // Only the layout: no page is written again.
        let same_files = set_settings(&path, LAYOUT, next.clone()).unwrap();
        assert_eq!(same_files.pages[0].path, after.pages[0].path);
        assert!(set_settings(&path, LAYOUT, PageSpec { dpi: 300, ..next }).is_err());
    }

    #[test]
    fn a_damaged_page_stops_a_change_without_leaving_files() {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, 2);
        std::fs::write(&snap.pages[1].path, b"damaged").unwrap();
        let before = std::fs::read(&path).unwrap();
        assert!(set_settings(&path, LAYOUT, PageSpec { width: 500, ..spec() }).is_err());
        assert!(combine_pages(&path, &snap.pages[0].id).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(std::fs::read_dir(tmp.0.join("Manga/pages")).unwrap().count(), 2);
    }

    /// Full-size manga pages with a drawing. Run with `--ignored --nocapture` to see the timing.
    #[test]
    #[ignore]
    fn times_full_size_spreads() {
        let tmp = TempDir::new();
        let page = PageSpec { width: 6071, height: 8598, dpi: 600, ..spec() };
        let (path, snap) = create(&tmp.0.join("Big.inkproj"), LAYOUT, page.clone(), 2).unwrap();
        draw(&snap.pages[0], (500, 500, 5000, 7000), [0, 0, 0, 255]);
        let start = std::time::Instant::now();
        let snap = combine_pages(&path, &snap.pages[0].id).unwrap();
        println!("combine: {:?}", start.elapsed());
        let start = std::time::Instant::now();
        set_settings(&path, LAYOUT, PageSpec { width: 6200, ..page }).unwrap();
        println!("resize: {:?}", start.elapsed());
        let start = std::time::Instant::now();
        split_spread(&path, &snap.pages[0].id).unwrap();
        println!("split: {:?}", start.elapsed());
    }
}
