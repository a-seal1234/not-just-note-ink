//! Fonts that only Ink Studio uses: copies of font files the user added, kept in the app's own data
//! folder. Nothing is installed in the system.
//!
//! A file is stored under the SHA-256 of its content, so ids from the WebView never form a path of
//! their own. Collections (`.ttc`) are stored as they are and handed out one font at a time,
//! because `FontFace` in the WebView takes single fonts only.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const MAX_FONT_BYTES: u64 = 100 * 1024 * 1024;
const MAX_FONT_FILES: usize = 1000;
const MAX_FACES: usize = 64;
const MAX_TABLES: u16 = 256;
/// The tables read here (names, style, axes) are far smaller in real fonts.
const MAX_INFO_TABLE_BYTES: u32 = 4 * 1024 * 1024;
const MAX_NAME_CHARS: usize = 120;
const EXTENSIONS: [&str; 4] = ["ttf", "otf", "ttc", "otc"];

/// Why a file was not added. The WebView has a translated text for each.
pub const INVALID: &str = "invalid";
pub const TOO_LARGE: &str = "too-large";
pub const TOO_MANY: &str = "too-many";
pub const DUPLICATE: &str = "duplicate";
pub const INSTALLED: &str = "installed";
pub const UNREADABLE: &str = "unreadable";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FontFaceInfo {
    pub index: usize,
    pub family: String,
    /// Every name the font answers to: family, family with style (name ids 1 and 4), then those in
    /// other languages.
    pub names: Vec<String>,
    /// CSS `font-weight`; a range for variable fonts.
    pub weight: String,
    pub italic: bool,
    /// CSS `font-stretch`; a range for variable fonts.
    pub stretch: String,
    /// The system has this family by now, so the app does not use this copy.
    pub installed: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrivateFont {
    pub id: String,
    pub size: u64,
    pub faces: Vec<FontFaceInfo>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddResult {
    pub font: Option<PrivateFont>,
    pub error: Option<String>,
}

impl From<Result<PrivateFont, &'static str>> for AddResult {
    fn from(result: Result<PrivateFont, &'static str>) -> Self {
        match result {
            Ok(font) => Self { font: Some(font), error: None },
            Err(error) => Self { font: None, error: Some(error.to_string()) },
        }
    }
}

// ---------------------------------------------------------------------------
// Font files
// ---------------------------------------------------------------------------

fn be16(data: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes(data.get(at..at.checked_add(2)?)?.try_into().ok()?))
}

fn be32(data: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(data.get(at..at.checked_add(4)?)?.try_into().ok()?))
}

fn read_at<R: Read + Seek>(font: &mut R, offset: u32, len: u32) -> Option<Vec<u8>> {
    font.seek(SeekFrom::Start(u64::from(offset))).ok()?;
    let mut data = Vec::new();
    font.take(u64::from(len)).read_to_end(&mut data).ok()?;
    (data.len() == len as usize).then_some(data)
}

struct Table {
    tag: [u8; 4],
    checksum: u32,
    offset: u32,
    len: u32,
}

/// Offsets of the fonts in a file: one, or several for a collection.
fn face_offsets<R: Read + Seek>(font: &mut R) -> Option<Vec<u32>> {
    if read_at(font, 0, 4)? != *b"ttcf" {
        return Some(vec![0]);
    }
    let count = be32(&read_at(font, 8, 4)?, 0)?;
    if count == 0 || count as usize > MAX_FACES {
        return None;
    }
    let offsets = read_at(font, 12, count * 4)?;
    (0..count as usize).map(|i| be32(&offsets, i * 4)).collect()
}

/// The table directory at `offset`, or `None` when there is no TrueType or OpenType font.
fn read_tables<R: Read + Seek>(font: &mut R, offset: u32) -> Option<(u32, Vec<Table>)> {
    let head = read_at(font, offset, 12)?;
    let version = be32(&head, 0)?;
    if !matches!(&version.to_be_bytes(), [0, 1, 0, 0] | b"OTTO" | b"true") {
        return None;
    }
    let count = be16(&head, 4).filter(|n| *n <= MAX_TABLES)?;
    let records = read_at(font, offset.checked_add(12)?, u32::from(count) * 16)?;
    let tables: Vec<Table> = records
        .chunks_exact(16)
        .filter_map(|r| {
            Some(Table {
                tag: r[..4].try_into().ok()?,
                checksum: be32(r, 4)?,
                offset: be32(r, 8)?,
                len: be32(r, 12)?,
            })
        })
        .collect();
    let has = |tag: &[u8; 4]| tables.iter().any(|t| t.tag == *tag);
    let has_outlines = has(b"glyf") || has(b"CFF ") || has(b"CFF2") || has(b"CBDT") || has(b"sbix");
    (has(b"cmap") && has(b"head") && has(b"name") && has_outlines).then_some((version, tables))
}

/// A name that is safe inside a quoted CSS family.
fn clean_name(raw: &str) -> Option<String> {
    let name: String = raw
        .chars()
        .map(|c| if c.is_control() || c == ',' || c == '\\' { ' ' } else { c })
        .filter(|c| !matches!(c, '\'' | '"'))
        .collect();
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    (!name.is_empty() && name.chars().count() <= MAX_NAME_CHARS).then_some(name)
}

const FAMILY: u16 = 1;
const FULL_NAME: u16 = 4;
const TYPOGRAPHIC_FAMILY: u16 = 16;
const ENGLISH_US: u16 = 0x0409;

/// `(name id, is English, name)` of the names used here.
fn read_names(table: &[u8]) -> Vec<(u16, bool, String)> {
    let count = usize::from(be16(table, 2).unwrap_or(0));
    let strings = usize::from(be16(table, 4).unwrap_or(0));
    let read = |i: usize| {
        let at = 6 + i * 12;
        let field = |n: usize| be16(table, at + n * 2);
        let id = field(3).filter(|id| [FAMILY, FULL_NAME, TYPOGRAPHIC_FAMILY].contains(id))?;
        let start = strings + usize::from(field(5)?);
        let raw = table.get(start..start + usize::from(field(4)?))?;
        let (is_english, name) = match (field(0)?, field(1)?) {
            (0, _) | (3, 0 | 1 | 10) => {
                let units: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
                (field(0)? == 3 && field(2)? == ENGLISH_US, String::from_utf16(&units).ok()?)
            }
            // Mac Roman equals ASCII in the lower half; other bytes would come out wrong
            (1, 0) if raw.is_ascii() => (field(2)? == 0, String::from_utf8(raw.to_vec()).ok()?),
            _ => return None,
        };
        Some((id, is_english, clean_name(&name)?))
    };
    (0..count).filter_map(read).collect()
}

fn read_face<R: Read + Seek>(font: &mut R, index: usize, offset: u32) -> Option<FontFaceInfo> {
    let (_, tables) = read_tables(font, offset)?;
    let mut table = |tag: &[u8; 4]| {
        let t = tables.iter().find(|t| t.tag == *tag && t.len <= MAX_INFO_TABLE_BYTES)?;
        read_at(font, t.offset, t.len)
    };

    let all = read_names(&table(b"name")?);
    let find = |id: u16| {
        let mut of_id = all.iter().filter(|n| n.0 == id);
        of_id.clone().find(|n| n.1).or_else(|| of_id.next()).map(|n| n.2.clone())
    };
    // The same choice as in the list of installed fonts
    let family = find(TYPOGRAPHIC_FAMILY).or_else(|| find(FAMILY))?;
    let mut seen = HashSet::from([family.to_lowercase()]);
    let mut names = vec![family.clone()];
    let own = [find(FAMILY), find(FULL_NAME)].into_iter().flatten();
    names.extend(own.chain(all.iter().map(|n| n.2.clone())).filter(|n| seen.insert(n.to_lowercase())));

    let os2 = table(b"OS/2").unwrap_or_default();
    let mac_style = table(b"head").and_then(|t| be16(&t, 44)).unwrap_or(0);
    let weight = match be16(&os2, 4) {
        // Some old fonts count from 1 to 9
        Some(w @ 1..=9) => w * 100,
        Some(w @ 10..=1000) => w,
        _ if mac_style & 1 != 0 => 700,
        _ => 400,
    };
    let selection = be16(&os2, 62).unwrap_or(0);
    let fvar = table(b"fvar").unwrap_or_default();
    let axis = axis_range(&fvar, b"wght");
    let width = WIDTHS[usize::from(be16(&os2, 6).filter(|w| (1..=9).contains(w)).unwrap_or(5)) - 1];
    let width_axis = axis_range(&fvar, b"wdth");
    Some(FontFaceInfo {
        index,
        family,
        names,
        weight: axis.map_or(weight.to_string(), |(min, max)| format!("{min} {max}")),
        italic: selection & 0x201 != 0 || mac_style & 2 != 0,
        stretch: width_axis.map_or(format!("{width}%"), |(min, max)| format!("{min}% {max}%")),
        installed: false,
    })
}

/// CSS width in percent of the width classes 1 to 9.
const WIDTHS: [f32; 9] = [50.0, 62.5, 75.0, 87.5, 100.0, 112.5, 125.0, 150.0, 200.0];

/// Lowest and highest value of an axis of a variable font.
fn axis_range(fvar: &[u8], tag: &[u8; 4]) -> Option<(u32, u32)> {
    let start = usize::from(be16(fvar, 4)?);
    let (count, size) = (usize::from(be16(fvar, 8)?), usize::from(be16(fvar, 10)?));
    (0..count).map(|i| start + i * size).find_map(|at| {
        let limit = |n: usize| be32(fvar, at + n).map(|v| (v >> 16).clamp(1, 1000));
        (fvar.get(at..at + 4)? == tag).then_some(())?;
        let (min, max) = (limit(4)?, limit(12)?);
        (min < max).then_some((min, max))
    })
}

fn read_faces<R: Read + Seek>(font: &mut R) -> Option<Vec<FontFaceInfo>> {
    let offsets = face_offsets(font)?;
    offsets.into_iter().enumerate().map(|(i, offset)| read_face(font, i, offset)).collect()
}

/// One font of a collection as a file of its own. A single font is returned as it is.
fn single_font(data: Vec<u8>, index: usize) -> Option<Vec<u8>> {
    let mut font = Cursor::new(&data);
    let offset = *face_offsets(&mut font)?.get(index)?;
    if !data.starts_with(b"ttcf") {
        return Some(data);
    }
    let (version, mut tables) = read_tables(&mut font, offset)?;
    // A signature covers the whole collection
    tables.retain(|t| t.tag != *b"DSIG");

    let count = tables.len() as u16;
    let power = 1u16 << count.ilog2();
    let mut head = version.to_be_bytes().to_vec();
    for field in [count, power * 16, power.ilog2() as u16, (count - power) * 16] {
        head.extend(field.to_be_bytes());
    }
    let mut body: Vec<u8> = Vec::new();
    let body_start = 12 + tables.len() * 16;
    for t in &tables {
        let start = t.offset as usize;
        let bytes = data.get(start..start.checked_add(t.len as usize)?)?;
        // Fonts of a collection may share tables, but one font cannot be larger than all of it
        if body.len() + bytes.len() > data.len() {
            return None;
        }
        head.extend(t.tag);
        for field in [t.checksum, u32::try_from(body_start + body.len()).ok()?, t.len] {
            head.extend(field.to_be_bytes());
        }
        body.extend(bytes);
        body.resize(body.len().next_multiple_of(4), 0);
    }
    head.extend(body);
    Some(head)
}

// ---------------------------------------------------------------------------
// Font folder
// ---------------------------------------------------------------------------

fn font_path(dir: &Path, id: &str) -> Option<PathBuf> {
    let is_hash = id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    is_hash.then(|| dir.join(format!("{id}.font")))
}

/// Ids of the stored files.
fn stored_ids(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|e| Some(e.file_name().to_str()?.strip_suffix(".font")?.to_string()))
        .filter(|id| font_path(dir, id).is_some())
        .collect()
}

fn lowercase_names(names: Vec<String>) -> HashSet<String> {
    names.iter().map(|n| n.to_lowercase()).collect()
}

/// Marks what the system has by now: a private font would replace the installed family.
fn mark_installed(font: &mut PrivateFont, installed: &HashSet<String>) {
    for face in &mut font.faces {
        face.installed = installed.contains(&face.family.to_lowercase());
        face.names.retain(|n| !installed.contains(&n.to_lowercase()));
    }
}

/// All added fonts by family name, also those that were installed later. `installed` is only called when there are any.
pub fn list(dir: &Path, installed: impl FnOnce() -> Vec<String>) -> Vec<PrivateFont> {
    let ids = stored_ids(dir);
    if ids.is_empty() {
        return Vec::new();
    }
    let installed = lowercase_names(installed());
    let read = |id: String| {
        let mut file = std::fs::File::open(font_path(dir, &id)?).ok()?;
        let size = file.metadata().ok()?.len();
        let mut font = PrivateFont { id, size, faces: read_faces(&mut file)? };
        mark_installed(&mut font, &installed);
        Some(font)
    };
    let mut fonts: Vec<PrivateFont> = ids.into_iter().filter_map(read).collect();
    fonts.sort_by_cached_key(|f| {
        let face = &f.faces[0];
        (face.family.to_lowercase(), face.italic, face.weight.clone(), f.id.clone())
    });
    fonts
}

/// Checks a font file and stores a copy.
pub fn add(
    dir: &Path,
    data: &[u8],
    installed: impl FnOnce() -> Vec<String>,
) -> Result<PrivateFont, &'static str> {
    if data.len() as u64 > MAX_FONT_BYTES {
        return Err(TOO_LARGE);
    }
    let faces = read_faces(&mut Cursor::new(data)).ok_or(INVALID)?;
    let id = hex::encode(Sha256::digest(data));
    let path = font_path(dir, &id).ok_or(INVALID)?;
    // A damaged copy is not in the list and is replaced
    let stored = std::fs::File::open(&path).ok().and_then(|mut f| read_faces(&mut f));
    if stored.is_some() {
        return Err(DUPLICATE);
    }
    if !path.is_file() && stored_ids(dir).len() >= MAX_FONT_FILES {
        return Err(TOO_MANY);
    }
    let mut font = PrivateFont { id, size: data.len() as u64, faces };
    mark_installed(&mut font, &lowercase_names(installed()));
    if font.faces.iter().all(|f| f.installed) {
        return Err(INSTALLED);
    }
    std::fs::create_dir_all(dir)
        .map_err(|e| e.to_string())
        .and_then(|()| crate::save_dialog::write_file_atomic(&path, data))
        .map_err(|e| {
            eprintln!("[private_fonts] Failed to store a font: {e}");
            UNREADABLE
        })?;
    Ok(font)
}

pub fn has_font_extension(path: &Path) -> bool {
    let extension = path.extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase();
    EXTENSIONS.contains(&extension.as_str())
}

/// Whether opening a path can reach a server. On Windows only drive letters are safe: a server has
/// many spellings, such as `/\server` or `\\?\GLOBALROOT\Device\Mup`.
pub fn is_network_path(path: &Path) -> bool {
    #[cfg(windows)]
    if path.has_root() {
        use std::path::{Component, Prefix};
        return !matches!(
            path.components().next(),
            Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        );
    }
    let text = path.to_string_lossy().replace('/', r"\").to_ascii_uppercase();
    text.starts_with(r"\\") && !text.starts_with(r"\\?\") || text.starts_with(r"\\?\UNC\")
}

/// Adds a font by its path. Network paths are refused: only opening one can hand the user's
/// login to a server.
pub fn add_path(
    dir: &Path,
    path: &Path,
    installed: impl FnOnce() -> Vec<String>,
) -> Result<PrivateFont, &'static str> {
    if is_network_path(path) || !path.is_absolute() {
        return Err(UNREADABLE);
    }
    if !has_font_extension(path) {
        return Err(INVALID);
    }
    let meta = std::fs::symlink_metadata(path).map_err(|_| UNREADABLE)?;
    if !meta.is_file() {
        return Err(UNREADABLE);
    }
    if meta.len() > MAX_FONT_BYTES {
        return Err(TOO_LARGE);
    }
    let data = std::fs::read(path).map_err(|_| UNREADABLE)?;
    add(dir, &data, installed)
}

/// What the app and the system have already, to compare the fonts of another program with it.
pub struct KnownFonts {
    /// Size of the added files by id.
    stored: HashMap<String, u64>,
    installed: HashSet<String>,
}

impl KnownFonts {
    pub fn read(dir: &Path, installed: Vec<String>) -> Self {
        let size = |id: &String| Some(font_path(dir, id)?.metadata().ok()?.len());
        let stored = stored_ids(dir).into_iter().filter_map(|id| Some((id.clone(), size(&id)?))).collect();
        Self { stored, installed: lowercase_names(installed) }
    }

    /// The families of a font file, and the error that adding it would give. `None` when it is not a usable font.
    pub fn inspect(&self, path: &Path) -> Option<(Vec<String>, Option<&'static str>)> {
        let mut file = std::fs::File::open(path).ok()?;
        let size = file.metadata().ok()?.len();
        let mut font = PrivateFont { id: String::new(), size, faces: read_faces(&mut file)? };
        mark_installed(&mut font, &self.installed);
        let is_stored = self.stored.values().any(|s| *s == size)
            && std::fs::read(path).is_ok_and(|data| self.stored.contains_key(&hex::encode(Sha256::digest(data))));
        let known = if is_stored {
            Some(DUPLICATE)
        } else {
            font.faces.iter().all(|f| f.installed).then_some(INSTALLED)
        };
        let mut seen = HashSet::new();
        let families = font.faces.into_iter().map(|f| f.family).filter(|f| seen.insert(f.to_lowercase())).collect();
        Some((families, known))
    }
}

/// The bytes of one font for `FontFace`.
pub fn read(dir: &Path, id: &str, index: usize) -> Result<Vec<u8>, String> {
    let path = font_path(dir, id).ok_or("Invalid font id")?;
    let data = std::fs::read(path).map_err(|e| format!("Failed to read the font: {e}"))?;
    single_font(data, index).ok_or_else(|| "The font file is damaged".to_string())
}

pub fn remove(dir: &Path, id: &str) -> Result<(), String> {
    let path = font_path(dir, id).ok_or("Invalid font id")?;
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("Failed to remove the font: {e}")),
        _ => Ok(()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) struct TempDir(pub(crate) PathBuf);

    impl TempDir {
        pub(crate) fn new() -> Self {
            static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
            let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!("ink-private-fonts-{}-{n}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A made-up font without glyphs: just enough tables to be read.
    fn face(names: &[(u16, u16, &str)], weight: u16, selection: u16) -> Vec<(&'static [u8; 4], Vec<u8>)> {
        let mut records = Vec::new();
        let mut strings: Vec<u8> = Vec::new();
        for (id, language, text) in names {
            let raw: Vec<u8> = text.encode_utf16().flat_map(u16::to_be_bytes).collect();
            for field in [3, 1, *language, *id, raw.len() as u16, strings.len() as u16] {
                records.extend(field.to_be_bytes());
            }
            strings.extend(raw);
        }
        let mut name = Vec::new();
        for field in [0, names.len() as u16, 6 + records.len() as u16] {
            name.extend(field.to_be_bytes());
        }
        name.extend(records);
        name.extend(strings);
        let mut os2 = vec![0; 78];
        os2[4..6].copy_from_slice(&weight.to_be_bytes());
        os2[62..64].copy_from_slice(&selection.to_be_bytes());
        vec![
            (b"DSIG", vec![9; 5]),
            (b"OS/2", os2),
            (b"cmap", vec![1; 7]),
            (b"glyf", vec![2; 10]),
            (b"head", vec![0; 54]),
            (b"name", name),
        ]
    }

    /// One font, or a collection when there are several.
    fn file(faces: &[Vec<(&'static [u8; 4], Vec<u8>)>]) -> Vec<u8> {
        let is_collection = faces.len() > 1;
        let start = if is_collection { 12 + faces.len() * 4 } else { 0 };
        let directories: usize = faces.iter().map(|f| 12 + f.len() * 16).sum();
        let (mut offsets, mut head, mut body) = (Vec::new(), Vec::new(), Vec::new());
        for tables in faces {
            offsets.extend(((start + head.len()) as u32).to_be_bytes());
            head.extend([0, 1, 0, 0]);
            head.extend((tables.len() as u16).to_be_bytes());
            head.extend([0; 6]);
            for (tag, data) in tables {
                head.extend(*tag);
                for field in [7, start + directories + body.len(), data.len()] {
                    head.extend((field as u32).to_be_bytes());
                }
                body.extend(data);
                body.resize(body.len().next_multiple_of(4), 0);
            }
        }
        let mut out = Vec::new();
        if is_collection {
            out.extend(b"ttcf\0\x01\0\0");
            out.extend((faces.len() as u32).to_be_bytes());
            out.extend(offsets);
        }
        out.extend(head);
        out.extend(body);
        out
    }

    pub(crate) fn simple(family: &str) -> Vec<u8> {
        collection(&[family])
    }

    pub(crate) fn collection(families: &[&str]) -> Vec<u8> {
        file(&families.iter().map(|f| face(&[(1, ENGLISH_US, f)], 400, 0)).collect::<Vec<_>>())
    }

    fn none() -> Vec<String> {
        Vec::new()
    }

    fn families(fonts: &[PrivateFont]) -> Vec<&str> {
        fonts.iter().map(|f| f.faces[0].family.as_str()).collect()
    }

    #[test]
    fn fonts_are_stored_listed_read_and_removed() {
        let tmp = TempDir::new();
        let dir = tmp.0.join("fonts");
        assert!(list(&dir, || panic!("no need to scan the system")).is_empty());

        let (b, a) = (simple("b Font"), simple("A Font"));
        let added = add(&dir, &b, none).unwrap();
        add(&dir, &a, none).unwrap();
        assert_eq!(add(&dir, &b, none), Err(DUPLICATE));
        std::fs::write(dir.join("notes.txt"), "x").unwrap();
        std::fs::write(dir.join(format!("{}.font", "0".repeat(64))), "damaged").unwrap();

        let fonts = list(&dir, none);
        assert_eq!(families(&fonts), ["A Font", "b Font"]);
        assert_eq!(fonts[1], added);
        assert_eq!(read(&dir, &added.id, 0).unwrap(), b);
        assert!(read(&dir, &added.id, 1).is_err());

        remove(&dir, &added.id).unwrap();
        remove(&dir, &added.id).unwrap();
        assert_eq!(families(&list(&dir, none)), ["A Font"]);
    }

    #[test]
    fn ids_cannot_leave_the_folder() {
        let tmp = TempDir::new();
        std::fs::write(tmp.0.join("secret.font"), "x").unwrap();
        let dir = tmp.0.join("fonts");
        for id in ["../secret", "secret", "", &"A".repeat(64), &format!("{}/", "a".repeat(63))] {
            assert!(read(&dir, id, 0).is_err(), "{id}");
            assert!(remove(&dir, id).is_err(), "{id}");
        }
        assert!(tmp.0.join("secret.font").exists());
    }

    #[test]
    fn names_weights_and_styles_are_read() {
        let light = face(
            &[
                (1, 0x0411, "漫画 Light"),
                (1, ENGLISH_US, "Manga Light"),
                (2, ENGLISH_US, "Italic"),
                (4, ENGLISH_US, "Manga's \"Light\", Italic"),
                (16, 0x0411, "漫画"),
                (16, ENGLISH_US, "Manga"),
            ],
            3,
            1,
        );
        let info = &read_faces(&mut Cursor::new(file(&[light]))).unwrap()[0];
        assert_eq!((info.family.as_str(), info.weight.as_str(), info.italic), ("Manga", "300", true));
        assert_eq!(info.names, ["Manga", "Manga Light", "Mangas Light Italic", "漫画 Light", "漫画"]);

        // Weight axis from 100 to 900
        let mut variable = face(&[(1, ENGLISH_US, "Var")], 400, 0);
        let mut fvar = vec![0, 1, 0, 0, 0, 16, 0, 2, 0, 1, 0, 20, 0, 0, 0, 0];
        fvar.extend(b"wght");
        for value in [100u32, 400, 900] {
            fvar.extend((value << 16).to_be_bytes());
        }
        fvar.extend([0; 4]);
        variable.push((b"fvar", fvar));
        assert_eq!(read_faces(&mut Cursor::new(file(&[variable]))).unwrap()[0].weight, "100 900");
    }

    #[test]
    fn widths_are_read() {
        let stretch = |class: u8, axis: Option<(u32, u32)>| {
            let mut tables = face(&[(1, ENGLISH_US, "Manga")], 400, 0);
            tables[1].1[7] = class;
            if let Some((min, max)) = axis {
                let mut fvar = vec![0, 1, 0, 0, 0, 16, 0, 2, 0, 1, 0, 20, 0, 0, 0, 0];
                fvar.extend(b"wdth");
                for value in [min, min, max] {
                    fvar.extend((value << 16).to_be_bytes());
                }
                fvar.extend([0; 4]);
                tables.push((b"fvar", fvar));
            }
            read_faces(&mut Cursor::new(file(&[tables]))).unwrap().remove(0).stretch
        };
        assert_eq!([5, 0, 2, 9].map(|class| stretch(class, None)), ["100%", "100%", "62.5%", "200%"]);
        assert_eq!(stretch(3, Some((75, 125))), "75% 125%");
    }

    #[test]
    fn collections_are_split_into_single_fonts() {
        let faces = [
            face(&[(1, ENGLISH_US, "One")], 400, 0),
            face(&[(1, ENGLISH_US, "Two")], 700, 0),
        ];
        let tmp = TempDir::new();
        let font = add(&tmp.0, &file(&faces), none).unwrap();
        assert_eq!(font.faces.len(), 2);

        let two = read(&tmp.0, &font.id, 1).unwrap();
        let info = &read_faces(&mut Cursor::new(&two)).unwrap()[0];
        assert_eq!((info.family.as_str(), info.weight.as_str()), ("Two", "700"));
        // Search fields for 5 tables, without the signature
        assert_eq!(two[4..12], [0, 5, 0, 64, 0, 2, 0, 16]);
        let (_, tables) = read_tables(&mut Cursor::new(&two), 0).unwrap();
        for t in &tables {
            let original = &faces[1].iter().find(|(tag, _)| **tag == t.tag).unwrap().1;
            assert_eq!(&two[t.offset as usize..][..t.len as usize], original);
            assert_eq!((t.offset % 4, t.checksum), (0, 7));
        }
        assert!(read(&tmp.0, &font.id, 2).is_err());
    }

    #[test]
    fn installed_families_are_marked() {
        let tmp = TempDir::new();
        let installed = || vec!["arial".to_string()];
        assert_eq!(add(&tmp.0, &simple("Arial"), installed), Err(INSTALLED));
        assert!(stored_ids(&tmp.0).is_empty());

        // Installed later, and a second name that belongs to an installed font
        add(&tmp.0, &simple("Arial"), none).unwrap();
        let other = file(&[face(&[(16, ENGLISH_US, "Other"), (1, ENGLISH_US, "Arial")], 400, 0)]);
        add(&tmp.0, &other, none).unwrap();
        let fonts = list(&tmp.0, installed);
        assert_eq!(families(&fonts), ["Arial", "Other"]);
        assert_eq!(fonts.iter().map(|f| f.faces[0].installed).collect::<Vec<_>>(), [true, false]);
        assert!(fonts[0].faces[0].names.is_empty());
        assert_eq!(fonts[1].faces[0].names, ["Other"]);
        // What is reported as added is in the list
        assert_eq!(add(&tmp.0, &simple("Arial"), installed), Err(DUPLICATE));

        let file = font_path(&tmp.0, &fonts[1].id).unwrap();
        std::fs::write(&file, "damaged").unwrap();
        assert_eq!(families(&list(&tmp.0, installed)), ["Arial"]);
        add(&tmp.0, &other, installed).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), other);
    }

    #[test]
    fn damaged_files_are_refused_at_every_length() {
        let faces = [face(&[(1, ENGLISH_US, "One")], 400, 0), face(&[(1, ENGLISH_US, "Two")], 400, 0)];
        for whole in [simple("One"), file(&faces)] {
            for len in 0..whole.len() {
                let mut font = Cursor::new(&whole[..len]);
                let _ = read_faces(&mut font);
                for index in 0..2 {
                    let _ = single_font(whole[..len].to_vec(), index);
                }
            }
            for at in 0..whole.len() {
                let mut broken = whole.clone();
                broken[at] = 0xff;
                let _ = read_faces(&mut Cursor::new(&broken));
                let _ = single_font(broken, 1);
            }
        }
        let tmp = TempDir::new();
        let mut unnamed = face(&[], 400, 0);
        assert_eq!(add(&tmp.0, &file(&[unnamed.clone()]), none), Err(INVALID));
        unnamed.clear();
        for bytes in [Vec::new(), b"wOF2 no".to_vec(), file(&[unnamed]), simple(" ")] {
            assert_eq!(add(&tmp.0, &bytes, none), Err(INVALID));
        }
    }

    #[test]
    fn paths_are_checked_before_they_are_read() {
        let tmp = TempDir::new();
        let (dir, font) = (tmp.0.join("fonts"), tmp.0.join("Some.TTF"));
        std::fs::write(&font, simple("Some")).unwrap();
        assert_eq!(add_path(&dir, &font, none).unwrap().faces[0].family, "Some");

        let text = tmp.0.join("font.txt");
        std::fs::copy(&font, &text).unwrap();
        let folder = tmp.0.join("folder.ttf");
        std::fs::create_dir(&folder).unwrap();
        assert_eq!(add_path(&dir, &text, none), Err(INVALID));
        for path in [&folder, &tmp.0.join("missing.ttf"), Path::new("Some.TTF")] {
            assert_eq!(add_path(&dir, path, none), Err(UNREADABLE));
        }
        for path in [
            r"\\server\share\a.ttf",
            r"\\?\UNC\server\share\a.ttf",
            r"\\?\unc\server\share\a.ttf",
            r"/\server\share\a.ttf",
            "//server/share/a.ttf",
        ] {
            assert!(is_network_path(Path::new(path)));
            assert_eq!(add_path(&dir, Path::new(path), none), Err(UNREADABLE));
        }
        let large = std::fs::File::create(tmp.0.join("large.otf")).unwrap();
        large.set_len(MAX_FONT_BYTES + 1).unwrap();
        assert_eq!(add_path(&dir, &tmp.0.join("large.otf"), none), Err(TOO_LARGE));
    }

    #[test]
    fn the_number_of_fonts_is_limited() {
        let tmp = TempDir::new();
        for i in 0..MAX_FONT_FILES {
            std::fs::write(tmp.0.join(format!("{i:064x}.font")), "").unwrap();
        }
        assert_eq!(add(&tmp.0, &simple("One more"), none), Err(TOO_MANY));
    }
}
