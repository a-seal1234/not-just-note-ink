//! Phase 2: Flat-color vector mesh fill shader for the offscreen GPU vector pass.
//!
//! Renders triangulated vector stroke outlines as flat-colored triangles in
//! screen space. The CPU pre-transforms vertices from document space to
//! screen space (f64 → f32) with the camera transform, so this shader is
//! a simple identity projection + flat fill.

/// Builds the WGSL source for the vector mesh flat-color fill pipeline.
pub fn build_vector_mesh_shader_wgsl() -> String {
    // Vertex shader: pass through screen-space positions
    // Fragment shader: flat color with opacity
    r#"
@group(0) @binding(0) var<uniform> params: vec4<f32>; // rgb + opacity

struct VertexInput {
    @location(0) position: vec2<f32>,
};

struct VertexOutput {
    @builtin(position) clip_position: vec4<f32>,
};

@vertex
fn vs_main(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    // Screen-space coordinates → NDC
    // The CPU already transformed to screen pixels; we just map to clip space.
    // viewport_size is passed via params.w (unused here — the CPU handles the transform)
    output.clip_position = vec4<f32>(input.position, 0.0, 1.0);
    return output;
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(params.xyz, params.w);
}
"#
    .to_string()
}