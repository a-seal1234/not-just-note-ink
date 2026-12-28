//! Camera view sampling (upstream v2.4.0 — stub).

pub struct CameraView;

pub fn sample_view_rgba(
    _rgba: &[u8],
    _width: u32,
    _height: u32,
    _view: &crate::compositor::FlattenView,
) -> Vec<u8> {
    Vec::new()
}
