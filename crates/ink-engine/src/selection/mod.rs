//! Native sparse `R8Unorm` selection mask, selection tools/ops, floating selection buffer,
//! cross-document clipboard, and animated DX12 GPU Marching Ants overlay shader.

pub mod gpu_ants;
pub mod mask;
pub mod ops;

pub use gpu_ants::{GpuSelectionOverlay, LiveSelectionStroke, MARCHING_ANTS_WGSL};
pub use mask::{
    FloatingSelection, SelectionClipboard, SelectionCombineMode, SelectionMetaSnapshot,
    SparseSelectionMask, WandReferMode,
};
pub use ops::{
    clear_outside_selection, clear_selection_pixels, copy_selection, cut_selection,
    fill_selection_color, fill_selection_mask, move_selection_to_new_layer, paste_selection,
    select_lasso, select_layer_alpha, select_magic_wand, select_rect, MaskFillRegion,
    SelectionFillResult, SelectionOpResult,
};
