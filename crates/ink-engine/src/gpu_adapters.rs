//! Lightweight GPU adapter listing for hardware info on Linux and macOS (settings,
//! diagnostics).
//!
//! Creates a bare Vulkan (macOS: Metal) instance, lists its physical devices and drops the
//! instance again: no window, surface or logical device is created, so it is safe to call while
//! the engine runs.

#[cfg(target_os = "linux")]
const BACKENDS: wgpu::Backends = wgpu::Backends::VULKAN;
#[cfg(target_os = "macos")]
const BACKENDS: wgpu::Backends = wgpu::Backends::METAL;

/// What kind of device an adapter is, as the driver reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GpuAdapterKind {
    Discrete,
    Integrated,
    /// Virtual GPU (VM passthrough / paravirtual).
    Virtual,
    /// Software rasterizer (llvmpipe / lavapipe).
    Cpu,
    Other,
}

/// One physical device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GpuAdapterSummary {
    pub name: String,
    /// PCI vendor ID (0x10DE NVIDIA, 0x1002 AMD, 0x8086 Intel); 0 when unknown.
    pub vendor_id: u32,
    /// PCI device ID; 0 when unknown.
    pub device_id: u32,
    pub kind: GpuAdapterKind,
    /// Driver name and version as the driver reports them (may be empty).
    pub driver: String,
    /// Size of the largest `DEVICE_LOCAL` memory heap. For a discrete GPU this is its VRAM;
    /// for integrated and software adapters it is a share of system RAM. On macOS with an
    /// integrated (Apple Silicon) GPU it is the whole unified memory.
    pub device_local_bytes: u64,
}

fn kind_of(device_type: wgpu::DeviceType) -> GpuAdapterKind {
    match device_type {
        wgpu::DeviceType::DiscreteGpu => GpuAdapterKind::Discrete,
        wgpu::DeviceType::IntegratedGpu => GpuAdapterKind::Integrated,
        wgpu::DeviceType::VirtualGpu => GpuAdapterKind::Virtual,
        wgpu::DeviceType::Cpu => GpuAdapterKind::Cpu,
        wgpu::DeviceType::Other => GpuAdapterKind::Other,
    }
}

#[cfg(target_os = "linux")]
fn largest_device_local_heap(adapter: &wgpu::Adapter) -> u64 {
    // SAFETY: the HAL adapter is only borrowed for this read-only query while `adapter`
    // (and with it the Vulkan instance) is alive; no handles escape this function.
    unsafe {
        let Some(hal) = adapter.as_hal::<wgpu::hal::api::Vulkan>() else {
            return 0;
        };
        let instance = hal.shared_instance().raw_instance();
        let props = instance.get_physical_device_memory_properties(hal.raw_physical_device());
        props
            .memory_heaps_as_slice()
            .iter()
            .filter(|heap| heap.flags.contains(ash::vk::MemoryHeapFlags::DEVICE_LOCAL))
            .map(|heap| heap.size)
            .max()
            .unwrap_or(0)
    }
}

/// Apple Silicon has one memory pool for CPU and GPU, so the integrated adapter's "video
/// memory" is the installed RAM (`hw.memsize`). Discrete and virtual GPUs report 0 (unknown).
#[cfg(target_os = "macos")]
fn largest_device_local_heap(adapter: &wgpu::Adapter) -> u64 {
    if adapter.get_info().device_type != wgpu::DeviceType::IntegratedGpu {
        return 0;
    }
    let mut bytes = 0u64;
    let mut len = std::mem::size_of::<u64>();
    // SAFETY: `hw.memsize` is a 64-bit integer; `bytes` and `len` describe exactly that buffer.
    let status = unsafe {
        libc::sysctlbyname(
            c"hw.memsize".as_ptr(),
            (&mut bytes as *mut u64).cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if status == 0 {
        bytes
    } else {
        0
    }
}

/// Lists the adapters of this machine. Returns an empty list when no loader or driver is
/// installed.
pub fn enumerate_gpu_adapters() -> Vec<GpuAdapterSummary> {
    let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
    desc.backends = BACKENDS;
    desc.flags = wgpu::InstanceFlags::empty();
    let instance = wgpu::Instance::new(desc);
    let adapters = pollster::block_on(instance.enumerate_adapters(BACKENDS));
    adapters
        .iter()
        .map(|adapter| {
            let info = adapter.get_info();
            let driver = [info.driver.trim(), info.driver_info.trim()]
                .iter()
                .filter(|s| !s.is_empty())
                .copied()
                .collect::<Vec<_>>()
                .join(" ");
            GpuAdapterSummary {
                name: info.name.trim().to_string(),
                vendor_id: info.vendor,
                device_id: info.device,
                kind: kind_of(info.device_type),
                driver,
                device_local_bytes: largest_device_local_heap(adapter),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enumerates_without_panicking_and_reports_sane_fields() {
        let adapters = enumerate_gpu_adapters();
        for a in &adapters {
            assert!(!a.name.is_empty(), "adapter without a name: {a:?}");
            eprintln!("[gpu_adapters] {a:?}");
        }
        // The CI image installs Mesa's lavapipe, so at least the software adapter is there.
        // Hosted macOS runners may or may not expose a paravirtual Metal device.
        if cfg!(target_os = "linux") && std::env::var_os("CI").is_some() {
            assert!(!adapters.is_empty(), "no Vulkan adapter found on CI (lavapipe expected)");
        }
    }

    #[test]
    fn is_repeatable() {
        let first: Vec<_> = enumerate_gpu_adapters().into_iter().map(|a| a.name).collect();
        let second: Vec<_> = enumerate_gpu_adapters().into_iter().map(|a| a.name).collect();
        assert_eq!(first, second);
    }
}
