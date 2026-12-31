//! Installed font families for the Text tool. WebKitGTK and WKWebView have no Local Font Access
//! API, and WebView2's `window.queryLocalFonts` needs a permission the user may not have granted,
//! so the app reads the font files itself.
//!
//! Linux reads the Fontconfig directories (`/etc/fonts/fonts.conf`, `/usr/share/fonts`,
//! `~/.local/share/fonts`, ...) through `fontdb`, macOS `/System/Library/Fonts`,
//! `/Library/Fonts` and `~/Library/Fonts`, Windows `%SystemRoot%\Fonts` and the per-user
//! `%LOCALAPPDATA%\Microsoft\Windows\Fonts`, parsing only font headers. Other platforms return
//! an empty list.

/// Sorted (case-insensitively), de-duplicated family names; hidden (`.`-prefixed) and empty
/// names dropped.
#[cfg_attr(not(any(target_os = "linux", target_os = "macos", target_os = "windows", test)), allow(dead_code))]
pub fn normalize_families<I, S>(names: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<String> = names
        .into_iter()
        .filter_map(|n| {
            let name = n.as_ref().trim();
            if name.is_empty() || name.starts_with('.') || name.contains('\0') {
                return None;
            }
            seen.insert(name.to_lowercase()).then(|| name.to_string())
        })
        .collect();
    out.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b)));
    out
}

/// Installed font families, scanned once per launch.
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
pub fn list_system_font_families() -> Vec<String> {
    static CACHE: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    CACHE
        .get_or_init(|| {
            let mut db = fontdb::Database::new();
            db.load_system_fonts();
            // `families[0]` is the face's primary (English, when the font has one) family name.
            normalize_families(db.faces().filter_map(|face| face.families.first().map(|(name, _)| name.clone())))
        })
        .clone()
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
pub fn list_system_font_families() -> Vec<String> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn families_are_sorted_deduplicated_and_cleaned() {
        let out = normalize_families([
            "Noto Sans",
            " DejaVu Sans ",
            "noto sans",
            "",
            ".Hidden UI",
            "Cantarell",
            "dejaVu sans",
        ]);
        assert_eq!(out, vec!["Cantarell", "DejaVu Sans", "Noto Sans"]);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_lists_installed_families() {
        let families = list_system_font_families();
        assert!(families.iter().any(|f| f == "Arial"), "{} families, no Arial", families.len());
        eprintln!("[system_fonts] {} families", families.len());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_lists_installed_families() {
        let families = list_system_font_families();
        assert!(families.iter().any(|f| f == "Helvetica"), "{} families, no Helvetica", families.len());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_lists_installed_families() {
        let families = list_system_font_families();
        assert_eq!(families, normalize_families(families.clone()), "list must already be normalized");
        let has_font_files = ["/usr/share/fonts", "/usr/local/share/fonts"].iter().any(|dir| {
            fn any_font(dir: &std::path::Path, depth: u32) -> bool {
                let Ok(entries) = std::fs::read_dir(dir) else { return false };
                entries.filter_map(|e| e.ok()).any(|e| {
                    let p = e.path();
                    if p.is_dir() {
                        depth < 4 && any_font(&p, depth + 1)
                    } else {
                        matches!(
                            p.extension().and_then(|x| x.to_str()).map(|x| x.to_ascii_lowercase()).as_deref(),
                            Some("ttf" | "otf" | "ttc")
                        )
                    }
                })
            }
            any_font(std::path::Path::new(dir), 0)
        });
        if has_font_files {
            assert!(!families.is_empty(), "font files exist but no family was listed");
        }
        eprintln!("[system_fonts] {} families", families.len());
    }
}
