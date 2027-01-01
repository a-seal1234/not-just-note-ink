//! Starts the graphics device while the app's windows are still being created.
//!
//! Creating the web view windows takes about as long as creating the device and compiling the
//! first-frame shaders, and neither needs the other. The host calls [`start`] as soon as it knows
//! this launch will run, and the first window renderer picks the result up with [`take`]. When
//! anything is missing or different from what the renderer would have chosen itself, it is dropped
//! and the renderer starts from scratch, as if this file did not exist.

use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use super::GpuRenderer;
use crate::compositor::renderer::CompositorPipelines;
use crate::types::GpuInitPreferences;

/// The shaders the first frame needs. The formats are a guess until the window surface exists.
#[derive(Clone)]
pub(super) struct FirstFramePipelines {
    pub surface_format: wgpu::TextureFormat,
    pub target_format: wgpu::TextureFormat,
    pub compositor: Arc<CompositorPipelines>,
    pub cursor_bgl: wgpu::BindGroupLayout,
    pub cursor: wgpu::RenderPipeline,
}

pub(super) struct EarlyGpu {
    pub compiler_label: &'static str,
    pub instance: wgpu::Instance,
    pub adapter: wgpu::Adapter,
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub pipelines: FirstFramePipelines,
}

struct Pending {
    preferences: GpuInitPreferences,
    thread: JoinHandle<Result<EarlyGpu, String>>,
}

static PENDING: Mutex<Option<Pending>> = Mutex::new(None);

/// Global lock to serialize early GPU start across test threads — prevents Vulkan loader race.
static START_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Starts creating the device in the background. Does nothing for the software renderers.
pub fn start(preferences: GpuInitPreferences) {
    if preferences.force_cpu_renderer || preferences.force_software_adapter {
        return;
    }
    let _guard = START_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    if pending.is_some() {
        return;
    }
    // The shader compilers can overflow the default 2 MB stack.
    let thread = std::thread::Builder::new()
        .name("ink-gpu-early-start".to_string())
        .stack_size(8 * 1024 * 1024)
        .spawn(move || create(preferences));
    if let Ok(thread) = thread {
        *pending = Some(Pending { preferences, thread });
    }
}

/// Waits for the device from [`start`]. `None` when there is none or it cannot be used; it is
/// handed out once, so a device rebuilt after a loss never gets the old one.
pub(super) fn take(preferences: GpuInitPreferences) -> Option<EarlyGpu> {
    let pending = PENDING.lock().unwrap_or_else(|e| e.into_inner()).take()?;
    let result = pending
        .thread
        .join()
        .unwrap_or_else(|_| Err("the early start thread panicked".to_string()));
    match result {
        Ok(early) if pending.preferences == preferences => Some(early),
        Ok(_) => None,
        Err(err) => {
            crate::gpu_log::info(&format!("Early graphics start not used: {err}"));
            None
        }
    }
}

fn create(preferences: GpuInitPreferences) -> Result<EarlyGpu, String> {
    // Only the preferred compiler: the fallbacks belong to the normal start.
    let (compiler_label, compiler) = GpuRenderer::shader_compiler_passes()
        .into_iter()
        .next()
        .ok_or("no shader compiler")?;
    let instance = GpuRenderer::create_platform_instance(compiler);
    let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
        power_preference: GpuRenderer::wgpu_power_preference(preferences),
        force_fallback_adapter: false,
        compatible_surface: None,
        apply_limit_buckets: false,
    }))
    .map_err(|e| format!("no adapter: {e}"))?;
    let info = adapter.get_info();
    if info.device_type == wgpu::DeviceType::Cpu {
        return Err("only a software adapter was found".to_string());
    }
    let (device, queue) = GpuRenderer::request_engine_device(&adapter, false)?;

    // What `pick_surface_format` chooses on every DX12 composition surface.
    let surface_format = wgpu::TextureFormat::Bgra8Unorm;
    // The window has no size yet when the renderer makes this choice either.
    let (target_format, _) = crate::compositor::target_policy::choose_viewport_target_format(
        info.device_type,
        1,
        crate::compositor::target_policy::effective_largest_display_pixels(),
    );
    let compositor = Arc::new(CompositorPipelines::new_with_target_format(
        &device,
        surface_format,
        target_format,
    ));
    let cursor_bgl = super::create_cursor_bgl(&device);
    let cursor = super::create_cursor_pipeline(&device, &cursor_bgl, surface_format);
    Ok(EarlyGpu {
        compiler_label,
        instance,
        adapter,
        device,
        queue,
        pipelines: FirstFramePipelines {
            surface_format,
            target_format,
            compositor,
            cursor_bgl,
            cursor,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The early device must be usable by the renderer, be handed out once, and never be used by
    /// a renderer that wants another graphics card.
    #[test]
    fn early_device_is_used_once_and_only_for_the_same_preferences() {
        let _guard = crate::lock_dx12_test();
        let prefs = GpuInitPreferences::default();
        start(GpuInitPreferences { force_cpu_renderer: true, ..prefs });
        assert!(take(prefs).is_none(), "the CPU renderer needs no device");

        start(prefs);
        let other = GpuInitPreferences {
            power_preference: crate::types::GpuPowerPreference::LowPower,
            ..prefs
        };
        assert!(take(other).is_none());
        assert!(take(prefs).is_none(), "a rejected device is gone");

        start(prefs);
        let Some(early) = take(prefs) else {
            return; // no graphics card on this machine
        };
        assert!(take(prefs).is_none());
        let compositor = Arc::clone(&early.pipelines.compositor);
        let renderer = GpuRenderer::build_from_early(
            early,
            crate::types::SurfaceTarget::Headless { width: 64, height: 64 },
            64,
            64,
            64 * 1024 * 1024,
            prefs,
        )
        .expect("the renderer accepts the early device");
        assert!(
            Arc::ptr_eq(&compositor, &renderer.compositor.pipelines_arc()),
            "the first-frame shaders were compiled a second time"
        );
        assert_eq!(renderer.validation_error_count(), 0);
    }
}
