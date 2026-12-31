//! Zero-copy Rust document I/O (`.ink` v2 + `.noteink` noteink-v1 parallel ZIP save/load),
//! pure-Rust PNG thumbnail & preview encoding, software tile compositor (for
//! thumbnails/previews/timelapse/merges), and in-process crash recovery WAL/checkpoint codecs.

pub mod audio_sources;
pub mod camera_view;
pub mod command_log;
pub mod compositor_cpu;
pub mod content_store;
pub mod image_codec;
pub mod ink_format;
pub mod moments;
pub mod png_codec;
pub mod reconstructor;
pub mod wal;

pub use image_codec::encode_rgba8_to_webp;
pub use ink_format::{
    copy_ink_as_new_document, extract_ink_preview, parse_ink_document, serialize_ink_document,
    read_ink_preview_from_file, SerializedInkResult, StreamedInkSaveResult,
};
pub use wal::{
    encode_cow_deltas_to_wal_payload, encode_document_checkpoint, encode_vector_strokes_to_wal_payload,
    replay_recovery_into_document, WalRawEntry,
};
#[cfg(not(target_arch = "wasm32"))]
pub use ink_format::write_ink_document_to_file;
pub use png_codec::{decode_png_rgba8, encode_rgba8_to_png, png_bytes_to_data_url, to_base64};
pub mod noteink_njn;
