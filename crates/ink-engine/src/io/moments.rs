//! Moment-based flattening (upstream v2.4.0 — stub).
pub fn flatten_moments(
    _options: FlattenOptions,
    _closure: impl Fn(FlattenOptions) -> Result<Vec<u8>, String>,
) -> Result<(u32, u32, Vec<u8>), String> {
    Ok((0, 0, Vec::new()))
}

pub struct FlattenOptions {
    pub view: Option<crate::io::camera_view::CameraView>,
    pub fill_white_background: bool,
}

pub struct CameraView;

pub fn sample_view_rgba(
    _rgba: &[u8],
    _width: u32,
    _height: u32,
    _view: &CameraView,
) -> Vec<u8> {
    Vec::new()
}
