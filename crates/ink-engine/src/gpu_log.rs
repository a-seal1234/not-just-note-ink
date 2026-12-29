//! Hands GPU errors and adapter details to the host, which writes them to `engine.log`.
//!
//! wgpu validation errors don't stop the engine: the frame just misses what the rejected command
//! would have drawn. In a release build stderr goes nowhere, so without this a blank canvas on a
//! user's machine leaves no trace.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

type Sink = Box<dyn Fn(&str) + Send + Sync>;

static SINK: OnceLock<Sink> = OnceLock::new();
static REPEATS: Mutex<Option<RepeatFilter>> = Mutex::new(None);

/// Different errors written per run. A broken driver can report one for every draw call.
const MAX_DISTINCT_ERRORS: usize = 50;
const MAX_ERROR_CHARS: usize = 2000;

/// Sets where the lines go. Only the first call counts.
pub fn set_sink(sink: impl Fn(&str) + Send + Sync + 'static) {
    let _ = SINK.set(Box::new(sink));
}

/// Writes one line.
pub(crate) fn info(line: &str) {
    if let Some(sink) = SINK.get() {
        sink(line);
    }
}

/// Writes an error. The same error can come back every frame, so repeats are only written at
/// 10, 100, 1000, ... occurrences.
pub(crate) fn error(kind: &str, message: &str) {
    let Some(sink) = SINK.get() else {
        return;
    };
    let line = {
        let mut guard = REPEATS.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get_or_insert_with(RepeatFilter::default)
            .line_for(kind, message)
    };
    if let Some(line) = line {
        sink(&line);
    }
}

#[derive(Default)]
struct RepeatFilter {
    counts: HashMap<String, u64>,
    full: bool,
}

impl RepeatFilter {
    fn line_for(&mut self, kind: &str, message: &str) -> Option<String> {
        let text: String = message
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(MAX_ERROR_CHARS)
            .collect();
        let key = format!("{kind}: {text}");
        if let Some(count) = self.counts.get_mut(&key) {
            *count += 1;
            let n = *count;
            return is_power_of_ten(n).then(|| format!("{key} (seen {n} times)"));
        }
        if self.counts.len() >= MAX_DISTINCT_ERRORS {
            let first = !std::mem::replace(&mut self.full, true);
            return first.then(|| "Too many different GPU errors, new ones are not logged".to_string());
        }
        self.counts.insert(key.clone(), 1);
        Some(key)
    }
}

fn is_power_of_ten(mut n: u64) -> bool {
    while n >= 10 && n % 10 == 0 {
        n /= 10;
    }
    n == 1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_errors_are_logged_at_powers_of_ten() {
        let mut filter = RepeatFilter::default();
        let lines: Vec<String> = (0..1000)
            .filter_map(|_| filter.line_for("GPU validation error", "bad\n  bind group"))
            .collect();
        assert_eq!(
            lines,
            [
                "GPU validation error: bad bind group",
                "GPU validation error: bad bind group (seen 10 times)",
                "GPU validation error: bad bind group (seen 100 times)",
                "GPU validation error: bad bind group (seen 1000 times)",
            ]
        );
    }

    #[test]
    fn different_errors_are_capped() {
        let mut filter = RepeatFilter::default();
        let logged = (0..500)
            .filter(|i| filter.line_for("e", &format!("error {i}")).is_some())
            .count();
        assert_eq!(logged, MAX_DISTINCT_ERRORS + 1);
    }

    /// A real rejected command on a real device must reach the sink, next to the adapter line.
    #[test]
    fn validation_errors_and_adapter_details_reach_the_sink() {
        static LINES: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let _guard = crate::lock_dx12_test();
        // The sink outlives this test: a failure here must not poison the lock for all the others.
        set_sink(|line| {
            LINES.lock().unwrap_or_else(|e| e.into_inner()).push(line.to_string());
        });
        let Ok(renderer) = crate::gpu::GpuRenderer::new_with_options_uncached(
            crate::types::SurfaceTarget::Headless { width: 64, height: 64 },
            64,
            64,
            64 * 1024 * 1024,
            Default::default(),
        ) else {
            return;
        };
        // Zero-sized textures are invalid.
        let _ = wgpu::Device::create_texture(renderer.device(), &wgpu::TextureDescriptor {
            label: Some("gpu-log-test-invalid"),
            size: wgpu::Extent3d { width: 0, height: 1, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let lines = LINES.lock().unwrap_or_else(|e| e.into_inner()).clone();
        println!("{lines:#?}");
        assert!(lines.iter().any(|l| l.starts_with("GPU adapter: ") && l.contains("driver=")));
        assert!(lines
            .iter()
            .any(|l| l.starts_with("GPU validation error: ") && l.contains("gpu-log-test-invalid")));
    }
}
