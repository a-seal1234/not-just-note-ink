//! Developer tool: paints strokes with imported brushes and no window (see `tools/brush-sheet`).
//!
//!     cargo run -p ink-engine --example brush_sheet -- <JOB.json>...
//!
//! A job lists the uploaded tip and paper textures and, for every brush, the engine config the
//! app would send plus the strokes to paint. Each result is written as raw RGBA8 next to the job.

use ink_engine::brush::{downscale_tip_rgba8_for_upload, NativeBrushConfig};
use ink_engine::gpu::GpuRenderer;
use ink_engine::io::decode_png_rgba8;
use ink_engine::types::{ScratchpadStrokeInput, SurfaceTarget};
use ink_engine::BrushTextureKind;
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Deserialize)]
struct Texture {
    hash: String,
    kind: String,
    format: String,
    width: u32,
    height: u32,
    file: PathBuf,
}

#[derive(Deserialize)]
struct Picture {
    out: PathBuf,
    config: NativeBrushConfig,
    strokes: Vec<ScratchpadStrokeInput>,
}

#[derive(Deserialize)]
struct Job {
    width: u32,
    height: u32,
    textures: Vec<Texture>,
    pictures: Vec<Picture>,
}

fn upload(renderer: &mut GpuRenderer, dir: &Path, tex: Texture) -> Result<(), String> {
    let data = std::fs::read(dir.join(&tex.file)).map_err(|e| e.to_string())?;
    let (mut w, mut h, mut rgba) = if tex.format == "png" {
        decode_png_rgba8(&data)?
    } else {
        (tex.width, tex.height, data)
    };
    let kind = if tex.kind == "paper" {
        BrushTextureKind::Paper
    } else {
        // Same as `native_engine_upload_brush_texture`.
        (w, h, rgba) = downscale_tip_rgba8_for_upload(w, h, rgba);
        BrushTextureKind::Tip
    };
    renderer.upload_brush_texture(tex.hash, kind, false, w, h, rgba)
}

fn main() -> Result<(), String> {
    let paths: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    if paths.is_empty() {
        return Err("Usage: brush_sheet <JOB.json>...".into());
    }
    std::thread::scope(|scope| {
        let jobs: Vec<_> = paths.iter().map(|p| scope.spawn(move || run(p))).collect();
        jobs.into_iter()
            .try_for_each(|job| job.join().map_err(|_| "a job panicked".to_string())?)
    })
}

fn run(path: &Path) -> Result<(), String> {
    let dir = path.parent().unwrap_or(Path::new(".")).to_path_buf();
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let job: Job = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;

    let mut renderer = GpuRenderer::new(
        SurfaceTarget::Headless {
            width: 256,
            height: 256,
        },
        job.width,
        job.height,
    )?;
    for tex in job.textures {
        upload(&mut renderer, &dir, tex)?;
    }
    for pic in job.pictures {
        let started = Instant::now();
        let (w, h, rgba) = renderer.render_scratchpad_preview_rgba8(
            &pic.config,
            &pic.strokes,
            job.width,
            job.height,
            &Default::default(),
            None,
        )?;
        if (w, h) != (job.width, job.height) {
            return Err(format!("the engine limits a picture to {w}x{h}"));
        }
        std::fs::write(dir.join(&pic.out), rgba).map_err(|e| e.to_string())?;
        println!("{} {:.0} ms", pic.out.display(), started.elapsed().as_secs_f64() * 1e3);
    }
    Ok(())
}
