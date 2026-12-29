//! Paged addressing for the sparse active-stroke tile pools.
//!
//! A stroke pool is a list of independent `Rgba16Float` `Texture2DArray` pages instead of one
//! array that has to be reallocated and copied (with a CPU wait) every time a stroke outgrows it.
//! Growing allocates the next page and nothing else; the slots already in use never move.
//!
//! A slot is encoded as `page << STROKE_PAGE_SHIFT | layer`. Shaders bind every page of a pool
//! (pages that are not allocated yet get a 1-layer dummy) and pick the page with a `switch` in the
//! generated `<name>_load(xy, slot)` helper, so cross-tile neighbour reads (wet edge, projection
//! filtering) work no matter which page a neighbour landed on.

use crate::gpu_texture::EngineTextures;

/// Pages per pool. The stroke post pass binds two paged pools plus a paper texture, so the device
/// must expose at least [`STROKE_POOL_MIN_SAMPLED_TEXTURES`] sampled textures per stage.
///
/// WASM: WebGPU spec minimum is 16 sampled textures per stage; 7 pages × 2 pools + 2 = 16.
/// Native: 15 pages × 2 pools + 2 = 32 (D3D12 resource binding tier 1 guarantees ≥ 128).
#[cfg(not(target_arch = "wasm32"))]
pub const STROKE_POOL_PAGES: usize = 15;
#[cfg(target_arch = "wasm32")]
pub const STROKE_POOL_PAGES: usize = 7;
pub const STROKE_PAGE_SHIFT: u32 = 8;
/// Largest page (128 MiB of `Rgba16Float`); also fits the 256-layer WebGPU default limit.
pub const STROKE_PAGE_MAX_LAYERS: u32 = 1 << STROKE_PAGE_SHIFT;
pub const STROKE_PAGE_LAYER_MASK: u32 = STROKE_PAGE_MAX_LAYERS - 1;
pub const STROKE_POOL_MIN_SAMPLED_TEXTURES: u32 = 2 * STROKE_POOL_PAGES as u32 + 2;
/// Bytes of one `256×256` `Rgba16Float` stroke slot.
pub const STROKE_SLOT_BYTES: u64 = 256 * 256 * 8;

/// Layer count of page `page`: 32, 64, 128, then 256 for every further page (3 296 slots in all),
/// so a small stroke costs 16 MiB and growth never over-allocates by more than one 128 MiB page.
#[inline]
pub fn page_capacity(page: usize, max_layers: u32) -> u32 {
    (32u32 << page.min(3))
        .min(STROKE_PAGE_MAX_LAYERS)
        .min(max_layers.max(1))
}

/// Total slots a pool can address with all pages allocated.
pub fn max_pool_slots(max_layers: u32) -> u32 {
    (0..STROKE_POOL_PAGES).map(|p| page_capacity(p, max_layers)).sum()
}

#[inline]
pub fn encode_slot(page: usize, layer: u32) -> u32 {
    ((page as u32) << STROKE_PAGE_SHIFT) | layer
}

#[inline]
pub fn slot_page(slot: u32) -> usize {
    (slot >> STROKE_PAGE_SHIFT) as usize
}

#[inline]
pub fn slot_layer(slot: u32) -> u32 {
    slot & STROKE_PAGE_LAYER_MASK
}

/// Binding index of `page` for a pool whose page 0 keeps the shader's original `binding0` and
/// whose further pages sit at `extra_base..extra_base + STROKE_POOL_PAGES - 1`.
#[inline]
pub fn page_binding(binding0: u32, extra_base: u32, page: usize) -> u32 {
    if page == 0 {
        binding0
    } else {
        extra_base + page as u32 - 1
    }
}

/// WGSL declarations of all pages of pool `name` plus `fn <name>_load(xy, slot) -> vec4<f32>`.
/// `slot` must be a non-negative encoded slot.
pub fn paged_pool_wgsl(name: &str, group: u32, binding0: u32, extra_base: u32) -> String {
    let mut s = String::new();
    for p in 0..STROKE_POOL_PAGES {
        s.push_str(&format!(
            "@group({group}) @binding({}) var {name}_p{p}: texture_2d_array<f32>;\n",
            page_binding(binding0, extra_base, p)
        ));
    }
    s.push_str(&format!(
        "fn {name}_load(xy: vec2<i32>, slot: i32) -> vec4<f32> {{\n    let s = u32(max(slot, 0));\n    let layer = i32(s & {STROKE_PAGE_LAYER_MASK}u);\n    switch (s >> {STROKE_PAGE_SHIFT}u) {{\n"
    ));
    for p in 0..STROKE_POOL_PAGES - 1 {
        s.push_str(&format!(
            "        case {p}u: {{ return textureLoad({name}_p{p}, xy, layer, 0); }}\n"
        ));
    }
    s.push_str(&format!(
        "        default: {{ return textureLoad({name}_p{}, xy, layer, 0); }}\n    }}\n}}\n",
        STROKE_POOL_PAGES - 1
    ));
    s
}

/// Appends the layout entries of pages `1..` for every paged pool `(binding0, extra_base)` in
/// `pools`, each cloned from the pool's page-0 entry already present in `entries`.
pub fn with_extra_page_layouts(
    mut entries: Vec<wgpu::BindGroupLayoutEntry>,
    pools: &[(u32, u32)],
) -> Vec<wgpu::BindGroupLayoutEntry> {
    for &(binding0, extra_base) in pools {
        let base = *entries
            .iter()
            .find(|e| e.binding == binding0)
            .expect("paged pool page-0 layout entry");
        for p in 1..STROKE_POOL_PAGES {
            entries.push(wgpu::BindGroupLayoutEntry {
                binding: page_binding(binding0, extra_base, p),
                ..base
            });
        }
    }
    entries
}

/// Appends bind group entries for pages `1..` of a paged pool; the caller binds `views[0]` at
/// `binding0` itself.
pub fn with_extra_page_views<'a>(
    mut entries: Vec<wgpu::BindGroupEntry<'a>>,
    binding0: u32,
    extra_base: u32,
    views: &[&'a wgpu::TextureView; STROKE_POOL_PAGES],
) -> Vec<wgpu::BindGroupEntry<'a>> {
    for (p, v) in views.iter().enumerate().skip(1) {
        entries.push(wgpu::BindGroupEntry {
            binding: page_binding(binding0, extra_base, p),
            resource: wgpu::BindingResource::TextureView(v),
        });
    }
    entries
}

/// Page views for a single (non-paged) atlas: the atlas at page 0, `dummy` everywhere else.
pub fn single_page_views<'a>(
    atlas: &'a wgpu::TextureView,
    dummy: &'a wgpu::TextureView,
) -> [&'a wgpu::TextureView; STROKE_POOL_PAGES] {
    let mut views = [dummy; STROKE_POOL_PAGES];
    views[0] = atlas;
    views
}

/// 1×1×1 `Rgba16Float` array bound in place of pages that are not allocated.
pub fn create_dummy_page(device: &wgpu::Device) -> (wgpu::Texture, wgpu::TextureView) {
    let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
        label: Some("ink-stroke-pool-dummy-page"),
        size: wgpu::Extent3d {
            width: 1,
            height: 1,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba16Float,
        usage: wgpu::TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    });
    let view = texture.create_view(&wgpu::TextureViewDescriptor {
        label: Some("ink-stroke-pool-dummy-page"),
        dimension: Some(wgpu::TextureViewDimension::D2Array),
        ..Default::default()
    });
    (texture, view)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_layout_addresses_well_past_2048_slots() {
        assert_eq!(page_capacity(0, 2048), 32);
        assert_eq!(page_capacity(1, 2048), 64);
        assert_eq!(page_capacity(2, 2048), 128);
        assert_eq!(page_capacity(3, 2048), 256);
        assert_eq!(page_capacity(14, 2048), 256);
        assert!(max_pool_slots(2048) > 3000);
        // The 256-layer WebGPU default (conservative device) addresses the same number of slots.
        assert_eq!(max_pool_slots(256), max_pool_slots(2048));
        let slot = encode_slot(9, 200);
        assert_eq!((slot_page(slot), slot_layer(slot)), (9, 200));
        // Encoded slots go through `f32` in the projection instance buffer.
        assert!(encode_slot(STROKE_POOL_PAGES - 1, STROKE_PAGE_LAYER_MASK) < (1 << 24));
    }

    #[test]
    fn generated_wgsl_declares_every_page() {
        let src = paged_pool_wgsl("acc_pool", 0, 2, 40);
        assert!(src.contains("@group(0) @binding(2) var acc_pool_p0"));
        assert!(src.contains("@group(0) @binding(40) var acc_pool_p1"));
        assert!(src.contains(&format!(
            "@binding({}) var acc_pool_p{}",
            40 + STROKE_POOL_PAGES - 2,
            STROKE_POOL_PAGES - 1
        )));
        assert!(src.contains("fn acc_pool_load(xy: vec2<i32>, slot: i32) -> vec4<f32>"));
    }
}
