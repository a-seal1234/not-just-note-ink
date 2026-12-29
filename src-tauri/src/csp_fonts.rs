//! Finds the fonts that were added in Clip Studio Paint, for File > Import from Clip Studio. They
//! are plain font files in `CLIPStudioPaintVer<n>/Fonts` of the user data.

use std::path::PathBuf;

use serde::Serialize;

use crate::csp_import::{find_files, resolve_root};
use crate::private_fonts::{has_font_extension, is_network_path, KnownFonts};

#[derive(Debug, Serialize)]
pub struct FoundFont {
    pub path: String,
    pub families: Vec<String>,
    /// Why there is nothing to import: `duplicate` or `installed`.
    pub known: Option<&'static str>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FontScan {
    pub fonts: Vec<FoundFont>,
    /// The search stopped at its limits.
    pub truncated: bool,
    /// A folder was left out because the app adds no fonts from network drives.
    pub has_network_folder: bool,
}

/// Usable fonts below the folders. `None` when there is no folder.
pub fn find_fonts(roots: &[PathBuf], known: &KnownFonts) -> Option<FontScan> {
    let mut result = FontScan::default();
    let mut paths = Vec::new();
    let folders: Vec<PathBuf> = roots.iter().map(|r| resolve_root(r)).filter(|r| r.is_dir()).collect();
    for folder in &folders {
        if is_network_path(folder) {
            result.has_network_folder = true;
        } else {
            paths.extend(find_files(folder, &mut result.truncated, has_font_extension));
        }
    }
    paths.sort();
    paths.dedup();
    let describe = |path: PathBuf| {
        let (families, known) = known.inspect(&path)?;
        Some(FoundFont { path: path.to_string_lossy().into_owned(), families, known })
    };
    result.fonts = paths.into_iter().filter_map(describe).collect();
    (!folders.is_empty()).then_some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::private_fonts::tests::{collection, simple, TempDir};
    use crate::private_fonts::{add, DUPLICATE, INSTALLED};
    use std::fs;
    use std::path::Path;

    fn search(roots: &[PathBuf]) -> Option<FontScan> {
        find_fonts(roots, &KnownFonts::read(Path::new("/none"), Vec::new()))
    }

    fn families(found: &FontScan) -> Vec<String> {
        found.fonts.iter().map(|f| f.families.join("+")).collect()
    }

    fn write(path: PathBuf, data: &[u8]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, data).unwrap();
    }

    #[test]
    fn finds_the_usable_fonts_below_a_folder() {
        let tmp = TempDir::new();
        let root = tmp.0.join("data");
        let fonts = root.join("CELSYS/CLIPStudioPaintVer1_0_0/Fonts");
        write(fonts.join("a.TTF"), &simple("One"));
        write(fonts.join("b.ttc"), &collection(&["Two", "Three"]));
        write(fonts.join("broken.otf"), &[b'x'; 5000]);
        write(fonts.join("interface.fto"), &simple("Interface"));
        #[cfg(unix)]
        {
            write(tmp.0.join("outside/secret.ttf"), &simple("Secret"));
            std::os::unix::fs::symlink(tmp.0.join("outside"), root.join("link")).unwrap();
            std::os::unix::fs::symlink(tmp.0.join("outside/secret.ttf"), root.join("link.ttf")).unwrap();
        }

        let found = search(&[root.clone(), fonts.clone()]).unwrap();
        assert_eq!(families(&found), ["One", "Two+Three"]);
        assert!(!found.truncated && !found.has_network_folder);
        assert!(found.fonts.iter().all(|f| f.known.is_none()));
        // A single file was picked
        assert!(search(&[fonts.join("a.TTF")]).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn folders_on_the_network_are_left_out() {
        let tmp = TempDir::new();
        write(tmp.0.join("share/a.ttf"), &simple("Share"));
        write(tmp.0.join("local/b.ttf"), &simple("Local"));
        // On Unix this is the same folder
        let share = PathBuf::from(format!("/{}", tmp.0.join("share").display()));
        assert!(share.is_dir());
        let found = search(&[share, tmp.0.join("local")]).unwrap();
        assert_eq!(families(&found), ["Local"]);
        assert!(found.has_network_folder);
    }

    #[test]
    fn fonts_that_are_there_already_are_marked() {
        let tmp = TempDir::new();
        let (root, store) = (tmp.0.join("data"), tmp.0.join("fonts"));
        // The second one has the same length as the stored font
        for (name, family) in [("a.ttf", "Added"), ("b.ttf", "Adder"), ("c.ttf", "System")] {
            write(root.join(name), &simple(family));
        }
        add(&store, &simple("Added"), Vec::new).unwrap();
        let known = KnownFonts::read(&store, vec!["system".to_string()]);
        let found = find_fonts(&[root], &known).unwrap();
        let marks: Vec<_> = found.fonts.iter().map(|f| f.known).collect();
        assert_eq!(marks, [Some(DUPLICATE), None, Some(INSTALLED)]);
    }

    #[test]
    #[ignore = "needs the files of a Clip Studio installation"]
    fn adds_the_fonts_of_a_real_installation() {
        let tmp = TempDir::new();
        let found = search(&[PathBuf::from(std::env::var("INK_TEST_CSP").unwrap())]).unwrap();
        assert!(!found.fonts.is_empty());
        for font in &found.fonts {
            println!("{} | {}", font.families.join(", "), font.path);
            crate::private_fonts::add_path(&tmp.0, Path::new(&font.path), Vec::new).unwrap();
        }
    }
}
