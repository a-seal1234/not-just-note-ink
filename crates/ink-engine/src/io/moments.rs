//! Moment-based flattening (upstream v2.4.0 — stub).
pub fn flatten_moments(
    _options: crate::compositor::FlattenOptions,
    _closure: impl Fn(crate::compositor::FlattenOptions) -> Result<(u32, u32, Vec<u8>), String>,
) -> Result<(u32, u32, Vec<u8>), String> {
    Ok((0, 0, Vec::new()))
}

pub fn sample_view_rgba(
    _rgba: &[u8],
    _width: u32,
    _height: u32,
    _view: &crate::compositor::FlattenView,
) -> Vec<u8> {
    Vec::new()
}
