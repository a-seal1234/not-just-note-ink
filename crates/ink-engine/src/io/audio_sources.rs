//! Sound files placed on the animation timeline, keyed by `audio:<sha-256 of the file>`.
//!
//! The timeline JSON only refers to a sound by its id; `.ink` files embed the original bytes
//! (`audio/<sha-256>.bin`). Crash-recovery checkpoints hold no sounds, so every source is also
//! kept in a cache folder on disk, where a restored session finds it again.

use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, SystemTime};

pub const MAX_AUDIO_SOURCE_BYTES: usize = 200 * 1024 * 1024;
/// Above this, sources that are safely on disk are dropped from memory, oldest first.
const MAX_MEMORY_BYTES: usize = 256 * 1024 * 1024;
const UNUSED_FILE_LIFETIME: Duration = Duration::from_secs(30 * 24 * 60 * 60);

struct Source {
    bytes: Arc<Vec<u8>>,
    on_disk: bool,
    last_used: u64,
}

#[derive(Default)]
struct Registry {
    dir: Option<PathBuf>,
    sources: HashMap<String, Source>,
    clock: u64,
}

static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Mutex::default);

/// The hash part of a well-formed id. Ids come from files, so nothing else may reach a path.
fn hash_of(id: &str) -> Option<&str> {
    id.strip_prefix("audio:").filter(|hash| {
        hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

pub(crate) fn zip_path(id: &str) -> Option<String> {
    hash_of(id).map(|hash| format!("audio/{hash}.bin"))
}

pub(crate) fn id_from_zip_path(path: &str) -> Option<String> {
    let id = format!("audio:{}", path.strip_prefix("audio/")?.strip_suffix(".bin")?);
    hash_of(&id).is_some().then_some(id)
}

/// Ids used by the timeline, including one that was switched off and is kept in its `parked` field.
pub(crate) fn referenced_ids(timeline: Option<&serde_json::Value>) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for tl in [timeline, timeline.and_then(|tl| tl.get("parked"))].into_iter().flatten() {
        for clip in tl.get("audioClips").and_then(|c| c.as_array()).into_iter().flatten() {
            if let Some(id) = clip.get("sourceId").and_then(|s| s.as_str()) {
                if !ids.iter().any(|known| known == id) {
                    ids.push(id.to_string());
                }
            }
        }
    }
    ids
}

impl Registry {
    fn file(&self, id: &str) -> Option<PathBuf> {
        Some(self.dir.as_ref()?.join(format!("{}.bin", hash_of(id)?)))
    }

    /// Writes through a temporary file, so a crash never leaves half a sound under its final name.
    fn write_to_disk(&self, id: &str, bytes: &[u8]) -> bool {
        let Some(path) = self.file(id) else {
            return false;
        };
        if path.is_file() {
            touch(&path);
            return true;
        }
        let tmp = path.with_extension(format!("tmp{}", std::process::id()));
        let written = std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, &path));
        if written.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        written.is_ok()
    }

    fn remember(&mut self, id: &str, bytes: Arc<Vec<u8>>, on_disk: bool) {
        self.clock += 1;
        let last_used = self.clock;
        self.sources.insert(id.to_string(), Source { bytes, on_disk, last_used });
        while self.sources.values().map(|s| s.bytes.len()).sum::<usize>() > MAX_MEMORY_BYTES {
            let oldest = self
                .sources
                .iter()
                .filter(|(key, s)| s.on_disk && key.as_str() != id)
                .min_by_key(|(_, s)| s.last_used)
                .map(|(key, _)| key.clone());
            let Some(oldest) = oldest else {
                break;
            };
            self.sources.remove(&oldest);
        }
    }
}

fn touch(path: &std::path::Path) {
    if let Ok(file) = std::fs::File::options().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

/// Sets the cache folder and removes files that no document has used for a month.
pub fn set_audio_cache_dir(dir: PathBuf) -> std::io::Result<()> {
    std::fs::create_dir_all(&dir)?;
    for entry in std::fs::read_dir(&dir)?.flatten() {
        let age = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok());
        if age.is_some_and(|age| age > UNUSED_FILE_LIFETIME) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    REGISTRY.lock().dir = Some(dir);
    Ok(())
}

pub fn insert_audio_source(id: &str, bytes: Vec<u8>) -> Result<(), String> {
    if hash_of(id).is_none() {
        return Err(format!("Invalid audio source id: {id}"));
    }
    if bytes.is_empty() || bytes.len() > MAX_AUDIO_SOURCE_BYTES {
        return Err("Audio file is empty or too large".to_string());
    }
    let mut registry = REGISTRY.lock();
    if registry.sources.contains_key(id) {
        return Ok(());
    }
    let on_disk = registry.write_to_disk(id, &bytes);
    registry.remember(id, Arc::new(bytes), on_disk);
    Ok(())
}

pub fn audio_source(id: &str) -> Option<Arc<Vec<u8>>> {
    let mut registry = REGISTRY.lock();
    registry.clock += 1;
    let now = registry.clock;
    if let Some(source) = registry.sources.get_mut(id) {
        source.last_used = now;
        return Some(Arc::clone(&source.bytes));
    }
    let path = registry.file(id)?;
    let bytes = Arc::new(std::fs::read(&path).ok().filter(|b| !b.is_empty())?);
    touch(&path);
    registry.remember(id, Arc::clone(&bytes), true);
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{CanvasColorMode, CanvasDimensions, Document};
    use crate::io::ink_format::{parse_ink_document, serialize_ink_document};
    use serde_json::json;

    fn id(digit: char) -> String {
        format!("audio:{}", digit.to_string().repeat(64))
    }

    fn forget(id: &str) {
        REGISTRY.lock().sources.remove(id);
    }

    #[test]
    fn ink_files_embed_the_sounds_their_timeline_uses() {
        let (used, parked, unused) = (id('a'), id('b'), id('c'));
        for (i, id) in [&used, &parked, &unused].into_iter().enumerate() {
            insert_audio_source(id, vec![i as u8 + 1; 5000]).unwrap();
        }
        let mut doc = Document::from_layers(
            "doc-audio",
            "Audio",
            CanvasDimensions { width: 64, height: 64, ..Default::default() },
            CanvasColorMode::Color,
            vec![],
            None,
            10,
        );
        doc.animation_timeline = Some(json!({
            "audioClips": [{ "sourceId": used }, { "sourceId": used }, { "sourceId": "audio:../../x" }],
            "parked": { "audioClips": [{ "sourceId": parked }] },
        }));
        let saved = serialize_ink_document(&doc, 6, None).unwrap();
        let unused_path = zip_path(&unused).unwrap();
        assert!(!saved.bytes.windows(unused_path.len()).any(|w| w == unused_path.as_bytes()));
        for id in [&used, &parked] {
            forget(id);
        }

        let reopened = parse_ink_document(&saved.bytes, "doc-audio-2", "Audio", 10).unwrap();
        assert_eq!(reopened.animation_timeline, doc.animation_timeline);
        assert_eq!(*audio_source(&used).unwrap(), vec![1u8; 5000]);
        assert_eq!(*audio_source(&parked).unwrap(), vec![2u8; 5000]);
    }

    #[test]
    fn sounds_survive_a_restart_through_the_cache_folder() {
        let dir = std::env::temp_dir().join(format!("ink_audio_cache_{}", std::process::id()));
        set_audio_cache_dir(dir.clone()).unwrap();
        let id = id('d');
        insert_audio_source(&id, vec![7; 100]).unwrap();
        forget(&id);
        assert_eq!(*audio_source(&id).unwrap(), vec![7u8; 100]);

        forget(&id);
        let file = dir.join(format!("{}.bin", "d".repeat(64)));
        let old = SystemTime::now() - UNUSED_FILE_LIFETIME - Duration::from_secs(60);
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(old).unwrap();
        set_audio_cache_dir(dir.clone()).unwrap();
        assert!(audio_source(&id).is_none());

        REGISTRY.lock().dir = None;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_ids_that_are_not_a_hash() {
        for bad in ["", "audio:", "audio:../../evil", "user:abc", &id('G')] {
            assert!(insert_audio_source(bad, vec![1]).is_err());
            assert!(audio_source(bad).is_none());
        }
        assert_eq!(id_from_zip_path("audio/../x.bin"), None);
        assert_eq!(id_from_zip_path(&zip_path(&id('e')).unwrap()), Some(id('e')));
    }
}
