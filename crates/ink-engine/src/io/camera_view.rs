//! Camera view sampling (upstream v2.4.0 — stub).
pub fn sample_view_rgba(
    _doc: &crate::document::Document,
    _view: &(),
    _width: u32,
    _height: u32,
) -> Vec<u8> {
    vec![0u8; (_width as usize) * (_height as usize) * 4]
}
