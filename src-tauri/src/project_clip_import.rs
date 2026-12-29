//! Imports a Clip Studio Paint multi-page work: a `.cmc` file with the settings and page order,
//! and one `.clip` file per page in the same folder.
//!
//! The pages are converted into a new comic project. The source files are only read.

use crate::clip_parser::{clip_page_color_type, parse_clip_with_skipped, parse_clip_work, ClipWork};
use crate::native_docs::hydrate_assembled_document;
use crate::project::{self, PageLayout, PageSpec, PrintGuides, ProjectSnapshot, Side};
use crate::{system_perf::run_on_worker_pool, MAX_READ_FILE_BYTES};
use ink_engine::{CanvasColorMode, Document, ExpressionColor};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

pub const CLIP_WORK_EXT: &str = "cmc";
pub const PROGRESS_EVENT: &str = "project-import-progress";

/// Rounding of sizes in mm can differ by a pixel between the work and its pages.
const MAX_SIZE_DRIFT: u32 = 8;

static CANCELED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedProject {
    pub project: ProjectSnapshot,
    /// Visible correction layers of all pages, which the app has no equivalent for.
    pub skipped_correction_layers: usize,
}

/// Stops the running import before its next page.
pub fn cancel() {
    CANCELED.store(true, Ordering::Release);
}

/// Creates the project at `target` as [`project::create`] does. `progress` gets the number of
/// finished pages and the total. A failed or canceled import leaves nothing behind; a canceled one
/// returns nothing.
pub fn run(
    source: &Path,
    target: &Path,
    progress: impl FnMut(usize, usize),
) -> Result<Option<(PathBuf, ImportedProject)>, String> {
    CANCELED.store(false, Ordering::Release);
    import(source, target, &CANCELED, progress)
}

fn import(
    source: &Path,
    target: &Path,
    canceled: &AtomicBool,
    mut progress: impl FnMut(usize, usize),
) -> Result<Option<(PathBuf, ImportedProject)>, String> {
    let work = parse_clip_work(&read_file(source)?)?;
    let dir = source.parent().ok_or_else(|| "The source folder is missing".to_string())?;
    let files: Vec<PathBuf> = work.pages.iter().map(|p| dir.join(&p.file)).collect();
    if let Some(at) = files.iter().position(|f| !project::is_regular_file(f)) {
        return Err(format!("Page file is missing: \"{}\"", work.pages[at].file));
    }

    let total = files.len();
    progress(0, total);
    let read = |i: usize, id: &str| {
        read_page(&files[i], id, work.color_type).map_err(|e| format!("\"{}\": {e}", work.pages[i].file))
    };

    // New pages get the size the pages have. Without a usable default page they follow the first
    // page that is not a spread.
    let mut spec = page_spec(&work);
    if total > 0 {
        let first = work.pages.iter().position(|p| !p.is_spread).unwrap_or(0);
        let dims = read(first, "page")?.0.dimensions;
        let usable = |v: u32| (1..=project::MAX_PAGE_DIM).contains(&v);
        let is_usable = usable(spec.width) && usable(spec.height);
        let is_near = |a: u32, b: u32| a.abs_diff(b) <= MAX_SIZE_DRIFT;
        if !is_usable {
            spec.guides = None;
        }
        let is_same = is_near(spec.width, dims.width) && is_near(spec.height, dims.height);
        if !is_usable || (is_same && spec.dpi == dims.dpi) {
            (spec.width, spec.height, spec.dpi) = (dims.width, dims.height, dims.dpi);
        }
    }

    let mut stopped = false;
    let mut skipped_correction_layers = 0;
    let created = project::create_from_documents(target, layout(&work), spec.clone(), total, |i, id| {
        // The previous page is written when the next one is asked for.
        progress(i, total);
        if canceled.load(Ordering::Acquire) {
            stopped = true;
            return Err("The import was canceled".to_string());
        }
        let (doc, skipped) = read(i, id)?;
        skipped_correction_layers += skipped;
        Ok((doc, work.pages[i].is_spread))
    });
    if stopped {
        return Ok(None);
    }
    let (path, project) = created?;
    progress(total, total);
    Ok(Some((path, ImportedProject { project, skipped_correction_layers })))
}

/// Sets the color mode of a page, for layers added later. Layers without a color setting
/// would follow the new mode, so they keep the one they were read with.
fn apply_color_mode(doc: &mut Document, mode: CanvasColorMode) {
    for layer in &mut doc.layers {
        layer.meta.expression_color.get_or_insert(ExpressionColor::Color);
    }
    doc.color_mode = mode;
}

fn read_file(path: &Path) -> Result<Vec<u8>, String> {
    let read_error = |e: std::io::Error| format!("Failed to read the file: {e}");
    if std::fs::metadata(path).map_err(read_error)?.len() > MAX_READ_FILE_BYTES {
        return Err("The file is too large".to_string());
    }
    std::fs::read(path).map_err(read_error)
}

/// Reads a page outside the document manager, so the open document is not touched. A page without
/// a color type gets the one of the work. Returns the number of left out correction layers too.
fn read_page(path: &Path, id: &str, work_color_type: i64) -> Result<(Document, usize), String> {
    let bytes = read_file(path)?;
    run_on_worker_pool(|| {
        let (assembled, skipped) = parse_clip_with_skipped(&bytes)?;
        let mut doc = hydrate_assembled_document(assembled, id, id, 1).0;
        let color_type = clip_page_color_type(&bytes).unwrap_or(work_color_type);
        apply_color_mode(&mut doc, color_mode(color_type));
        Ok((doc, skipped))
    })
}

fn color_mode(color_type: i64) -> CanvasColorMode {
    match color_type {
        1 => CanvasColorMode::Grayscale,
        2 => CanvasColorMode::Monochrome,
        _ => CanvasColorMode::Color,
    }
}

fn layout(work: &ClipWork) -> PageLayout {
    let side = |right: bool| if right { Side::Right } else { Side::Left };
    PageLayout {
        // Works with print sizes are books, also when Clip Studio last showed them as a scroll.
        facing: !work.vertical_scroll || work.guides.is_some(),
        binding: side(work.right_binding),
        start_side: side(work.starts_right),
    }
}

/// Settings for pages added later. Imported pages keep their own size.
fn page_spec(work: &ClipWork) -> PageSpec {
    let [r, g, b] = work.paper_rgb;
    PageSpec {
        width: work.width,
        height: work.height,
        dpi: work.dpi,
        color_mode: color_mode(work.color_type),
        background_color: format!("#{r:02x}{g:02x}{b:02x}"),
        tone_frequency: work.tone_frequency as f32,
        frame_folder: false,
        guides: work.guides.as_ref().map(|g| PrintGuides {
            trim_width_mm: g.trim.0,
            trim_height_mm: g.trim.1,
            bleed_mm: g.bleed,
            inner_width_mm: g.inner.0,
            inner_height_mm: g.inner.1,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::tests::TempDir;
    use ink_engine::io::parse_ink_document;
    use rusqlite::{Connection, DatabaseName};

    fn database(sql: &str) -> Vec<u8> {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(sql).unwrap();
        conn.serialize(DatabaseName::Main).unwrap().to_vec()
    }

    /// Nodes: (MainId, NextIndex, PageFlag, LinkPath). The list starts at the first one.
    fn work_file(settings: &str, nodes: &[(i64, i64, i64, &str)]) -> Vec<u8> {
        let mut sql = format!(
            "CREATE TABLE Project(ProjectRootCanvasNode, ComicBindPosition, ComicStartPage,
                ComicShowStyle, DefaultPageUnit, DefaultPageWidth, DefaultPageHeight,
                DefaultPageResolution, DefaultPageColorType, DefaultPageToneLine,
                DefaultPageUsePaper, DefaultPagePaperRed, DefaultPagePaperGreen,
                DefaultPagePaperBlue, DefaultPageUseCropFrame, DefaultPageCropWidth,
                DefaultPageCropHeight, DefaultPageCropDitch, DefaultPageCropInnerWidth,
                DefaultPageCropInnerHeight);
             INSERT INTO Project VALUES(1, 1, 0, 1, 2, 50.8, 76.2, 100, 2, 60, 1, 4294967295,
                2147483648, 0, 1, 40, 60, 5, 30, 50);
             UPDATE Project SET {settings};
             CREATE TABLE CanvasNode(MainId, Type, NextIndex, FirstChildIndex, PageFlag, LinkPath);
             INSERT INTO CanvasNode VALUES(1, 0, 0, {}, 0, NULL);",
            nodes.first().map_or(0, |n| n.0)
        );
        for (id, next, flag, link) in nodes {
            sql += &format!("INSERT INTO CanvasNode VALUES({id}, 2, {next}, 0, {flag}, '{link}');");
        }
        database(&sql)
    }

    fn page_file(width: u32) -> Vec<u8> {
        database(&format!(
            "CREATE TABLE Canvas(CanvasUnit, CanvasWidth, CanvasHeight, CanvasResolution);
             INSERT INTO Canvas VALUES(0, {width}, 300, 100);"
        ))
    }

    /// Writes a work whose pages are told apart by their width.
    fn write_work(tmp: &TempDir, work: Vec<u8>, pages: &[(&str, u32)]) -> PathBuf {
        let dir = tmp.0.join("clip");
        std::fs::create_dir(&dir).unwrap();
        for (name, width) in pages {
            std::fs::write(dir.join(name), page_file(*width)).unwrap();
        }
        std::fs::write(dir.join("Book.cmc"), work).unwrap();
        dir.join("Book.cmc")
    }

    #[test]
    fn imports_pages_in_the_order_of_the_work() {
        let tmp = TempDir::new();
        // Neither the ids nor the file names follow the page order.
        let nodes = [(4, 2, 0, ".:c.clip"), (2, 3, 1, ".:a.clip"), (3, 0, 0, ".:b.clip")];
        let work = work_file("ComicShowStyle = 0", &nodes);
        let source = write_work(&tmp, work, &[("a.clip", 420), ("b.clip", 210), ("c.clip", 200)]);
        let mut steps = Vec::new();
        let (path, imported) =
            run(&source, &tmp.0.join("Book.inkproj"), |done, total| steps.push((done, total)))
                .unwrap()
                .unwrap();

        assert_eq!(path, tmp.0.join("Book/Book.inkproj"));
        assert_eq!(steps, [(0, 3), (0, 3), (1, 3), (2, 3), (3, 3)]);
        let spreads: Vec<bool> = imported.project.pages.iter().map(|p| p.spread).collect();
        assert_eq!(spreads, [false, true, false]);
        let snap = project::open(&path).unwrap();
        let widths: Vec<u32> = snap
            .pages
            .iter()
            .map(|p| {
                let bytes = std::fs::read(&p.path).unwrap();
                parse_ink_document(&bytes, "doc", "page", 1).unwrap().dimensions.width
            })
            .collect();
        assert_eq!(widths, [200, 420, 210]);
        assert_eq!(
            snap.layout,
            PageLayout { facing: true, binding: Side::Right, start_side: Side::Left }
        );
        let page = snap.page;
        assert_eq!((page.width, page.height, page.dpi), (200, 300, 100));
        assert_eq!(page.color_mode, CanvasColorMode::Monochrome);
        assert_eq!(page.background_color, "#ff8000");
        let guides = page.guides.unwrap();
        assert!((guides.trim_width_mm - 40.0).abs() < 1e-9 && (guides.bleed_mm - 5.0).abs() < 1e-9);
        assert!((guides.inner_height_mm - 50.0).abs() < 1e-9);
    }

    #[test]
    fn reads_other_layouts_and_drops_print_sizes_that_do_not_fit() {
        let read = |settings: &str| {
            parse_clip_work(&work_file(settings, &[(2, 0, 0, ".:a.clip")])).unwrap()
        };
        let scroll = read("ComicBindPosition = 0, ComicStartPage = 1, DefaultPageUseCropFrame = 0");
        assert_eq!(
            layout(&scroll),
            PageLayout { facing: false, binding: Side::Left, start_side: Side::Right }
        );
        assert!(layout(&read("ComicShowStyle = 1")).facing);
        assert!(read("DefaultPageCropWidth = 45").guides.is_none());
        assert!(read("DefaultPageCropInnerWidth = 41").guides.is_none());
        assert_eq!(read("DefaultPageUsePaper = 0").paper_rgb, [255; 3]);
    }

    fn read_doc(path: &str) -> Document {
        parse_ink_document(&std::fs::read(path).unwrap(), "doc", "page", 1).unwrap()
    }

    #[test]
    fn a_color_cover_stays_a_color_page_in_a_monochrome_work() {
        let tmp = TempDir::new();
        let nodes = [(2, 3, 0, ".:a.clip"), (3, 0, 0, ".:b.clip")];
        let work = work_file("DefaultPageColorType = 2", &nodes);
        let source = write_work(&tmp, work, &[("a.clip", 200), ("b.clip", 200)]);
        let cover = "CREATE TABLE Canvas(CanvasUnit, CanvasWidth, CanvasHeight, CanvasResolution,
                CanvasDefaultColorTypeIndex);
             INSERT INTO Canvas VALUES(0, 200, 300, 100, 0);";
        std::fs::write(tmp.0.join("clip/a.clip"), database(cover)).unwrap();
        let (_, imported) = run(&source, &tmp.0.join("Book.inkproj"), |_, _| {}).unwrap().unwrap();
        let modes: Vec<_> =
            imported.project.pages.iter().map(|p| read_doc(&p.path).color_mode).collect();
        assert_eq!(modes, [CanvasColorMode::Color, CanvasColorMode::Monochrome]);
        assert_eq!(imported.project.page.color_mode, CanvasColorMode::Monochrome);
    }

    #[test]
    fn pages_get_the_color_mode_of_the_work_and_keep_the_look_of_their_layers() {
        for (color_type, mode) in [
            (0, CanvasColorMode::Color),
            (1, CanvasColorMode::Grayscale),
            (2, CanvasColorMode::Monochrome),
        ] {
            let tmp = TempDir::new();
            let settings = format!("DefaultPageColorType = {color_type}");
            let source =
                write_work(&tmp, work_file(&settings, &[(2, 0, 0, ".:a.clip")]), &[("a.clip", 200)]);
            let (_, imported) = run(&source, &tmp.0.join("Book.inkproj"), |_, _| {}).unwrap().unwrap();
            let doc = read_doc(&imported.project.pages[0].path);
            assert_eq!(doc.color_mode, mode);
            assert!(!doc.layers.is_empty());
            assert!(doc.layers.iter().all(|l| l.meta.expression_color == Some(ExpressionColor::Color)));
        }
        // A layer with its own setting keeps it.
        let bytes = page_file(200);
        let mut doc =
            hydrate_assembled_document(parse_clip_with_skipped(&bytes).unwrap().0, "d", "d", 1).0;
        doc.layers[0].meta.expression_color = Some(ExpressionColor::Gray);
        apply_color_mode(&mut doc, CanvasColorMode::Monochrome);
        assert_eq!(doc.layers[0].meta.expression_color, Some(ExpressionColor::Gray));
    }

    #[test]
    fn unusable_default_pages_follow_the_first_single_page() {
        for settings in [
            "DefaultPageWidth = NULL",
            "DefaultPageHeight = 0",
            "DefaultPageHeight = 90000",
            "DefaultPageWidth = 9e999",
        ] {
            let tmp = TempDir::new();
            let nodes = [(2, 3, 1, ".:a.clip"), (3, 0, 0, ".:b.clip")];
            let source =
                write_work(&tmp, work_file(settings, &nodes), &[("a.clip", 420), ("b.clip", 210)]);
            let (_, imported) = run(&source, &tmp.0.join("Book.inkproj"), |_, _| {}).unwrap().unwrap();
            let page = imported.project.page;
            assert_eq!((page.width, page.height, page.dpi), (210, 300, 100), "{settings}");
            assert!(page.guides.is_none(), "{settings}");
        }
        // Rounded differently in the work: pages can only be combined when their size is that of the project.
        let tmp = TempDir::new();
        let nodes = [(2, 0, 0, ".:a.clip")];
        let source = write_work(&tmp, work_file("DefaultPageWidth = 51", &nodes), &[("a.clip", 200)]);
        let (_, imported) = run(&source, &tmp.0.join("Book.inkproj"), |_, _| {}).unwrap().unwrap();
        assert_eq!((imported.project.page.width, imported.project.page.height), (200, 300));
        assert!(imported.project.page.guides.is_some());
        // Without a resolution the sizes count at 300 dpi, and print sizes still fit.
        for dpi in ["0", "-1", "9e999", "NULL"] {
            let settings = format!("DefaultPageResolution = {dpi}, DefaultPageToneLine = {dpi}");
            let work = parse_clip_work(&work_file(&settings, &[(2, 0, 0, ".:a.clip")])).unwrap();
            assert_eq!((work.width, work.height, work.dpi), (600, 900, 300), "{dpi}");
            assert_eq!(work.tone_frequency, 60.0);
            assert!((work.guides.unwrap().trim.0 - 40.0).abs() < 1e-9);
        }
    }

    #[test]
    fn a_canceled_import_leaves_nothing_behind() {
        let tmp = TempDir::new();
        let nodes = [(2, 3, 0, ".:a.clip"), (3, 0, 0, ".:b.clip")];
        let work = work_file("ComicStartPage = 0", &nodes);
        let source = write_work(&tmp, work, &[("a.clip", 200), ("b.clip", 200)]);
        let target = tmp.0.join("Book.inkproj");
        let canceled = AtomicBool::new(false);
        let result = import(&source, &target, &canceled, |done, _| {
            if done == 1 {
                // The first page is on disk by now.
                assert_eq!(std::fs::read_dir(tmp.0.join("Book/pages")).unwrap().count(), 1);
                canceled.store(true, Ordering::Release);
            }
        });
        assert!(result.unwrap().is_none());
        assert!(!tmp.0.join("Book").exists());
    }

    #[test]
    fn refuses_pages_outside_the_folder_and_damaged_lists() {
        for link in ["", "a.clip", ".:sub:a.clip", ".:../a.clip", ".:..\\a.clip", "C:a.clip", ".:a.png"] {
            assert!(parse_clip_work(&work_file("ComicStartPage = 0", &[(2, 0, 0, link)])).is_err(), "{link}");
        }
        let looped = [(2, 3, 0, ".:a.clip"), (3, 2, 0, ".:b.clip")];
        assert!(parse_clip_work(&work_file("ComicStartPage = 0", &looped)).is_err());
        let open_end = [(2, 9, 0, ".:a.clip")];
        assert!(parse_clip_work(&work_file("ComicStartPage = 0", &open_end)).is_err());
        assert!(parse_clip_work(b"no database").is_err());
        assert!(parse_clip_work(&page_file(10)).is_err());
    }

    #[test]
    fn a_failed_import_leaves_nothing_behind() {
        let tmp = TempDir::new();
        let nodes = [(2, 3, 0, ".:a.clip"), (3, 0, 0, ".:b.clip")];
        let source = write_work(&tmp, work_file("ComicStartPage = 0", &nodes), &[("a.clip", 200)]);
        let target = tmp.0.join("Book.inkproj");
        let missing = run(&source, &target, |_, _| {}).unwrap_err();
        assert!(missing.contains("b.clip"), "{missing}");
        std::fs::write(tmp.0.join("clip/b.clip"), "damaged").unwrap();
        let damaged = run(&source, &target, |_, _| {}).unwrap_err();
        assert!(damaged.contains("b.clip"), "{damaged}");
        assert!(!tmp.0.join("Book").exists());

        // A work without pages
        std::fs::write(&source, work_file("ComicStartPage = 0", &[])).unwrap();
        assert!(run(&source, &target, |_, _| {}).is_err());
        assert!(!tmp.0.join("Book").exists());
    }

    #[test]
    fn work_files_pass_the_checks_for_opening() {
        let tmp = TempDir::new();
        let source = write_work(&tmp, work_file("ComicShowStyle = 0", &[(2, 0, 0, ".:a.clip")]), &[]);
        let allowed = [std::fs::canonicalize(&tmp.0).unwrap()];
        let read = tauri::async_runtime::block_on(crate::validate_read_path(
            source.to_str().unwrap(),
            &allowed,
        ));
        assert_eq!(read.map(|(path, _)| path), Ok(std::fs::canonicalize(&source).unwrap()));
        assert!(crate::file_open::OPENABLE_LAUNCH_EXTS.contains(&CLIP_WORK_EXT));
    }

    /// Imports a real work: `INK_TEST_CMC=<file> cargo test ... -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn imports_a_real_work() {
        let source = PathBuf::from(std::env::var("INK_TEST_CMC").expect("INK_TEST_CMC is not set"));
        let tmp = TempDir::new();
        let start = std::time::Instant::now();
        let (path, imported) =
            run(&source, &tmp.0.join("Real.inkproj"), |_, _| {}).unwrap().unwrap();
        println!("{} pages: {:?}", imported.project.pages.len(), start.elapsed());
        println!("{:?} {:?}", imported.project.layout, imported.project.page);
        for page in &project::open(&path).unwrap().pages {
            let bytes = std::fs::read(&page.path).unwrap();
            let doc = parse_ink_document(&bytes, "doc", "page", 1).unwrap();
            println!("{:?} {:?} {} layers, {} bytes", doc.dimensions, doc.color_mode, doc.layers.len(), bytes.len());
            if let Ok(dir) = std::env::var("INK_TEST_PREVIEWS") {
                let png = ink_engine::io::extract_ink_preview(&bytes).unwrap();
                let name = Path::new(&page.path).file_stem().unwrap().to_string_lossy().into_owned();
                std::fs::write(Path::new(&dir).join(format!("{name}.png")), png).unwrap();
            }
        }
    }
}
