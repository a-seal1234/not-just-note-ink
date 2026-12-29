//! Batch export of comic project pages: image files in a new folder, one CBZ or one PDF.
//!
//! Pages are read, rendered and written one at a time. A failed or canceled export leaves
//! nothing behind, and an existing file is replaced only when the new one is complete.

use crate::project::{
    export_pages, is_regular_file, ExportPage, ExportPages, NumberEdge, PrintGuides, Side,
    MM_PER_INCH,
};
use crate::{file_open::normalize_display_path, native_engine, wic_codec};
use flate2::{write::ZlibEncoder, Compression};
use ink_engine::{
    io::parse_ink_document, tiles::RectI32, CanvasColorMode, CanvasDimensions, Document,
    FlattenOptions,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub const PROGRESS_EVENT: &str = "project-export-progress";
const POINTS_PER_INCH: f64 = 72.0;

static RUNNING: Mutex<()> = Mutex::new(());
static CANCELED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Container {
    Images,
    Cbz,
    Pdf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ImageType {
    /// Lossless.
    Png,
    Jpeg,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Crop {
    Paper,
    /// Trim size plus bleed.
    Bleed,
    Trim,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
    pub container: Container,
    pub image: ImageType,
    /// JPEG quality from 0 to 1.
    pub quality: f32,
    pub crop: Crop,
}

impl ExportOptions {
    fn image_extension(&self) -> &'static str {
        match self.image {
            ImageType::Png => "png",
            ImageType::Jpeg => "jpg",
        }
    }

    /// Extension of the file chosen in the save dialog.
    pub fn extension(&self) -> &'static str {
        match self.container {
            Container::Images => self.image_extension(),
            Container::Cbz => "cbz",
            Container::Pdf => "pdf",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct ExportProgress {
    pub done: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StampAlign {
    Left,
    Center,
    Right,
}

/// The page number of one page, drawn by the app window, which has the fonts.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NumberStamp {
    /// Page id.
    pub id: String,
    /// PNG file with transparency.
    pub png: Vec<u8>,
    /// Resolution the image was drawn for.
    pub dpi: u32,
    /// The half of a spread the number belongs to.
    #[serde(default)]
    pub half: Option<Side>,
    pub align: StampAlign,
    pub edge: NumberEdge,
    pub margin_x_mm: f64,
    pub margin_y_mm: f64,
}

/// A rendered page: opaque RGBA8 pixels.
struct PageImage {
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/// Stops the running export before its next page.
pub fn cancel() {
    CANCELED.store(true, Ordering::Release);
}

/// Exports with the GPU renderer. Returns the path written, or nothing when canceled.
pub fn run(
    project_path: &Path,
    ids: &[String],
    target: &Path,
    options: &ExportOptions,
    stamps: &[NumberStamp],
    progress: impl FnMut(usize, usize),
) -> Result<Option<String>, String> {
    let _running = match RUNNING.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => {
            return Err("Another export is still running".to_string())
        }
    };
    CANCELED.store(false, Ordering::Release);
    let render = |doc: Document, region: RectI32| {
        native_engine::render_snapshot_flattened(Arc::new(doc), page_options(region))
    };
    let written = export(project_path, ids, target, options, stamps, &CANCELED, render, progress)?;
    Ok(written.map(|p| normalize_display_path(&p)))
}

/// Whether only some of the layers show at a time. The app window decides which ones; here all
/// of them would be drawn on top of each other. A new timeline has a single cel.
fn has_alternating_layers(doc: &Document) -> bool {
    let entry = |key: &str| doc.animation_timeline.as_ref().and_then(|t| t.get(key));
    let other = entry("otherTracks").and_then(|t| t.as_array()).into_iter().flatten();
    let cels = entry("cels")
        .into_iter()
        .chain(other.filter_map(|track| track.get("cels")))
        .filter_map(|c| c.as_object())
        .flat_map(|c| c.values());
    let has_symbols = entry("symbols").and_then(|s| s.as_array()).is_some_and(|s| !s.is_empty());
    has_symbols || cels.filter_map(|id| id.as_str()).collect::<HashSet<_>>().len() > 1
}

fn page_options(region: RectI32) -> FlattenOptions {
    FlattenOptions { region: Some(region), fill_white_background: true, ..Default::default() }
}

#[allow(clippy::too_many_arguments)]
fn export(
    project_path: &Path,
    ids: &[String],
    target: &Path,
    options: &ExportOptions,
    stamps: &[NumberStamp],
    canceled: &AtomicBool,
    render: impl Fn(Document, RectI32) -> Result<(u32, u32, Vec<u8>), String>,
    mut progress: impl FnMut(usize, usize),
) -> Result<Option<PathBuf>, String> {
    let ExportPages { binding, guides, total, pages } = export_pages(project_path, ids)?;
    // "3", or "3-4" for a spread
    let label = |page: &ExportPage, digits: usize| {
        let ExportPage { number, spread, .. } = *page;
        let last = if spread { format!("-{:0digits$}", number + 1) } else { String::new() };
        format!("{number:0digits$}{last}")
    };
    if let Some(page) = pages.iter().find(|p| !is_regular_file(&p.path)) {
        return Err(format!("The file of page {} is missing", label(page, 1)));
    }
    let digits = total.to_string().len().max(3);
    let mut output = Output::create(target, options, binding)?;

    progress(0, pages.len());
    for (done, page) in pages.iter().enumerate() {
        if canceled.load(Ordering::Acquire) {
            return Ok(None);
        }
        (|| {
            let bytes = std::fs::read(&page.path).map_err(|e| format!("Failed to read the file: {e}"))?;
            // Its own id keeps the page apart from an open document in the GPU caches.
            let id = format!("project-export-{}", page.number);
            let doc = parse_ink_document(&bytes, id, "page", 1)?;
            drop(bytes);
            if has_alternating_layers(&doc) {
                return Err("The page is animated and cannot be exported".to_string());
            }
            let dims = doc.dimensions;
            let hard_edges = doc.color_mode == CanvasColorMode::Monochrome;
            let area = crop_rect(&dims, page.spread, guides.as_ref(), options.crop)?;
            let (width, height, mut rgba) = render(doc, area)?;
            if (width, height) != (area.width, area.height) {
                return Err("The page was rendered at the wrong size".to_string());
            }
            for stamp in stamps.iter().filter(|s| s.id == page.id) {
                draw_stamp(&mut rgba, &area, stamp, &dims, guides.as_ref(), hard_edges)?;
            }
            let boxes = guides.as_ref().map(|g| PrintBoxes::new(&dims, page.spread, g, &area));
            output.add_page(
                &label(page, digits),
                &PageImage { width, height, rgba },
                dims.dpi.max(1),
                boxes.as_ref(),
                options,
            )
        })()
        .map_err(|e: String| format!("Page {}: {e}", label(page, 1)))?;
        progress(done + 1, pages.len());
    }
    if canceled.load(Ordering::Acquire) {
        return Ok(None);
    }
    output.finish(target).map(Some)
}

/// Rectangle of a size in millimetres centered on the page, cut to whole pixels of the page. In a
/// spread it reaches from the outer edge on one page to the outer edge on the other.
fn centered_rect(dims: &CanvasDimensions, spread: bool, width_mm: f64, height_mm: f64) -> RectI32 {
    let span = |mm: f64, full: u32| {
        let size = (mm * dims.dpi as f64 / MM_PER_INCH).round().clamp(0.0, full as f64) as u32;
        (((full - size) / 2) as i32, size)
    };
    let other_page = if spread { dims.width / 2 } else { 0 };
    let (x, width) = span(width_mm, dims.width - other_page);
    let (y, height) = span(height_mm, dims.height);
    RectI32::new(x, y, width + other_page, height)
}

fn bleed_rect(dims: &CanvasDimensions, spread: bool, g: &PrintGuides) -> RectI32 {
    let (width, height) = (g.trim_width_mm + 2.0 * g.bleed_mm, g.trim_height_mm + 2.0 * g.bleed_mm);
    centered_rect(dims, spread, width, height)
}

fn trim_rect(dims: &CanvasDimensions, spread: bool, g: &PrintGuides) -> RectI32 {
    centered_rect(dims, spread, g.trim_width_mm, g.trim_height_mm)
}

fn crop_rect(
    dims: &CanvasDimensions,
    spread: bool,
    guides: Option<&PrintGuides>,
    crop: Crop,
) -> Result<RectI32, String> {
    let guides = || guides.ok_or_else(|| "The project has no print sizes to crop to".to_string());
    let rect = match crop {
        Crop::Paper => RectI32::new(0, 0, dims.width, dims.height),
        Crop::Bleed => bleed_rect(dims, spread, guides()?),
        Crop::Trim => trim_rect(dims, spread, guides()?),
    };
    if rect.is_empty() {
        return Err("The crop area is empty".to_string());
    }
    Ok(rect)
}

/// Draws a page number at its distance from the trim edge, or from the paper edge without guides.
/// `placeNumber` in src/utils/pageNumbers.ts does the same for the overlay.
fn draw_stamp(
    rgba: &mut [u8],
    area: &RectI32,
    stamp: &NumberStamp,
    dims: &CanvasDimensions,
    guides: Option<&PrintGuides>,
    hard_edges: bool,
) -> Result<(), String> {
    let (sw, sh, pixels) = wic_codec::decode_image_rgba8(&stamp.png)?;
    if sw == 0 || sh == 0 || stamp.dpi == 0 || pixels.len() != sw as usize * sh as usize * 4 {
        return Err("The page number image is invalid".to_string());
    }
    // A page can have another resolution than the project.
    let scale = dims.dpi.max(1) as f64 / stamp.dpi as f64;
    let size = |v: u32| (v as f64 * scale).round().max(1.0);
    let (w, h) = (size(sw), size(sh));
    let px = |mm: f64| mm * dims.dpi as f64 / MM_PER_INCH;
    let width = if stamp.half.is_some() { dims.width / 2 } else { dims.width };
    let page = CanvasDimensions { width, ..*dims };
    let mut sheet =
        guides.map_or(RectI32::new(0, 0, width, dims.height), |g| trim_rect(&page, false, g));
    if stamp.half == Some(Side::Right) {
        sheet.x += (dims.width - width) as i32;
    }
    let (left, top) = (sheet.x as f64, sheet.y as f64);
    let (right, bottom) = (left + sheet.width as f64, top + sheet.height as f64);
    let x = match stamp.align {
        StampAlign::Left => left + px(stamp.margin_x_mm),
        StampAlign::Center => (left + right - w) / 2.0,
        StampAlign::Right => right - px(stamp.margin_x_mm) - w,
    };
    let y = match stamp.edge {
        NumberEdge::Top => top + px(stamp.margin_y_mm),
        NumberEdge::Bottom => bottom - px(stamp.margin_y_mm) - h,
    };
    let (x, y) = (x.round() as i32, y.round() as i32);

    // Source pixels covered by one target pixel
    let span = |at: i32, target: f64, source: u32| {
        let step = source as f64 / target;
        let from = ((at as f64 * step) as u32).min(source - 1);
        let to = (((at + 1) as f64 * step).round() as u32).clamp(from + 1, source);
        from..to
    };
    let visible = RectI32::new(x, y, w as u32, h as u32).intersect(*area);
    for page_y in visible.y..visible.y + visible.height as i32 {
        let rows = span(page_y - y, h, sh);
        for page_x in visible.x..visible.x + visible.width as i32 {
            let (mut sum, mut alpha, mut count) = ([0u32; 3], 0u32, 0u32);
            for sy in rows.clone() {
                for sx in span(page_x - x, w, sw) {
                    let p = &pixels[(sy as usize * sw as usize + sx as usize) * 4..][..4];
                    for (total, value) in sum.iter_mut().zip(p) {
                        *total += *value as u32 * p[3] as u32;
                    }
                    alpha += p[3] as u32;
                    count += 1;
                }
            }
            if alpha == 0 {
                continue;
            }
            let mut color = sum.map(|c| (c + alpha / 2) / alpha);
            let mut cover = (alpha + count / 2) / count;
            // Monochrome pages stay free of gray edge pixels.
            if hard_edges {
                color = color.map(|c| if c >= 128 { 255 } else { 0 });
                cover = if cover >= 128 { 255 } else { 0 };
            }
            let at = (page_y - area.y) as usize * area.width as usize + (page_x - area.x) as usize;
            for (under, over) in rgba[at * 4..][..3].iter_mut().zip(color) {
                *under = ((over * cover + *under as u32 * (255 - cover) + 127) / 255) as u8;
            }
        }
    }
    Ok(())
}

/// Bleed and trim area inside the exported area, in its pixels.
struct PrintBoxes {
    bleed: RectI32,
    trim: RectI32,
}

impl PrintBoxes {
    fn new(dims: &CanvasDimensions, spread: bool, guides: &PrintGuides, area: &RectI32) -> Self {
        let inside = |r: RectI32| {
            let r = r.intersect(*area);
            RectI32::new(r.x - area.x, r.y - area.y, r.width, r.height)
        };
        Self {
            bleed: inside(bleed_rect(dims, spread, guides)),
            trim: inside(trim_rect(dims, spread, guides)),
        }
    }
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

enum Output {
    Images(ImageFolder),
    Cbz(CbzWriter),
    Pdf(PdfWriter),
}

impl Output {
    fn create(target: &Path, options: &ExportOptions, binding: Side) -> Result<Self, String> {
        Ok(match options.container {
            Container::Images => Self::Images(ImageFolder::create(target)?),
            Container::Cbz => Self::Cbz(CbzWriter { out: TempFile::create(target)?, entries: Vec::new() }),
            Container::Pdf => Self::Pdf(PdfWriter::create(target, binding)?),
        })
    }

    fn add_page(
        &mut self,
        number: &str,
        page: &PageImage,
        dpi: u32,
        boxes: Option<&PrintBoxes>,
        options: &ExportOptions,
    ) -> Result<(), String> {
        let ext = options.image_extension();
        let encode =
            || wic_codec::encode_image_rgba8(page.width, page.height, &page.rgba, ext, options.quality);
        match self {
            Self::Images(folder) => folder.add(&format!("{number}.{ext}"), &encode()?),
            Self::Cbz(cbz) => cbz.add(&format!("{number}.{ext}"), &encode()?),
            Self::Pdf(pdf) => {
                let image = match options.image {
                    ImageType::Jpeg => PdfImage { filter: "DCTDecode", gray: false, data: encode()? },
                    ImageType::Png => PdfImage::lossless(page)?,
                };
                pdf.add(page, &image, dpi, boxes)
            }
        }
    }

    fn finish(self, target: &Path) -> Result<PathBuf, String> {
        match self {
            Self::Images(folder) => Ok(folder.finish()),
            Self::Cbz(cbz) => cbz.finish(target),
            Self::Pdf(pdf) => pdf.finish(target),
        }
    }
}

/// New folder named after the chosen file. Removed again unless finished.
struct ImageFolder {
    dir: PathBuf,
    stem: String,
    files: Vec<PathBuf>,
    finished: bool,
}

impl ImageFolder {
    fn create(target: &Path) -> Result<Self, String> {
        let stem = target
            .file_stem()
            .map(|s| s.to_string_lossy().trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "The file name is missing".to_string())?;
        let dir = target.with_file_name(&stem);
        std::fs::create_dir(&dir).map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                format!("\"{stem}\" already exists there. Choose another name")
            } else {
                format!("Failed to create the folder: {e}")
            }
        })?;
        Ok(Self { dir, stem, files: Vec::new(), finished: false })
    }

    fn add(&mut self, name: &str, bytes: &[u8]) -> Result<(), String> {
        let path = self.dir.join(format!("{}_{name}", self.stem));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| format!("Failed to create the image file: {e}"))?;
        self.files.push(path);
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(|e| format!("Failed to write the image file: {e}"))
    }

    fn finish(mut self) -> PathBuf {
        self.finished = true;
        std::mem::take(&mut self.dir)
    }
}

impl Drop for ImageFolder {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        for file in &self.files {
            let _ = std::fs::remove_file(file);
        }
        let _ = std::fs::remove_dir(&self.dir);
    }
}

/// File written next to its target and moved over it at the end. Removed again unless finished.
struct TempFile {
    path: PathBuf,
    file: Option<BufWriter<File>>,
    len: u64,
}

impl TempFile {
    fn create(target: &Path) -> Result<Self, String> {
        let mut id = [0u8; 8];
        getrandom::getrandom(&mut id).map_err(|e| format!("Failed to name the export file: {e}"))?;
        let path = target.with_file_name(format!(".inkstudio_export_{}.tmp", hex::encode(id)));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| format!("Failed to create the export file: {e}"))?;
        Ok(Self { path, file: Some(BufWriter::new(file)), len: 0 })
    }

    fn write(&mut self, bytes: &[u8]) -> Result<(), String> {
        let file = self.file.as_mut().ok_or("The export file is closed")?;
        file.write_all(bytes).map_err(|e| format!("Failed to write the export file: {e}"))?;
        self.len += bytes.len() as u64;
        Ok(())
    }

    fn finish(mut self, target: &Path) -> Result<PathBuf, String> {
        let file = self.file.take().ok_or("The export file is closed")?;
        file.into_inner()
            .map_err(|e| e.into_error())
            .and_then(|f| f.sync_all())
            .and_then(|()| std::fs::rename(&self.path, target))
            .map_err(|e| format!("Failed to save the export file: {e}"))?;
        Ok(target.to_path_buf())
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        // After a successful rename nothing is left at this path.
        self.file = None;
        let _ = std::fs::remove_file(&self.path);
    }
}

// ---------------------------------------------------------------------------
// CBZ: a ZIP of already compressed images, so entries are only stored
// ---------------------------------------------------------------------------

struct ZipEntry {
    name: String,
    crc: u32,
    size: u32,
    offset: u32,
}

struct CbzWriter {
    out: TempFile,
    entries: Vec<ZipEntry>,
}

impl CbzWriter {
    /// Fields shared by the local and the central header, from "version needed" to "extra length".
    fn header_fields(entry: &ZipEntry) -> Vec<u8> {
        let mut h = Vec::with_capacity(26);
        for v in [20u16, 0, 0, 0, 0x21] {
            // Version 2.0, no flags, stored, 1980-01-01 00:00
            h.extend_from_slice(&v.to_le_bytes());
        }
        for v in [entry.crc, entry.size, entry.size] {
            h.extend_from_slice(&v.to_le_bytes());
        }
        h.extend_from_slice(&(entry.name.len() as u16).to_le_bytes());
        h.extend_from_slice(&0u16.to_le_bytes());
        h
    }

    fn offset(&self) -> Result<u32, String> {
        u32::try_from(self.out.len)
            .map_err(|_| "A CBZ file cannot be larger than 4 GB. Export fewer pages or use JPEG".to_string())
    }

    fn add(&mut self, name: &str, bytes: &[u8]) -> Result<(), String> {
        let entry = ZipEntry {
            name: name.to_string(),
            crc: crc32fast::hash(bytes),
            size: u32::try_from(bytes.len()).map_err(|_| "The image is too large".to_string())?,
            offset: self.offset()?,
        };
        self.out.write(b"PK\x03\x04")?;
        self.out.write(&Self::header_fields(&entry))?;
        self.out.write(entry.name.as_bytes())?;
        self.out.write(bytes)?;
        self.entries.push(entry);
        Ok(())
    }

    fn finish(mut self, target: &Path) -> Result<PathBuf, String> {
        let start = self.offset()?;
        for entry in std::mem::take(&mut self.entries) {
            self.out.write(b"PK\x01\x02\x14\x00")?;
            self.out.write(&Self::header_fields(&entry))?;
            // No comment, disk 0, no attributes
            self.out.write(&[0u8; 10])?;
            self.out.write(&entry.offset.to_le_bytes())?;
            self.out.write(entry.name.as_bytes())?;
            self.entries.push(entry);
        }
        let size = self.offset()? - start;
        let count = (self.entries.len() as u16).to_le_bytes();
        self.out.write(b"PK\x05\x06\0\0\0\0")?;
        self.out.write(&count)?;
        self.out.write(&count)?;
        self.out.write(&size.to_le_bytes())?;
        self.out.write(&start.to_le_bytes())?;
        self.out.write(&[0, 0])?;
        self.out.finish(target)
    }
}

// ---------------------------------------------------------------------------
// PDF: one image per page at its print size
// ---------------------------------------------------------------------------

struct PdfImage {
    filter: &'static str,
    gray: bool,
    data: Vec<u8>,
}

impl PdfImage {
    fn lossless(page: &PageImage) -> Result<Self, String> {
        let pixels = page.rgba.chunks_exact(4);
        let gray = pixels.clone().all(|p| p[0] == p[1] && p[1] == p[2]);
        let channels = if gray { 1 } else { 3 };
        let raw: Vec<u8> = pixels.flat_map(|p| p[..channels].iter().copied()).collect();
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::new(4));
        encoder
            .write_all(&raw)
            .and_then(|()| encoder.finish())
            .map(|data| Self { filter: "FlateDecode", gray, data })
            .map_err(|e| format!("Failed to compress the page: {e}"))
    }
}

struct PdfWriter {
    out: TempFile,
    /// File offset of each object, by object number minus one.
    offsets: Vec<u64>,
    pages: Vec<usize>,
    binding: Side,
}

const PDF_CATALOG: usize = 1;
const PDF_PAGES: usize = 2;

impl PdfWriter {
    fn create(target: &Path, binding: Side) -> Result<Self, String> {
        let mut out = TempFile::create(target)?;
        // The comment marks the file as binary.
        out.write(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n")?;
        Ok(Self { out, offsets: vec![0; PDF_PAGES], pages: Vec::new(), binding })
    }

    fn object(&mut self, number: usize, body: &str, stream: Option<&[u8]>) -> Result<(), String> {
        if self.offsets.len() < number {
            self.offsets.resize(number, 0);
        }
        self.offsets[number - 1] = self.out.len;
        self.out.write(format!("{number} 0 obj\n{body}\n").as_bytes())?;
        if let Some(bytes) = stream {
            self.out.write(b"stream\n")?;
            self.out.write(bytes)?;
            self.out.write(b"\nendstream\n")?;
        }
        self.out.write(b"endobj\n")
    }

    fn add(
        &mut self,
        page: &PageImage,
        image: &PdfImage,
        dpi: u32,
        boxes: Option<&PrintBoxes>,
    ) -> Result<(), String> {
        let pt = |px: f64| px * POINTS_PER_INCH / dpi as f64;
        let (w, h) = (pt(page.width as f64), pt(page.height as f64));
        // PDF counts from the bottom left.
        let print_box = |name: &str, r: &RectI32| {
            let (x, y) = (r.x as f64, page.height as f64 - r.y as f64);
            let (right, bottom) = (x + r.width as f64, y - r.height as f64);
            format!(" /{name} [{:.4} {:.4} {:.4} {:.4}]", pt(x), pt(bottom), pt(right), pt(y))
        };
        let boxes = boxes.map_or(String::new(), |b| {
            print_box("BleedBox", &b.bleed) + &print_box("TrimBox", &b.trim)
        });

        let number = self.offsets.len() + 1;
        let (content, xobject) = (number + 1, number + 2);
        self.object(
            number,
            &format!(
                "<< /Type /Page /Parent {PDF_PAGES} 0 R /MediaBox [0 0 {w:.4} {h:.4}]{boxes} \
                 /Resources << /XObject << /P {xobject} 0 R >> >> /Contents {content} 0 R >>"
            ),
            None,
        )?;
        let draw = format!("q {w:.4} 0 0 {h:.4} 0 0 cm /P Do Q");
        self.object(content, &format!("<< /Length {} >>", draw.len()), Some(draw.as_bytes()))?;
        self.object(
            xobject,
            &format!(
                "<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /{} \
                 /BitsPerComponent 8 /Filter /{} /Length {} >>",
                page.width,
                page.height,
                if image.gray { "DeviceGray" } else { "DeviceRGB" },
                image.filter,
                image.data.len()
            ),
            Some(&image.data),
        )?;
        self.pages.push(number);
        Ok(())
    }

    fn finish(mut self, target: &Path) -> Result<PathBuf, String> {
        let direction = match self.binding {
            Side::Left => "L2R",
            Side::Right => "R2L",
        };
        self.object(
            PDF_CATALOG,
            &format!(
                "<< /Type /Catalog /Pages {PDF_PAGES} 0 R \
                 /ViewerPreferences << /Direction /{direction} >> >>"
            ),
            None,
        )?;
        let kids: String = self.pages.iter().map(|n| format!("{n} 0 R ")).collect();
        let count = self.pages.len();
        self.object(PDF_PAGES, &format!("<< /Type /Pages /Kids [{kids}] /Count {count} >>"), None)?;

        let start = self.out.len;
        let size = self.offsets.len() + 1;
        let mut tail = format!("xref\n0 {size}\n0000000000 65535 f \n");
        for offset in &self.offsets {
            tail += &format!("{offset:010} 00000 n \n");
        }
        tail += &format!(
            "trailer\n<< /Size {size} /Root {PDF_CATALOG} 0 R >>\nstartxref\n{start}\n%%EOF\n"
        );
        self.out.write(tail.as_bytes())?;
        self.out.finish(target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::tests::{ids, make, TempDir};
    use crate::project::{combine_pages, open, ProjectSnapshot};
    use std::process::Command;

    fn options(container: Container, image: ImageType, crop: Crop) -> ExportOptions {
        ExportOptions { container, image, quality: 0.9, crop }
    }

    /// Stands in for the GPU: the left half of the area is red, the right half blue.
    fn paint(_doc: Document, area: RectI32) -> Result<(u32, u32, Vec<u8>), String> {
        let row = (0..area.width)
            .flat_map(|x| if x < area.width / 2 { [255, 0, 0, 255] } else { [0, 0, 255, 255] });
        let row: Vec<u8> = row.collect();
        Ok((area.width, area.height, row.repeat(area.height as usize)))
    }

    fn export_to(
        project: &Path,
        ids: &[String],
        target: &Path,
        options: &ExportOptions,
    ) -> Result<Option<PathBuf>, String> {
        export(project, ids, target, options, &[], &AtomicBool::new(false), paint, |_, _| {})
    }

    fn project(count: usize) -> (TempDir, PathBuf, ProjectSnapshot) {
        let tmp = TempDir::new();
        let (path, snap) = make(&tmp, count);
        (tmp, path, snap)
    }

    fn names(dir: &Path) -> Vec<String> {
        let entries = std::fs::read_dir(dir).unwrap();
        let mut names: Vec<_> =
            entries.map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    /// Output of a system tool, or nothing when it is not installed.
    fn tool(name: &str, args: &[&Path]) -> Option<String> {
        let out = Command::new(name).args(args).output().ok()?;
        assert!(out.status.success(), "{name}: {}", String::from_utf8_lossy(&out.stderr));
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    fn contains(bytes: &[u8], text: &str) -> bool {
        bytes.windows(text.len()).any(|w| w == text.as_bytes())
    }

    #[test]
    fn accepts_the_options_sent_by_the_dialog() {
        let parsed: ExportOptions =
            serde_json::from_str(r#"{"container":"cbz","image":"jpeg","quality":0.9,"crop":"bleed"}"#)
                .unwrap();
        assert_eq!(parsed, options(Container::Cbz, ImageType::Jpeg, Crop::Bleed));
        assert_eq!(parsed.extension(), "cbz");
        assert_eq!(options(Container::Images, ImageType::Jpeg, Crop::Paper).extension(), "jpg");
    }

    #[test]
    fn crops_to_the_print_sizes_around_the_page_center() {
        let guides = PrintGuides {
            trim_width_mm: 25.4,
            trim_height_mm: 50.8,
            bleed_mm: 2.54,
            inner_width_mm: 10.0,
            inner_height_mm: 10.0,
        };
        let dims = CanvasDimensions { width: 200, height: 300, dpi: 100 };
        let crop = |c| crop_rect(&dims, false, Some(&guides), c).unwrap();
        assert_eq!(crop(Crop::Paper), RectI32::new(0, 0, 200, 300));
        assert_eq!(crop(Crop::Bleed), RectI32::new(40, 40, 120, 220));
        assert_eq!(crop(Crop::Trim), RectI32::new(50, 50, 100, 200));

        // A page smaller than its print sizes is exported whole.
        let small = CanvasDimensions { width: 60, height: 80, dpi: 100 };
        assert_eq!(crop_rect(&small, false, Some(&guides), Crop::Trim).unwrap(), RectI32::new(0, 0, 60, 80));
        assert!(crop_rect(&dims, false, None, Crop::Trim).is_err());
        assert!(crop_rect(&dims, false, None, Crop::Paper).is_ok());

        // A spread keeps everything between the outer edges of its two pages.
        let dims = CanvasDimensions { width: 400, ..dims };
        let crop = |c| crop_rect(&dims, true, Some(&guides), c).unwrap();
        assert_eq!(crop(Crop::Paper), RectI32::new(0, 0, 400, 300));
        assert_eq!(crop(Crop::Bleed), RectI32::new(40, 40, 320, 220));
        assert_eq!(crop(Crop::Trim), RectI32::new(50, 50, 300, 200));
    }

    #[test]
    fn writes_images_named_by_page_number_into_a_new_folder() {
        let (tmp, path, snap) = project(3);
        let chosen = [ids(&snap)[2].clone(), ids(&snap)[1].clone()];
        let target = tmp.0.join("Out.png");
        let png = options(Container::Images, ImageType::Png, Crop::Trim);
        let steps = Mutex::new(Vec::new());
        let written = export(&path, &chosen, &target, &png, &[], &AtomicBool::new(false), paint, |d, t| {
            steps.lock().unwrap().push((d, t))
        });
        let dir = written.unwrap().unwrap();
        assert_eq!(dir, tmp.0.join("Out"));
        assert_eq!(names(&dir), ["Out_002.png", "Out_003.png"]);
        assert_eq!(*steps.lock().unwrap(), [(0, 2), (1, 2), (2, 2)]);

        // 120 x 180 mm at 72 dpi
        let bytes = std::fs::read(dir.join("Out_002.png")).unwrap();
        let (w, h, rgba) = wic_codec::decode_image_rgba8(&bytes).unwrap();
        assert_eq!((w, h), (340, 510));
        assert_eq!(rgba[..4], [255, 0, 0, 255]);

        // The folder exists now: nothing in it may change.
        let err = export_to(&path, &chosen, &target, &png).unwrap_err();
        assert!(err.contains("already exists"), "{err}");
        assert_eq!(names(&dir).len(), 2);
    }

    #[test]
    fn a_spread_counts_as_two_pages() {
        let (tmp, path, snap) = project(4);
        let snap = combine_pages(&path, &ids(&snap)[1]).unwrap();
        let png = options(Container::Images, ImageType::Png, Crop::Trim);
        let dir = export_to(&path, &ids(&snap), &tmp.0.join("Out.png"), &png).unwrap().unwrap();
        assert_eq!(names(&dir), ["Out_001.png", "Out_002-003.png", "Out_004.png"]);
        let size = |name: &str| {
            let bytes = std::fs::read(dir.join(name)).unwrap();
            let (w, h, _) = wic_codec::decode_image_rgba8(&bytes).unwrap();
            (w, h)
        };
        let spread = std::fs::read(&snap.pages[1].path).unwrap();
        let paper = parse_ink_document(&spread, "s", "s", 1).unwrap().dimensions.width;
        assert_eq!(size("Out_001.png"), (340, 510));
        assert_eq!(size("Out_002-003.png"), (paper / 2 + 340, 510));

        std::fs::remove_file(&snap.pages[1].path).unwrap();
        let err = export_to(&path, &ids(&snap), &tmp.0.join("Two.png"), &png).unwrap_err();
        assert_eq!(err, "The file of page 2-3 is missing");
    }

    #[test]
    fn writes_a_cbz_other_programs_can_read() {
        let (tmp, path, snap) = project(2);
        let target = tmp.0.join("Out.cbz");
        std::fs::write(&target, "old").unwrap();
        let jpeg = options(Container::Cbz, ImageType::Jpeg, Crop::Paper);
        assert_eq!(export_to(&path, &ids(&snap), &target, &jpeg).unwrap(), Some(target.clone()));

        let bytes = std::fs::read(&target).unwrap();
        assert!(bytes.starts_with(b"PK\x03\x04") && contains(&bytes, "001.jpg"));
        if let Some(list) = tool("unzip", &[Path::new("-t"), &target]) {
            assert!(list.contains("001.jpg") && list.contains("002.jpg"), "{list}");
            assert!(list.contains("No errors detected"), "{list}");
        }
    }

    #[test]
    fn writes_a_pdf_other_programs_can_read() {
        for image in [ImageType::Png, ImageType::Jpeg] {
            let (tmp, path, snap) = project(2);
            let target = tmp.0.join("Out.pdf");
            let pdf = options(Container::Pdf, image, Crop::Bleed);
            export_to(&path, &ids(&snap), &target, &pdf).unwrap();
            let bytes = std::fs::read(&target).unwrap();
            assert!(contains(&bytes, "/Direction /R2L"));

            // 126 x 186 mm with bleed, 120 x 180 mm trimmed; one pixel is one point
            if let Some(info) = tool("pdfinfo", &[Path::new("-box"), &target]) {
                let line = |name: &str| {
                    let line = info.lines().find(|l| l.starts_with(name)).unwrap_or_default();
                    line.split_whitespace().skip(1).collect::<Vec<_>>().join(" ")
                };
                assert_eq!(line("Pages:"), "2", "{info}");
                assert_eq!(line("MediaBox:"), "0.00 0.00 357.00 527.00", "{info}");
                assert_eq!(line("BleedBox:"), "0.00 0.00 357.00 527.00", "{info}");
                assert!(line("TrimBox:") == "9.00 8.00 349.00 518.00", "{info}");
            }
            let shot = tmp.0.join("shot");
            let args = ["-r", "72", "-png", "-singlefile"].map(Path::new);
            if tool("pdftoppm", &[&args[..], &[&target, &shot]].concat()).is_some() {
                let png = std::fs::read(shot.with_extension("png")).unwrap();
                let (w, h, rgba) = wic_codec::decode_image_rgba8(&png).unwrap();
                assert_eq!((w, h), (357, 527));
                let pixel = |x: usize| &rgba[(200 * w as usize + x) * 4..][..3];
                assert!(pixel(20)[0] > 240 && pixel(20)[2] < 15, "{:?}", pixel(20));
                assert!(pixel(340)[2] > 240 && pixel(340)[0] < 15, "{:?}", pixel(340));
            }
        }
    }

    /// A page number image: a solid black box.
    fn stamp(id: &str, dpi: u32, align: StampAlign, edge: NumberEdge) -> NumberStamp {
        let pixels = [0, 0, 0, 255].repeat(20 * 10);
        let png = wic_codec::encode_image_rgba8(20, 10, &pixels, "png", 1.0).unwrap();
        NumberStamp { id: id.to_string(), png, dpi, half: None, align, edge, margin_x_mm: 25.4, margin_y_mm: 12.7 }
    }

    /// Bounds (left, top, right, bottom) of the black pixels.
    fn black_box(width: u32, rgba: &[u8]) -> Option<(u32, u32, u32, u32)> {
        let black = rgba.chunks_exact(4).enumerate().filter(|(_, p)| p[..3] == [0, 0, 0]);
        black.map(|(i, _)| (i as u32 % width, i as u32 / width)).fold(None, |b, (x, y)| {
            let (l, t, r, d) = b.unwrap_or((x, y, x, y));
            Some((l.min(x), t.min(y), r.max(x), d.max(y)))
        })
    }

    #[test]
    fn places_page_numbers_from_the_trim_or_paper_edge() {
        let guides = PrintGuides {
            trim_width_mm: 50.8,
            trim_height_mm: 76.2,
            bleed_mm: 0.0,
            inner_width_mm: 10.0,
            inner_height_mm: 10.0,
        };
        // Trim size 200 x 300 px, 50 px inside the paper
        let dims = CanvasDimensions { width: 300, height: 400, dpi: 100 };
        let draw = |stamp: &NumberStamp, area: RectI32, guides| {
            let mut rgba = vec![255; area.width as usize * area.height as usize * 4];
            draw_stamp(&mut rgba, &area, stamp, &dims, guides, false).unwrap();
            black_box(area.width, &rgba)
        };
        use {NumberEdge::*, StampAlign::*};
        let paper = RectI32::new(0, 0, 300, 400);
        let trimmed = RectI32::new(50, 50, 200, 300);
        let guides = Some(&guides);
        assert_eq!(draw(&stamp("a", 100, Left, Top), paper, guides), Some((150, 100, 169, 109)));
        assert_eq!(draw(&stamp("a", 100, Right, Bottom), paper, guides), Some((130, 290, 149, 299)));
        assert_eq!(draw(&stamp("a", 100, Center, Bottom), paper, guides), Some((140, 290, 159, 299)));
        assert_eq!(draw(&stamp("a", 100, Left, Top), paper, None), Some((100, 50, 119, 59)));
        // The crop moves the image, not the number on the page.
        assert_eq!(draw(&stamp("a", 100, Left, Top), trimmed, guides), Some((100, 50, 119, 59)));
        // Partly and fully outside the exported area
        assert_eq!(draw(&stamp("a", 100, Left, Top), RectI32::new(160, 105, 50, 50), guides), Some((0, 0, 9, 4)));
        assert_eq!(draw(&stamp("a", 100, Left, Top), RectI32::new(0, 0, 50, 50), guides), None);
        // On the halves of a spread, each with its own trim edge
        let spread = CanvasDimensions { width: 600, ..dims };
        let half = |half, align| {
            let stamp = NumberStamp { half: Some(half), ..stamp("a", 100, align, Top) };
            let mut rgba = vec![255; 600 * 400 * 4];
            let area = RectI32::new(0, 0, 600, 400);
            draw_stamp(&mut rgba, &area, &stamp, &spread, guides, false).unwrap();
            black_box(600, &rgba)
        };
        assert_eq!(half(Side::Left, Left), Some((150, 100, 169, 109)));
        assert_eq!(half(Side::Right, Left), Some((450, 100, 469, 109)));
        assert_eq!(half(Side::Right, Center), Some((440, 100, 459, 109)));
        // Drawn for another resolution: same size on paper
        assert_eq!(draw(&stamp("a", 200, Left, Top), paper, guides), Some((150, 100, 159, 104)));
        assert_eq!(draw(&stamp("a", 50, Left, Top), paper, guides), Some((150, 100, 189, 119)));
    }

    #[test]
    fn blends_page_number_edges_except_on_monochrome_pages() {
        let dims = CanvasDimensions { width: 2, height: 1, dpi: 100 };
        let area = RectI32::new(0, 0, 2, 1);
        let png = wic_codec::encode_image_rgba8(2, 1, &[0, 0, 0, 64, 0, 0, 0, 191], "png", 1.0).unwrap();
        let stamp = NumberStamp {
            png,
            margin_x_mm: 0.0,
            margin_y_mm: 0.0,
            ..stamp("a", 100, StampAlign::Left, NumberEdge::Top)
        };
        let draw = |hard_edges| {
            let mut rgba = vec![255; 8];
            draw_stamp(&mut rgba, &area, &stamp, &dims, None, hard_edges).unwrap();
            rgba
        };
        assert_eq!(draw(false), [191, 191, 191, 255, 64, 64, 64, 255]);
        assert_eq!(draw(true), [255, 255, 255, 255, 0, 0, 0, 255]);
        let broken = NumberStamp { png: b"nope".to_vec(), ..stamp.clone() };
        assert!(draw_stamp(&mut [255; 8], &area, &broken, &dims, None, false).is_err());
    }

    #[test]
    fn exports_each_page_with_its_own_number() {
        let (tmp, path, snap) = project(3);
        let ids = ids(&snap);
        let parsed: NumberStamp = serde_json::from_str(
            r#"{"id":"x","png":[1,2],"dpi":600,"align":"center","edge":"bottom",
                "marginXMm":8,"marginYMm":7.5}"#,
        )
        .unwrap();
        assert_eq!((parsed.png.len(), parsed.align), (2, StampAlign::Center));

        // Page 1 shows no number.
        let stamps = [
            stamp(&ids[2], 72, StampAlign::Left, NumberEdge::Top),
            stamp(&ids[1], 72, StampAlign::Right, NumberEdge::Bottom),
        ];
        let png = options(Container::Images, ImageType::Png, Crop::Trim);
        let never = AtomicBool::new(false);
        let target = tmp.0.join("Out.png");
        let dir = export(&path, &ids, &target, &png, &stamps, &never, paint, |_, _| {});
        let dir = dir.unwrap().unwrap();
        let found = |name: &str| {
            let bytes = std::fs::read(dir.join(name)).unwrap();
            let (w, _, rgba) = wic_codec::decode_image_rgba8(&bytes).unwrap();
            black_box(w, &rgba)
        };
        // Trim size 340 x 510 px, 72 px from the side and 36 px from top or bottom
        assert_eq!(found("Out_001.png"), None);
        assert_eq!(found("Out_002.png"), Some((248, 464, 267, 473)));
        assert_eq!(found("Out_003.png"), Some((72, 36, 91, 45)));
    }

    #[test]
    fn refuses_animated_pages() {
        let (tmp, path, snap) = project(2);
        let set_timeline = |timeline: serde_json::Value| {
            let file = Path::new(&snap.pages[1].path);
            let bytes = std::fs::read(file).unwrap();
            let mut doc = parse_ink_document(&bytes, "p", "page", 1).unwrap();
            doc.animation_timeline = Some(timeline);
            ink_engine::io::write_ink_document_to_file(&doc, file, 1, None).unwrap();
        };
        let png = options(Container::Images, ImageType::Png, Crop::Paper);
        let export = || export_to(&path, &ids(&snap), &tmp.0.join("Out.png"), &png);
        let cels = |cels| serde_json::json!({ "fps": 24, "cels": cels, "symbols": [] });
        for timeline in [
            cels(serde_json::json!({ "0": "a", "4": "b" })),
            serde_json::json!({ "fps": 24, "cels": {}, "symbols": [{ "folderId": "f" }] }),
        ] {
            set_timeline(timeline);
            assert_eq!(export().unwrap_err(), "Page 2: The page is animated and cannot be exported");
            assert_eq!(names(&tmp.0), ["Manga"]);
        }
        // The timeline was only switched on.
        set_timeline(cels(serde_json::json!({ "0": "a", "4": "a" })));
        assert!(export().unwrap().is_some());
    }

    #[test]
    fn stores_gray_pages_with_one_channel() {
        let page = |rgba: Vec<u8>| PageImage { width: 1, height: 1, rgba };
        assert!(PdfImage::lossless(&page(vec![9, 9, 9, 255])).unwrap().gray);
        assert!(!PdfImage::lossless(&page(vec![9, 9, 8, 255])).unwrap().gray);
    }

    #[test]
    fn leaves_nothing_behind_when_canceled_or_failed() {
        let (tmp, path, snap) = project(3);
        let before = names(&tmp.0);
        for (container, name) in
            [(Container::Images, "Out.png"), (Container::Cbz, "Out.cbz"), (Container::Pdf, "Out.pdf")]
        {
            let target = tmp.0.join(name);
            let png = options(container, ImageType::Png, Crop::Paper);
            // Canceled after the given number of pages, the last one included
            for stop in [1, 3] {
                let canceled = AtomicBool::new(false);
                let result = export(&path, &ids(&snap), &target, &png, &[], &canceled, paint, |done, _| {
                    canceled.store(done == stop, Ordering::Release)
                });
                assert_eq!(result, Ok(None));
                assert_eq!(names(&tmp.0), before);
            }
            let pages = std::cell::Cell::new(0);
            let fail_second = |doc, area| {
                pages.set(pages.get() + 1);
                if pages.get() == 2 { Err("no memory".to_string()) } else { paint(doc, area) }
            };
            let never = AtomicBool::new(false);
            let result = export(&path, &ids(&snap), &target, &png, &[], &never, fail_second, |_, _| {});
            assert_eq!(result.unwrap_err(), "Page 2: no memory");
            assert_eq!(names(&tmp.0), before);
        }
    }

    #[test]
    fn a_failed_export_keeps_the_existing_file() {
        let (tmp, path, snap) = project(1);
        let target = tmp.0.join("Out.pdf");
        std::fs::write(&target, "old").unwrap();
        let pdf = options(Container::Pdf, ImageType::Png, Crop::Paper);
        let fail = |_, _| Err("lost".to_string());
        assert!(export(&path, &ids(&snap), &target, &pdf, &[], &AtomicBool::new(false), fail, |_, _| {})
            .is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"old");
        assert_eq!(names(&tmp.0), ["Manga", "Out.pdf"]);
    }

    #[test]
    fn refuses_missing_and_unknown_pages() {
        let (tmp, path, snap) = project(2);
        let target = tmp.0.join("Out.cbz");
        let cbz = options(Container::Cbz, ImageType::Png, Crop::Paper);
        for unknown in [vec![], vec!["nope".to_string()], vec![ids(&snap)[0].clone(), "nope".into()]] {
            assert!(export_to(&path, &unknown, &target, &cbz).is_err());
        }
        std::fs::remove_file(&snap.pages[1].path).unwrap();
        assert!(open(&path).unwrap().pages[1].missing);
        let err = export_to(&path, &ids(&snap), &target, &cbz).unwrap_err();
        assert_eq!(err, "The file of page 2 is missing");
        assert_eq!(names(&tmp.0), ["Manga"]);
        // The other page can still be exported.
        assert!(export_to(&path, &ids(&snap)[..1], &target, &cbz).unwrap().is_some());
    }

    /// Draws with a real engine, as the app does. Nothing when there is no graphics adapter.
    fn engine_render() -> Option<impl Fn(Document, RectI32) -> Result<(u32, u32, Vec<u8>), String>> {
        use ink_engine::{engine::{EngineConfig, EngineHandle}, EngineCommand, SurfaceTarget};
        let target = SurfaceTarget::Headless { width: 64, height: 64 };
        let (engine, _input) = EngineHandle::spawn(target, EngineConfig::default())
            .map_err(|e| eprintln!("Skipping (no adapter available): {e}"))
            .ok()?;
        Some(move |doc, region| {
            let (reply, rx) = crossbeam_channel::bounded(1);
            engine.send_command(EngineCommand::RenderSnapshotFlattened {
                doc: Arc::new(doc),
                options: page_options(region),
                reply,
            });
            rx.recv().map_err(|e| e.to_string())?
        })
    }

    #[test]
    fn exports_the_frame_of_a_real_page() {
        let Some(render) = engine_render() else { return };
        let (tmp, path, snap) = project(1);
        let png = options(Container::Images, ImageType::Png, Crop::Trim);
        let never = AtomicBool::new(false);
        let dir = export(&path, &ids(&snap), &tmp.0.join("Out.png"), &png, &[], &never, render, |_, _| {});
        let bytes = std::fs::read(dir.unwrap().unwrap().join("Out_001.png")).unwrap();
        let (w, h, rgba) = wic_codec::decode_image_rgba8(&bytes).unwrap();
        assert_eq!((w, h), (340, 510));
        let red = |x: u32| rgba[((250 * w + x) * 4) as usize];
        assert_eq!((red(5), red(170)), (255, 255), "paper outside and inside the frame");
        // The frame is 100 mm wide in a 120 mm trim size: its line is 10 mm from the edge.
        assert!((25..32).any(|x| red(x) < 80), "frame line");
    }
}
