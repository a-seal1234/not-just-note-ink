use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabletStatus {
    pub active: bool,
    pub backend: String, // "wintab" | "windows-ink" | "wayland-tablet" | "xinput2" | "none"
    pub wintab_available: bool,
    pub windows_ink_available: bool,
    pub device_name: Option<String>,
    pub max_pressure: u32,
}

#[derive(Debug, Clone, Copy)]
pub struct TabletSample {
    pub client_x: f32,
    pub client_y: f32,
    pub pressure: f32,
    pub tilt_x: f32,
    pub tilt_y: f32,
    pub twist: f32,
    pub timestamp_ms: f64,
    pub buttons: u16,
    pub phase: u8,   // 0=hover, 1=down, 2=move/drag, 3=up, 4=leave
    pub backend: u8, // 1=wintab, 2=windows-ink
}

/// High-precision pen sample forwarded from WebView2 DOM `PointerEvent`s (`pointerType === 'pen'`)
/// strictly as a fallback when neither WinTab nor same-process Win32 `WM_POINTER*` is delivering
/// packets (e.g. Windows Ink enabled over cross-process `Chrome_RenderWidgetHostHWND`).
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebviewPenSample {
    pub phys_x: f32,
    pub phys_y: f32,
    pub pressure: f32,
    pub tilt_x: f32,
    pub tilt_y: f32,
    pub twist: f32,
    pub timestamp_ms: f64,
    pub phase: u8, // 0=hover, 1=down, 2=move, 3=up, 4=leave
    #[serde(default)]
    pub is_eraser: bool,
    #[serde(default)]
    pub space_key: bool,
    #[serde(default)]
    pub ctrl_key: bool,
    #[serde(default)]
    pub shift_key: bool,
    #[serde(default)]
    pub alt_key: bool,
}

/// Single-finger touch sample forwarded from WebView2 DOM `PointerEvent`s (`pointerType === 'touch'`)
/// into the native DX12 `ink-engine` SPSC ring when single-finger drawing/tools are enabled.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebviewTouchSample {
    pub phys_x: f32,
    pub phys_y: f32,
    #[serde(default)]
    pub pressure: f32,
    pub timestamp_ms: f64,
    pub phase: u8, // 1=down, 2=move, 3=up, 4=leave/cancel
    #[serde(default)]
    pub is_eraser: bool,
    #[serde(default)]
    pub ctrl_key: bool,
    #[serde(default)]
    pub shift_key: bool,
    #[serde(default)]
    pub alt_key: bool,
}

/// Normalizes W3C PointerEvent touch pressure for native GPU finger strokes.
/// Standard non-pressure touchscreens report `0.0` or constant `0.5` while touching; map those
/// to `1.0` (matching mouse strokes) while preserving genuine variable force-touch pressure.
#[inline]
pub fn normalize_touch_pressure(raw: f32) -> f32 {
    if !raw.is_finite() || raw <= 0.0 || (raw - 0.5).abs() < 0.002 {
        1.0
    } else {
        raw.clamp(0.006, 1.0)
    }
}

/// Decoded WinTab packet normalized across drivers that omit optional axes such as `PK_ORIENTATION`
/// (tilt) or `PK_CURSOR`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DecodedWtPacket {
    pub pk_status: u32,
    pub pk_time: u32,
    pub pk_cursor: u32,
    pub pk_buttons: u32,
    pub pk_x: i32,
    pub pk_y: i32,
    pub pk_normal_pressure: u32,
    pub or_azimuth: i32,
    pub or_altitude: i32,
    pub or_twist: i32,
}

pub const WT_PK_CONTEXT: u32 = 0x0001;
pub const WT_PK_STATUS: u32 = 0x0002;
pub const WT_PK_TIME: u32 = 0x0004;
pub const WT_PK_CHANGED: u32 = 0x0008;
pub const WT_PK_SERIAL_NUMBER: u32 = 0x0010;
pub const WT_PK_CURSOR: u32 = 0x0020;
pub const WT_PK_BUTTONS: u32 = 0x0040;
pub const WT_PK_X: u32 = 0x0080;
pub const WT_PK_Y: u32 = 0x0100;
pub const WT_PK_Z: u32 = 0x0200;
pub const WT_PK_NORMAL_PRESSURE: u32 = 0x0400;
pub const WT_PK_TANGENT_PRESSURE: u32 = 0x0800;
pub const WT_PK_ORIENTATION: u32 = 0x1000;
pub const WT_PK_ROTATION: u32 = 0x2000;
const WT_KNOWN_PK_MASK: u32 = WT_PK_CONTEXT
    | WT_PK_STATUS
    | WT_PK_TIME
    | WT_PK_CHANGED
    | WT_PK_SERIAL_NUMBER
    | WT_PK_CURSOR
    | WT_PK_BUTTONS
    | WT_PK_X
    | WT_PK_Y
    | WT_PK_Z
    | WT_PK_NORMAL_PRESSURE
    | WT_PK_TANGENT_PRESSURE
    | WT_PK_ORIENTATION
    | WT_PK_ROTATION;

/// Dynamic byte-offset layout for WinTab 1.4 packets matching the exact `lcPktData` bitmask
/// returned by the driver's `WTOpenW`/`WTGetW` call. Allows non-tilt tablets (which strip
/// `PK_ORIENTATION` from `lcPktData`) to open WinTab cleanly instead of failing back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WintabPacketLayout {
    pub mask: u32,
    pub stride: usize,
    pub off_status: Option<usize>,
    pub off_time: Option<usize>,
    pub off_cursor: Option<usize>,
    pub off_buttons: Option<usize>,
    pub off_x: usize,
    pub off_y: usize,
    pub off_normal_pressure: Option<usize>,
    pub off_orientation: Option<usize>,
}

impl WintabPacketLayout {
    pub fn from_mask(mask: u32) -> Option<Self> {
        if (mask & !WT_KNOWN_PK_MASK) != 0 {
            return None;
        }
        if (mask & (WT_PK_X | WT_PK_Y)) != (WT_PK_X | WT_PK_Y) {
            return None;
        }
        let mut offset = 0usize;
        let mut max_align = 4usize;

        let mut advance = |size: usize, align: usize| -> usize {
            max_align = max_align.max(align);
            let rem = offset % align;
            if rem != 0 {
                offset += align - rem;
            }
            let pos = offset;
            offset += size;
            pos
        };

        if (mask & WT_PK_CONTEXT) != 0 {
            let _ = advance(std::mem::size_of::<usize>(), std::mem::align_of::<usize>());
        }
        let off_status = ((mask & WT_PK_STATUS) != 0).then(|| advance(4, 4));
        let off_time = ((mask & WT_PK_TIME) != 0).then(|| advance(4, 4));
        if (mask & WT_PK_CHANGED) != 0 {
            let _ = advance(4, 4);
        }
        if (mask & WT_PK_SERIAL_NUMBER) != 0 {
            let _ = advance(4, 4);
        }
        let off_cursor = ((mask & WT_PK_CURSOR) != 0).then(|| advance(4, 4));
        let off_buttons = ((mask & WT_PK_BUTTONS) != 0).then(|| advance(4, 4));
        let off_x = advance(4, 4);
        let off_y = advance(4, 4);
        if (mask & WT_PK_Z) != 0 {
            let _ = advance(4, 4);
        }
        let off_normal_pressure = ((mask & WT_PK_NORMAL_PRESSURE) != 0).then(|| advance(4, 4));
        if (mask & WT_PK_TANGENT_PRESSURE) != 0 {
            let _ = advance(4, 4);
        }
        let off_orientation = ((mask & WT_PK_ORIENTATION) != 0).then(|| advance(12, 4));
        if (mask & WT_PK_ROTATION) != 0 {
            let _ = advance(12, 4);
        }

        let rem = offset % max_align;
        let stride = if rem != 0 {
            offset + (max_align - rem)
        } else {
            offset
        };
        if stride == 0 {
            return None;
        }

        Some(Self {
            mask,
            stride,
            off_status,
            off_time,
            off_cursor,
            off_buttons,
            off_x,
            off_y,
            off_normal_pressure,
            off_orientation,
        })
    }

    #[inline]
    fn read_u32(buf: &[u8], off: usize) -> u32 {
        u32::from_ne_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
    }

    #[inline]
    fn read_i32(buf: &[u8], off: usize) -> i32 {
        i32::from_ne_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
    }

    #[inline]
    pub fn decode_packet(&self, raw: &[u8]) -> Option<DecodedWtPacket> {
        if raw.len() < self.stride {
            return None;
        }
        let (or_azimuth, or_altitude, or_twist) = if let Some(off) = self.off_orientation {
            (
                Self::read_i32(raw, off),
                Self::read_i32(raw, off + 4),
                Self::read_i32(raw, off + 8),
            )
        } else {
            (0, 0, 0)
        };
        Some(DecodedWtPacket {
            pk_status: self.off_status.map_or(0, |o| Self::read_u32(raw, o)),
            pk_time: self.off_time.map_or(0, |o| Self::read_u32(raw, o)),
            pk_cursor: self.off_cursor.map_or(0, |o| Self::read_u32(raw, o)),
            pk_buttons: self.off_buttons.map_or(0, |o| Self::read_u32(raw, o)),
            pk_x: Self::read_i32(raw, self.off_x),
            pk_y: Self::read_i32(raw, self.off_y),
            pk_normal_pressure: self
                .off_normal_pressure
                .map_or(0, |o| Self::read_u32(raw, o)),
            or_azimuth,
            or_altitude,
            or_twist,
        })
    }
}

/// Maps a WebView2 DOM pen contact/eraser sample into `NativeInputSample::buttons` (low 8 bits).
/// Never sets barrel bits (2 | 4) during tip/eraser contact so ordinary stylus drawing can never
/// be hijacked into Hand/Pan.
#[inline]
pub fn decode_webview_pen_buttons(phase: u8, is_eraser: bool) -> u16 {
    let mut buttons: u16 = 0;
    if phase == 1 || phase == 2 {
        buttons |= 1;
    }
    if is_eraser {
        buttons |= 8;
    }
    buttons
}

/// Encodes DOM-captured keyboard modifiers from a `WebviewPenSample` into the high modifier byte
/// of `NativeInputSample::buttons`, matching `query_modifier_bits()`.
#[inline]
pub fn decode_webview_pen_modifiers(sample: &WebviewPenSample) -> u16 {
    let mut mod_bits = 0u16;
    if sample.shift_key {
        mod_bits |= 0x0100;
    }
    if sample.alt_key {
        mod_bits |= 0x0200;
    }
    if sample.space_key {
        mod_bits |= 0x0400;
    }
    if sample.ctrl_key {
        mod_bits |= 0x0800;
    }
    mod_bits
}

/// Assigns strictly monotonic QPC-anchored timestamps (ms) for a burst of coalesced WebView2
/// DOM `PointerEvent` pen samples while preserving genuine inter-sample spacing and avoiding
/// synthetic velocity spikes when DOM timestamps tie.
pub fn assign_webview_burst_timestamps(
    dom_timestamps: &[f64],
    now_qpc_ms: f64,
    last_qpc_ts_ms: f64,
    last_dom_ts_ms: f64,
    cadence: &mut PacketCadenceEstimator,
) -> Vec<f64> {
    let n = dom_timestamps.len();
    if n == 0 {
        return Vec::new();
    }

    if last_dom_ts_ms > 0.0 && dom_timestamps[0].is_finite() {
        let dt0 = dom_timestamps[0] - last_dom_ts_ms;
        if (1.0..=20.0).contains(&dt0) {
            cadence.record_interval(dt0);
        }
    }
    for i in 1..n {
        if dom_timestamps[i].is_finite() && dom_timestamps[i - 1].is_finite() {
            let dt = dom_timestamps[i] - dom_timestamps[i - 1];
            if (1.0..=20.0).contains(&dt) {
                cadence.record_interval(dt);
            }
        }
    }

    let med = cadence.median_ms();
    let mut dts = Vec::with_capacity(n);
    for i in 0..n {
        let dt = if i == 0 {
            if last_dom_ts_ms > 0.0 && dom_timestamps[0].is_finite() {
                let raw = dom_timestamps[0] - last_dom_ts_ms;
                if (0.25..=100.0).contains(&raw) {
                    raw
                } else {
                    med
                }
            } else {
                med
            }
        } else if dom_timestamps[i].is_finite() && dom_timestamps[i - 1].is_finite() {
            let raw = dom_timestamps[i] - dom_timestamps[i - 1];
            if (0.25..=50.0).contains(&raw) {
                raw
            } else {
                med
            }
        } else {
            med
        };
        dts.push(dt);
    }

    let internal_span: f64 = dts.iter().skip(1).copied().sum::<f64>().min(60.0);
    let mut start_ts = now_qpc_ms - internal_span;
    if last_qpc_ts_ms > 0.0 && start_ts < last_qpc_ts_ms + 0.25 {
        start_ts = last_qpc_ts_ms + dts[0].min(med);
    }

    let mut out = Vec::with_capacity(n);
    let mut cur = start_ts;
    out.push(cur);
    for &dt in dts.iter().skip(1) {
        cur += dt;
        out.push(cur);
    }
    out
}

pub const SAMPLE_WIRE_BYTES: usize = 36;

/// Rolling-window median estimator for hardware digitizer packet cadence (in ms).
/// Used when WinTab integer `pk_time` or Windows Ink `PerformanceCount` ties occur so
/// tied timestamps advance by the device's true report cadence instead of `+0.5 ms`
/// (which would synthesize a fake 2000 Hz = 8x velocity spike).
#[derive(Clone, Copy, Debug)]
pub struct PacketCadenceEstimator {
    samples: [f64; 16],
    len: usize,
    cursor: usize,
}

impl Default for PacketCadenceEstimator {
    fn default() -> Self {
        Self {
            samples: [4.0; 16],
            len: 0,
            cursor: 0,
        }
    }
}

impl PacketCadenceEstimator {
    pub const DEFAULT_CADENCE_MS: f64 = 4.0;

    #[allow(dead_code)]
    pub fn reset(&mut self) {
        self.len = 0;
        self.cursor = 0;
    }

    #[inline]
    pub fn record_interval(&mut self, dt_ms: f64) {
        if dt_ms.is_finite() && (1.0..=20.0).contains(&dt_ms) {
            self.samples[self.cursor] = dt_ms;
            self.cursor = (self.cursor + 1) % self.samples.len();
            if self.len < self.samples.len() {
                self.len += 1;
            }
        }
    }

    pub fn median_ms(&self) -> f64 {
        if self.len == 0 {
            return Self::DEFAULT_CADENCE_MS;
        }
        let mut sorted = [0.0f64; 16];
        sorted[..self.len].copy_from_slice(&self.samples[..self.len]);
        sorted[..self.len].sort_by(|a, b| a.total_cmp(b));
        if self.len % 2 == 1 {
            sorted[self.len / 2]
        } else {
            0.5 * (sorted[self.len / 2 - 1] + sorted[self.len / 2])
        }
    }
}

/// Assigns smooth, strictly monotonic timestamps (ms) for a burst of WinTab packets using
/// hardware `pk_time` deltas and rolling median packet cadence whenever integer `pk_time`
/// ties or clock collisions occur (zero `+0.5 ms` = 2000 Hz velocity spikes).
pub fn assign_wintab_burst_timestamps_into(
    pk_times: &[u32],
    ts_now: f64,
    last_ts_ms: f64,
    cadence: &mut PacketCadenceEstimator,
    out: &mut Vec<f64>,
) {
    out.clear();
    let count = pk_times.len();
    if count == 0 {
        return;
    }

    // Learn genuine positive inter-packet intervals from hardware pk_time (or single-packet delta).
    if count > 1 {
        for i in 1..count {
            let dt = pk_times[i].wrapping_sub(pk_times[i - 1]) as f64;
            if (1.0..=20.0).contains(&dt) {
                cadence.record_interval(dt);
            }
        }
    } else if last_ts_ms > 0.0 {
        let dt = ts_now - last_ts_ms;
        if (1.0..=20.0).contains(&dt) {
            cadence.record_interval(dt);
        }
    }

    let step_ms = cadence.median_ms().clamp(1.0, 20.0);

    if count == 1 {
        let ts = if last_ts_ms > 0.0 && ts_now < last_ts_ms + 0.25 {
            last_ts_ms + step_ms
        } else {
            ts_now
        };
        out.push(ts);
        return;
    }

    let newest_pk = pk_times[count - 1];
    let oldest_pk = pk_times[0];
    let pk_span = newest_pk.wrapping_sub(oldest_pk);
    let has_valid_pk_span = pk_span > 0 && pk_span <= 200;

    if has_valid_pk_span {
        for &pk in pk_times {
            let age_ms = newest_pk.wrapping_sub(pk).min(200) as f64;
            out.push(ts_now - age_ms);
        }
        // Spread runs of tied integer pk_time values evenly across their enclosing interval
        // (or by median cadence for trailing ties) so ties never collapse to 0 ms / 0.5 ms.
        let mut i = 0usize;
        while i < count {
            let mut j = i + 1;
            while j < count && pk_times[j] == pk_times[i] {
                j += 1;
            }
            let run_len = j - i;
            if run_len > 1 {
                if j < count {
                    let span = (out[j] - out[i]).max(0.0);
                    let dt = (span / (run_len as f64)).max(step_ms * 0.5);
                    for k in 1..run_len {
                        out[i + k] = out[i] + dt * (k as f64);
                    }
                } else {
                    // Trailing tied run: step backward from out[i] anchor or forward by cadence.
                    let base = if i > 0 {
                        let prev = out[i - 1];
                        let avail = (out[i] - prev).max(step_ms * (run_len as f64));
                        let dt = (avail / (run_len as f64)).max(step_ms * 0.5);
                        for k in 0..run_len {
                            out[i + k] = prev + dt * ((k + 1) as f64);
                        }
                        None
                    } else {
                        Some(out[count - 1])
                    };
                    if let Some(end_ts) = base {
                        for k in 0..run_len {
                            let back = (run_len - 1 - k) as f64;
                            out[i + k] = end_ts - back * step_ms;
                        }
                    }
                }
            }
            i = j;
        }
    } else {
        // Tied or invalid pk_time span across whole burst: space evenly by true cadence.
        let natural_span = ((count - 1) as f64) * step_ms;
        let start = if last_ts_ms > 0.0 {
            let min_start = last_ts_ms + step_ms;
            let ideal_start = ts_now - natural_span;
            ideal_start.max(min_start)
        } else {
            ts_now - natural_span
        };
        let end = ts_now.max(start + natural_span);
        let dt = ((end - start) / ((count - 1) as f64)).max(step_ms * 0.5);
        for idx in 0..count {
            out.push(start + dt * (idx as f64));
        }
    }

    // Final strict monotonicity guard using median cadence (never `+0.5 ms`!)
    let mut prev = last_ts_ms;
    for t in out.iter_mut() {
        if prev > 0.0 && *t < prev + 0.25 {
            *t = prev + step_ms;
        }
        prev = *t;
    }
}

/// Dynamically promotes a digitizer's pressure ceiling when a driver emits raw pressure values
/// above its advertised `ax_max` (or above `1024` in Windows Ink `POINTER_PEN_INFO`), preventing
/// 8192/16384-level tablets (such as XP-Pen Deco 01 v2) from clamping light/medium strokes to 100%.
#[inline]
pub fn promote_pressure_ceiling(current_max: u32, raw_pressure: u32) -> u32 {
    let cur = current_max.max(1);
    if raw_pressure <= cur {
        return cur;
    }
    // Off-by-one inclusive maximum (e.g. 0..=8192 on an advertised 0..=8191 axis) must NOT jump
    // to the next power-of-two tier (16383) and halve full-pressure output.
    if raw_pressure == cur.saturating_add(1) {
        return raw_pressure;
    }
    const STANDARD_CEILINGS: [u32; 6] = [2047, 4095, 8191, 16383, 32767, 65535];
    for &c in &STANDARD_CEILINGS {
        if raw_pressure <= c {
            return c;
        }
    }
    raw_pressure
}

/// Resolves Windows Ink pressure without injecting a `0.006 -> 0.5` discontinuity when
/// `PEN_MASK_PRESSURE` is omitted (e.g. non-pressure stylus or mid-stroke masked packet).
#[cfg(test)]
#[inline]
pub fn resolve_ink_pressure(
    has_pressure_mask: bool,
    raw_pressure: u32,
    in_contact: bool,
    last_known_pressure: &mut Option<f32>,
    device_reported_pressure: bool,
) -> f32 {
    resolve_ink_pressure_with_max(
        has_pressure_mask,
        raw_pressure,
        1024,
        in_contact,
        last_known_pressure,
        device_reported_pressure,
    )
}

/// Resolves Windows Ink pressure against an explicit (auto-calibrating) `max_pressure` ceiling
/// (default `1024` per Win32 `POINTER_PEN_INFO`, auto-promoted if a driver emits raw 8192+ units).
#[inline]
pub fn resolve_ink_pressure_with_max(
    has_pressure_mask: bool,
    raw_pressure: u32,
    max_pressure: u32,
    in_contact: bool,
    last_known_pressure: &mut Option<f32>,
    device_reported_pressure: bool,
) -> f32 {
    if has_pressure_mask {
        let denom = max_pressure.max(1) as f32;
        let p = (raw_pressure as f32 / denom).clamp(0.0, 1.0);
        if in_contact {
            let eff = p.max(0.006);
            *last_known_pressure = Some(eff);
            eff
        } else {
            p
        }
    } else if in_contact {
        if let Some(prev) = *last_known_pressure {
            prev
        } else if device_reported_pressure {
            // Digitizer supports pressure: keep light initial floor until mask populates.
            0.006
        } else {
            // Non-pressure stylus: consistent 0.5 from phase 1 onward (zero 0.006 -> 0.5 jump).
            0.5
        }
    } else {
        0.0
    }
}

/// Detects WinTab inverted tail eraser from EITHER `TPS_INVERT` (`0x0010`) OR negative
/// `pkOrientation.orAltitude` (several Wacom/Huion/XP-Pen drivers signal inversion via
/// negative altitude without setting `TPS_INVERT`).
#[inline]
pub fn wintab_is_inverted_eraser(pk_status: u32, or_altitude: i32) -> bool {
    (pk_status & 0x0010) != 0 || or_altitude < 0
}

/// Maps WinTab `WTI_DEFSYSCTX` (`CXO_SYSTEM`) packet contact/eraser state into `NativeInputSample::buttons`.
///
/// Crucially, NEVER forwards raw `(pk_buttons & 2)` / `(pk_buttons & 4)` as stylus barrel buttons:
/// across real Huion, XP-Pen, Gaomon, Veikk, and Wacom drivers in `CXO_SYSTEM` mode, `pk_buttons`
/// often carries logical/system button masks (e.g. bit 2 = `0x0004` or bit 1 = `0x0002`) during
/// ordinary pen-tip contact — forwarding them caused `engine.rs` (`stylus_button2 = Pan`) to hijack
/// normal pen drawing into Hand/Pan! Meanwhile, `CXO_SYSTEM` already translates driver-configured
/// barrel buttons into standard OS mouse/keyboard events cleanly.
#[inline]
pub fn decode_wintab_buttons(
    eff_tip_down: bool,
    pk_status: u32,
    or_altitude: i32,
    has_altitude_axis: bool,
) -> u16 {
    let mut buttons: u16 = 0;
    if eff_tip_down {
        buttons |= 1;
    }
    let safe_alt = if has_altitude_axis { or_altitude } else { 0 };
    if wintab_is_inverted_eraser(pk_status, safe_alt) {
        buttons |= 8;
    }
    buttons
}

/// Per-pointer contact & frame deduplication state for Windows Ink WM_POINTER messages.
/// Prevents child/parent WebView2 HWND message duplication or child-HWND WM_POINTERLEAVE
/// transitions from prematurely ending an active stroke while the stylus is still in contact.
#[derive(Default, Clone, Copy, Debug)]
struct InkPointerState {
    in_contact: bool,
    consecutive_no_contact: u8,
    last_frame_id: u32,
    last_phase: u8,
    last_perf_count: u64,
    last_ts_ms: f64,
    last_known_pressure: Option<f32>,
    last_contact_phys: Option<(f32, f32)>,
    cadence: PacketCadenceEstimator,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct InkPointerDecision {
    pub emit_phase: u8,
    pub prev_perf_cutoff: u64,
    pub prev_frame_id: u32,
    pub prev_ts_ms: f64,
}

pub struct InkStateMachine {
    pointers: std::collections::HashMap<u32, InkPointerState>,
    active_contact_pointer: Option<u32>,
    device_reported_pressure: bool,
    max_pressure: u32,
}

impl Default for InkStateMachine {
    fn default() -> Self {
        Self {
            pointers: std::collections::HashMap::new(),
            active_contact_pointer: None,
            device_reported_pressure: false,
            max_pressure: 1024,
        }
    }
}

impl InkStateMachine {
    pub fn reset(&mut self) {
        self.pointers.clear();
        self.active_contact_pointer = None;
        self.max_pressure = 1024;
    }

    pub fn device_reported_pressure(&self) -> bool {
        self.device_reported_pressure
    }

    pub fn mark_device_reported_pressure(&mut self) {
        self.device_reported_pressure = true;
    }

    #[inline]
    pub fn observe_raw_pressure(&mut self, raw_pressure: u32) -> u32 {
        if raw_pressure > self.max_pressure {
            self.max_pressure = promote_pressure_ceiling(self.max_pressure, raw_pressure);
        }
        self.max_pressure
    }

    #[inline]
    pub fn max_pressure(&self) -> u32 {
        self.max_pressure
    }

    pub fn pointer_last_pressure_mut(&mut self, pointer_id: u32) -> Option<&mut Option<f32>> {
        self.pointers
            .get_mut(&pointer_id)
            .map(|st| &mut st.last_known_pressure)
    }

    pub fn pointer_cadence_mut(
        &mut self,
        pointer_id: u32,
    ) -> Option<&mut PacketCadenceEstimator> {
        self.pointers.get_mut(&pointer_id).map(|st| &mut st.cadence)
    }

    pub fn update_contact_anchor(&mut self, pointer_id: u32, phys: (f32, f32)) {
        if let Some(st) = self.pointers.get_mut(&pointer_id) {
            st.last_contact_phys = Some(phys);
        }
    }

    pub fn take_contact_anchor(&mut self, pointer_id: u32) -> Option<(f32, f32)> {
        self.pointers
            .get_mut(&pointer_id)
            .and_then(|st| st.last_contact_phys.take())
    }

    /// Force-ends all currently in-contact pointers (e.g. on window deactivation / focus loss).
    /// Returns `Some(last_contact_phys)` if at least one pointer was actively in contact.
    pub fn force_end_all_active_with_anchor(&mut self) -> Option<Option<(f32, f32)>> {
        self.active_contact_pointer = None;
        let mut had_active = false;
        let mut anchor = None;
        for st in self.pointers.values_mut() {
            if st.in_contact {
                had_active = true;
                if anchor.is_none() {
                    anchor = st.last_contact_phys.take();
                } else {
                    st.last_contact_phys = None;
                }
                st.in_contact = false;
                st.consecutive_no_contact = 0;
                st.last_phase = 3;
                st.last_perf_count = 0;
                st.last_known_pressure = None;
            }
        }
        if had_active {
            Some(anchor)
        } else {
            None
        }
    }

    /// Force-ends all currently in-contact pointers AND clears per-pointer tracking (`frameId`,
    /// `last_perf_count`, `last_ts_ms`) on window deactivation/minimize while preserving learned
    /// device pressure capabilities (`device_reported_pressure`, `max_pressure`), so returning to
    /// the window never drops fresh `WM_POINTER*` frames on stale `frame_delta < 0`.
    pub fn reset_on_deactivation_with_anchor(&mut self) -> Option<Option<(f32, f32)>> {
        let ended = self.force_end_all_active_with_anchor();
        self.pointers.clear();
        self.active_contact_pointer = None;
        ended
    }

    /// Force-ends all currently in-contact pointers (e.g. on window deactivation / focus loss).
    /// Returns `true` if at least one pointer was actively in contact.
    pub fn force_end_all_active(&mut self) -> bool {
        self.force_end_all_active_with_anchor().is_some()
    }

    pub fn process_message(
        &mut self,
        hwnd: isize,
        main_hwnd: isize,
        pointer_id: u32,
        raw_phase_code: u8,
        newest_frame_id: u32,
        newest_in_contact: bool,
    ) -> Option<InkPointerDecision> {
        if let Some(active_id) = self.active_contact_pointer {
            if active_id != pointer_id {
                if raw_phase_code == 1 && newest_in_contact {
                    // A new pen pointer_id touched down while a previous pointer_id was still
                    // marked in contact (e.g. missed WM_POINTERUP). Clear stale prior state so
                    // strokes neither wedge nor interleave across pointer IDs.
                    if let Some(prev_st) = self.pointers.get_mut(&active_id) {
                        prev_st.in_contact = false;
                        prev_st.consecutive_no_contact = 0;
                        prev_st.last_phase = 3;
                        prev_st.last_perf_count = 0;
                        prev_st.last_known_pressure = None;
                        prev_st.last_contact_phys = None;
                    }
                    self.active_contact_pointer = None;
                } else {
                    // Drop stray hover/move/up/leave from another pointer_id mid-stroke.
                    return None;
                }
            }
        }
        if self.pointers.len() > 16 && !self.pointers.contains_key(&pointer_id) {
            self.pointers.retain(|_, st| st.in_contact);
        }
        let st = self.pointers.entry(pointer_id).or_default();

        // Reject out-of-order or duplicate frames across subclassed parent + child HWNDs
        if newest_frame_id != 0 && st.last_frame_id != 0 {
            let frame_delta = newest_frame_id.wrapping_sub(st.last_frame_id) as i32;
            if frame_delta < 0 {
                return None;
            }
            if frame_delta == 0 {
                if raw_phase_code == st.last_phase {
                    return None;
                }
                if st.in_contact && (raw_phase_code == 4 || raw_phase_code == 0) {
                    return None;
                }
                if st.last_phase == 3 && raw_phase_code == 2 {
                    return None;
                }
            }
        }

        let emit_phase = match raw_phase_code {
            1 => {
                // WM_POINTERDOWN: avoid emitting duplicate down if another HWND already started contact
                let p = if st.in_contact { 2 } else { 1 };
                st.in_contact = true;
                st.consecutive_no_contact = 0;
                p
            }
            2 => {
                // WM_POINTERUPDATE
                if newest_in_contact {
                    st.consecutive_no_contact = 0;
                    st.in_contact = true;
                    2
                } else if st.in_contact {
                    // Require 2 consecutive !INCONTACT frames before ending stroke on update
                    st.consecutive_no_contact = st.consecutive_no_contact.saturating_add(1);
                    if st.consecutive_no_contact >= 2 {
                        st.in_contact = false;
                        st.consecutive_no_contact = 0;
                        3
                    } else {
                        if newest_frame_id != 0 {
                            st.last_frame_id = newest_frame_id;
                        }
                        return None;
                    }
                } else {
                    // Hover update while not in contact
                    0
                }
            }
            3 => {
                // WM_POINTERUP: ignore bogus UP while INCONTACT is still set or duplicate UP
                if newest_in_contact || !st.in_contact {
                    return None;
                }
                st.in_contact = false;
                st.consecutive_no_contact = 0;
                3
            }
            4 => {
                // WM_POINTERLEAVE: NEVER end a stroke while INCONTACT is set or on child-HWND bounce
                if newest_in_contact {
                    return None;
                }
                if st.in_contact {
                    if hwnd != main_hwnd {
                        return None;
                    }
                    // Main top-level window received WM_POINTERLEAVE while not in contact:
                    // Windows only sends one leave when the stylus exits the window, so end contact
                    // immediately instead of waiting for a second leave frame that never arrives.
                    st.in_contact = false;
                    st.consecutive_no_contact = 0;
                    3
                } else {
                    4
                }
            }
            0 => {
                // WM_POINTERENTER: do not disrupt an active stroke on child-HWND enter
                if st.in_contact {
                    return None;
                }
                0
            }
            _ => return None,
        };

        let prev_perf_cutoff = if emit_phase == 2 || emit_phase == 3 {
            st.last_perf_count
        } else {
            0
        };
        let prev_frame_id = if emit_phase == 2 || emit_phase == 3 {
            st.last_frame_id
        } else {
            0
        };
        let prev_ts_ms = st.last_ts_ms;

        if newest_frame_id != 0 {
            st.last_frame_id = newest_frame_id;
        }
        st.last_phase = emit_phase;
        if emit_phase == 1 {
            st.last_perf_count = 0;
            st.last_known_pressure = None;
            st.last_contact_phys = None;
            self.active_contact_pointer = Some(pointer_id);
        } else if emit_phase == 2 && st.in_contact {
            self.active_contact_pointer = Some(pointer_id);
        } else if emit_phase == 3 || emit_phase == 4 {
            st.last_perf_count = 0;
            st.last_known_pressure = None;
            if emit_phase == 4 {
                st.last_contact_phys = None;
            }
            if self.active_contact_pointer == Some(pointer_id) {
                self.active_contact_pointer = None;
            }
        }

        Some(InkPointerDecision {
            emit_phase,
            prev_perf_cutoff,
            prev_frame_id,
            prev_ts_ms,
        })
    }

    pub fn record_emitted(
        &mut self,
        pointer_id: u32,
        emit_phase: u8,
        max_perf_count: u64,
        last_ts_ms: f64,
    ) {
        if let Some(st) = self.pointers.get_mut(&pointer_id) {
            if emit_phase == 1 || emit_phase == 2 {
                st.last_perf_count = max_perf_count;
            }
            st.last_ts_ms = last_ts_ms;
        }
    }
}

/// WinTab tip-contact hysteresis state machine.
/// Debounces single-packet zero-pressure micro-dips while the stylus remains in proximity
/// WITHOUT emitting post-lift hover coordinates into the active stroke (requiring >= 2
/// consecutive zero-contact packets or >= 12ms before emitting pen-up phase = 3).
#[derive(Default, Clone, Copy, Debug)]
pub struct WintabContactState {
    pub was_down: bool,
    zero_contact_streak: u8,
    zero_contact_start_ms: f64,
    last_nonzero_pressure: f32,
}

impl WintabContactState {
    pub fn reset(&mut self) {
        self.was_down = false;
        self.zero_contact_streak = 0;
        self.zero_contact_start_ms = 0.0;
        self.last_nonzero_pressure = 0.0;
    }

    /// Returns `true` while holding a 1-packet zero-pressure lift debounce awaiting
    /// either a recovery packet, a 2nd zero-pressure packet, or the 12 ms lift timeout.
    #[inline]
    pub fn is_debouncing_lift(&self) -> bool {
        self.was_down && self.zero_contact_streak > 0
    }

    /// Completes a clean pen-up (`phase = 3`) if the digitizer stopped sending hover packets
    /// after the first zero-pressure lift packet (0-packet clean lift timeout debounce).
    pub fn poll_timeout(&mut self, now_ms: f64) -> Option<(u8, f32, bool)> {
        if self.was_down
            && self.zero_contact_streak > 0
            && (now_ms - self.zero_contact_start_ms) >= 12.0
        {
            self.was_down = false;
            self.zero_contact_streak = 0;
            self.zero_contact_start_ms = 0.0;
            Some((3, 0.0, false))
        } else {
            None
        }
    }

    /// Processes a WinTab packet and returns `Some((phase, effective_pressure, effective_tip_down))`
    /// or `None` when holding through a single-packet zero-pressure debounce window (suppressing
    /// post-lift hover coordinates so pen-up never draws a stray hook).
    pub fn step(
        &mut self,
        out_of_proximity: bool,
        raw_pressure: f32,
        tip_button_down: bool,
        timestamp_ms: f64,
    ) -> Option<(u8, f32, bool)> {
        if out_of_proximity {
            self.reset();
            return Some((4, 0.0, false));
        }

        let raw_tip_down = raw_pressure > 0.0 || tip_button_down;
        if raw_tip_down {
            self.zero_contact_streak = 0;
            self.zero_contact_start_ms = 0.0;
            if raw_pressure > 0.0 {
                self.last_nonzero_pressure = raw_pressure;
            }
            let eff_p = raw_pressure.max(0.006);
            if !self.was_down {
                self.was_down = true;
                Some((1, eff_p, true))
            } else {
                Some((2, eff_p, true))
            }
        } else if self.was_down {
            if self.zero_contact_streak == 0 {
                // First zero-pressure packet while still in proximity: hold stroke active
                // WITHOUT emitting this hover packet's coordinates into the stroke.
                self.zero_contact_streak = 1;
                self.zero_contact_start_ms = timestamp_ms;
                None
            } else {
                self.zero_contact_streak = self.zero_contact_streak.saturating_add(1);
                let elapsed_ms = (timestamp_ms - self.zero_contact_start_ms).max(0.0);
                if self.zero_contact_streak >= 2 || elapsed_ms >= 12.0 {
                    self.was_down = false;
                    self.zero_contact_streak = 0;
                    self.zero_contact_start_ms = 0.0;
                    Some((3, 0.0, false))
                } else {
                    None
                }
            }
        } else {
            Some((0, 0.0, false))
        }
    }
}

/// WinTab output-space -> virtual-screen coordinate mapper with automatic Y-orientation
/// calibration against the Win32 system cursor (CXO_SYSTEM).
///
/// In WinTab 1.4, requesting negative `lcOutExtY = -vh * scale` flips the Y axis so
/// `pk_y` spans `[0, +vh * scale]` (0 = top, +H = bottom). Dividing positive `pk_y` by
/// the signed negative `lcOutExtY` yields negative off-screen coordinates! Some drivers
/// also ignore negative `lcOutExtY` or output signed negative `pk_y ∈ [-H, 0]`.
/// `WintabCoordMapper` defaults to WinTab 1.4 (`StandardPos`: divide by `|out_ext_y|`)
/// and auto-locks the driver's exact orientation on the first off-center cursor sample.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WintabYMode {
    StandardPos,
    FlippedPos,
    SignedNeg,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct WintabCoordMapper {
    locked_y_mode: Option<WintabYMode>,
    last_cursor_pos: Option<(i32, i32)>,
    last_pk_pos: Option<(i32, i32)>,
    cursor_parked: bool,
    pending_relock_mode: Option<WintabYMode>,
    pending_relock_hits: u8,
}

impl WintabCoordMapper {
    #[allow(dead_code)]
    pub fn locked_mode(&self) -> Option<WintabYMode> {
        self.locked_y_mode
    }

    /// Resets locked Y orientation (called on `WM_DISPLAYCHANGE` / `WM_DPICHANGED`
    /// so virtual screen geometry changes re-calibrate cleanly).
    pub fn reset(&mut self) {
        self.locked_y_mode = None;
        self.clear_transient_cursor_state();
    }

    /// Clears transient cursor-parking / relock tracking on app focus transitions while
    /// preserving the already-calibrated `locked_y_mode` (so a mouse cursor parked on the
    /// taskbar after switching back from another app never confuses orientation calibration).
    pub fn clear_transient_cursor_state(&mut self) {
        self.last_cursor_pos = None;
        self.last_pk_pos = None;
        self.cursor_parked = false;
        self.pending_relock_mode = None;
        self.pending_relock_hits = 0;
    }

    #[inline]
    fn eval_x(
        pk_x: i32,
        out_org_x: i32,
        abs_ext_x: f64,
        sys_org_x: i32,
        sys_ext_x: i32,
    ) -> f64 {
        let dx = (pk_x as i64 - out_org_x as i64) as f64;
        sys_org_x as f64 + (dx / abs_ext_x) * (sys_ext_x as f64)
    }

    #[inline]
    fn eval_y(
        mode: WintabYMode,
        pk_y: i32,
        out_org_y: i32,
        abs_ext_y: f64,
        sys_org_y: i32,
        sys_ext_y: i32,
    ) -> f64 {
        let dy = (pk_y as i64 - out_org_y as i64) as f64;
        let ny = match mode {
            WintabYMode::StandardPos => dy / abs_ext_y,
            WintabYMode::FlippedPos => 1.0 - (dy / abs_ext_y),
            WintabYMode::SignedNeg => dy / (-abs_ext_y),
        };
        sys_org_y as f64 + ny * (sys_ext_y as f64)
    }

    fn pick_best_mode(
        pk_y: i32,
        out_org_y: i32,
        abs_ext_y: f64,
        sys_org_y: i32,
        sys_ext_y: i32,
        cur_y: f64,
    ) -> (WintabYMode, f64, f64) {
        let candidates = [
            WintabYMode::StandardPos,
            WintabYMode::FlippedPos,
            WintabYMode::SignedNeg,
        ];
        let mut best_mode = WintabYMode::StandardPos;
        let mut best_sy = Self::eval_y(best_mode, pk_y, out_org_y, abs_ext_y, sys_org_y, sys_ext_y);
        let mut best_err = (best_sy - cur_y).abs();
        for &m in &candidates[1..] {
            let sy = Self::eval_y(m, pk_y, out_org_y, abs_ext_y, sys_org_y, sys_ext_y);
            let err = (sy - cur_y).abs();
            if err < best_err {
                best_err = err;
                best_mode = m;
                best_sy = sy;
            }
        }
        (best_mode, best_sy, best_err)
    }

    /// Resolves ONE consistent [`WintabYMode`] for an entire `WT_PACKET` burst using the newest
    /// packet and Win32 cursor reference. Applying this single mode to every packet `0..count`
    /// prevents split-mode mapping and eliminates the 48 px center-screen recoil hook when the
    /// stroke begins near the vertical screen midpoint before orientation locks.
    ///
    /// Crucial invariants:
    /// - Never trusts a parked or lagged Win32 `GetCursorPos()` (which does not track the stylus
    ///   on many Windows 11 / WinTab + Windows Ink drivers, or lags >600 px behind rapid strokes
    ///   on HiDPI 3K/4K displays).
    /// - Only accepts `cursor_pos` for Y-axis calibration when X also agrees tightly and the OS
    ///   cursor is not frozen while the stylus moves.
    #[allow(clippy::too_many_arguments)]
    pub fn resolve_burst_mode(
        &mut self,
        newest_pk_x: i32,
        newest_pk_y: i32,
        out_org_x: i32,
        out_org_y: i32,
        out_ext_x: i32,
        out_ext_y: i32,
        sys_org_x: i32,
        sys_org_y: i32,
        sys_ext_x: i32,
        sys_ext_y: i32,
        cursor_pos: Option<(i32, i32)>,
    ) -> WintabYMode {
        let abs_ext_x = (out_ext_x as i64).abs().max(1) as f64;
        let abs_ext_y = (out_ext_y as i64).abs().max(1) as f64;
        let sx = Self::eval_x(newest_pk_x, out_org_x, abs_ext_x, sys_org_x, sys_ext_x);

        let stylus_moved = match self.last_pk_pos {
            Some((px, py)) => {
                (newest_pk_x as i64 - px as i64).abs() > 64
                    || (newest_pk_y as i64 - py as i64).abs() > 64
            }
            None => false,
        };
        let cursor_moved = match (cursor_pos, self.last_cursor_pos) {
            (Some(cur), Some(prev)) => cur != prev,
            _ => false,
        };
        if cursor_moved {
            self.cursor_parked = false;
        } else if stylus_moved && cursor_pos.is_some() && self.last_cursor_pos == cursor_pos {
            self.cursor_parked = true;
        }
        self.last_pk_pos = Some((newest_pk_x, newest_pk_y));
        if cursor_pos.is_some() {
            self.last_cursor_pos = cursor_pos;
        }

        if let Some(mode) = self.locked_y_mode {
            // Only re-calibrate an already-locked mode if GetCursorPos() is actively moving
            // WITH the stylus (matching X tightly) and agrees with a different Y mode across
            // two consecutive moving bursts. A parked or lagged cursor never flips Y mid-stroke.
            if cursor_moved && !self.cursor_parked {
                if let Some((cx, cy)) = cursor_pos {
                    let cur_x = cx as f64;
                    let cur_y = cy as f64;
                    let sy = Self::eval_y(
                        mode,
                        newest_pk_y,
                        out_org_y,
                        abs_ext_y,
                        sys_org_y,
                        sys_ext_y,
                    );
                    if (sx - cur_x).abs() <= 24.0 && (sy - cur_y).abs() > 600.0 {
                        let (best_mode, _, best_err) = Self::pick_best_mode(
                            newest_pk_y,
                            out_org_y,
                            abs_ext_y,
                            sys_org_y,
                            sys_ext_y,
                            cur_y,
                        );
                        if best_mode != mode && best_err <= 16.0 {
                            if self.pending_relock_mode == Some(best_mode) {
                                self.pending_relock_hits =
                                    self.pending_relock_hits.saturating_add(1);
                            } else {
                                self.pending_relock_mode = Some(best_mode);
                                self.pending_relock_hits = 1;
                            }
                            if self.pending_relock_hits >= 2 {
                                self.locked_y_mode = Some(best_mode);
                                self.pending_relock_mode = None;
                                self.pending_relock_hits = 0;
                                return best_mode;
                            }
                            return mode;
                        }
                    }
                }
            }
            self.pending_relock_mode = None;
            self.pending_relock_hits = 0;
            return mode;
        }

        let default_mode = if out_ext_y < 0 && newest_pk_y < out_org_y.saturating_sub(16) {
            WintabYMode::SignedNeg
        } else {
            WintabYMode::StandardPos
        };

        if !self.cursor_parked {
            if let Some((cx, cy)) = cursor_pos {
                let cur_x = cx as f64;
                let cur_y = cy as f64;
                let (best_mode, _, best_err) = Self::pick_best_mode(
                    newest_pk_y,
                    out_org_y,
                    abs_ext_y,
                    sys_org_y,
                    sys_ext_y,
                    cur_y,
                );
                // Require tight agreement in BOTH X and Y before accepting cursor_pos as a
                // calibration reference; otherwise fall back cleanly to WinTab 1.4 default_mode
                // instead of flipping between StandardPos and FlippedPos across screen center.
                if (sx - cur_x).abs() <= 48.0 && best_err <= 24.0 {
                    let mid_y = sys_org_y as f64 + (sys_ext_y as f64) * 0.5;
                    let off_center =
                        (cur_y - mid_y).abs() > (sys_ext_y.unsigned_abs() as f64) * 0.06;
                    if off_center || best_mode == WintabYMode::SignedNeg {
                        self.locked_y_mode = Some(best_mode);
                    }
                    return best_mode;
                }
            }
        }

        default_mode
    }

    /// Maps a single WinTab packet using an already-resolved burst [`WintabYMode`].
    ///
    /// Never snaps valid WinTab coordinates back to `GetCursorPos()`: when a driver leaves
    /// the Win32 mouse cursor parked or lags >600 px behind rapid strokes on HiDPI displays,
    /// snapping any packet (especially only the newest packet of a multi-packet burst) causes
    /// straight-line spikes redirecting the stroke back to the parked cursor point.
    #[allow(clippy::too_many_arguments)]
    pub fn map_to_screen_with_mode(
        &self,
        mode: WintabYMode,
        pk_x: i32,
        pk_y: i32,
        out_org_x: i32,
        out_org_y: i32,
        out_ext_x: i32,
        out_ext_y: i32,
        sys_org_x: i32,
        sys_org_y: i32,
        sys_ext_x: i32,
        sys_ext_y: i32,
        _cursor_pos: Option<(i32, i32)>,
    ) -> (f64, f64) {
        let abs_ext_x = (out_ext_x as i64).abs().max(1) as f64;
        let abs_ext_y = (out_ext_y as i64).abs().max(1) as f64;
        let sx = Self::eval_x(pk_x, out_org_x, abs_ext_x, sys_org_x, sys_ext_x);
        let sy = Self::eval_y(mode, pk_y, out_org_y, abs_ext_y, sys_org_y, sys_ext_y);
        (sx, sy)
    }

    #[allow(clippy::too_many_arguments, dead_code)]
    pub fn map_to_screen(
        &mut self,
        pk_x: i32,
        pk_y: i32,
        out_org_x: i32,
        out_org_y: i32,
        out_ext_x: i32,
        out_ext_y: i32,
        sys_org_x: i32,
        sys_org_y: i32,
        sys_ext_x: i32,
        sys_ext_y: i32,
        cursor_pos: Option<(i32, i32)>,
    ) -> (f64, f64) {
        let mode = self.resolve_burst_mode(
            pk_x,
            pk_y,
            out_org_x,
            out_org_y,
            out_ext_x,
            out_ext_y,
            sys_org_x,
            sys_org_y,
            sys_ext_x,
            sys_ext_y,
            cursor_pos,
        );
        self.map_to_screen_with_mode(
            mode,
            pk_x,
            pk_y,
            out_org_x,
            out_org_y,
            out_ext_x,
            out_ext_y,
            sys_org_x,
            sys_org_y,
            sys_ext_x,
            sys_ext_y,
            cursor_pos,
        )
    }
}

/// Assigns the correct per-sample phase when emitting coalesced Windows Ink history
/// oldest -> newest (`is_newest` is `true` only for `idx == 0`).
///
/// Crucially, when `phase_code == 1` (`WM_POINTERDOWN`) arrives with coalesced history `n > 1`,
/// the **first** (oldest) in-contact sample receives `phase = 1` (Down) and subsequent in-contact
/// samples receive `phase = 2` (Move) — never `2` before `1`, which would clip stroke starts!
#[inline]
pub fn assign_coalesced_ink_sample_phase(
    phase_code: u8,
    in_contact: bool,
    is_newest: bool,
    emitted_down: &mut bool,
) -> u8 {
    match phase_code {
        1 => {
            if in_contact {
                if !*emitted_down {
                    *emitted_down = true;
                    1
                } else {
                    2
                }
            } else if is_newest && !*emitted_down {
                *emitted_down = true;
                1
            } else {
                0
            }
        }
        2 => {
            if is_newest || in_contact {
                2
            } else {
                0
            }
        }
        3 => {
            if is_newest {
                3
            } else if in_contact {
                2
            } else {
                0
            }
        }
        4 => {
            if is_newest {
                4
            } else if in_contact {
                2
            } else {
                0
            }
        }
        _ => 0,
    }
}

/// Returns `true` when a stylus `phase == 1` sample triggers a native DX12 camera navigation
/// gesture (Space+drag Pan, Shift+Space Rotate, Ctrl+Space ZoomDrag, or barrel Pan/Rotate/ZoomDrag)
/// over an unoccluded canvas point — even when the active tool is a non-native tool (Lasso,
/// Liquify, Transform, Fill, Shape, etc.) or `native_stroke_enabled` is false.
#[inline]
pub fn is_native_stylus_nav_sample(
    sample: &ink_engine::NativeInputSample,
    ht: &ink_engine::SharedHitTest,
) -> bool {
    if sample.backend != 1 && sample.backend != 2 {
        return false;
    }
    if !ht.try_should_capture_native_nav(sample.phys_x, sample.phys_y) {
        return false;
    }
    let text_focused = ht.try_text_input_focused();
    let shift_held = (sample.buttons & 0x0100) != 0;
    let alt_held = (sample.buttons & 0x0200) != 0;
    let space_held = (sample.buttons & 0x0400) != 0 && !text_focused;
    let ctrl_held = (sample.buttons & 0x0800) != 0;
    let barrel1_held = (sample.buttons & 2) != 0;
    let barrel2_held = (sample.buttons & 4) != 0;
    let mk = ht.try_modifier_keys();
    let effective_action = if barrel2_held {
        mk.stylus_button2
    } else if barrel1_held {
        mk.stylus_button1
    } else if text_focused {
        ink_engine::ModifierAction::None
    } else {
        mk.resolve_keyboard_chord(space_held, ctrl_held, shift_held, alt_held)
    };
    effective_action.to_nav_gesture().is_some()
}

/// Routes a stylus sample between the DX12 `rtrb` ring and JS fallback using non-blocking
/// `SharedHitTest::try_*` (`try_read()`) queries.
///
/// Returns `(ring_sample_opt, owned_by_engine)`:
/// - `ring_sample_opt`: `Some(sample)` to push into the DX12 `rtrb` ring, or `None` to avoid
///   spurious DX12 render-thread wakeups (e.g. hovering outside the unoccluded canvas viewport,
///   where only a single `phase = 4` leave transition is emitted upon exiting the canvas).
/// - `owned_by_engine`: `true` when JS Channel forwarding should be suppressed.
#[inline]
pub fn route_and_filter_native_sample(
    sample: ink_engine::NativeInputSample,
    hit_test: Option<&ink_engine::SharedHitTest>,
    native_stroke_owned: &mut bool,
    was_hovering_canvas: &mut bool,
) -> (Option<ink_engine::NativeInputSample>, bool) {
    let Some(ht) = hit_test else {
        *native_stroke_owned = false;
        *was_hovering_canvas = false;
        return (Some(sample), false);
    };
    match sample.phase {
        1 => {
            let owned = ht.try_should_capture_native_stroke(sample.phys_x, sample.phys_y)
                || is_native_stylus_nav_sample(&sample, ht);
            *native_stroke_owned = owned;
            if owned {
                *was_hovering_canvas = false;
                (Some(sample), true)
            } else if *was_hovering_canvas {
                *was_hovering_canvas = false;
                let leave = ink_engine::NativeInputSample {
                    pressure: 0.0,
                    phase: 4,
                    ..sample
                };
                (Some(leave), false)
            } else {
                (None, false)
            }
        }
        2 => {
            if *native_stroke_owned {
                *was_hovering_canvas = false;
                (Some(sample), true)
            } else {
                (None, false)
            }
        }
        3 => {
            let was_owned = *native_stroke_owned;
            *native_stroke_owned = false;
            *was_hovering_canvas = false;
            if was_owned {
                (Some(sample), true)
            } else {
                (None, false)
            }
        }
        4 => {
            let was_owned = *native_stroke_owned;
            *native_stroke_owned = false;
            if was_owned || *was_hovering_canvas {
                *was_hovering_canvas = false;
                (Some(sample), was_owned)
            } else {
                (None, false)
            }
        }
        0 => {
            let (over_canvas, capture_stroke) =
                ht.try_classify_canvas_point(sample.phys_x, sample.phys_y);
            if over_canvas {
                *was_hovering_canvas = true;
                (Some(sample), capture_stroke)
            } else if *was_hovering_canvas {
                *was_hovering_canvas = false;
                let leave = ink_engine::NativeInputSample {
                    pressure: 0.0,
                    phase: 4,
                    ..sample
                };
                (Some(leave), false)
            } else {
                (None, false)
            }
        }
        _ => (None, false),
    }
}

/// Liveness & cross-backend arbitration windows (milliseconds) between WinTab, same-process
/// Win32 `WM_POINTER*`, and WebView2 DOM `PointerEvent` pen fallback.
///
/// Crucially, arbitration is driven strictly by **live packet delivery** rather than sticky
/// boolean flags (`WINTAB_IN_PROXIMITY`, `win32_stroke_active`, `webview_stroke_active`) so:
/// - A bare `WT_PROXIMITY` or hover-only `WT_PACKET` stream never locks out Windows Ink / WebView2
///   contact strokes (common on Huion / XP-Pen / Wacom drivers with Windows Ink enabled).
/// - A mid-stroke WinTab stall or cross-process `WM_POINTERDOWN` -> `Chrome_RenderWidgetHostHWND`
///   capture split is detected and rescued within ~200–220 ms instead of freezing the brush until Alt-Tab.
pub const WINTAB_HOVER_LIVENESS_MS: f64 = 200.0;
pub const WINTAB_ACTIVE_CONTACT_LIVENESS_MS: f64 = 220.0;
pub const WINTAB_RECENT_CONTACT_GRACE_MS: f64 = 1500.0;
pub const WIN32_INK_ACTIVE_CONTACT_LIVENESS_MS: f64 = 200.0;
pub const WIN32_INK_POST_LIFT_GRACE_MS: f64 = 150.0;
pub const WEBVIEW_STROKE_LIVENESS_MS: f64 = 350.0;
pub const STALE_STYLUS_CONTACT_RELEASE_MS: f64 = 500.0;

/// Returns `true` ONLY when WinTab is running and delivered an actual foreground `WT_PACKET`
/// recently. Never trusts a bare `WINTAB_IN_PROXIMITY` flag without recent packet delivery.
#[inline]
pub fn wintab_owns_hover(wintab_running: bool, last_wt_pkt_ms: f64, now_ms: f64) -> bool {
    wintab_running
        && last_wt_pkt_ms > 0.0
        && last_wt_pkt_ms.is_finite()
        && (now_ms - last_wt_pkt_ms) < WINTAB_HOVER_LIVENESS_MS
}

/// Returns `true` ONLY when WinTab has proven live in-contact packet delivery:
/// 1. WinTab currently owns an active contact stroke AND delivered an in-contact packet
///    within `WINTAB_ACTIVE_CONTACT_LIVENESS_MS` (220 ms), OR
/// 2. WinTab recently delivered genuine in-contact pressure packets (`< 1500 ms` ago) AND is
///    actively streaming foreground `WT_PACKET`s right now (`< 200 ms` ago) so back-to-back
///    strokes never race with async WebView2 IPC or Win32 `WM_POINTER*`.
#[inline]
pub fn wintab_owns_contact(
    wintab_running: bool,
    wt_stroke_active: bool,
    last_wt_contact_ms: f64,
    last_wt_pkt_ms: f64,
    now_ms: f64,
) -> bool {
    if !wintab_running || last_wt_contact_ms <= 0.0 || !last_wt_contact_ms.is_finite() {
        return false;
    }
    let contact_age = now_ms - last_wt_contact_ms;
    if wt_stroke_active && contact_age < WINTAB_ACTIVE_CONTACT_LIVENESS_MS {
        return true;
    }
    if contact_age < WINTAB_RECENT_CONTACT_GRACE_MS
        && wintab_owns_hover(wintab_running, last_wt_pkt_ms, now_ms)
    {
        return true;
    }
    false
}

/// Returns `true` ONLY when same-process Win32 `WM_POINTER*` is actively streaming in-contact
/// packets (`< 200 ms` ago while active) or just finished a stroke (`< 150 ms` ago, preventing
/// delayed async WebView2 IPC replays). If `win32_stroke_active` went silent for `>= 200 ms`
/// (e.g. `WM_POINTERDOWN` hit `main_hwnd` while `Chrome_RenderWidgetHostHWND` captured drag/up),
/// returns `false` so WebView2 immediately rescues the stroke.
#[inline]
pub fn win32_ink_owns_contact(
    win32_stroke_active: bool,
    last_win32_contact_ms: f64,
    now_ms: f64,
) -> bool {
    if last_win32_contact_ms <= 0.0 || !last_win32_contact_ms.is_finite() {
        return false;
    }
    let age = now_ms - last_win32_contact_ms;
    if win32_stroke_active {
        age < WIN32_INK_ACTIVE_CONTACT_LIVENESS_MS
    } else {
        age < WIN32_INK_POST_LIFT_GRACE_MS
    }
}

/// Returns `true` when the WebView2 DOM pen bridge currently owns a live in-contact stroke
/// that received contact samples within `WEBVIEW_STROKE_LIVENESS_MS` (350 ms).
#[inline]
pub fn webview_owns_active_stroke(
    webview_stroke_active: bool,
    last_webview_contact_ms: f64,
    now_ms: f64,
) -> bool {
    webview_stroke_active
        && last_webview_contact_ms > 0.0
        && last_webview_contact_ms.is_finite()
        && (now_ms - last_webview_contact_ms) < WEBVIEW_STROKE_LIVENESS_MS
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebviewArbitrationDecision {
    /// Reject batch because a live hardware tablet pipeline owns this input.
    Reject,
    /// Yield an orphaned/stale WebView2 stroke cleanly (push `phase = 3`) and reject so live
    /// WinTab owns the new `phase = 1` stroke.
    YieldOrphanedAndReject,
    /// Accept and process the WebView2 batch, optionally cleaning up stale hardware state.
    Accept {
        release_stalled_wintab: bool,
        clear_stale_win32: bool,
        promote_first_move_to_down: bool,
    },
}

#[derive(Debug, Clone, Copy)]
pub struct WebviewArbitrationInput {
    pub now_ms: f64,
    pub has_down: bool,
    pub has_move: bool,
    pub has_up: bool,
    pub is_hover_or_leave_only: bool,
    pub wt_running: bool,
    pub wt_stroke_active: bool,
    pub last_wt_pkt_ms: f64,
    pub last_wt_contact_ms: f64,
    pub win32_stroke_active: bool,
    pub win32_contact_ref_ms: f64,
    pub webview_stroke_active: bool,
    pub webview_stroke_last_ms: f64,
    pub native_stroke_owned: bool,
}

/// Pure arbitration state machine governing `push_webview_pen_samples`.
pub fn evaluate_webview_pen_arbitration(
    input: WebviewArbitrationInput,
) -> WebviewArbitrationDecision {
    let has_contact = input.has_down || input.has_move;

    if input.webview_stroke_active {
        if input.has_down
            && !webview_owns_active_stroke(true, input.webview_stroke_last_ms, input.now_ms)
            && wintab_owns_contact(
                input.wt_running,
                input.wt_stroke_active,
                input.last_wt_contact_ms,
                input.last_wt_pkt_ms,
                input.now_ms,
            )
        {
            return WebviewArbitrationDecision::YieldOrphanedAndReject;
        }
        return WebviewArbitrationDecision::Accept {
            release_stalled_wintab: false,
            clear_stale_win32: false,
            promote_first_move_to_down: false,
        };
    }

    if input.is_hover_or_leave_only {
        if wintab_owns_hover(input.wt_running, input.last_wt_pkt_ms, input.now_ms) {
            return WebviewArbitrationDecision::Reject;
        }
        if win32_ink_owns_contact(
            input.win32_stroke_active,
            input.win32_contact_ref_ms,
            input.now_ms,
        ) {
            return WebviewArbitrationDecision::Reject;
        }
        return WebviewArbitrationDecision::Accept {
            release_stalled_wintab: false,
            clear_stale_win32: input.win32_stroke_active,
            promote_first_move_to_down: false,
        };
    }

    if !has_contact && input.has_up {
        if input.win32_stroke_active
            && !win32_ink_owns_contact(true, input.win32_contact_ref_ms, input.now_ms)
        {
            return WebviewArbitrationDecision::Accept {
                release_stalled_wintab: false,
                clear_stale_win32: true,
                promote_first_move_to_down: false,
            };
        }
        return WebviewArbitrationDecision::Reject;
    }

    // Contact batch (`phase == 1` or mid-stroke rescue `phase == 2`) while WebView2 does
    // not yet own the stroke: defer ONLY to a hardware backend with live contact delivery.
    if wintab_owns_contact(
        input.wt_running,
        input.wt_stroke_active,
        input.last_wt_contact_ms,
        input.last_wt_pkt_ms,
        input.now_ms,
    ) {
        return WebviewArbitrationDecision::Reject;
    }
    if win32_ink_owns_contact(
        input.win32_stroke_active,
        input.win32_contact_ref_ms,
        input.now_ms,
    ) {
        return WebviewArbitrationDecision::Reject;
    }

    WebviewArbitrationDecision::Accept {
        release_stalled_wintab: input.wt_stroke_active,
        clear_stale_win32: input.win32_stroke_active,
        promote_first_move_to_down: input.has_move && !input.has_down && !input.native_stroke_owned,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WintabFocusDecision {
    /// Window is still iconic (minimized) or not yet foreground: defer via short settle timer
    /// without prematurely marking `was_foreground = true`.
    DeferUntilForeground,
    /// Already foreground with context enabled and stylus actively down: never drain live
    /// packets or wipe an active stroke on spurious `WM_SETFOCUS` / `WM_NCACTIVATE` bounces.
    KeepActiveStroke,
    /// Genuine foreground reactivation (or idle foreground sync): re-enable WinTab context,
    /// raise to top of overlap stack, drain stale queued packets, and arm settle retries.
    ReacquireAndDrain,
}

/// Pure focus-transition decision for `WM_APP_WINTAB_FOCUS`, separating genuine app
/// reactivation/restore from mid-stroke focus bounces and pre-restore minimized races.
#[inline]
pub fn evaluate_wintab_focus_transition(
    is_fg: bool,
    is_iconic: bool,
    was_foreground: bool,
    context_enabled: bool,
    contact_was_down: bool,
) -> WintabFocusDecision {
    if !is_fg || is_iconic {
        return WintabFocusDecision::DeferUntilForeground;
    }
    if was_foreground && context_enabled && contact_was_down {
        return WintabFocusDecision::KeepActiveStroke;
    }
    WintabFocusDecision::ReacquireAndDrain
}

/// Pressure and tilt scales of one WinTab device, plus the range of cursors (`pkCursor`) it owns.
/// One driver can serve several tablets with different pressure levels, some without tilt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WintabDeviceAxes {
    pub first_cursor: u32,
    pub cursor_count: u32,
    pub min_pressure: u32,
    pub max_pressure: u32,
    pub az_max: i32,
    pub alt_max: i32,
    pub twist_max: i32,
}

impl WintabDeviceAxes {
    /// Raw `pkNormalPressure` to `0.0..=1.0`, raising the ceiling when the device exceeds it.
    #[inline]
    pub fn normalize_pressure(&mut self, raw: u32) -> f32 {
        if raw > self.max_pressure {
            self.max_pressure = promote_pressure_ceiling(self.max_pressure, raw);
        }
        let span = self.max_pressure.saturating_sub(self.min_pressure).max(1) as f32;
        (raw.saturating_sub(self.min_pressure) as f32 / span).clamp(0.0, 1.0)
    }

    /// `(tilt_x, tilt_y, twist)` in degrees. An altitude of 0 (a pen lying flat on the tablet)
    /// never happens while drawing: tablets without tilt report it, so it means "no tilt".
    pub fn orientation_to_tilt(&self, azimuth: i32, altitude: i32, twist: i32) -> (f32, f32, f32) {
        let mut tilt_x = 0.0f32;
        let mut tilt_y = 0.0f32;
        if self.az_max > 0 && self.alt_max > 0 && altitude != 0 {
            let az = (azimuth as f64 / self.az_max as f64) * std::f64::consts::TAU;
            let alt = (altitude.unsigned_abs() as f64 / self.alt_max as f64)
                * std::f64::consts::FRAC_PI_2;
            let sin_alt = alt.sin().max(1e-5);
            let cos_alt = alt.cos();
            tilt_x = (az.sin() * cos_alt).atan2(sin_alt).to_degrees() as f32;
            tilt_y = (-az.cos() * cos_alt).atan2(sin_alt).to_degrees() as f32;
        }
        let twist = if self.twist_max > 0 {
            ((twist as f64 / self.twist_max as f64) * 360.0).rem_euclid(360.0) as f32
        } else {
            0.0
        };
        (tilt_x.clamp(-90.0, 90.0), tilt_y.clamp(-90.0, 90.0), twist)
    }
}

/// Index of the device that owns `cursor`. Falls back to `default_idx` when the packet carries no
/// cursor, or when the driver's cursor ranges match no device or more than one.
#[inline]
pub fn wintab_device_for_cursor(
    devices: &[WintabDeviceAxes],
    cursor: Option<u32>,
    default_idx: usize,
) -> usize {
    let Some(cursor) = cursor.filter(|_| devices.len() > 1) else {
        return default_idx;
    };
    let mut owners = devices.iter().enumerate().filter(|(_, d)| {
        cursor
            .checked_sub(d.first_cursor)
            .is_some_and(|offset| offset < d.cursor_count)
    });
    match (owners.next(), owners.next()) {
        (Some((idx, _)), None) => idx,
        _ => default_idx,
    }
}

/// Minimum spacing between raises of an obscured context, so two apps that both insist on being
/// on top cannot fight in a tight loop.
pub const WINTAB_RAISE_COOLDOWN_MS: f64 = 500.0;

/// Delay before raising our context again after another one covered it.
#[inline]
pub fn wintab_raise_delay_ms(last_raise_ms: f64, now_ms: f64) -> u32 {
    const SOON_MS: f64 = 10.0;
    (last_raise_ms + WINTAB_RAISE_COOLDOWN_MS - now_ms)
        .clamp(SOON_MS, WINTAB_RAISE_COOLDOWN_MS) as u32
}

/// A canvas click is only suspicious when WinTab has been silent for at least this long.
pub const WINTAB_STALL_SILENCE_MS: f64 = 100.0;
/// Minimum spacing between context reopens while WinTab stays silent.
pub const WINTAB_REOPEN_BACKOFF_MS: f64 = 1000.0;
/// Quick recovery steps (one re-assert, then reopens). A physical mouse used after the pen looks the
/// same as a stalled pen, so after these only one reopen per `WINTAB_SLOW_REOPEN_MS` is left.
pub const WINTAB_MAX_RECOVERY_ATTEMPTS: u8 = 4;
/// Recovery steps for a context that never delivered a packet: most likely only a mouse is in use.
pub const WINTAB_MAX_UNPROVEN_ATTEMPTS: u8 = 2;
/// Spacing between reopens once the quick steps are used up.
pub const WINTAB_SLOW_REOPEN_MS: f64 = 30_000.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WintabStallAction {
    None,
    /// Re-enable the context and raise it to the top of the overlap stack.
    Reassert,
    /// Close the context and open a fresh one.
    Reopen,
}

/// Returns `true` when a canvas click arrives while the WinTab context is silent: either a physical
/// mouse, or a pen whose `WT_PACKET` stream stalled (or never started).
#[inline]
pub fn wintab_click_is_suspicious(wintab_running: bool, last_delivery_ms: f64, now_ms: f64) -> bool {
    wintab_running && (now_ms - last_delivery_ms) >= WINTAB_STALL_SILENCE_MS
}

/// Picks the recovery step once a suspicious click at `click_ms` had time to produce packets.
#[inline]
pub fn evaluate_wintab_stall(
    click_ms: f64,
    last_delivery_ms: f64,
    attempts: u8,
    last_attempt_ms: f64,
    now_ms: f64,
) -> WintabStallAction {
    if last_delivery_ms >= click_ms {
        return WintabStallAction::None;
    }
    let worked_before = last_delivery_ms > 0.0;
    let quick_attempts = if worked_before {
        WINTAB_MAX_RECOVERY_ATTEMPTS
    } else {
        WINTAB_MAX_UNPROVEN_ATTEMPTS
    };
    if attempts >= quick_attempts {
        return if worked_before && (now_ms - last_attempt_ms) >= WINTAB_SLOW_REOPEN_MS {
            WintabStallAction::Reopen
        } else {
            WintabStallAction::None
        };
    }
    if attempts == 0 {
        return WintabStallAction::Reassert;
    }
    if attempts > 1 && (now_ms - last_attempt_ms) < WINTAB_REOPEN_BACKOFF_MS {
        return WintabStallAction::None;
    }
    WintabStallAction::Reopen
}

/// Packs a slice of TabletSamples into a raw little-endian binary frame:
/// `[count: u32 LE][sample_0: 36 bytes]...[sample_N-1: 36 bytes]`
pub fn pack_tablet_samples(samples: &[TabletSample]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + samples.len() * SAMPLE_WIRE_BYTES);
    out.extend_from_slice(&(samples.len() as u32).to_le_bytes());
    for s in samples {
        out.extend_from_slice(&s.client_x.to_le_bytes());
        out.extend_from_slice(&s.client_y.to_le_bytes());
        out.extend_from_slice(&s.pressure.to_le_bytes());
        out.extend_from_slice(&s.tilt_x.to_le_bytes());
        out.extend_from_slice(&s.tilt_y.to_le_bytes());
        out.extend_from_slice(&s.twist.to_le_bytes());
        out.extend_from_slice(&s.timestamp_ms.to_le_bytes());
        out.extend_from_slice(&s.buttons.to_le_bytes());
        out.push(s.phase);
        out.push(s.backend);
    }
    out
}

#[cfg(target_os = "windows")]
mod win_impl {
    use super::*;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
    use std::sync::{Arc, LazyLock, Mutex, OnceLock};
    use std::thread::JoinHandle;
    use windows_sys::Win32::Foundation::{BOOL, HANDLE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::ScreenToClient;
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress, LoadLibraryW};
    use windows_sys::Win32::System::Performance::{
        QueryPerformanceCounter, QueryPerformanceFrequency,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentThread, GetCurrentThreadId, SetThreadPriority, THREAD_PRIORITY_ABOVE_NORMAL,
    };
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_CONTROL, VK_MENU, VK_SHIFT, VK_SPACE,
    };
    use windows_sys::Win32::UI::Input::Pointer::{
        GetPointerPenInfoHistory, GetPointerType, POINTER_FLAG_FIRSTBUTTON,
        POINTER_FLAG_INCONTACT, POINTER_PEN_INFO,
    };

    const PEN_FLAG_BARREL: u32 = 0x0000_0001;
    const PEN_FLAG_INVERTED: u32 = 0x0000_0002;
    const PEN_FLAG_ERASER: u32 = 0x0000_0004;
    const PEN_MASK_PRESSURE: u32 = 0x0000_0001;
    const PEN_MASK_ROTATION: u32 = 0x0000_0002;
    const PEN_MASK_TILT_X: u32 = 0x0000_0004;
    const PEN_MASK_TILT_Y: u32 = 0x0000_0008;
    use windows_sys::Win32::UI::Shell::{
        DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EnumChildWindows,
        GetAncestor, GetCursorPos, GetForegroundWindow, GetMessageW, GetSystemMetrics,
        GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, KillTimer, PostMessageW,
        PostThreadMessageW, RegisterClassW, SetTimer, TranslateMessage, GA_ROOT, HWND_MESSAGE,
        MSG, PT_PEN, SIZE_MINIMIZED, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN, WM_ACTIVATE, WM_ACTIVATEAPP, WM_APP, WM_CREATE, WM_DISPLAYCHANGE,
        WM_DPICHANGED, WM_NCACTIVATE, WM_NCDESTROY, WM_PARENTNOTIFY, WM_POINTERDOWN,
        WM_POINTERENTER, WM_POINTERLEAVE, WM_POINTERUP, WM_POINTERUPDATE, WM_QUIT, WM_SETFOCUS,
        WM_SIZE, WM_TIMER, WNDCLASSW,
    };

    const WM_APP_WINTAB_FOCUS: u32 = WM_APP + 1;
    const WM_APP_WINTAB_BLUR: u32 = WM_APP + 2;
    const WM_APP_WINTAB_DISPLAY_CHANGE: u32 = WM_APP + 3;
    const WM_APP_WINTAB_RELEASE_STALE: u32 = WM_APP + 4;
    const WM_APP_WINTAB_STALL_CHECK: u32 = WM_APP + 5;
    const WINTAB_LIFT_TIMER_ID: usize = 1;
    const WINTAB_FOCUS_SETTLE_TIMER_ID: usize = 2;
    const WINTAB_POLL_TIMER_ID: usize = 3;
    const WINTAB_STALL_TIMER_ID: usize = 4;
    const WINTAB_DEVICE_TIMER_ID: usize = 5;
    const WINTAB_RAISE_TIMER_ID: usize = 6;
    /// Quiet time after `WT_INFOCHANGE` before reopening: plugging one tablet sends several.
    const WINTAB_DEVICE_SETTLE_MS: u32 = 400;
    /// Within this time of a device-change reopen, another one needs a different device list. Keeps
    /// a driver that answers our own WTOpen/WTClose with `WT_INFOCHANGE` from looping.
    const WINTAB_DEVICE_REOPEN_GUARD_MS: f64 = 5_000.0;
    /// A stroke without packets for this long no longer postpones a device-change reopen.
    const WINTAB_DEAD_STROKE_MS: f64 = 1_000.0;
    /// Queue poll period, and how long polling continues after the last packet.
    const WINTAB_POLL_INTERVAL_MS: u32 = 16;
    const WINTAB_POLL_WINDOW_MS: f64 = 10_000.0;
    /// Time a suspicious click gets to produce packets before recovery starts.
    const WINTAB_STALL_GRACE_MS: u32 = 60;
    const WINTAB_FOCUS_SUBCLASS_ID: usize = 0x494E_4B57; // "INKW"

    // --- WinTab ABI constants & types ---
    const WTI_INTERFACE: u32 = 1;
    const IFC_WINTABID: u32 = 1;
    const IFC_NDEVICES: u32 = 4;
    const MAX_WINTAB_DEVICES: u32 = 16;
    const WTI_DEFSYSCTX: u32 = 4;
    const WTI_DEVICES: u32 = 100;
    const DVC_NAME: u32 = 1;
    const DVC_NCSRTYPES: u32 = 3;
    const DVC_FIRSTCSR: u32 = 4;
    const DVC_NPRESSURE: u32 = 15;
    const DVC_ORIENTATION: u32 = 17;

    const CXO_SYSTEM: u32 = 0x0001;
    const CXO_MESSAGES: u32 = 0x0004;

    const PK_STATUS: u32 = 0x0002;
    const PK_TIME: u32 = 0x0004;
    const PK_CURSOR: u32 = 0x0020;
    const PK_BUTTONS: u32 = 0x0040;
    const PK_X: u32 = 0x0080;
    const PK_Y: u32 = 0x0100;
    const PK_NORMAL_PRESSURE: u32 = 0x0400;
    const PK_ORIENTATION: u32 = 0x1000;

    const PACKET_DATA_MASK_BASE: u32 = PK_STATUS
        | PK_TIME
        | PK_CURSOR
        | PK_BUTTONS
        | PK_X
        | PK_Y
        | PK_NORMAL_PRESSURE;

    const PACKET_DATA_MASK: u32 = PACKET_DATA_MASK_BASE | PK_ORIENTATION;

    const TPS_PROXIMITY: u32 = 0x0001;
    const WT_PACKET: u32 = 0x7FF0;
    const WT_CTXOVERLAP: u32 = 0x7FF4;
    const WT_PROXIMITY: u32 = 0x7FF5;
    const WT_INFOCHANGE: u32 = 0x7FF6;
    /// Context status bit in `WT_CTXOVERLAP`: another context covers ours.
    const CXS_OBSCURED: u32 = 0x0002;

    type HCTX = *mut c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Axis {
        ax_min: i32,
        ax_max: i32,
        ax_units: u32,
        ax_resolution: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct LogContextW {
        lc_name: [u16; 40],
        lc_options: u32,
        lc_status: u32,
        lc_locks: u32,
        lc_msg_base: u32,
        lc_device: u32,
        lc_pkt_rate: u32,
        lc_pkt_data: u32,
        lc_pkt_mode: u32,
        lc_move_mask: u32,
        lc_btn_dn_mask: u32,
        lc_btn_up_mask: u32,
        lc_in_org_x: i32,
        lc_in_org_y: i32,
        lc_in_org_z: i32,
        lc_in_ext_x: i32,
        lc_in_ext_y: i32,
        lc_in_ext_z: i32,
        lc_out_org_x: i32,
        lc_out_org_y: i32,
        lc_out_org_z: i32,
        lc_out_ext_x: i32,
        lc_out_ext_y: i32,
        lc_out_ext_z: i32,
        lc_sens_x: u32,
        lc_sens_y: u32,
        lc_sens_z: u32,
        lc_sys_mode: i32,
        lc_sys_org_x: i32,
        lc_sys_org_y: i32,
        lc_sys_ext_x: i32,
        lc_sys_ext_y: i32,
        lc_sys_sens_x: u32,
        lc_sys_sens_y: u32,
    }

    type FnWTInfoW = unsafe extern "system" fn(u32, u32, *mut c_void) -> u32;
    type FnWTOpenW = unsafe extern "system" fn(HWND, *mut LogContextW, BOOL) -> HCTX;
    type FnWTGetW = unsafe extern "system" fn(HCTX, *mut LogContextW) -> BOOL;
    type FnWTSetW = unsafe extern "system" fn(HCTX, *mut LogContextW) -> BOOL;
    type FnWTClose = unsafe extern "system" fn(HCTX) -> BOOL;
    type FnWTPacketsGet = unsafe extern "system" fn(HCTX, i32, *mut c_void) -> i32;
    type FnWTOverlap = unsafe extern "system" fn(HCTX, BOOL) -> BOOL;
    type FnWTEnable = unsafe extern "system" fn(HCTX, BOOL) -> BOOL;
    type FnWTQueueSizeSet = unsafe extern "system" fn(HCTX, i32) -> BOOL;

    #[derive(Clone, Copy)]
    struct WintabLib {
        _module: *mut c_void,
        wt_info: FnWTInfoW,
        wt_open: FnWTOpenW,
        wt_get: Option<FnWTGetW>,
        wt_set: Option<FnWTSetW>,
        wt_close: FnWTClose,
        wt_packets_get: FnWTPacketsGet,
        wt_overlap: Option<FnWTOverlap>,
        wt_enable: Option<FnWTEnable>,
        wt_queue_size_set: Option<FnWTQueueSizeSet>,
    }

    unsafe impl Send for WintabLib {}
    unsafe impl Sync for WintabLib {}

    /// Process-lifetime pinned `wintab32.dll` handle.
    /// OEM WinTab drivers (Huion, XP-Pen, Gaomon, older Wacom) frequently crash with an
    /// access violation inside `DllMain(DLL_PROCESS_DETACH)` or on immediate reload if
    /// `FreeLibrary` is called between `probe_wintab()` and `start_wintab_thread()`.
    /// Pinning the module once per process eliminates unload/reload crashes completely.
    static WINTAB_LIB_CACHE: OnceLock<Option<WintabLib>> = OnceLock::new();

    impl WintabLib {
        unsafe fn load() -> Option<Self> {
            *WINTAB_LIB_CACHE.get_or_init(|| Self::load_uncached())
        }

        unsafe fn load_uncached() -> Option<Self> {
            let wide: Vec<u16> = "wintab32.dll\0".encode_utf16().collect();
            let module = LoadLibraryW(wide.as_ptr());
            if module.is_null() {
                return None;
            }
            let wt_info = GetProcAddress(module, b"WTInfoW\0".as_ptr())?;
            let wt_open = GetProcAddress(module, b"WTOpenW\0".as_ptr())?;
            let wt_get = GetProcAddress(module, b"WTGetW\0".as_ptr());
            let wt_set = GetProcAddress(module, c"WTSetW".as_ptr().cast::<u8>());
            let wt_close = GetProcAddress(module, b"WTClose\0".as_ptr())?;
            let wt_packets_get = GetProcAddress(module, b"WTPacketsGet\0".as_ptr())?;
            let wt_overlap = GetProcAddress(module, b"WTOverlap\0".as_ptr());
            let wt_enable = GetProcAddress(module, b"WTEnable\0".as_ptr());
            let wt_queue_size_set = GetProcAddress(module, b"WTQueueSizeSet\0".as_ptr());

            Some(Self {
                _module: module,
                wt_info: std::mem::transmute(wt_info),
                wt_open: std::mem::transmute(wt_open),
                wt_get: wt_get.map(|f| std::mem::transmute(f)),
                wt_set: wt_set.map(|f| std::mem::transmute(f)),
                wt_close: std::mem::transmute(wt_close),
                wt_packets_get: std::mem::transmute(wt_packets_get),
                wt_overlap: wt_overlap.map(|f| std::mem::transmute(f)),
                wt_enable: wt_enable.map(|f| std::mem::transmute(f)),
                wt_queue_size_set: wt_queue_size_set.map(|f| std::mem::transmute(f)),
            })
        }
    }

    const MAX_WINTAB_NAME_BYTES: usize = 4096;

    /// Safely queries a fixed-size WinTab struct via `WTInfoW` after verifying the driver's
    /// reported byte length fits within `target` (preventing stack buffer overflows).
    unsafe fn query_wintab_struct<T>(lib: &WintabLib, cat: u32, idx: u32, target: &mut T) -> bool {
        let req_bytes = (lib.wt_info)(cat, idx, std::ptr::null_mut()) as usize;
        if req_bytes == 0 || req_bytes > std::mem::size_of_val(target) {
            return false;
        }
        (lib.wt_info)(cat, idx, target as *mut T as *mut c_void) > 0
    }

    /// Safely queries the WinTab device name into a heap buffer sized to `WTInfoW`'s reported
    /// byte length (clamped to `MAX_WINTAB_NAME_BYTES`).
    unsafe fn query_wintab_device_name(lib: &WintabLib) -> Option<String> {
        let req_bytes = (lib.wt_info)(WTI_DEVICES, DVC_NAME, std::ptr::null_mut()) as usize;
        if req_bytes == 0 || req_bytes > MAX_WINTAB_NAME_BYTES {
            return Some("WinTab Digitizer".to_string());
        }
        let u16_len = req_bytes.div_ceil(2);
        let mut name_buf = vec![0u16; u16_len];
        let written = (lib.wt_info)(
            WTI_DEVICES,
            DVC_NAME,
            name_buf.as_mut_ptr() as *mut c_void,
        ) as usize;
        if written > 0 {
            let chars = (written / 2).min(name_buf.len());
            let s = String::from_utf16_lossy(&name_buf[..chars])
                .trim_end_matches('\0')
                .to_string();
            if s.is_empty() {
                None
            } else {
                Some(s)
            }
        } else {
            Some("WinTab Digitizer".to_string())
        }
    }

    fn qpc_freq_per_ms() -> f64 {
        static FREQ: LazyLock<f64> = LazyLock::new(|| unsafe {
            let mut f = 0i64;
            QueryPerformanceFrequency(&mut f);
            if f > 0 {
                f as f64 / 1000.0
            } else {
                1.0
            }
        });
        *FREQ
    }

    fn qpc_now_ms() -> f64 {
        unsafe {
            let mut now = 0i64;
            QueryPerformanceCounter(&mut now);
            (now as f64) / qpc_freq_per_ms()
        }
    }

    /// Pre-computed per-burst window coordinate transform (1 `ScreenToClient` + 1 `GetDpiForWindow`
    /// per burst instead of per sample).
    #[derive(Clone, Copy)]
    struct WindowCoordTransform {
        offset_x: f64,
        offset_y: f64,
        inv_scale: f64,
    }

    impl WindowCoordTransform {
        #[inline]
        unsafe fn for_hwnd(main_hwnd: HWND) -> Self {
            let mut origin = POINT { x: 0, y: 0 };
            ScreenToClient(main_hwnd, &mut origin);
            let dpi = GetDpiForWindow(main_hwnd);
            let inv_scale = if dpi > 0 { 96.0 / (dpi as f64) } else { 1.0 };
            Self {
                offset_x: origin.x as f64,
                offset_y: origin.y as f64,
                inv_scale,
            }
        }

        #[inline]
        fn map(&self, sx: f64, sy: f64) -> ((f32, f32), (f32, f32)) {
            let phys_x = (self.offset_x + sx) as f32;
            let phys_y = (self.offset_y + sy) as f32;
            (
                (phys_x, phys_y),
                (
                    (phys_x as f64 * self.inv_scale) as f32,
                    (phys_y as f64 * self.inv_scale) as f32,
                ),
            )
        }
    }

    /// Queries modifier key bits ONCE per `WM_POINTER*` / `WT_PACKET` burst (4 syscalls total
    /// instead of `4 * N` syscalls per burst).
    #[inline]
    unsafe fn query_modifier_bits() -> u16 {
        let mut mod_bits = 0u16;
        if (GetAsyncKeyState(VK_SHIFT as i32) as u16 & 0x8000) != 0 {
            mod_bits |= 0x0100;
        }
        if (GetAsyncKeyState(VK_MENU as i32) as u16 & 0x8000) != 0 {
            mod_bits |= 0x0200;
        }
        if (GetAsyncKeyState(VK_SPACE as i32) as u16 & 0x8000) != 0 {
            mod_bits |= 0x0400;
        }
        if (GetAsyncKeyState(VK_CONTROL as i32) as u16 & 0x8000) != 0 {
            mod_bits |= 0x0800;
        }
        mod_bits
    }

    type FnGetPointerDeviceRects =
        unsafe extern "system" fn(HANDLE, *mut RECT, *mut RECT) -> BOOL;

    #[derive(Clone, Copy)]
    struct PointerDeviceRects {
        dev_left: f64,
        dev_top: f64,
        inv_dev_w: f64,
        inv_dev_h: f64,
        disp_left: f64,
        disp_top: f64,
        disp_w: f64,
        disp_h: f64,
    }

    impl PointerDeviceRects {
        #[inline]
        fn map_himetric(
            &self,
            himetric_x: i32,
            himetric_y: i32,
            pixel_x: i32,
            pixel_y: i32,
        ) -> (f64, f64) {
            let sx = self.disp_left + ((himetric_x as f64 - self.dev_left) * self.inv_dev_w) * self.disp_w;
            let sy = self.disp_top + ((himetric_y as f64 - self.dev_top) * self.inv_dev_h) * self.disp_h;
            // Guard against exotic multi-monitor DPI discrepancies:
            // accept sub-pixel HIMETRIC only when tightly aligned with ptPixelLocationRaw.
            if (sx - pixel_x as f64).abs() <= 2.0 && (sy - pixel_y as f64).abs() <= 2.0 {
                (sx, sy)
            } else {
                (pixel_x as f64, pixel_y as f64)
            }
        }
    }

    fn query_pointer_device_rects(source_device: HANDLE) -> Option<PointerDeviceRects> {
        static FN_PTR: LazyLock<Option<FnGetPointerDeviceRects>> = LazyLock::new(|| unsafe {
            let user32: Vec<u16> = "user32.dll\0".encode_utf16().collect();
            let hmod = GetModuleHandleW(user32.as_ptr());
            if hmod.is_null() {
                return None;
            }
            let proc = GetProcAddress(hmod, b"GetPointerDeviceRects\0".as_ptr())?;
            Some(std::mem::transmute(proc))
        });

        if source_device.is_null() {
            return None;
        }
        let get_rects = (*FN_PTR)?;
        unsafe {
            let mut dev_rect: RECT = std::mem::zeroed();
            let mut disp_rect: RECT = std::mem::zeroed();
            if get_rects(source_device, &mut dev_rect, &mut disp_rect) != 0 {
                let dev_w = dev_rect.right as f64 - dev_rect.left as f64;
                let dev_h = dev_rect.bottom as f64 - dev_rect.top as f64;
                let disp_w = disp_rect.right as f64 - disp_rect.left as f64;
                let disp_h = disp_rect.bottom as f64 - disp_rect.top as f64;
                if dev_w > 0.0 && dev_h > 0.0 && disp_w > 0.0 && disp_h > 0.0 {
                    return Some(PointerDeviceRects {
                        dev_left: dev_rect.left as f64,
                        dev_top: dev_rect.top as f64,
                        inv_dev_w: 1.0 / dev_w,
                        inv_dev_h: 1.0 / dev_h,
                        disp_left: disp_rect.left as f64,
                        disp_top: disp_rect.top as f64,
                        disp_w,
                        disp_h,
                    });
                }
            }
        }
        None
    }

    /// Thread-local scratch buffers & per-`sourceDevice` `GetPointerDeviceRects` cache
    /// reused across every `WM_POINTER*` message (zero per-message heap allocations!).
    struct WinInkTlsScratch {
        seen_display_gen: u64,
        device_rects_cache: Vec<(isize, Option<PointerDeviceRects>)>,
        ring_samples: Vec<ink_engine::NativeInputSample>,
        forward_js: Vec<TabletSample>,
    }

    impl WinInkTlsScratch {
        fn resolve_device_rects(&mut self, source_device: HANDLE) -> Option<PointerDeviceRects> {
            let gen = DISPLAY_METRICS_GEN.load(Ordering::Acquire);
            if self.seen_display_gen != gen {
                self.device_rects_cache.clear();
                self.seen_display_gen = gen;
            }
            let key = source_device as isize;
            if key == 0 {
                return None;
            }
            for &(cached_key, rects) in &self.device_rects_cache {
                if cached_key == key {
                    return rects;
                }
            }
            let rects = query_pointer_device_rects(source_device);
            if self.device_rects_cache.len() >= 16 {
                self.device_rects_cache.clear();
            }
            self.device_rects_cache.push((key, rects));
            rects
        }
    }

    thread_local! {
        static WININK_SCRATCH: std::cell::RefCell<WinInkTlsScratch> = const {
            std::cell::RefCell::new(WinInkTlsScratch {
                seen_display_gen: 0,
                device_rects_cache: Vec::new(),
                ring_samples: Vec::new(),
                forward_js: Vec::new(),
            })
        };
    }

    // --- Shared active channel & state ---
    struct ActiveSink {
        channel: Channel<InvokeResponseBody>,
    }

    static ACTIVE_SINK: LazyLock<Mutex<Option<ActiveSink>>> = LazyLock::new(|| Mutex::new(None));
    static HAS_JS_SINK: AtomicBool = AtomicBool::new(false);
    const WM_NULL_MSG: u32 = 0x0000;
    struct WintabThreadHandle {
        join: JoinHandle<()>,
        done: Arc<(Mutex<bool>, std::sync::Condvar)>,
        /// `WT_LIFE_*` handoff between the WinTab thread and whoever gives up waiting on it.
        lifecycle: Arc<std::sync::atomic::AtomicU8>,
    }

    /// WinTab helper-thread lifecycle. Exactly one side wins the CAS out of `WT_LIFE_LIVE`:
    /// - the thread itself (`-> EXITED`) when it finishes normally, or
    /// - the waiter that timed out (`-> ABANDONED`), which has ALREADY incremented
    ///   `WINTAB_ABANDONED_THREADS`; the thread then undoes that increment (after a grace period)
    ///   when the hung driver call finally returns.
    /// A waiter that loses the CAS knows the thread already exited and undoes its own increment,
    /// so the counter and `wintab_guard.txt` can no longer get stuck by a check-then-act race.
    const WT_LIFE_LIVE: u8 = 0;
    const WT_LIFE_EXITED: u8 = 1;
    const WT_LIFE_ABANDONED: u8 = 2;

    /// Waiter side: try to abandon a live helper thread. Returns `true` if abandoned (the counter
    /// stays incremented until the thread exits), `false` if the thread had already exited.
    fn wintab_try_abandon(lifecycle: &std::sync::atomic::AtomicU8) -> bool {
        WINTAB_ABANDONED_THREADS.fetch_add(1, Ordering::SeqCst);
        if lifecycle
            .compare_exchange(WT_LIFE_LIVE, WT_LIFE_ABANDONED, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            true
        } else {
            WINTAB_ABANDONED_THREADS.fetch_sub(1, Ordering::SeqCst);
            false
        }
    }

    /// Thread side: mark exit; if a waiter abandoned us, keep the guard armed for a grace period
    /// (a delayed driver fault still blocks WinTab next launch), then release the counter.
    fn wintab_thread_exited(lifecycle: &std::sync::atomic::AtomicU8, what: &str) {
        if lifecycle
            .compare_exchange(WT_LIFE_LIVE, WT_LIFE_EXITED, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            return;
        }
        std::thread::sleep(WINTAB_ABANDONED_GRACE);
        wintab_guard_disarm();
        crate::native_engine::log_engine_line(&format!(
            "Abandoned WinTab {what} returned; WinTab will be retried on next start"
        ));
        WINTAB_ABANDONED_THREADS.fetch_sub(1, Ordering::SeqCst);
    }

    static SUBCLASSED_HWNDS: LazyLock<Mutex<Vec<isize>>> = LazyLock::new(|| Mutex::new(Vec::new()));
    static WININK_UNINSTALL_PENDING: AtomicBool = AtomicBool::new(false);
    static WINTAB_FOCUS_UNINSTALL_PENDING: AtomicBool = AtomicBool::new(false);
    static SUBCLASS_HOOK_GEN: AtomicU64 = AtomicU64::new(0);
    static WINTAB_RUNNING: AtomicBool = AtomicBool::new(false);
    static WINTAB_THREAD_ID: AtomicIsize = AtomicIsize::new(0);
    /// Bumped on every WinTab start attempt and on every init timeout. A WinTab thread whose
    /// captured generation no longer matches was abandoned (its driver call hung past the
    /// timeout) and must never go on to open a context or publish global state.
    static WINTAB_GENERATION: AtomicU64 = AtomicU64::new(0);
    /// Abandoned WinTab threads still stuck inside (or returning from) a hung `wintab32.dll`
    /// call. While any exist, no new WinTab thread may enter the driver concurrently.
    static WINTAB_ABANDONED_THREADS: AtomicIsize = AtomicIsize::new(0);
    static WINTAB_MSG_HWND: AtomicIsize = AtomicIsize::new(0);
    static WINTAB_FOCUS_SUBCLASS_HWND: AtomicIsize = AtomicIsize::new(0);
    static LAST_WINTAB_PACKET_MS_BITS: AtomicU64 = AtomicU64::new(0);
    /// Last non-empty foreground packet read. Unlike `LAST_WINTAB_PACKET_MS_BITS` it survives
    /// focus changes, so stall recovery knows this context has worked before.
    static LAST_WINTAB_DELIVERY_MS_BITS: AtomicU64 = AtomicU64::new(0);
    static LAST_WINTAB_CONTACT_MS_BITS: AtomicU64 = AtomicU64::new(0);
    static LAST_WIN32_INK_PACKET_MS_BITS: AtomicU64 = AtomicU64::new(0);
    static LAST_STYLUS_ACTIVITY_MS_BITS: AtomicU64 = AtomicU64::new(0);
    static STYLUS_IN_CONTACT: AtomicBool = AtomicBool::new(false);
    static WINTAB_IN_PROXIMITY: AtomicBool = AtomicBool::new(false);
    static WINTAB_STROKE_ACTIVE: AtomicBool = AtomicBool::new(false);
    static WINTAB_CONTEXT_FOREGROUND: AtomicBool = AtomicBool::new(false);
    static WINTAB_FORCE_RELEASE_REQUESTED: AtomicBool = AtomicBool::new(false);
    static WEBVIEW_STROKE_ACTIVE_ATOMIC: AtomicBool = AtomicBool::new(false);
    static LAST_WEBVIEW_CONTACT_MS_BITS: AtomicU64 = AtomicU64::new(0);
    static DISPLAY_METRICS_GEN: AtomicU64 = AtomicU64::new(0);
    static WINTAB_THREAD: LazyLock<Mutex<Option<WintabThreadHandle>>> =
        LazyLock::new(|| Mutex::new(None));
    static TABLET_LIFECYCLE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

    // Lock-free SPSC ring handoff slots into `ink-engine`.
    static ENGINE_ATTACHED: AtomicBool = AtomicBool::new(false);
    static WINTAB_RING_PENDING: AtomicBool = AtomicBool::new(false);
    static WINTAB_RING_SLOT: LazyLock<Mutex<Option<ink_engine::TabletRingProducer>>> =
        LazyLock::new(|| Mutex::new(None));
    static ENGINE_HIT_TEST: LazyLock<Mutex<Option<ink_engine::SharedHitTest>>> =
        LazyLock::new(|| Mutex::new(None));

    /// Shared Windows Ink ring producer + ownership state (prevents TLS single-take loss
    /// across multiple windows/threads or detach/re-attach cycles).
    struct WinInkEngineShared {
        tx: Option<ink_engine::TabletRingProducer>,
        hit_test: Option<ink_engine::SharedHitTest>,
        native_stroke_owned: bool,
        win32_stroke_active: bool,
        win32_stroke_last_ms: f64,
        was_hovering_canvas: bool,
        webview_cadence: PacketCadenceEstimator,
        webview_last_ts_ms: f64,
        webview_last_dom_ts_ms: f64,
        webview_last_contact_phys: Option<(f32, f32)>,
        webview_stroke_active: bool,
        webview_stroke_last_ms: f64,
        touch_stroke_owned: bool,
        touch_cadence: PacketCadenceEstimator,
        touch_last_ts_ms: f64,
        touch_last_dom_ts_ms: f64,
        touch_last_contact_phys: Option<(f32, f32)>,
    }

    static WININK_ENGINE_SHARED: LazyLock<parking_lot::Mutex<WinInkEngineShared>> =
        LazyLock::new(|| {
            parking_lot::Mutex::new(WinInkEngineShared {
                tx: None,
                hit_test: None,
                native_stroke_owned: false,
                win32_stroke_active: false,
                win32_stroke_last_ms: 0.0,
                was_hovering_canvas: false,
                webview_cadence: PacketCadenceEstimator::default(),
                webview_last_ts_ms: 0.0,
                webview_last_dom_ts_ms: 0.0,
                webview_last_contact_phys: None,
                webview_stroke_active: false,
                webview_stroke_last_ms: 0.0,
                touch_stroke_owned: false,
                touch_cadence: PacketCadenceEstimator::default(),
                touch_last_ts_ms: 0.0,
                touch_last_dom_ts_ms: 0.0,
                touch_last_contact_phys: None,
            })
        });

    #[inline]
    fn load_ts_ms(atom: &AtomicU64) -> f64 {
        let bits = atom.load(Ordering::Relaxed);
        if bits == 0 {
            0.0
        } else {
            f64::from_bits(bits)
        }
    }

    #[inline]
    fn sync_stylus_contact_locked(eng: &WinInkEngineShared) {
        WEBVIEW_STROKE_ACTIVE_ATOMIC.store(eng.webview_stroke_active, Ordering::Release);
        let in_contact = eng.win32_stroke_active
            || eng.webview_stroke_active
            || WINTAB_STROKE_ACTIVE.load(Ordering::Acquire);
        STYLUS_IN_CONTACT.store(in_contact, Ordering::Release);
    }

    pub fn attach_engine_rings(
        wintab_tx: ink_engine::TabletRingProducer,
        winink_tx: ink_engine::TabletRingProducer,
        hit_test: ink_engine::SharedHitTest,
    ) {
        if let Ok(mut guard) = ENGINE_HIT_TEST.lock() {
            *guard = Some(hit_test.clone());
        }
        if let Ok(mut guard) = WINTAB_RING_SLOT.lock() {
            *guard = Some(wintab_tx);
        }
        {
            let mut ink_eng = WININK_ENGINE_SHARED.lock();
            ink_eng.tx = Some(winink_tx);
            ink_eng.hit_test = Some(hit_test);
            ink_eng.native_stroke_owned = false;
            ink_eng.win32_stroke_active = false;
            ink_eng.win32_stroke_last_ms = 0.0;
            ink_eng.was_hovering_canvas = false;
            ink_eng.webview_cadence.reset();
            ink_eng.webview_last_ts_ms = 0.0;
            ink_eng.webview_last_dom_ts_ms = 0.0;
            ink_eng.webview_last_contact_phys = None;
            ink_eng.webview_stroke_active = false;
            ink_eng.webview_stroke_last_ms = 0.0;
            ink_eng.touch_stroke_owned = false;
            ink_eng.touch_cadence.reset();
            ink_eng.touch_last_ts_ms = 0.0;
            ink_eng.touch_last_dom_ts_ms = 0.0;
            ink_eng.touch_last_contact_phys = None;
            LAST_WEBVIEW_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
            sync_stylus_contact_locked(&ink_eng);
        }
        WINTAB_RING_PENDING.store(true, Ordering::Release);
        ENGINE_ATTACHED.store(true, Ordering::Release);
    }

    pub fn detach_engine_rings() {
        ENGINE_ATTACHED.store(false, Ordering::SeqCst);
        WINTAB_RING_PENDING.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = WINTAB_RING_SLOT.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = ENGINE_HIT_TEST.lock() {
            *guard = None;
        }
        {
            let mut ink_eng = WININK_ENGINE_SHARED.lock();
            ink_eng.tx = None;
            ink_eng.hit_test = None;
            ink_eng.native_stroke_owned = false;
            ink_eng.win32_stroke_active = false;
            ink_eng.win32_stroke_last_ms = 0.0;
            ink_eng.was_hovering_canvas = false;
            ink_eng.webview_cadence.reset();
            ink_eng.webview_last_ts_ms = 0.0;
            ink_eng.webview_last_dom_ts_ms = 0.0;
            ink_eng.webview_last_contact_phys = None;
            ink_eng.webview_stroke_active = false;
            ink_eng.webview_stroke_last_ms = 0.0;
            ink_eng.touch_stroke_owned = false;
            ink_eng.touch_cadence.reset();
            ink_eng.touch_last_ts_ms = 0.0;
            ink_eng.touch_last_dom_ts_ms = 0.0;
            ink_eng.touch_last_contact_phys = None;
            LAST_WEBVIEW_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
            sync_stylus_contact_locked(&ink_eng);
        }
    }

    /// Accepts WebView2 DOM `PointerEvent` pen samples as a live fallback into the DX12
    /// `ink-engine` SPSC ring whenever neither WinTab nor same-process Win32 `WM_POINTER*`
    /// is actively delivering live packets. Also seamlessly rescues strokes when WinTab stalls
    /// mid-stroke or cross-process `Chrome_RenderWidgetHostHWND` captures `WM_POINTERUPDATE`
    /// after `main_hwnd` saw `WM_POINTERDOWN`.
    pub fn push_webview_pen_samples(samples: &[WebviewPenSample]) -> bool {
        if !ENGINE_ATTACHED.load(Ordering::Acquire) {
            return false;
        }
        if samples.is_empty() {
            return true;
        }

        let now_ms = qpc_now_ms();
        let has_down = samples.iter().any(|s| s.phase == 1);
        let has_move = samples.iter().any(|s| s.phase == 2);
        let has_contact = has_down || has_move;
        let has_up = samples.iter().any(|s| s.phase == 3);
        let is_hover_or_leave_only =
            !has_contact && !has_up && samples.iter().all(|s| s.phase == 0 || s.phase == 4);

        let wt_running = WINTAB_RUNNING.load(Ordering::Relaxed);
        let wt_stroke_active = WINTAB_STROKE_ACTIVE.load(Ordering::Acquire);
        let last_wt_pkt_ms = load_ts_ms(&LAST_WINTAB_PACKET_MS_BITS);
        let last_wt_contact_ms = load_ts_ms(&LAST_WINTAB_CONTACT_MS_BITS);
        let last_win32_contact_ms = load_ts_ms(&LAST_WIN32_INK_PACKET_MS_BITS);

        let mod_bits = unsafe { query_modifier_bits() };

        let mut eng_guard = WININK_ENGINE_SHARED.lock();
        let eng = &mut *eng_guard;
        if eng.tx.is_none() {
            return false;
        }

        let win32_ref_ms = if eng.win32_stroke_last_ms > 0.0 {
            eng.win32_stroke_last_ms.max(last_win32_contact_ms)
        } else {
            last_win32_contact_ms
        };

        let decision = evaluate_webview_pen_arbitration(WebviewArbitrationInput {
            now_ms,
            has_down,
            has_move,
            has_up,
            is_hover_or_leave_only,
            wt_running,
            wt_stroke_active,
            last_wt_pkt_ms,
            last_wt_contact_ms,
            win32_stroke_active: eng.win32_stroke_active,
            win32_contact_ref_ms: win32_ref_ms,
            webview_stroke_active: eng.webview_stroke_active,
            webview_stroke_last_ms: eng.webview_stroke_last_ms,
            native_stroke_owned: eng.native_stroke_owned,
        });

        let mut promote_first_move_to_down = match decision {
            WebviewArbitrationDecision::Reject => return false,
            WebviewArbitrationDecision::YieldOrphanedAndReject => {
                let anchor = eng.webview_last_contact_phys.take().unwrap_or((0.0, 0.0));
                if let Some(tx) = eng.tx.as_mut() {
                    tx.push(ink_engine::NativeInputSample {
                        phys_x: anchor.0,
                        phys_y: anchor.1,
                        pressure: 0.0,
                        tilt_x: 0.0,
                        tilt_y: 0.0,
                        twist: 0.0,
                        timestamp_ms: now_ms,
                        buttons: 0,
                        phase: 3,
                        backend: 2,
                    });
                }
                eng.webview_stroke_active = false;
                eng.webview_stroke_last_ms = 0.0;
                eng.native_stroke_owned = false;
                LAST_WEBVIEW_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
                sync_stylus_contact_locked(eng);
                return false;
            }
            WebviewArbitrationDecision::Accept {
                release_stalled_wintab,
                clear_stale_win32,
                promote_first_move_to_down,
            } => {
                if release_stalled_wintab {
                    WINTAB_STROKE_ACTIVE.store(false, Ordering::Release);
                    WINTAB_IN_PROXIMITY.store(false, Ordering::Release);
                    LAST_WINTAB_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
                    WINTAB_FORCE_RELEASE_REQUESTED.store(true, Ordering::Release);
                    let wt_hwnd = WINTAB_MSG_HWND.load(Ordering::Acquire);
                    if wt_hwnd != 0 {
                        unsafe {
                            PostMessageW(wt_hwnd as HWND, WM_APP_WINTAB_RELEASE_STALE, 0, 0);
                        }
                    }
                    sync_stylus_contact_locked(eng);
                }
                if clear_stale_win32 {
                    eng.win32_stroke_active = false;
                    eng.win32_stroke_last_ms = 0.0;
                    if is_hover_or_leave_only {
                        eng.native_stroke_owned = false;
                    }
                    LAST_WIN32_INK_PACKET_MS_BITS.store(0, Ordering::Relaxed);
                    if let Ok(mut dedup) = INK_DEDUP.try_lock() {
                        let _ = dedup.force_end_all_active();
                    }
                    sync_stylus_contact_locked(eng);
                }
                promote_first_move_to_down
            }
        };

        let dom_ts: Vec<f64> = samples.iter().map(|s| s.timestamp_ms).collect();
        let last_qpc = eng.webview_last_ts_ms;
        let last_dom = eng.webview_last_dom_ts_ms;
        let timestamps = assign_webview_burst_timestamps(
            &dom_ts,
            now_ms,
            last_qpc,
            last_dom,
            &mut eng.webview_cadence,
        );
        if let Some(&final_ts) = timestamps.last() {
            eng.webview_last_ts_ms = final_ts;
        }
        if let Some(last_valid_dom) = dom_ts.iter().rev().copied().find(|t| t.is_finite()) {
            eng.webview_last_dom_ts_ms = last_valid_dom;
        }

        let mut batch = Vec::with_capacity(samples.len());
        let mut last_phase: Option<u8> = None;

        for (idx, s) in samples.iter().enumerate() {
            if !s.phys_x.is_finite() || !s.phys_y.is_finite() {
                continue;
            }
            let mut phase = s.phase.min(4);
            if phase == 2 && promote_first_move_to_down {
                phase = 1;
                promote_first_move_to_down = false;
            }
            let (emit_x, emit_y) = if phase == 1 || phase == 2 {
                (s.phys_x, s.phys_y)
            } else if phase == 3 {
                eng.webview_last_contact_phys
                    .take()
                    .unwrap_or((s.phys_x, s.phys_y))
            } else {
                if phase == 4 {
                    eng.webview_last_contact_phys = None;
                }
                (s.phys_x, s.phys_y)
            };

            let pressure = if phase == 1 || phase == 2 {
                if s.pressure.is_finite() && s.pressure > 0.0 {
                    s.pressure.clamp(0.006, 1.0)
                } else {
                    0.006
                }
            } else {
                0.0
            };
            let tilt_x = if s.tilt_x.is_finite() {
                s.tilt_x.clamp(-90.0, 90.0)
            } else {
                0.0
            };
            let tilt_y = if s.tilt_y.is_finite() {
                s.tilt_y.clamp(-90.0, 90.0)
            } else {
                0.0
            };
            let twist = if s.twist.is_finite() {
                s.twist.rem_euclid(360.0)
            } else {
                0.0
            };
            let buttons = decode_webview_pen_buttons(phase, s.is_eraser)
                | mod_bits
                | decode_webview_pen_modifiers(s);
            let ns = ink_engine::NativeInputSample {
                phys_x: emit_x,
                phys_y: emit_y,
                pressure,
                tilt_x,
                tilt_y,
                twist,
                timestamp_ms: timestamps[idx],
                buttons,
                phase,
                backend: 2,
            };

            let (ring_opt, owned) = route_and_filter_native_sample(
                ns,
                eng.hit_test.as_ref(),
                &mut eng.native_stroke_owned,
                &mut eng.was_hovering_canvas,
            );
            if owned && (phase == 1 || phase == 2) {
                eng.webview_last_contact_phys = Some((emit_x, emit_y));
                eng.webview_stroke_active = true;
                eng.webview_stroke_last_ms = now_ms;
                LAST_WEBVIEW_CONTACT_MS_BITS.store(now_ms.to_bits(), Ordering::Relaxed);
            } else if !eng.native_stroke_owned || phase == 3 || phase == 4 {
                eng.webview_stroke_active = false;
                if phase == 3 || phase == 4 {
                    eng.webview_stroke_last_ms = 0.0;
                    eng.webview_last_contact_phys = None;
                    LAST_WEBVIEW_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
                }
            }
            if let Some(filtered) = ring_opt {
                batch.push(filtered);
            }
            last_phase = Some(phase);
        }

        if let Some(lp) = last_phase {
            if lp == 4 {
                LAST_STYLUS_ACTIVITY_MS_BITS.store(0, Ordering::Relaxed);
            } else {
                LAST_STYLUS_ACTIVITY_MS_BITS.store(now_ms.to_bits(), Ordering::Relaxed);
            }
            sync_stylus_contact_locked(eng);
        }

        if !batch.is_empty() {
            if let Some(tx) = eng.tx.as_mut() {
                tx.push_batch(&batch);
            }
        }
        true
    }

    /// Forwards WebView2 DOM single-finger touch samples (`pointerType === 'touch'`) directly into
    /// the native DX12 `ink-engine` SPSC ring with `backend = 4`, enabling full GPU brush/eraser
    /// finger drawing while keeping stylus arbitration and palm guards completely isolated.
    pub fn push_webview_touch_samples(samples: &[WebviewTouchSample]) -> bool {
        if !ENGINE_ATTACHED.load(Ordering::Acquire) {
            return false;
        }
        if samples.is_empty() {
            return true;
        }
        // Hardware palm guard: never allow touch contact (down/move) to interfere while a physical
        // stylus is in contact, but always let lift/cancel (`phase == 3 | 4`) finish an already-active
        // touch stroke so `touch_stroke_owned` is never stranded.
        let stylus_down = is_stylus_in_contact();
        let filtered_samples: Vec<WebviewTouchSample>;
        let effective_samples: &[WebviewTouchSample] = if stylus_down {
            filtered_samples = samples
                .iter()
                .copied()
                .filter(|s| s.phase == 3 || s.phase == 4)
                .collect();
            if filtered_samples.is_empty() {
                return false;
            }
            &filtered_samples
        } else {
            samples
        };

        let now_ms = qpc_now_ms();
        let mod_bits = unsafe { query_modifier_bits() };

        let mut eng_guard = WININK_ENGINE_SHARED.lock();
        let eng = &mut *eng_guard;
        if eng.tx.is_none() {
            return false;
        }
        if stylus_down && !eng.touch_stroke_owned {
            return false;
        }

        let dom_ts: Vec<f64> = effective_samples.iter().map(|s| s.timestamp_ms).collect();
        let last_qpc = eng.touch_last_ts_ms;
        let last_dom = eng.touch_last_dom_ts_ms;
        let timestamps = assign_webview_burst_timestamps(
            &dom_ts,
            now_ms,
            last_qpc,
            last_dom,
            &mut eng.touch_cadence,
        );
        if let Some(&final_ts) = timestamps.last() {
            eng.touch_last_ts_ms = final_ts;
        }
        if let Some(last_valid_dom) = dom_ts.iter().rev().copied().find(|t| t.is_finite()) {
            eng.touch_last_dom_ts_ms = last_valid_dom;
        }

        let mut batch = Vec::with_capacity(effective_samples.len());
        let mut dummy_hover = false;

        for (idx, s) in effective_samples.iter().enumerate() {
            if !s.phys_x.is_finite() || !s.phys_y.is_finite() {
                continue;
            }
            let phase = s.phase.clamp(1, 4);
            let (emit_x, emit_y) = if phase == 1 || phase == 2 {
                (s.phys_x, s.phys_y)
            } else if phase == 3 {
                eng.touch_last_contact_phys
                    .take()
                    .unwrap_or((s.phys_x, s.phys_y))
            } else {
                eng.touch_last_contact_phys = None;
                (s.phys_x, s.phys_y)
            };

            let pressure = if phase == 1 || phase == 2 {
                normalize_touch_pressure(s.pressure)
            } else {
                0.0
            };
            let mut buttons = decode_webview_pen_buttons(phase, s.is_eraser) | mod_bits;
            if s.shift_key {
                buttons |= 0x0100;
            }
            if s.alt_key {
                buttons |= 0x0200;
            }
            if s.ctrl_key {
                buttons |= 0x0800;
            }

            let ns = ink_engine::NativeInputSample {
                phys_x: emit_x,
                phys_y: emit_y,
                pressure,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: timestamps[idx],
                buttons,
                phase,
                backend: 4,
            };

            let (ring_opt, owned) = route_and_filter_native_sample(
                ns,
                eng.hit_test.as_ref(),
                &mut eng.touch_stroke_owned,
                &mut dummy_hover,
            );
            if owned && (phase == 1 || phase == 2) {
                eng.touch_last_contact_phys = Some((emit_x, emit_y));
            } else if phase == 3 || phase == 4 {
                eng.touch_last_contact_phys = None;
            }
            if let Some(filtered) = ring_opt {
                batch.push(filtered);
            }
        }

        if !batch.is_empty() {
            if let Some(tx) = eng.tx.as_mut() {
                tx.push_batch(&batch);
            }
        }
        true
    }

    #[inline]
    pub fn last_stylus_activity_ms() -> f64 {
        let bits = LAST_STYLUS_ACTIVITY_MS_BITS.load(Ordering::Relaxed);
        if bits == 0 {
            0.0
        } else {
            f64::from_bits(bits)
        }
    }

    #[inline]
    #[allow(dead_code)]
    pub fn last_wintab_activity_ms() -> f64 {
        if !WINTAB_IN_PROXIMITY.load(Ordering::Acquire) {
            return 0.0;
        }
        let bits = LAST_WINTAB_PACKET_MS_BITS.load(Ordering::Relaxed);
        if bits == 0 {
            0.0
        } else {
            f64::from_bits(bits)
        }
    }

    #[inline]
    pub fn is_stylus_in_contact() -> bool {
        STYLUS_IN_CONTACT.load(Ordering::Acquire)
    }

    #[inline]
    pub fn is_wintab_in_proximity() -> bool {
        WINTAB_IN_PROXIMITY.load(Ordering::Acquire)
    }

    #[inline]
    pub fn is_wintab_feeding_hover_recently() -> bool {
        if !WINTAB_IN_PROXIMITY.load(Ordering::Acquire) {
            return false;
        }
        let bits = LAST_WINTAB_PACKET_MS_BITS.load(Ordering::Relaxed);
        bits != 0 && (qpc_now_ms() - f64::from_bits(bits)) < 100.0
    }

    /// Returns `true` when WinTab has the stylus actively in proximity (even if hovering
    /// stationary for > 100 ms before touching down) or delivered a packet very recently.
    /// Prevents `WH_MOUSE_LL` from racing WinTab `CXO_SYSTEM` clicks and emitting 100%-pressure
    /// `MouseDraw` strokes.
    #[inline]
    pub fn is_wintab_in_proximity_recently() -> bool {
        let bits = LAST_WINTAB_PACKET_MS_BITS.load(Ordering::Relaxed);
        if bits == 0 {
            return false;
        }
        let age = qpc_now_ms() - f64::from_bits(bits);
        if WINTAB_IN_PROXIMITY.load(Ordering::Acquire) {
            age < 1500.0
        } else {
            age < 150.0
        }
    }

    /// Returns `true` when any stylus backend (WinTab, Win32 Windows Ink, or WebView2 pen bridge)
    /// reported hover or contact within `window_ms`. Used by `WH_MOUSE_LL` to suppress tablet
    /// driver-synthesized `WM_LBUTTONDOWN` clicks (`dwExtraInfo == 0`) from hijacking a pen stroke
    /// into a 100%-pressure `MouseDraw` before async pen IPC or `WT_PACKET` arrives.
    #[inline]
    pub fn is_stylus_recently_active(window_ms: f64) -> bool {
        let bits = LAST_STYLUS_ACTIVITY_MS_BITS.load(Ordering::Relaxed);
        bits != 0 && (qpc_now_ms() - f64::from_bits(bits)) < window_ms
    }

    #[inline]
    pub fn is_native_win32_ink_active_recently() -> bool {
        let bits = LAST_WIN32_INK_PACKET_MS_BITS.load(Ordering::Relaxed);
        bits != 0 && (qpc_now_ms() - f64::from_bits(bits)) < 100.0
    }

    /// Lock-free / non-blocking stale-contact recovery invoked from `WH_MOUSE_LL` ONLY when the
    /// cursor is actively moving with NO primary button pressed (`!is_primary_mouse_button_down()`)
    /// and NO stylus backend has delivered a packet for `>= STALE_STYLUS_CONTACT_RELEASE_MS`
    /// (500 ms). Releases any orphaned `STYLUS_IN_CONTACT` / active stroke left by a missed pen-up
    /// or stalled tablet driver so cursor hover & mouse drawing never wedge permanently.
    pub fn try_release_stale_stylus_contact_nonblocking() -> bool {
        if !STYLUS_IN_CONTACT.load(Ordering::Acquire) {
            return false;
        }
        let now_ms = qpc_now_ms();
        let last_act = last_stylus_activity_ms();
        if last_act > 0.0 && (now_ms - last_act) < STALE_STYLUS_CONTACT_RELEASE_MS {
            return false;
        }

        if WINTAB_STROKE_ACTIVE.swap(false, Ordering::AcqRel) {
            WINTAB_IN_PROXIMITY.store(false, Ordering::Release);
            WINTAB_FORCE_RELEASE_REQUESTED.store(true, Ordering::Release);
            let wt_hwnd = WINTAB_MSG_HWND.load(Ordering::Acquire);
            if wt_hwnd != 0 {
                unsafe {
                    PostMessageW(wt_hwnd as HWND, WM_APP_WINTAB_RELEASE_STALE, 0, 0);
                }
            }
        }

        if let Some(mut eng_guard) = WININK_ENGINE_SHARED.try_lock() {
            let eng = &mut *eng_guard;
            if eng.win32_stroke_active || eng.webview_stroke_active || eng.native_stroke_owned {
                let anchor = eng.webview_last_contact_phys.take().unwrap_or((0.0, 0.0));
                if let Some(tx) = eng.tx.as_mut() {
                    tx.push(ink_engine::NativeInputSample {
                        phys_x: anchor.0,
                        phys_y: anchor.1,
                        pressure: 0.0,
                        tilt_x: 0.0,
                        tilt_y: 0.0,
                        twist: 0.0,
                        timestamp_ms: now_ms,
                        buttons: 0,
                        phase: 3,
                        backend: 2,
                    });
                }
                eng.native_stroke_owned = false;
                eng.win32_stroke_active = false;
                eng.win32_stroke_last_ms = 0.0;
                eng.webview_stroke_active = false;
                eng.webview_stroke_last_ms = 0.0;
                LAST_WIN32_INK_PACKET_MS_BITS.store(0, Ordering::Relaxed);
                LAST_WEBVIEW_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
                WEBVIEW_STROKE_ACTIVE_ATOMIC.store(false, Ordering::Release);
            }
        }
        if let Ok(mut dedup) = INK_DEDUP.try_lock() {
            let _ = dedup.force_end_all_active();
        }
        STYLUS_IN_CONTACT.store(false, Ordering::Release);
        true
    }

    /// Called from `WH_MOUSE_LL` for a left click on the canvas that Windows Ink did not
    /// synthesize. If WinTab is silent, asks its thread to check for a stalled context. Never blocks.
    pub fn note_canvas_click_for_wintab() {
        if !wintab_click_is_suspicious(
            WINTAB_RUNNING.load(Ordering::Relaxed),
            load_ts_ms(&LAST_WINTAB_DELIVERY_MS_BITS),
            qpc_now_ms(),
        ) {
            return;
        }
        let wt_hwnd = WINTAB_MSG_HWND.load(Ordering::Acquire);
        if wt_hwnd != 0 {
            unsafe {
                PostMessageW(wt_hwnd as HWND, WM_APP_WINTAB_STALL_CHECK, 0, 0);
            }
        }
    }

    /// Notifies both Windows Ink (`GetPointerDeviceRects` cache) and WinTab (virtual screen
    /// bounds `SM_XVIRTUALSCREEN..SM_CYVIRTUALSCREEN` + `WintabCoordMapper`) that monitor
    /// layout or DPI changed (`WM_DISPLAYCHANGE` / `WM_DPICHANGED`).
    pub fn notify_display_metrics_changed() {
        DISPLAY_METRICS_GEN.fetch_add(1, Ordering::AcqRel);
        let wt_hwnd = WINTAB_MSG_HWND.load(Ordering::Acquire);
        if wt_hwnd != 0 {
            unsafe {
                PostMessageW(wt_hwnd as HWND, WM_APP_WINTAB_DISPLAY_CHANGE, 0, 0);
            }
        }
    }

    /// Explicitly notifies the WinTab & Windows Ink input subsystems that the main window became
    /// active/restored (e.g. from taskbar restore, single-instance reopen, or splash reveal), so
    /// WinTab re-enables and claims top-of-stack overlap without requiring a mouse click first.
    pub fn notify_window_activated() {
        let wt_hwnd = WINTAB_MSG_HWND.load(Ordering::Acquire);
        if wt_hwnd != 0 {
            unsafe {
                PostMessageW(wt_hwnd as HWND, WM_APP_WINTAB_FOCUS, 0, 0);
            }
        } else {
            // The app the user came back from may have held the tablet.
            schedule_wintab_late_start(&[500]);
        }
    }

    /// Explicitly notifies the WinTab input subsystem that the main window deactivated or
    /// minimized so it cleanly yields WinTab context priority to other apps (e.g. Clip Studio
    /// Paint) and ends any active stroke without leaving wedged state.
    pub fn notify_window_deactivated() {
        if let Some(mut eng_guard) = WININK_ENGINE_SHARED.try_lock() {
            eng_guard.touch_stroke_owned = false;
            eng_guard.touch_last_contact_phys = None;
        }
        let wt_hwnd = WINTAB_MSG_HWND.load(Ordering::Acquire);
        if wt_hwnd != 0 {
            unsafe {
                PostMessageW(wt_hwnd as HWND, WM_APP_WINTAB_BLUR, 0, 0);
            }
        }
    }

    fn take_wintab_engine_binding() -> (
        Option<ink_engine::TabletRingProducer>,
        Option<ink_engine::SharedHitTest>,
    ) {
        if !ENGINE_ATTACHED.load(Ordering::Acquire) {
            return (None, None);
        }
        let tx = WINTAB_RING_SLOT.lock().ok().and_then(|mut g| g.take());
        let ht = ENGINE_HIT_TEST.lock().ok().and_then(|g| g.clone());
        if tx.is_some() {
            WINTAB_RING_PENDING.store(false, Ordering::Release);
        }
        (tx, ht)
    }

    static CURRENT_STATUS: LazyLock<Mutex<TabletStatus>> = LazyLock::new(|| {
        Mutex::new(TabletStatus {
            active: false,
            backend: "none".to_string(),
            wintab_available: false,
            windows_ink_available: true,
            device_name: None,
            max_pressure: 1024,
        })
    });

    const SUBCLASS_ID: usize = 0x494E_4B54; // "INKT"

    fn send_samples(samples: &[TabletSample]) {
        if samples.is_empty() || !HAS_JS_SINK.load(Ordering::Acquire) {
            return;
        }
        if let Ok(guard) = ACTIVE_SINK.lock() {
            if let Some(sink) = guard.as_ref() {
                let packed = pack_tablet_samples(samples);
                let _ = sink.channel.send(InvokeResponseBody::Raw(packed));
            }
        }
    }

    static INK_DEDUP: LazyLock<Mutex<InkStateMachine>> =
        LazyLock::new(|| Mutex::new(InkStateMachine::default()));

    // --- Windows Ink WM_POINTER subclass callback ---
    unsafe extern "system" fn ink_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        uid_subclass: usize,
        dw_ref_data: usize,
    ) -> LRESULT {
        let _ = std::panic::catch_unwind(|| {
            if msg == WM_NCDESTROY {
                RemoveWindowSubclass(hwnd, Some(ink_subclass_proc), uid_subclass);
                let raw = hwnd as isize;
                if let Ok(mut list) = SUBCLASSED_HWNDS.try_lock() {
                    list.retain(|&h| h != raw);
                } else if let Ok(mut list) = SUBCLASSED_HWNDS.lock() {
                    list.retain(|&h| h != raw);
                }
                return;
            }
            if WININK_UNINSTALL_PENDING.load(Ordering::Acquire) {
                RemoveWindowSubclass(hwnd, Some(ink_subclass_proc), uid_subclass);
                let raw = hwnd as isize;
                if let Ok(mut list) = SUBCLASSED_HWNDS.lock() {
                    list.retain(|&h| h != raw);
                    if list.is_empty() {
                        WININK_UNINSTALL_PENDING.store(false, Ordering::Release);
                    }
                }
                let _ = WININK_SCRATCH.with(|cell| {
                    if let Ok(mut s) = cell.try_borrow_mut() {
                        s.device_rects_cache.clear();
                    }
                });
                return;
            }
            let main_hwnd = dw_ref_data as HWND;
            if msg == WM_DISPLAYCHANGE || msg == WM_DPICHANGED {
                notify_display_metrics_changed();
                WININK_SCRATCH.with(|cell| {
                    if let Ok(mut s) = cell.try_borrow_mut() {
                        s.device_rects_cache.clear();
                    }
                });
                return;
            }
            // Catch late-created WebView2 child HWNDs (`Chrome_WidgetWin_1` / `Chrome_RenderWidgetHostHWND`)
            if msg == WM_PARENTNOTIFY && (wparam & 0xFFFF) == WM_CREATE as usize {
                ensure_child_windows_subclassed(main_hwnd);
                return;
            }
            if hwnd == main_hwnd
                && ((msg == WM_ACTIVATE && (wparam & 0xFFFF) != 0)
                    || (msg == WM_ACTIVATEAPP && wparam != 0)
                    || (msg == WM_SIZE && wparam != SIZE_MINIMIZED as usize))
            {
                ensure_child_windows_subclassed(main_hwnd);
                return;
            }
            let is_deactivating = hwnd == main_hwnd
                && ((msg == WM_ACTIVATE
                    && (wparam & 0xFFFF) == 0
                    && (lparam == 0 || GetAncestor(lparam as HWND, GA_ROOT) != main_hwnd))
                    || (msg == WM_ACTIVATEAPP && wparam == 0)
                    || (msg == WM_SIZE && wparam == SIZE_MINIMIZED as usize));
            if is_deactivating {
                STYLUS_IN_CONTACT.store(false, Ordering::Release);
                LAST_STYLUS_ACTIVITY_MS_BITS.store(0, Ordering::Relaxed);
                let forced_end = INK_DEDUP
                    .lock()
                    .ok()
                    .and_then(|mut dedup| dedup.reset_on_deactivation_with_anchor());
                let ts = qpc_now_ms();
                let (was_native, fallback_anchor) = {
                    let mut eng_guard = WININK_ENGINE_SHARED.lock();
                    let eng = &mut *eng_guard;
                    let has_active_contact =
                        forced_end.is_some() || eng.native_stroke_owned || eng.webview_stroke_active;
                    let anchor = forced_end
                        .flatten()
                        .or(eng.webview_last_contact_phys)
                        .unwrap_or((0.0, 0.0));
                    if has_active_contact || eng.was_hovering_canvas {
                        if let Some(tx) = eng.tx.as_mut() {
                            tx.push(ink_engine::NativeInputSample {
                                phys_x: anchor.0,
                                phys_y: anchor.1,
                                pressure: 0.0,
                                tilt_x: 0.0,
                                tilt_y: 0.0,
                                twist: 0.0,
                                timestamp_ms: ts,
                                buttons: 0,
                                phase: if has_active_contact { 3 } else { 4 },
                                backend: 2,
                            });
                        }
                    }
                    let owned = eng.native_stroke_owned || eng.webview_stroke_active;
                    eng.native_stroke_owned = false;
                    eng.win32_stroke_active = false;
                    eng.win32_stroke_last_ms = 0.0;
                    eng.was_hovering_canvas = false;
                    eng.webview_stroke_active = false;
                    eng.webview_stroke_last_ms = 0.0;
                    eng.webview_last_contact_phys = None;
                    eng.touch_stroke_owned = false;
                    eng.touch_last_contact_phys = None;
                    LAST_WIN32_INK_PACKET_MS_BITS.store(0, Ordering::Relaxed);
                    LAST_WEBVIEW_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
                    WEBVIEW_STROKE_ACTIVE_ATOMIC.store(false, Ordering::Release);
                    (owned, anchor)
                };
                if forced_end.is_some() && !was_native {
                    let coord_xform = WindowCoordTransform::for_hwnd(main_hwnd);
                    send_samples(&[TabletSample {
                        client_x: (fallback_anchor.0 as f64 * coord_xform.inv_scale) as f32,
                        client_y: (fallback_anchor.1 as f64 * coord_xform.inv_scale) as f32,
                        pressure: 0.0,
                        tilt_x: 0.0,
                        tilt_y: 0.0,
                        twist: 0.0,
                        timestamp_ms: ts,
                        buttons: 0,
                        phase: 3,
                        backend: 2,
                    }]);
                }
                return;
            }

            let phase = match msg {
                WM_POINTERDOWN => Some(1u8),
                WM_POINTERUPDATE => Some(2u8),
                WM_POINTERUP => Some(3u8),
                WM_POINTERENTER => Some(0u8),
                WM_POINTERLEAVE => Some(4u8),
                _ => None,
            };

            if let Some(raw_phase_code) = phase {
                // In "auto" dual-hook mode, defer to WinTab ONLY when WinTab has proven live
                // packet delivery (never solely on a bare/stuck `WINTAB_IN_PROXIMITY` flag, and
                // never letting hover-only WinTab packets lock out Windows Ink contact strokes!).
                if WINTAB_RUNNING.load(Ordering::Relaxed) {
                    let now_check = qpc_now_ms();
                    let last_wt_pkt_ms = load_ts_ms(&LAST_WINTAB_PACKET_MS_BITS);
                    let wt_owns = if raw_phase_code == 0 || raw_phase_code == 4 {
                        wintab_owns_hover(true, last_wt_pkt_ms, now_check)
                    } else {
                        let wt_stroke_active = WINTAB_STROKE_ACTIVE.load(Ordering::Acquire);
                        let last_wt_contact_ms = load_ts_ms(&LAST_WINTAB_CONTACT_MS_BITS);
                        wintab_owns_contact(
                            true,
                            wt_stroke_active,
                            last_wt_contact_ms,
                            last_wt_pkt_ms,
                            now_check,
                        )
                    };
                    if wt_owns {
                        let forced_end = INK_DEDUP
                            .try_lock()
                            .ok()
                            .and_then(|mut dedup| dedup.force_end_all_active_with_anchor());
                        if let Some(mut eng_guard) = WININK_ENGINE_SHARED.try_lock() {
                            let eng = &mut *eng_guard;
                            if eng.win32_stroke_active {
                                let anchor = forced_end.flatten().unwrap_or((0.0, 0.0));
                                if let Some(tx) = eng.tx.as_mut() {
                                    tx.push(ink_engine::NativeInputSample {
                                        phys_x: anchor.0,
                                        phys_y: anchor.1,
                                        pressure: 0.0,
                                        tilt_x: 0.0,
                                        tilt_y: 0.0,
                                        twist: 0.0,
                                        timestamp_ms: now_check,
                                        buttons: 0,
                                        phase: 3,
                                        backend: 2,
                                    });
                                }
                                eng.win32_stroke_active = false;
                                eng.win32_stroke_last_ms = 0.0;
                                eng.native_stroke_owned = false;
                                LAST_WIN32_INK_PACKET_MS_BITS.store(0, Ordering::Relaxed);
                                sync_stylus_contact_locked(eng);
                            }
                        }
                        return;
                    }
                }
                let pointer_id = (wparam & 0xFFFF) as u32;
                let mut ptype = 0i32;
                if GetPointerType(pointer_id, &mut ptype) != 0 && ptype == PT_PEN {
                    let mut count: u32 = 64;
                    let mut history: [POINTER_PEN_INFO; 64] = std::mem::zeroed();
                    if GetPointerPenInfoHistory(pointer_id, &mut count, history.as_mut_ptr()) != 0
                        && count > 0
                    {
                        let n = (count as usize).min(64);
                        let newest_frame_id = history[0].pointerInfo.frameId;
                        let newest_in_contact =
                            (history[0].pointerInfo.pointerFlags & POINTER_FLAG_INCONTACT) != 0;
                        let ts_now = qpc_now_ms();
                        let qpc_ms = qpc_freq_per_ms();

                        // Hoist window client origin, DPI, and modifier key queries ONCE per burst!
                        let coord_xform = WindowCoordTransform::for_hwnd(main_hwnd);
                        let mod_bits = query_modifier_bits();
                        let has_js_sink = HAS_JS_SINK.load(Ordering::Relaxed);

                        let js_to_send = WININK_SCRATCH.with(|scratch_cell| -> Option<Vec<TabletSample>> {
                            let Ok(mut scratch) = scratch_cell.try_borrow_mut() else {
                                return None;
                            };
                            scratch.ring_samples.clear();
                            scratch.forward_js.clear();

                            // Lock INK_DEDUP ONCE per WM_POINTER* message (process + record_emitted).
                            let (phase_code, emitted_any) = {
                                let Ok(mut dedup) = INK_DEDUP.lock() else {
                                    return None;
                                };
                                let Some(decision) = dedup.process_message(
                                    hwnd as isize,
                                    main_hwnd as isize,
                                    pointer_id,
                                    raw_phase_code,
                                    newest_frame_id,
                                    newest_in_contact,
                                ) else {
                                    return None;
                                };
                                let phase_code = decision.emit_phase;
                                let prev_perf_cutoff = decision.prev_perf_cutoff;
                                let prev_frame_id = decision.prev_frame_id;
                                let prev_ts_ms = decision.prev_ts_ms;
                                let mut max_perf_emitted = prev_perf_cutoff;
                                let mut running_ts = prev_ts_ms;
                                let mut emitted_down = false;

                                LAST_STYLUS_ACTIVITY_MS_BITS
                                    .store(ts_now.to_bits(), Ordering::Relaxed);

                                // Fallback span when hardware PerformanceCount is unavailable
                                let cadence_step = dedup
                                    .pointer_cadence_mut(pointer_id)
                                    .map(|c| c.median_ms())
                                    .unwrap_or(PacketCadenceEstimator::DEFAULT_CADENCE_MS);
                                let fallback_span = if prev_ts_ms > 0.0 && ts_now > prev_ts_ms + 0.5
                                {
                                    (ts_now - prev_ts_ms).min(40.0)
                                } else {
                                    (n as f64) * cadence_step
                                };
                                let fallback_start = ts_now - fallback_span;

                                // Resolve cached GetPointerDeviceRects ONCE for this burst's device
                                let mut last_dev = history[0].pointerInfo.sourceDevice;
                                let mut cached_rects = scratch.resolve_device_rects(last_dev);

                                // History is reverse chronological (0 = newest), emit oldest -> newest
                                for (emit_pos, idx) in (0..n).rev().enumerate() {
                                    let info = &history[idx];
                                    let pinfo = &info.pointerInfo;

                                    // Skip already-emitted overlapping history samples during drag or pen-up
                                    // (always keep idx == 0 on phase_code == 3 so pen-up itself is never dropped).
                                    if phase_code == 2 || (phase_code == 3 && idx > 0) {
                                        if prev_perf_cutoff > 0
                                            && pinfo.PerformanceCount > 0
                                            && pinfo.PerformanceCount <= prev_perf_cutoff
                                        {
                                            continue;
                                        }
                                        if pinfo.PerformanceCount == 0
                                            && prev_frame_id != 0
                                            && pinfo.frameId != 0
                                            && (pinfo.frameId.wrapping_sub(prev_frame_id) as i32) <= 0
                                        {
                                            continue;
                                        }
                                    }
                                    if pinfo.PerformanceCount > max_perf_emitted {
                                        max_perf_emitted = pinfo.PerformanceCount;
                                    }

                                    if pinfo.sourceDevice != last_dev {
                                        last_dev = pinfo.sourceDevice;
                                        cached_rects = scratch.resolve_device_rects(last_dev);
                                    }
                                    let (sx, sy) = match cached_rects {
                                        Some(r) => r.map_himetric(
                                            pinfo.ptHimetricLocationRaw.x,
                                            pinfo.ptHimetricLocationRaw.y,
                                            pinfo.ptPixelLocationRaw.x,
                                            pinfo.ptPixelLocationRaw.y,
                                        ),
                                        None => (
                                            pinfo.ptPixelLocationRaw.x as f64,
                                            pinfo.ptPixelLocationRaw.y as f64,
                                        ),
                                    };
                                    let ((phys_x, phys_y), _) = coord_xform.map(sx, sy);

                                    let in_contact =
                                        (pinfo.pointerFlags & POINTER_FLAG_INCONTACT) != 0;
                                    let sample_phase = assign_coalesced_ink_sample_phase(
                                        phase_code,
                                        in_contact,
                                        idx == 0,
                                        &mut emitted_down,
                                    );

                                    // Record exact last in-contact coordinates and anchor pen-up (phase 3)
                                    // there so post-lift hover recoil never injects a hook at stroke end.
                                    let (emit_phys_x, emit_phys_y) =
                                        if sample_phase == 1 || sample_phase == 2 {
                                            dedup.update_contact_anchor(pointer_id, (phys_x, phys_y));
                                            (phys_x, phys_y)
                                        } else if sample_phase == 3 {
                                            dedup
                                                .take_contact_anchor(pointer_id)
                                                .unwrap_or((phys_x, phys_y))
                                        } else {
                                            (phys_x, phys_y)
                                        };

                                    let has_pressure_mask =
                                        (info.penMask & PEN_MASK_PRESSURE) != 0;
                                    let max_ink_p = if has_pressure_mask {
                                        dedup.mark_device_reported_pressure();
                                        dedup.observe_raw_pressure(info.pressure)
                                    } else {
                                        dedup.max_pressure()
                                    };
                                    let dev_has_pressure = dedup.device_reported_pressure();
                                    let pressure = if let Some(last_p) =
                                        dedup.pointer_last_pressure_mut(pointer_id)
                                    {
                                        resolve_ink_pressure_with_max(
                                            has_pressure_mask,
                                            info.pressure,
                                            max_ink_p,
                                            in_contact,
                                            last_p,
                                            dev_has_pressure,
                                        )
                                    } else {
                                        let mut tmp = None;
                                        resolve_ink_pressure_with_max(
                                            has_pressure_mask,
                                            info.pressure,
                                            max_ink_p,
                                            in_contact,
                                            &mut tmp,
                                            dev_has_pressure,
                                        )
                                    };

                                    let tilt_x = if (info.penMask & PEN_MASK_TILT_X) != 0 {
                                        (info.tiltX as f32).clamp(-90.0, 90.0)
                                    } else {
                                        0.0
                                    };
                                    let tilt_y = if (info.penMask & PEN_MASK_TILT_Y) != 0 {
                                        (info.tiltY as f32).clamp(-90.0, 90.0)
                                    } else {
                                        0.0
                                    };
                                    let twist = if (info.penMask & PEN_MASK_ROTATION) != 0 {
                                        (info.rotation as f32).rem_euclid(360.0)
                                    } else {
                                        0.0
                                    };

                                    let mut buttons: u16 = 0;
                                    if in_contact
                                        || (pinfo.pointerFlags & POINTER_FLAG_FIRSTBUTTON) != 0
                                    {
                                        buttons |= 1;
                                    }
                                    // Use strictly the dedicated Win32 `PEN_FLAG_BARREL` flag (never
                                    // raw `POINTER_FLAG_SECONDBUTTON`, which some tablet drivers assert
                                    // spuriously alongside tip contact).
                                    if (info.penFlags & PEN_FLAG_BARREL) != 0 {
                                        buttons |= 2;
                                    }
                                    if (info.penFlags & (PEN_FLAG_ERASER | PEN_FLAG_INVERTED)) != 0
                                    {
                                        buttons |= 8;
                                    }
                                    #[cfg(debug_assertions)]
                                    if sample_phase == 1 {
                                        static WININK_LOGGED: AtomicBool = AtomicBool::new(false);
                                        if !WININK_LOGGED.swap(true, Ordering::Relaxed) {
                                            eprintln!(
                                                "[ink-tablet] winink first contact: penFlags=0x{:X} pointerFlags=0x{:X} buttons=0x{:X} mod=0x{:X} pressure={:.3}",
                                                info.penFlags, pinfo.pointerFlags, buttons, mod_bits, pressure
                                            );
                                        }
                                    }

                                    let raw_sample_ts = if pinfo.PerformanceCount > 0 {
                                        (pinfo.PerformanceCount as f64) / qpc_ms
                                    } else {
                                        fallback_start
                                            + fallback_span * ((emit_pos + 1) as f64 / (n as f64))
                                    };
                                    let sample_ts = if running_ts > 0.0
                                        && raw_sample_ts < running_ts + 0.25
                                    {
                                        let step = dedup
                                            .pointer_cadence_mut(pointer_id)
                                            .map(|c| c.median_ms())
                                            .unwrap_or(PacketCadenceEstimator::DEFAULT_CADENCE_MS);
                                        running_ts + step
                                    } else {
                                        if running_ts > 0.0 {
                                            if let Some(cadence) =
                                                dedup.pointer_cadence_mut(pointer_id)
                                            {
                                                cadence.record_interval(raw_sample_ts - running_ts);
                                            }
                                        }
                                        raw_sample_ts
                                    };
                                    running_ts = sample_ts;

                                    scratch.ring_samples.push(ink_engine::NativeInputSample {
                                        phys_x: emit_phys_x,
                                        phys_y: emit_phys_y,
                                        pressure,
                                        tilt_x,
                                        tilt_y,
                                        twist,
                                        timestamp_ms: sample_ts,
                                        buttons: buttons | mod_bits,
                                        phase: sample_phase,
                                        backend: 2,
                                    });
                                }

                                let emitted_any = !scratch.ring_samples.is_empty();
                                if emitted_any {
                                    dedup.record_emitted(
                                        pointer_id,
                                        phase_code,
                                        max_perf_emitted,
                                        running_ts,
                                    );
                                }
                                (phase_code, emitted_any)
                            };
                            let _ = phase_code;

                            if emitted_any {
                                // Route & filter into the shared DX12 SPSC ring (zero wakeups for
                                // out-of-canvas hover!) and optionally collect JS fallback samples.
                                {
                                    let mut eng_guard = WININK_ENGINE_SHARED.lock();
                                    let eng = &mut *eng_guard;
                                    // Never inject Win32 WM_POINTER samples into a live WebView2
                                    // pen-bridge stroke sharing the backend=2 ring. Only supersede
                                    // if the prior WebView2 stroke went stale (>= 350 ms) and Win32
                                    // received a fresh pen-down (`phase_code == 1`).
                                    let webview_live = eng.webview_stroke_active
                                        && (webview_owns_active_stroke(
                                            true,
                                            eng.webview_stroke_last_ms,
                                            ts_now,
                                        ) || phase_code != 1);
                                    if webview_live {
                                        scratch.ring_samples.clear();
                                    } else {
                                        if eng.webview_stroke_active {
                                            eng.webview_stroke_active = false;
                                            eng.webview_stroke_last_ms = 0.0;
                                            eng.webview_last_contact_phys = None;
                                            LAST_WEBVIEW_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
                                            WEBVIEW_STROKE_ACTIVE_ATOMIC
                                                .store(false, Ordering::Release);
                                        }
                                        let has_engine = eng.tx.is_some();
                                        let mut write_idx = 0usize;
                                        for i in 0..scratch.ring_samples.len() {
                                            let ns = scratch.ring_samples[i];
                                            let (ring_opt, owned_by_engine) = if has_engine {
                                                route_and_filter_native_sample(
                                                    ns,
                                                    eng.hit_test.as_ref(),
                                                    &mut eng.native_stroke_owned,
                                                    &mut eng.was_hovering_canvas,
                                                )
                                            } else {
                                                (None, false)
                                            };
                                            eng.win32_stroke_active = eng.native_stroke_owned;
                                            if let Some(filtered) = ring_opt {
                                                // Only mark same-process Win32 Ink as owning stylus
                                                // delivery on genuine IN-CONTACT packets (phase 1 or 2).
                                                // Hover/enter (`phase == 0`) on `main_hwnd` must NEVER
                                                // lock out the WebView2 pen bridge for cross-process
                                                // `Chrome_RenderWidgetHostHWND` strokes!
                                                if owned_by_engine
                                                    && (filtered.phase == 1 || filtered.phase == 2)
                                                {
                                                    eng.win32_stroke_last_ms = ts_now;
                                                    LAST_WIN32_INK_PACKET_MS_BITS
                                                        .store(ts_now.to_bits(), Ordering::Relaxed);
                                                }
                                                scratch.ring_samples[write_idx] = filtered;
                                                write_idx += 1;
                                            }
                                            if has_js_sink && !owned_by_engine {
                                                scratch.forward_js.push(TabletSample {
                                                    client_x: (ns.phys_x as f64
                                                        * coord_xform.inv_scale)
                                                        as f32,
                                                    client_y: (ns.phys_y as f64
                                                        * coord_xform.inv_scale)
                                                        as f32,
                                                    pressure: ns.pressure,
                                                    tilt_x: ns.tilt_x,
                                                    tilt_y: ns.tilt_y,
                                                    twist: ns.twist,
                                                    timestamp_ms: ns.timestamp_ms,
                                                    buttons: ns.buttons & 0x00FF,
                                                    phase: ns.phase,
                                                    backend: 2,
                                                });
                                            }
                                        }
                                        if !eng.win32_stroke_active {
                                            eng.win32_stroke_last_ms = 0.0;
                                        }
                                        sync_stylus_contact_locked(eng);
                                        scratch.ring_samples.truncate(write_idx);
                                        if !scratch.ring_samples.is_empty() {
                                            if let Some(tx) = eng.tx.as_mut() {
                                                tx.push_batch(&scratch.ring_samples);
                                            }
                                        }
                                    }
                                }

                                if has_js_sink && !scratch.forward_js.is_empty() {
                                    return Some(std::mem::take(&mut scratch.forward_js));
                                }
                            }
                            None
                        });
                        // Dispatch Tauri IPC strictly OUTSIDE `WININK_SCRATCH` borrow so
                        // WebView2 COM message pumping cannot trigger a RefCell re-entrancy panic.
                        if let Some(samples) = js_to_send {
                            send_samples(&samples);
                        }
                    }
                }
            }
        });

        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    unsafe extern "system" fn enum_child_install_subclass(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let _ = std::panic::catch_unwind(|| {
            // comctl32 window subclassing across threads is UB; only hook child HWNDs
            // owned by the current UI thread.
            if GetWindowThreadProcessId(hwnd, std::ptr::null_mut()) != GetCurrentThreadId() {
                return;
            }
            let raw = hwnd as isize;
            let already = SUBCLASSED_HWNDS
                .try_lock()
                .map(|list| list.contains(&raw))
                .unwrap_or(false);
            if already {
                return;
            }
            let main_hwnd = lparam as usize;
            if SetWindowSubclass(hwnd, Some(ink_subclass_proc), SUBCLASS_ID, main_hwnd) != 0 {
                if let Ok(mut list) = SUBCLASSED_HWNDS.lock() {
                    if !list.contains(&raw) {
                        list.push(raw);
                    }
                }
            }
        });
        1 // continue enumeration
    }

    unsafe fn ensure_child_windows_subclassed(main_hwnd: HWND) {
        if !main_hwnd.is_null() && IsWindow(main_hwnd) != 0 {
            EnumChildWindows(
                main_hwnd,
                Some(enum_child_install_subclass),
                main_hwnd as LPARAM,
            );
        }
    }

    fn install_windows_ink_hooks(main_hwnd: HWND) -> Result<(), String> {
        uninstall_windows_ink_hooks();
        WININK_UNINSTALL_PENDING.store(false, Ordering::Release);
        unsafe {
            let main_ref = main_hwnd as usize;
            if SetWindowSubclass(main_hwnd, Some(ink_subclass_proc), SUBCLASS_ID, main_ref) != 0 {
                if let Ok(mut list) = SUBCLASSED_HWNDS.lock() {
                    if !list.contains(&(main_hwnd as isize)) {
                        list.push(main_hwnd as isize);
                    }
                }
            }
            // Also hook WebView2 child HWNDs (Chrome_WidgetWin_1 / Chrome_RenderWidgetHostHWND)
            ensure_child_windows_subclassed(main_hwnd);
        }
        Ok(())
    }

    fn uninstall_windows_ink_hooks() {
        let mut deferred_hwnds = Vec::new();
        let hwnds = {
            let Ok(mut list) = SUBCLASSED_HWNDS.lock() else {
                return;
            };
            std::mem::take(&mut *list)
        };
        let cur_tid = unsafe { GetCurrentThreadId() };
        for raw in hwnds {
            unsafe {
                let hwnd = raw as HWND;
                if hwnd.is_null() || IsWindow(hwnd) == 0 {
                    continue;
                }
                if GetWindowThreadProcessId(hwnd, std::ptr::null_mut()) == cur_tid {
                    RemoveWindowSubclass(hwnd, Some(ink_subclass_proc), SUBCLASS_ID);
                } else {
                    deferred_hwnds.push(raw);
                }
            }
        }
        if !deferred_hwnds.is_empty() {
            // Do NOT drop HWNDs owned by another thread (that leaks comctl32 subclasses forever).
            // Signal `ink_subclass_proc` to self-remove cleanly on its owning UI thread.
            if let Ok(mut list) = SUBCLASSED_HWNDS.lock() {
                for raw in &deferred_hwnds {
                    if !list.contains(raw) {
                        list.push(*raw);
                    }
                }
            }
            WININK_UNINSTALL_PENDING.store(true, Ordering::Release);
            for raw in deferred_hwnds {
                unsafe {
                    let _ = PostMessageW(raw as HWND, WM_NULL_MSG, 0, 0);
                }
            }
        } else {
            WININK_UNINSTALL_PENDING.store(false, Ordering::Release);
        }
        WININK_SCRATCH.with(|cell| {
            if let Ok(mut s) = cell.try_borrow_mut() {
                s.device_rects_cache.clear();
            }
        });
        if let Ok(mut dedup) = INK_DEDUP.lock() {
            dedup.reset();
        }
        LAST_WIN32_INK_PACKET_MS_BITS.store(0, Ordering::Relaxed);
        LAST_WEBVIEW_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
        {
            let mut ink_eng = WININK_ENGINE_SHARED.lock();
            ink_eng.native_stroke_owned = false;
            ink_eng.win32_stroke_active = false;
            ink_eng.win32_stroke_last_ms = 0.0;
            ink_eng.was_hovering_canvas = false;
            ink_eng.webview_stroke_active = false;
            ink_eng.webview_stroke_last_ms = 0.0;
            ink_eng.webview_last_contact_phys = None;
            sync_stylus_contact_locked(&ink_eng);
        }
    }

    // --- WinTab dedicated high-priority message-window thread ---
    const WINTAB_SUBPIXEL_SCALE: i32 = 16;

    struct WintabRuntime {
        lib: WintabLib,
        hctx: HCTX,
        main_hwnd: HWND,
        /// Never empty; packets pick theirs by cursor, `default_device` otherwise.
        devices: Vec<WintabDeviceAxes>,
        default_device: usize,
        lc_device: u32,
        /// `WT_INFOCHANGE` arrived and the context has not been reopened for it yet.
        devices_changed: bool,
        last_device_reopen_ms: f64,
        /// Another context covers ours; cleared once we raise it again.
        context_obscured: bool,
        last_raise_ms: f64,
        pkt_mode: u32,
        pkt_layout: WintabPacketLayout,
        #[cfg(debug_assertions)]
        logged_first_contact: bool,
        out_org_x: i32,
        out_org_y: i32,
        out_ext_x: i32,
        out_ext_y: i32,
        sys_org_x: i32,
        sys_org_y: i32,
        sys_ext_x: i32,
        sys_ext_y: i32,
        coord_mapper: WintabCoordMapper,
        contact: WintabContactState,
        cadence: PacketCadenceEstimator,
        lift_timer_armed: bool,
        focus_settle_timer_armed: bool,
        focus_settle_retries: u8,
        context_enabled: bool,
        poll_timer_armed: bool,
        logged_missed_notification: bool,
        stall_click_ms: f64,
        stall_attempts: u8,
        stall_last_attempt_ms: f64,
        last_contact_phys: (f32, f32),
        last_contact_css: (f32, f32),
        has_contact_pos: bool,
        was_foreground: bool,
        last_ts_ms: f64,
        engine_tx: Option<ink_engine::TabletRingProducer>,
        hit_test: Option<ink_engine::SharedHitTest>,
        native_stroke_owned: bool,
        was_hovering_canvas: bool,
        scratch_raw_words: Vec<u64>,
        scratch_pkts: Vec<DecodedWtPacket>,
        scratch_pk_times: Vec<u32>,
        scratch_timestamps: Vec<f64>,
        scratch_ring_samples: Vec<ink_engine::NativeInputSample>,
        scratch_forward_js: Vec<TabletSample>,
    }

    impl WintabRuntime {
        #[inline]
        fn device_for(&self, pkt: &DecodedWtPacket) -> usize {
            let cursor = self.pkt_layout.off_cursor.map(|_| pkt.pk_cursor);
            wintab_device_for_cursor(&self.devices, cursor, self.default_device)
        }
    }

    thread_local! {
        static WT_RT: std::cell::RefCell<Option<WintabRuntime>> = const { std::cell::RefCell::new(None) };
    }

    unsafe extern "system" fn wintab_focus_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        uid_subclass: usize,
        _dw_ref_data: usize,
    ) -> LRESULT {
        let _ = std::panic::catch_unwind(|| {
            if msg == WM_NCDESTROY || WINTAB_FOCUS_UNINSTALL_PENDING.swap(false, Ordering::AcqRel) {
                RemoveWindowSubclass(hwnd, Some(wintab_focus_subclass_proc), uid_subclass);
                let _ = WINTAB_FOCUS_SUBCLASS_HWND.compare_exchange(
                    hwnd as isize,
                    0,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                );
                return;
            }
            if msg == WM_DISPLAYCHANGE || msg == WM_DPICHANGED {
                notify_display_metrics_changed();
                return;
            }
            let should_raise = match msg {
                WM_ACTIVATE => (wparam & 0xFFFF) != 0,
                WM_ACTIVATEAPP => wparam != 0,
                WM_NCACTIVATE => wparam != 0,
                WM_SIZE => {
                    wparam != SIZE_MINIMIZED as usize
                        && !WINTAB_CONTEXT_FOREGROUND.load(Ordering::Acquire)
                }
                WM_SETFOCUS => !WINTAB_CONTEXT_FOREGROUND.load(Ordering::Acquire),
                _ => false,
            };
            let should_blur = match msg {
                WM_ACTIVATE => {
                    (wparam & 0xFFFF) == 0
                        && (lparam == 0 || GetAncestor(lparam as HWND, GA_ROOT) != hwnd)
                }
                WM_ACTIVATEAPP => wparam == 0,
                WM_SIZE => wparam == SIZE_MINIMIZED as usize,
                _ => false,
            };
            if should_raise || should_blur {
                let wt_hwnd = WINTAB_MSG_HWND.load(Ordering::Acquire);
                if wt_hwnd != 0 {
                    let app_msg = if should_raise {
                        WM_APP_WINTAB_FOCUS
                    } else {
                        WM_APP_WINTAB_BLUR
                    };
                    PostMessageW(wt_hwnd as HWND, app_msg, 0, 0);
                }
            }
        });
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    fn install_wintab_focus_hook(main_hwnd: HWND) {
        uninstall_wintab_focus_hook();
        WINTAB_FOCUS_UNINSTALL_PENDING.store(false, Ordering::Release);
        unsafe {
            if main_hwnd.is_null()
                || IsWindow(main_hwnd) == 0
                || GetWindowThreadProcessId(main_hwnd, std::ptr::null_mut()) != GetCurrentThreadId()
            {
                return;
            }
            if SetWindowSubclass(
                main_hwnd,
                Some(wintab_focus_subclass_proc),
                WINTAB_FOCUS_SUBCLASS_ID,
                0,
            ) != 0
            {
                WINTAB_FOCUS_SUBCLASS_HWND.store(main_hwnd as isize, Ordering::SeqCst);
            }
        }
    }

    fn uninstall_wintab_focus_hook() {
        let prev = WINTAB_FOCUS_SUBCLASS_HWND.load(Ordering::Acquire);
        if prev == 0 {
            return;
        }
        unsafe {
            let hwnd = prev as HWND;
            if hwnd.is_null() || IsWindow(hwnd) == 0 {
                let _ = WINTAB_FOCUS_SUBCLASS_HWND.compare_exchange(
                    prev,
                    0,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                );
                WINTAB_FOCUS_UNINSTALL_PENDING.store(false, Ordering::Release);
                return;
            }
            if GetWindowThreadProcessId(hwnd, std::ptr::null_mut()) == GetCurrentThreadId() {
                WINTAB_FOCUS_UNINSTALL_PENDING.store(false, Ordering::Release);
                RemoveWindowSubclass(
                    hwnd,
                    Some(wintab_focus_subclass_proc),
                    WINTAB_FOCUS_SUBCLASS_ID,
                );
                let _ = WINTAB_FOCUS_SUBCLASS_HWND.compare_exchange(
                    prev,
                    0,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                );
            } else {
                // Never zero `WINTAB_FOCUS_SUBCLASS_HWND` from a worker thread! Signal the
                // subclass to cleanly self-remove on its owning UI thread.
                WINTAB_FOCUS_UNINSTALL_PENDING.store(true, Ordering::Release);
                let _ = PostMessageW(hwnd, WM_NULL_MSG, 0, 0);
            }
        }
    }

    #[inline]
    unsafe fn is_wintab_main_window_foreground(main_hwnd: HWND) -> (bool, bool) {
        let is_iconic = IsIconic(main_hwnd) != 0;
        let fg = GetForegroundWindow();
        let is_fg = !is_iconic
            && (fg == main_hwnd || (!fg.is_null() && GetAncestor(fg, GA_ROOT) == main_hwnd));
        (is_fg, is_iconic)
    }

    unsafe fn drain_wintab_driver_queue(rt: &mut WintabRuntime) {
        const DRAIN_BATCH: usize = 64;
        let stride = rt.pkt_layout.stride;
        let needed_words = (stride * DRAIN_BATCH).div_ceil(std::mem::size_of::<u64>());
        if rt.scratch_raw_words.len() < needed_words {
            rt.scratch_raw_words.resize(needed_words, 0);
        }
        for _ in 0..4 {
            let n = (rt.lib.wt_packets_get)(
                rt.hctx,
                DRAIN_BATCH as i32,
                rt.scratch_raw_words.as_mut_ptr() as *mut c_void,
            );
            if n < DRAIN_BATCH as i32 {
                break;
            }
        }
    }

    /// Resets active WinTab stroke/hover state, emits any required native-ring end event, and
    /// returns an optional JS-sink pen-up sample to be dispatched strictly OUTSIDE `WT_RT` borrow.
    #[must_use]
    unsafe fn finish_wintab_active_stroke_or_hover(
        rt: &mut WintabRuntime,
        ts: f64,
    ) -> Option<TabletSample> {
        let was_down = rt.contact.was_down;
        let was_native = rt.native_stroke_owned;
        let was_hovering = rt.was_hovering_canvas;
        rt.contact.reset();
        rt.native_stroke_owned = false;
        rt.was_hovering_canvas = false;
        let (ax, ay) = if rt.has_contact_pos {
            rt.has_contact_pos = false;
            rt.last_contact_phys
        } else {
            (0.0, 0.0)
        };
        let (cx, cy) = rt.last_contact_css;

        if was_down || was_native {
            if was_native {
                if let Some(tx) = rt.engine_tx.as_mut() {
                    tx.push(ink_engine::NativeInputSample {
                        phys_x: ax,
                        phys_y: ay,
                        pressure: 0.0,
                        tilt_x: 0.0,
                        tilt_y: 0.0,
                        twist: 0.0,
                        timestamp_ms: ts,
                        buttons: 0,
                        phase: 3,
                        backend: 1,
                    });
                }
            } else if was_down && HAS_JS_SINK.load(Ordering::Relaxed) {
                return Some(TabletSample {
                    client_x: cx,
                    client_y: cy,
                    pressure: 0.0,
                    tilt_x: 0.0,
                    tilt_y: 0.0,
                    twist: 0.0,
                    timestamp_ms: ts,
                    buttons: 0,
                    phase: 3,
                    backend: 1,
                });
            }
        } else if was_hovering {
            if let Some(tx) = rt.engine_tx.as_mut() {
                tx.push(ink_engine::NativeInputSample {
                    phys_x: 0.0,
                    phys_y: 0.0,
                    pressure: 0.0,
                    tilt_x: 0.0,
                    tilt_y: 0.0,
                    twist: 0.0,
                    timestamp_ms: ts,
                    buttons: 0,
                    phase: 4,
                    backend: 1,
                });
            }
        }
        None
    }

    unsafe fn reacquire_wintab_context_foreground(hwnd: HWND) {
        let (driver_call, js_end) = WT_RT.with(|cell| {
            let Ok(mut borrow) = cell.try_borrow_mut() else {
                return (None, None);
            };
            let Some(rt) = borrow.as_mut() else {
                return (None, None);
            };
            if !ENGINE_ATTACHED.load(Ordering::Acquire) {
                rt.engine_tx = None;
                rt.hit_test = None;
                rt.native_stroke_owned = false;
                rt.was_hovering_canvas = false;
            } else if rt.engine_tx.is_none() && WINTAB_RING_PENDING.load(Ordering::Acquire) {
                let (tx, ht) = take_wintab_engine_binding();
                rt.engine_tx = tx;
                rt.hit_test = ht;
            }

            if rt.lift_timer_armed {
                KillTimer(hwnd, WINTAB_LIFT_TIMER_ID);
                rt.lift_timer_armed = false;
            }
            let ts = qpc_now_ms();
            let js_end = finish_wintab_active_stroke_or_hover(rt, ts);
            (Some((rt.hctx, rt.lib.wt_enable, rt.lib.wt_overlap)), js_end)
        });
        if let Some(sample) = js_end {
            send_samples(&[sample]);
        }

        // Release WT_RT borrow before calling into wintab32.dll so synchronous WT_PROXIMITY
        // callbacks from Wacom/Huion/XP-Pen drivers never trigger a RefCell re-entrancy panic.
        let Some((hctx, enable_fn, overlap_fn)) = driver_call else {
            return;
        };
        if let Some(enable) = enable_fn {
            enable(hctx, 1);
        }
        if let Some(overlap) = overlap_fn {
            overlap(hctx, 1);
        }

        WT_RT.with(|cell| {
            let Ok(mut borrow) = cell.try_borrow_mut() else {
                return;
            };
            let Some(rt) = borrow.as_mut() else { return };
            // Drain any stale packets that accumulated in the driver queue while
            // unfocused (full 128-packet queues stall WT_PACKET delivery on many OEM
            // drivers after Alt-Tab back into Ink Studio).
            drain_wintab_driver_queue(rt);

            rt.coord_mapper.clear_transient_cursor_state();
            WINTAB_STROKE_ACTIVE.store(false, Ordering::Release);
            WINTAB_IN_PROXIMITY.store(false, Ordering::Release);
            LAST_WINTAB_PACKET_MS_BITS.store(0, Ordering::Relaxed);
            LAST_WINTAB_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
            STYLUS_IN_CONTACT.store(
                WEBVIEW_STROKE_ACTIVE_ATOMIC.load(Ordering::Acquire),
                Ordering::Release,
            );
            rt.context_enabled = true;
            rt.was_foreground = true;
            WINTAB_CONTEXT_FOREGROUND.store(true, Ordering::Release);

            // Arm short settle retries (80ms x 3) so if a prior WinTab app (e.g. Clip Studio Paint)
            // finishes its own deactivation slightly after our WM_ACTIVATE, InkStudio still claims
            // top-of-stack WinTab overlap without requiring the user to click the canvas with a mouse.
            rt.focus_settle_retries = 3;
            SetTimer(hwnd, WINTAB_FOCUS_SETTLE_TIMER_ID, 80, None);
            rt.focus_settle_timer_armed = true;
            if rt.devices_changed {
                // Tablets were plugged in or out while another app was in front.
                SetTimer(hwnd, WINTAB_DEVICE_TIMER_ID, WINTAB_DEVICE_SETTLE_MS, None);
            }
        });
    }

    /// Default system context configured for Ink Studio, plus the axes needed to decode packets.
    struct WintabContextSpec {
        lc: LogContextW,
        device_name: Option<String>,
        devices: Vec<WintabDeviceAxes>,
        default_device: usize,
    }

    impl WintabContextSpec {
        /// One line for engine.log: which tablets the driver reports and how they are scaled.
        fn describe(&self) -> String {
            let axes: Vec<String> = self
                .devices
                .iter()
                .map(|d| {
                    let tilt = if d.alt_max > 0 { "tilt" } else { "no tilt" };
                    format!("pressure {}..{}, {tilt}", d.min_pressure, d.max_pressure)
                })
                .collect();
            format!(
                "device={:?}, lcDevice={}, packet mask=0x{:X}, tablets=[{}]",
                self.device_name,
                self.lc.lc_device as i32,
                self.lc.lc_pkt_data,
                axes.join("; ")
            )
        }
    }

    /// Reads one device's scales. `None` when the driver reports neither pressure nor orientation.
    unsafe fn query_wintab_device_axes(lib: &WintabLib, device: u32) -> Option<WintabDeviceAxes> {
        let cat = WTI_DEVICES + device;
        let mut p_axis: Axis = std::mem::zeroed();
        let has_pressure =
            query_wintab_struct(lib, cat, DVC_NPRESSURE, &mut p_axis) && p_axis.ax_max > 0;
        let mut ori_axes: [Axis; 3] = std::mem::zeroed();
        let has_ori = query_wintab_struct(lib, cat, DVC_ORIENTATION, &mut ori_axes);
        if !has_pressure && !has_ori {
            return None;
        }
        let (min_pressure, max_pressure) = if has_pressure {
            let lo = p_axis.ax_min.max(0) as u32;
            (lo, (p_axis.ax_max as u32).max(lo.saturating_add(1)))
        } else {
            (0, 1024)
        };
        let (az_max, alt_max, twist_max) = if has_ori {
            (ori_axes[0].ax_max, ori_axes[1].ax_max, ori_axes[2].ax_max)
        } else {
            (0, 0, 0)
        };
        Some(WintabDeviceAxes {
            first_cursor: 0,
            cursor_count: 0,
            min_pressure,
            max_pressure,
            az_max,
            alt_max,
            twist_max,
        })
    }

    /// Scales of every attached tablet (never empty) and the index of the context's own device.
    /// `lc_device` is `(UINT)-1` for the virtual device that merges all tablets.
    unsafe fn query_wintab_devices(
        lib: &WintabLib,
        lc_device: u32,
    ) -> (Vec<WintabDeviceAxes>, usize) {
        let mut reported = 0u32;
        let count = if query_wintab_struct(lib, WTI_INTERFACE, IFC_NDEVICES, &mut reported) {
            reported.clamp(1, MAX_WINTAB_DEVICES)
        } else {
            1
        };
        let count = if lc_device < MAX_WINTAB_DEVICES {
            count.max(lc_device + 1)
        } else {
            count
        };
        let first = query_wintab_device_axes(lib, 0).unwrap_or(WintabDeviceAxes {
            first_cursor: 0,
            cursor_count: 0,
            min_pressure: 0,
            max_pressure: 1024,
            az_max: 0,
            alt_max: 0,
            twist_max: 0,
        });
        let mut devices = vec![first];
        for device in 1..count {
            devices.push(query_wintab_device_axes(lib, device).unwrap_or(first));
        }
        if count > 1 {
            // Only needed to tell tablets apart, so single-tablet drivers are not asked.
            for (device, axes) in (0u32..).zip(devices.iter_mut()) {
                let cat = WTI_DEVICES + device;
                let (mut first_cursor, mut cursors) = (0u32, 0u32);
                if query_wintab_struct(lib, cat, DVC_FIRSTCSR, &mut first_cursor)
                    && query_wintab_struct(lib, cat, DVC_NCSRTYPES, &mut cursors)
                {
                    axes.first_cursor = first_cursor;
                    axes.cursor_count = cursors;
                }
            }
        }
        let default_device = usize::try_from(lc_device)
            .ok()
            .filter(|&i| i < devices.len())
            .unwrap_or(0);
        (devices, default_device)
    }

    unsafe fn query_wintab_context_spec(lib: &WintabLib) -> Option<WintabContextSpec> {
        let mut lc: LogContextW = std::mem::zeroed();
        if !query_wintab_struct(lib, WTI_DEFSYSCTX, 0, &mut lc) {
            return None;
        }

        let device_name = query_wintab_device_name(lib);
        let (devices, default_device) = query_wintab_devices(lib, lc.lc_device);

        // Configure virtual desktop mapping
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);

        let has_ori_axes = devices
            .iter()
            .any(|d| d.az_max > 0 || d.alt_max > 0 || d.twist_max > 0);
        let desired_pkt_mask = if has_ori_axes {
            PACKET_DATA_MASK
        } else {
            PACKET_DATA_MASK_BASE
        };

        lc.lc_options |= CXO_SYSTEM | CXO_MESSAGES;
        lc.lc_msg_base = WT_PACKET;
        lc.lc_pkt_data = desired_pkt_mask;
        lc.lc_pkt_mode = 0;
        lc.lc_move_mask = desired_pkt_mask;
        lc.lc_btn_dn_mask = u32::MAX;
        lc.lc_btn_up_mask = u32::MAX;
        lc.lc_out_org_x = 0;
        lc.lc_out_org_y = 0;
        lc.lc_out_ext_x = vw.saturating_mul(WINTAB_SUBPIXEL_SCALE);
        lc.lc_out_ext_y = (-vh).saturating_mul(WINTAB_SUBPIXEL_SCALE); // top-down Y with 1/16px subpixel precision
        lc.lc_sys_org_x = vx;
        lc.lc_sys_org_y = vy;
        lc.lc_sys_ext_x = vw;
        lc.lc_sys_ext_y = vh;

        Some(WintabContextSpec {
            lc,
            device_name,
            devices,
            default_device,
        })
    }

    /// Opens, enables and raises a context. `spec.lc` is updated to what the driver granted.
    unsafe fn open_wintab_context(
        lib: &WintabLib,
        msg_hwnd: HWND,
        spec: &mut WintabContextSpec,
    ) -> Result<(HCTX, WintabPacketLayout), String> {
        let lc = &mut spec.lc;
        let mut hctx = (lib.wt_open)(msg_hwnd, &mut *lc, 1);
        if hctx.is_null() && lc.lc_pkt_data != PACKET_DATA_MASK_BASE {
            // Retry without PK_ORIENTATION for drivers that reject tilt masks during WTOpenW
            lc.lc_pkt_data = PACKET_DATA_MASK_BASE;
            lc.lc_move_mask = PACKET_DATA_MASK_BASE;
            hctx = (lib.wt_open)(msg_hwnd, &mut *lc, 1);
        }
        if hctx.is_null() {
            return Err("WTOpenW failed to open WinTab context".to_string());
        }

        // Re-query the active packet format returned by the driver and compute a dynamic
        // WinTab 1.4 byte-offset layout (accepts non-tilt tablets that strip PK_ORIENTATION
        // or drivers that enforce extra standard fields like PK_CONTEXT).
        let fallback_out = (
            lc.lc_out_org_x,
            lc.lc_out_org_y,
            lc.lc_out_ext_x,
            lc.lc_out_ext_y,
        );
        let fallback_sys = (
            lc.lc_sys_org_x,
            lc.lc_sys_org_y,
            lc.lc_sys_ext_x,
            lc.lc_sys_ext_y,
        );
        if let Some(wt_get) = lib.wt_get {
            let mut active_lc: LogContextW = std::mem::zeroed();
            if wt_get(hctx, &mut active_lc) != 0 {
                *lc = active_lc;
                if lc.lc_out_ext_x == 0 || lc.lc_out_ext_y == 0 {
                    (
                        lc.lc_out_org_x,
                        lc.lc_out_org_y,
                        lc.lc_out_ext_x,
                        lc.lc_out_ext_y,
                    ) = fallback_out;
                }
                if lc.lc_sys_ext_x == 0 || lc.lc_sys_ext_y == 0 {
                    (
                        lc.lc_sys_org_x,
                        lc.lc_sys_org_y,
                        lc.lc_sys_ext_x,
                        lc.lc_sys_ext_y,
                    ) = fallback_sys;
                }
            }
        }
        let Some(pkt_layout) = WintabPacketLayout::from_mask(lc.lc_pkt_data) else {
            (lib.wt_close)(hctx);
            return Err(format!(
                "WinTab driver returned unsupported packet mask: 0x{:08X}",
                lc.lc_pkt_data
            ));
        };

        if let Some(qset) = lib.wt_queue_size_set {
            // A failed WTQueueSizeSet leaves the context with NO queue (WinTab 1.4), so keep
            // asking for smaller ones until the driver accepts.
            let _ = [128, 64, 32, 16, 8].iter().any(|&size| qset(hctx, size) != 0);
        }
        if let Some(enable) = lib.wt_enable {
            enable(hctx, 1);
        }
        if let Some(overlap) = lib.wt_overlap {
            overlap(hctx, 1);
        }
        Ok((hctx, pkt_layout))
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum ReopenReason {
        Stall,
        DevicesChanged,
    }

    /// Replaces a context that stopped delivering packets, or that was opened for a different set
    /// of tablets. The new one is opened before the old one is closed, so a failure leaves the
    /// current context in place. Driver calls run outside the `WT_RT` borrow because they may
    /// synchronously re-enter `wintab_wnd_proc`.
    unsafe fn reopen_wintab_context(hwnd: HWND, reason: ReopenReason) {
        let Some((lib, known_devices, last_device_reopen_ms)) = WT_RT.with(|cell| {
            cell.try_borrow().ok().and_then(|b| {
                b.as_ref().map(|rt| {
                    (rt.lib, (rt.lc_device, rt.devices.len()), rt.last_device_reopen_ms)
                })
            })
        }) else {
            return;
        };
        // Same crash/hang guard as start-up: this enters the driver again.
        wintab_guard_arm();
        let spec = query_wintab_context_spec(&lib);
        if reason == ReopenReason::DevicesChanged
            && qpc_now_ms() - last_device_reopen_ms < WINTAB_DEVICE_REOPEN_GUARD_MS
            && spec
                .as_ref()
                .is_some_and(|s| (s.lc.lc_device, s.devices.len()) == known_devices)
        {
            wintab_guard_disarm();
            return;
        }
        let opened = spec
            .ok_or_else(|| "WinTab driver reported no default system context".to_string())
            .and_then(|mut spec| {
                open_wintab_context(&lib, hwnd, &mut spec).map(|(hctx, layout)| (spec, hctx, layout))
            });
        let (spec, new_hctx, pkt_layout) = match opened {
            Ok(v) => v,
            Err(err) => {
                wintab_guard_disarm();
                crate::native_engine::log_engine_line(&format!("WinTab reopen failed: {err}"));
                if reason == ReopenReason::DevicesChanged {
                    // Usually the last tablet was unplugged: try again when focus returns or the
                    // driver reports the next change.
                    WT_RT.with(|cell| {
                        if let Ok(mut borrow) = cell.try_borrow_mut() {
                            if let Some(rt) = borrow.as_mut() {
                                rt.devices_changed = true;
                            }
                        }
                    });
                }
                return;
            }
        };
        let summary = spec.describe();
        let (stale_hctx, js_end) = WT_RT.with(|cell| {
            let Ok(mut borrow) = cell.try_borrow_mut() else {
                return (new_hctx, None);
            };
            let Some(rt) = borrow.as_mut() else {
                return (new_hctx, None);
            };
            if rt.lift_timer_armed {
                KillTimer(hwnd, WINTAB_LIFT_TIMER_ID);
                rt.lift_timer_armed = false;
            }
            let js_end = finish_wintab_active_stroke_or_hover(rt, qpc_now_ms());
            WINTAB_STROKE_ACTIVE.store(false, Ordering::Release);
            WINTAB_IN_PROXIMITY.store(false, Ordering::Release);
            STYLUS_IN_CONTACT.store(
                WEBVIEW_STROKE_ACTIVE_ATOMIC.load(Ordering::Acquire),
                Ordering::Release,
            );
            let old = std::mem::replace(&mut rt.hctx, new_hctx);
            rt.pkt_layout = pkt_layout;
            rt.pkt_mode = spec.lc.lc_pkt_mode;
            rt.devices = spec.devices;
            rt.default_device = spec.default_device;
            rt.lc_device = spec.lc.lc_device;
            rt.devices_changed = false;
            if reason == ReopenReason::DevicesChanged {
                rt.last_device_reopen_ms = qpc_now_ms();
            }
            rt.context_obscured = false;
            rt.out_org_x = spec.lc.lc_out_org_x;
            rt.out_org_y = spec.lc.lc_out_org_y;
            rt.out_ext_x = spec.lc.lc_out_ext_x;
            rt.out_ext_y = spec.lc.lc_out_ext_y;
            rt.sys_org_x = spec.lc.lc_sys_org_x;
            rt.sys_org_y = spec.lc.lc_sys_org_y;
            rt.sys_ext_x = spec.lc.lc_sys_ext_x;
            rt.sys_ext_y = spec.lc.lc_sys_ext_y;
            rt.coord_mapper.reset();
            rt.context_enabled = true;
            (old, js_end)
        });
        (lib.wt_close)(stale_hctx);
        wintab_guard_disarm();
        if let Some(sample) = js_end {
            send_samples(&[sample]);
        }
        crate::native_engine::log_engine_line(&format!(
            "WinTab context reopened after {} ({summary})",
            match reason {
                ReopenReason::Stall => "a stall",
                ReopenReason::DevicesChanged => "a tablet change",
            }
        ));
    }

    unsafe extern "system" fn wintab_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let _ = std::panic::catch_unwind(|| {
            if msg == WM_APP_WINTAB_FOCUS {
                let need_reacquire = WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return false;
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return false;
                    };
                    let (is_fg, is_iconic) = is_wintab_main_window_foreground(rt.main_hwnd);
                    match evaluate_wintab_focus_transition(
                        is_fg,
                        is_iconic,
                        rt.was_foreground,
                        rt.context_enabled,
                        rt.contact.was_down,
                    ) {
                        WintabFocusDecision::DeferUntilForeground => {
                            // Window is still restoring from minimized or finishing taskbar
                            // activation: wait briefly rather than calling WTOverlap too early.
                            rt.focus_settle_retries = rt.focus_settle_retries.max(6);
                            SetTimer(hwnd, WINTAB_FOCUS_SETTLE_TIMER_ID, 60, None);
                            rt.focus_settle_timer_armed = true;
                            false
                        }
                        WintabFocusDecision::KeepActiveStroke => {
                            // Already foreground & enabled mid-stroke: never drain or wipe contact!
                            false
                        }
                        WintabFocusDecision::ReacquireAndDrain => true,
                    }
                });
                if need_reacquire {
                    reacquire_wintab_context_foreground(hwnd);
                }
            } else if msg == WM_TIMER && wparam == WINTAB_FOCUS_SETTLE_TIMER_ID {
                enum SettleAction {
                    None,
                    Reacquire,
                    AssertOverlap(HCTX, Option<FnWTEnable>, Option<FnWTOverlap>),
                }
                let action = WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return SettleAction::None;
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return SettleAction::None;
                    };
                    let (is_fg, is_iconic) = is_wintab_main_window_foreground(rt.main_hwnd);
                    let remaining = rt.focus_settle_retries.saturating_sub(1);
                    rt.focus_settle_retries = remaining;
                    let mut next = SettleAction::None;
                    if is_fg && !is_iconic {
                        if !rt.was_foreground || !rt.context_enabled {
                            return SettleAction::Reacquire;
                        }
                        let already_streaming =
                            LAST_WINTAB_PACKET_MS_BITS.load(Ordering::Relaxed) != 0;
                        if already_streaming || rt.contact.was_down {
                            KillTimer(hwnd, WINTAB_FOCUS_SETTLE_TIMER_ID);
                            rt.focus_settle_timer_armed = false;
                            rt.focus_settle_retries = 0;
                            return SettleAction::None;
                        }
                        // No foreground WinTab packet observed yet after reactivation:
                        // re-assert enable + top-of-stack overlap once prior app finishes yielding.
                        next = SettleAction::AssertOverlap(
                            rt.hctx,
                            rt.lib.wt_enable,
                            rt.lib.wt_overlap,
                        );
                    }
                    if rt.focus_settle_retries == 0 && rt.focus_settle_timer_armed {
                        KillTimer(hwnd, WINTAB_FOCUS_SETTLE_TIMER_ID);
                        rt.focus_settle_timer_armed = false;
                    }
                    next
                });
                match action {
                    SettleAction::None => {}
                    SettleAction::Reacquire => reacquire_wintab_context_foreground(hwnd),
                    SettleAction::AssertOverlap(hctx, enable_fn, overlap_fn) => {
                        if let Some(enable) = enable_fn {
                            enable(hctx, 1);
                        }
                        if let Some(overlap) = overlap_fn {
                            overlap(hctx, 1);
                        }
                    }
                }
            } else if msg == WM_TIMER && wparam == WINTAB_POLL_TIMER_ID {
                // Some drivers skip WT_PACKET notifications while packets are queued: read the
                // queue anyway. Leaves focus transitions to their own handlers.
                let poll = WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return false;
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return false;
                    };
                    let silent_ms = qpc_now_ms() - load_ts_ms(&LAST_WINTAB_DELIVERY_MS_BITS);
                    let (is_fg, _) = is_wintab_main_window_foreground(rt.main_hwnd);
                    if !is_fg || silent_ms > WINTAB_POLL_WINDOW_MS {
                        KillTimer(hwnd, WINTAB_POLL_TIMER_ID);
                        rt.poll_timer_armed = false;
                        return false;
                    }
                    rt.was_foreground
                        && rt.context_enabled
                        && !rt.focus_settle_timer_armed
                        && silent_ms >= WINTAB_POLL_INTERVAL_MS as f64
                });
                if poll {
                    let before = LAST_WINTAB_DELIVERY_MS_BITS.load(Ordering::Relaxed);
                    wintab_wnd_proc(hwnd, WT_PACKET, 0, 0);
                    if LAST_WINTAB_DELIVERY_MS_BITS.load(Ordering::Relaxed) != before {
                        let first = WT_RT.with(|cell| {
                            cell.try_borrow_mut().is_ok_and(|mut b| {
                                b.as_mut().is_some_and(|rt| {
                                    !std::mem::replace(&mut rt.logged_missed_notification, true)
                                })
                            })
                        });
                        if first {
                            crate::native_engine::log_engine_line(
                                "WinTab packets were queued without a WT_PACKET message; reading them by polling",
                            );
                        }
                    }
                }
            } else if msg == WM_APP_WINTAB_STALL_CHECK {
                let check = WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return false;
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return false;
                    };
                    let (is_fg, _) = is_wintab_main_window_foreground(rt.main_hwnd);
                    if !is_fg {
                        return false;
                    }
                    rt.stall_click_ms = qpc_now_ms();
                    SetTimer(hwnd, WINTAB_STALL_TIMER_ID, WINTAB_STALL_GRACE_MS, None);
                    true
                });
                if check {
                    wintab_wnd_proc(hwnd, WT_PACKET, 0, 0);
                }
            } else if msg == WM_TIMER && wparam == WINTAB_STALL_TIMER_ID {
                KillTimer(hwnd, WINTAB_STALL_TIMER_ID);
                let (action, driver_call) = WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return (WintabStallAction::None, None);
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return (WintabStallAction::None, None);
                    };
                    let (is_fg, _) = is_wintab_main_window_foreground(rt.main_hwnd);
                    if !is_fg {
                        return (WintabStallAction::None, None);
                    }
                    let now_ms = qpc_now_ms();
                    let action = evaluate_wintab_stall(
                        rt.stall_click_ms,
                        load_ts_ms(&LAST_WINTAB_DELIVERY_MS_BITS),
                        rt.stall_attempts,
                        rt.stall_last_attempt_ms,
                        now_ms,
                    );
                    if action != WintabStallAction::None {
                        rt.stall_attempts = rt.stall_attempts.saturating_add(1);
                        rt.stall_last_attempt_ms = now_ms;
                    }
                    (action, Some((rt.hctx, rt.lib.wt_enable, rt.lib.wt_overlap)))
                });
                match action {
                    WintabStallAction::None => {}
                    WintabStallAction::Reassert => {
                        if let Some((hctx, enable_fn, overlap_fn)) = driver_call {
                            crate::native_engine::log_engine_line(
                                "Canvas click without WinTab packets; re-asserting the WinTab context",
                            );
                            if let Some(enable) = enable_fn {
                                enable(hctx, 1);
                            }
                            if let Some(overlap) = overlap_fn {
                                overlap(hctx, 1);
                            }
                        }
                    }
                    WintabStallAction::Reopen => reopen_wintab_context(hwnd, ReopenReason::Stall),
                }
            } else if msg == WT_INFOCHANGE {
                WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return;
                    };
                    if let Some(rt) = borrow.as_mut() {
                        rt.devices_changed = true;
                        SetTimer(hwnd, WINTAB_DEVICE_TIMER_ID, WINTAB_DEVICE_SETTLE_MS, None);
                    }
                });
            } else if msg == WM_TIMER && wparam == WINTAB_DEVICE_TIMER_ID {
                let reopen = WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return false;
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return false;
                    };
                    let (is_fg, _) = is_wintab_main_window_foreground(rt.main_hwnd);
                    if is_fg
                        && rt.contact.was_down
                        && qpc_now_ms() - load_ts_ms(&LAST_WINTAB_CONTACT_MS_BITS)
                            < WINTAB_DEAD_STROKE_MS
                    {
                        // Another tablet's pen is drawing: the timer keeps firing until it lifts.
                        return false;
                    }
                    KillTimer(hwnd, WINTAB_DEVICE_TIMER_ID);
                    // Opening a context puts it on top, so in the background this waits for focus
                    // (`devices_changed` stays set).
                    is_fg && std::mem::take(&mut rt.devices_changed)
                });
                if reopen {
                    reopen_wintab_context(hwnd, ReopenReason::DevicesChanged);
                }
            } else if msg == WT_CTXOVERLAP {
                WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return;
                    };
                    let Some(rt) = borrow.as_mut() else { return };
                    // Context handles are 32-bit values, whatever the pointer width.
                    if wparam as u32 != rt.hctx as usize as u32 {
                        return;
                    }
                    rt.context_obscured = (lparam as u32 & CXS_OBSCURED) != 0;
                    let (is_fg, _) = is_wintab_main_window_foreground(rt.main_hwnd);
                    if rt.context_obscured && rt.context_enabled && is_fg {
                        let delay = wintab_raise_delay_ms(rt.last_raise_ms, qpc_now_ms());
                        SetTimer(hwnd, WINTAB_RAISE_TIMER_ID, delay, None);
                    } else {
                        KillTimer(hwnd, WINTAB_RAISE_TIMER_ID);
                    }
                });
            } else if msg == WM_TIMER && wparam == WINTAB_RAISE_TIMER_ID {
                KillTimer(hwnd, WINTAB_RAISE_TIMER_ID);
                let raise = WT_RT.with(|cell| {
                    let mut borrow = cell.try_borrow_mut().ok()?;
                    let rt = borrow.as_mut()?;
                    let (is_fg, _) = is_wintab_main_window_foreground(rt.main_hwnd);
                    if !is_fg || !rt.context_enabled || !std::mem::take(&mut rt.context_obscured) {
                        return None;
                    }
                    rt.last_raise_ms = qpc_now_ms();
                    rt.lib.wt_overlap.map(|overlap| (rt.hctx, overlap))
                });
                if let Some((hctx, overlap)) = raise {
                    overlap(hctx, 1);
                }
            } else if msg == WM_APP_WINTAB_RELEASE_STALE {
                let js_end = WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return None;
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return None;
                    };
                    let now_ms = qpc_now_ms();
                    let last_wt_contact = load_ts_ms(&LAST_WINTAB_CONTACT_MS_BITS);
                    if (rt.contact.was_down || rt.native_stroke_owned)
                        && (last_wt_contact == 0.0
                            || (now_ms - last_wt_contact) >= STALE_STYLUS_CONTACT_RELEASE_MS)
                    {
                        if rt.lift_timer_armed {
                            KillTimer(hwnd, WINTAB_LIFT_TIMER_ID);
                            rt.lift_timer_armed = false;
                        }
                        WINTAB_STROKE_ACTIVE.store(false, Ordering::Release);
                        WINTAB_IN_PROXIMITY.store(false, Ordering::Release);
                        finish_wintab_active_stroke_or_hover(rt, now_ms)
                    } else {
                        None
                    }
                });
                if let Some(sample) = js_end {
                    send_samples(&[sample]);
                }
            } else if msg == WM_APP_WINTAB_DISPLAY_CHANGE {
                let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
                let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
                let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
                let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
                // Extract OEM driver pointers BEFORE dropping `WT_RT` borrow so synchronous
                // WT_CTXUPDATE/WT_PROXIMITY inside `WTSetW` never causes a RefCell panic!
                let driver_fns = WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return None;
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return None;
                    };
                    rt.sys_org_x = vx;
                    rt.sys_org_y = vy;
                    rt.sys_ext_x = vw;
                    rt.sys_ext_y = vh;
                    Some((rt.hctx, rt.lib.wt_get, rt.lib.wt_set))
                });
                let updated_lc = if let Some((hctx, Some(wt_get), Some(wt_set))) = driver_fns {
                    let mut lc: LogContextW = std::mem::zeroed();
                    if wt_get(hctx, &mut lc) != 0 {
                        lc.lc_out_org_x = 0;
                        lc.lc_out_org_y = 0;
                        lc.lc_out_ext_x = vw.saturating_mul(WINTAB_SUBPIXEL_SCALE);
                        lc.lc_out_ext_y = (-vh).saturating_mul(WINTAB_SUBPIXEL_SCALE);
                        lc.lc_sys_org_x = vx;
                        lc.lc_sys_org_y = vy;
                        lc.lc_sys_ext_x = vw;
                        lc.lc_sys_ext_y = vh;
                        let _ = wt_set(hctx, &mut lc);
                        let mut active_lc: LogContextW = std::mem::zeroed();
                        if wt_get(hctx, &mut active_lc) != 0 {
                            Some(active_lc)
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    None
                };
                WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return;
                    };
                    let Some(rt) = borrow.as_mut() else { return };
                    if let Some(active_lc) = updated_lc {
                        if active_lc.lc_out_ext_x != 0 && active_lc.lc_out_ext_y != 0 {
                            rt.out_org_x = active_lc.lc_out_org_x;
                            rt.out_org_y = active_lc.lc_out_org_y;
                            rt.out_ext_x = active_lc.lc_out_ext_x;
                            rt.out_ext_y = active_lc.lc_out_ext_y;
                        }
                        if active_lc.lc_sys_ext_x != 0 && active_lc.lc_sys_ext_y != 0 {
                            rt.sys_org_x = active_lc.lc_sys_org_x;
                            rt.sys_org_y = active_lc.lc_sys_org_y;
                            rt.sys_ext_x = active_lc.lc_sys_ext_x;
                            rt.sys_ext_y = active_lc.lc_sys_ext_y;
                        }
                    }
                    rt.coord_mapper.reset();
                });
            } else if msg == WM_TIMER && wparam == WINTAB_LIFT_TIMER_ID {
                let js_sample = WT_RT.with(|cell| -> Option<TabletSample> {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return None;
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return None;
                    };
                    let now_ms = qpc_now_ms();
                    if let Some((phase, pressure, eff_tip_down)) = rt.contact.poll_timeout(now_ms) {
                        if rt.lift_timer_armed {
                            KillTimer(hwnd, WINTAB_LIFT_TIMER_ID);
                            rt.lift_timer_armed = false;
                        }
                        WINTAB_STROKE_ACTIVE.store(eff_tip_down, Ordering::Release);
                        STYLUS_IN_CONTACT.store(
                            eff_tip_down || WEBVIEW_STROKE_ACTIVE_ATOMIC.load(Ordering::Acquire),
                            Ordering::Release,
                        );
                        let (ax, ay) = if rt.has_contact_pos {
                            rt.has_contact_pos = false;
                            rt.last_contact_phys
                        } else {
                            (0.0, 0.0)
                        };
                        let (cx, cy) = rt.last_contact_css;
                        let sample_ts = if rt.last_ts_ms > 0.0 && now_ms < rt.last_ts_ms + 0.25 {
                            rt.last_ts_ms + rt.cadence.median_ms()
                        } else {
                            now_ms
                        };
                        rt.last_ts_ms = sample_ts;
                        let ns = ink_engine::NativeInputSample {
                            phys_x: ax,
                            phys_y: ay,
                            pressure,
                            tilt_x: 0.0,
                            tilt_y: 0.0,
                            twist: 0.0,
                            timestamp_ms: sample_ts,
                            buttons: 0,
                            phase,
                            backend: 1,
                        };
                        let has_engine = rt.engine_tx.is_some();
                        let (ring_opt, owned_by_engine) = if has_engine {
                            route_and_filter_native_sample(
                                ns,
                                rt.hit_test.as_ref(),
                                &mut rt.native_stroke_owned,
                                &mut rt.was_hovering_canvas,
                            )
                        } else {
                            (None, false)
                        };
                        if let Some(filtered) = ring_opt {
                            if let Some(tx) = rt.engine_tx.as_mut() {
                                tx.push(filtered);
                            }
                        }
                        if HAS_JS_SINK.load(Ordering::Relaxed) && !owned_by_engine {
                            return Some(TabletSample {
                                client_x: cx,
                                client_y: cy,
                                pressure,
                                tilt_x: 0.0,
                                tilt_y: 0.0,
                                twist: 0.0,
                                timestamp_ms: sample_ts,
                                buttons: 0,
                                phase,
                                backend: 1,
                            });
                        }
                    } else if !rt.contact.is_debouncing_lift() && rt.lift_timer_armed {
                        KillTimer(hwnd, WINTAB_LIFT_TIMER_ID);
                        rt.lift_timer_armed = false;
                    }
                    None
                });
                if let Some(sample) = js_sample {
                    send_samples(&[sample]);
                }
            } else if msg == WM_APP_WINTAB_BLUR {
                let (blur_driver_call, js_end) = WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return (None, None);
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return (None, None);
                    };
                    let (is_fg, is_iconic) = is_wintab_main_window_foreground(rt.main_hwnd);
                    if is_fg && !is_iconic {
                        // Transient child/focus bounce while our window is still active foreground:
                        // do NOT disable WinTab or abort an active stroke.
                        return (None, None);
                    }
                    WINTAB_STROKE_ACTIVE.store(false, Ordering::Release);
                    WINTAB_IN_PROXIMITY.store(false, Ordering::Release);
                    WINTAB_CONTEXT_FOREGROUND.store(false, Ordering::Release);
                    LAST_WINTAB_PACKET_MS_BITS.store(0, Ordering::Relaxed);
                    LAST_WINTAB_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
                    LAST_STYLUS_ACTIVITY_MS_BITS.store(0, Ordering::Relaxed);
                    STYLUS_IN_CONTACT.store(false, Ordering::Release);
                    rt.was_foreground = false;
                    if rt.lift_timer_armed {
                        KillTimer(hwnd, WINTAB_LIFT_TIMER_ID);
                        rt.lift_timer_armed = false;
                    }
                    if rt.focus_settle_timer_armed {
                        KillTimer(hwnd, WINTAB_FOCUS_SETTLE_TIMER_ID);
                        rt.focus_settle_timer_armed = false;
                        rt.focus_settle_retries = 0;
                    }
                    let ts = qpc_now_ms();
                    let js_end = finish_wintab_active_stroke_or_hover(rt, ts);
                    rt.coord_mapper.clear_transient_cursor_state();
                    rt.context_enabled = false;
                    (Some((rt.hctx, rt.lib.wt_overlap, rt.lib.wt_enable)), js_end)
                });
                if let Some(sample) = js_end {
                    send_samples(&[sample]);
                }
                // Yield WinTab context outside WT_RT borrow so synchronous WT_PROXIMITY never panics.
                if let Some((hctx, overlap_fn, enable_fn)) = blur_driver_call {
                    if let Some(overlap) = overlap_fn {
                        overlap(hctx, 0);
                    }
                    if let Some(enable) = enable_fn {
                        enable(hctx, 0);
                    }
                }
            } else if msg == WT_PACKET {
                // If foreground transitioned to our window, call WTEnable/WTOverlap outside WT_RT borrow.
                let packet_reactivate = WT_RT.with(|cell| {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return None;
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return None;
                    };
                    let (is_fg, _) = is_wintab_main_window_foreground(rt.main_hwnd);
                    if is_fg && (!rt.was_foreground || !rt.context_enabled) {
                        rt.context_enabled = true;
                        Some((rt.hctx, rt.lib.wt_enable, rt.lib.wt_overlap))
                    } else {
                        None
                    }
                });
                if let Some((hctx, enable_fn, overlap_fn)) = packet_reactivate {
                    if let Some(enable) = enable_fn {
                        enable(hctx, 1);
                    }
                    if let Some(overlap) = overlap_fn {
                        overlap(hctx, 1);
                    }
                }
                let js_batch = WT_RT.with(|cell| -> Option<Vec<TabletSample>> {
                    let Ok(mut borrow) = cell.try_borrow_mut() else {
                        return None;
                    };
                    let Some(rt) = borrow.as_mut() else {
                        return None;
                    };

                    // Lazily claim/drop engine SPSC ring producer if engine attached/detached
                    if !ENGINE_ATTACHED.load(Ordering::Acquire) {
                        rt.engine_tx = None;
                        rt.hit_test = None;
                        rt.native_stroke_owned = false;
                        rt.was_hovering_canvas = false;
                    } else if rt.engine_tx.is_none()
                        && WINTAB_RING_PENDING.load(Ordering::Acquire)
                    {
                        let (tx, ht) = take_wintab_engine_binding();
                        rt.engine_tx = tx;
                        rt.hit_test = ht;
                    }

                    let (is_fg, _) = is_wintab_main_window_foreground(rt.main_hwnd);
                    rt.was_foreground = is_fg;
                    WINTAB_CONTEXT_FOREGROUND.store(is_fg, Ordering::Release);
                    if is_fg && rt.focus_settle_timer_armed {
                        KillTimer(hwnd, WINTAB_FOCUS_SETTLE_TIMER_ID);
                        rt.focus_settle_timer_armed = false;
                        rt.focus_settle_retries = 0;
                    }

                    // Drain full WinTab queue (up to 4 x 64 = 256 packets) into an 8-byte-aligned
                    // dynamic packet buffer matching `rt.pkt_layout.stride`, so both tilt-capable
                    // and non-tilt tablets decode cleanly without stack struct mismatch.
                    rt.scratch_pkts.clear();
                    let stride = rt.pkt_layout.stride;
                    const MAX_BATCH: usize = 64;
                    let needed_words = (stride * MAX_BATCH).div_ceil(std::mem::size_of::<u64>());
                    if rt.scratch_raw_words.len() < needed_words {
                        rt.scratch_raw_words.resize(needed_words, 0);
                    }
                    for _ in 0..4 {
                        let n = (rt.lib.wt_packets_get)(
                            rt.hctx,
                            MAX_BATCH as i32,
                            rt.scratch_raw_words.as_mut_ptr() as *mut c_void,
                        );
                        if n <= 0 {
                            break;
                        }
                        let got = (n as usize).min(MAX_BATCH);
                        let raw_bytes = std::slice::from_raw_parts(
                            rt.scratch_raw_words.as_ptr() as *const u8,
                            got * stride,
                        );
                        for i in 0..got {
                            if let Some(decoded) = rt
                                .pkt_layout
                                .decode_packet(&raw_bytes[i * stride..(i + 1) * stride])
                            {
                                rt.scratch_pkts.push(decoded);
                            }
                        }
                        if got < MAX_BATCH {
                            break;
                        }
                    }
                    let count = rt.scratch_pkts.len();
                    if count == 0 {
                        return None;
                    }

                    // Drain driver queue above so it never stalls, but NEVER paint onto InkStudio
                    // when another application window has focus.
                    if !is_fg {
                        WINTAB_STROKE_ACTIVE.store(false, Ordering::Release);
                        STYLUS_IN_CONTACT.store(false, Ordering::Release);
                        WINTAB_IN_PROXIMITY.store(false, Ordering::Release);
                        if rt.lift_timer_armed {
                            KillTimer(hwnd, WINTAB_LIFT_TIMER_ID);
                            rt.lift_timer_armed = false;
                        }
                        if rt.contact.was_down {
                            rt.contact.reset();
                            let ts = qpc_now_ms();
                            let (ax, ay) = if rt.has_contact_pos {
                                rt.has_contact_pos = false;
                                rt.last_contact_phys
                            } else {
                                (0.0, 0.0)
                            };
                            if rt.native_stroke_owned {
                                if let Some(tx) = rt.engine_tx.as_mut() {
                                    tx.push(ink_engine::NativeInputSample {
                                        phys_x: ax,
                                        phys_y: ay,
                                        pressure: 0.0,
                                        tilt_x: 0.0,
                                        tilt_y: 0.0,
                                        twist: 0.0,
                                        timestamp_ms: ts,
                                        buttons: 0,
                                        phase: 3,
                                        backend: 1,
                                    });
                                }
                            }
                            rt.native_stroke_owned = false;
                            rt.was_hovering_canvas = false;
                        } else if rt.was_hovering_canvas {
                            rt.was_hovering_canvas = false;
                            if let Some(tx) = rt.engine_tx.as_mut() {
                                tx.push(ink_engine::NativeInputSample {
                                    phys_x: 0.0,
                                    phys_y: 0.0,
                                    pressure: 0.0,
                                    tilt_x: 0.0,
                                    tilt_y: 0.0,
                                    twist: 0.0,
                                    timestamp_ms: qpc_now_ms(),
                                    buttons: 0,
                                    phase: 4,
                                    backend: 1,
                                });
                            }
                        }
                        return None;
                    }

                    let ts_now = qpc_now_ms();
                    LAST_WINTAB_DELIVERY_MS_BITS.store(ts_now.to_bits(), Ordering::Relaxed);
                    rt.stall_attempts = 0;
                    if !rt.poll_timer_armed {
                        rt.poll_timer_armed =
                            SetTimer(hwnd, WINTAB_POLL_TIMER_ID, WINTAB_POLL_INTERVAL_MS, None) != 0;
                    }
                    let mut forced_js_end: Option<TabletSample> = None;
                    if WINTAB_FORCE_RELEASE_REQUESTED.swap(false, Ordering::AcqRel) {
                        if rt.lift_timer_armed {
                            KillTimer(hwnd, WINTAB_LIFT_TIMER_ID);
                            rt.lift_timer_armed = false;
                        }
                        forced_js_end = finish_wintab_active_stroke_or_hover(rt, ts_now);
                        WINTAB_STROKE_ACTIVE.store(false, Ordering::Release);
                    }

                    // If the WebView2 pen bridge already owns a live in-contact stroke (e.g.
                    // rescued from a mid-stroke WinTab stall or cold-start race), keep draining
                    // the WinTab queue above and record contact capability for the *next* stroke
                    // WITHOUT injecting competing backend=1 packets or clobbering STYLUS_IN_CONTACT.
                    if webview_owns_active_stroke(
                        WEBVIEW_STROKE_ACTIVE_ATOMIC.load(Ordering::Acquire),
                        load_ts_ms(&LAST_WEBVIEW_CONTACT_MS_BITS),
                        ts_now,
                    ) {
                        LAST_WINTAB_PACKET_MS_BITS.store(ts_now.to_bits(), Ordering::Relaxed);
                        let saw_contact = rt.scratch_pkts.iter().any(|pkt| {
                            let oop = (pkt.pk_status & TPS_PROXIMITY) != 0;
                            if oop {
                                return false;
                            }
                            let tip_btn = rt.pkt_layout.off_buttons.is_some()
                                && (rt.pkt_mode & PK_BUTTONS) == 0
                                && (pkt.pk_buttons & 1) != 0;
                            let has_p = rt.pkt_layout.off_normal_pressure.is_some()
                                && pkt.pk_normal_pressure
                                    > rt.devices[rt.device_for(pkt)].min_pressure;
                            has_p || tip_btn
                        });
                        if saw_contact {
                            LAST_WINTAB_CONTACT_MS_BITS.store(ts_now.to_bits(), Ordering::Relaxed);
                        }
                        if rt.lift_timer_armed {
                            KillTimer(hwnd, WINTAB_LIFT_TIMER_ID);
                            rt.lift_timer_armed = false;
                        }
                        rt.contact.reset();
                        rt.native_stroke_owned = false;
                        WINTAB_STROKE_ACTIVE.store(false, Ordering::Release);
                        return forced_js_end.map(|s| vec![s]);
                    }

                    LAST_WINTAB_PACKET_MS_BITS.store(ts_now.to_bits(), Ordering::Relaxed);
                    LAST_STYLUS_ACTIVITY_MS_BITS.store(ts_now.to_bits(), Ordering::Relaxed);

                    // Hoist window client origin, DPI, and modifier key queries ONCE per burst!
                    let coord_xform = WindowCoordTransform::for_hwnd(rt.main_hwnd);
                    let mod_bits = query_modifier_bits();
                    let has_js_sink = HAS_JS_SINK.load(Ordering::Relaxed);

                    rt.scratch_ring_samples.clear();
                    rt.scratch_forward_js.clear();
                    if let Some(sample) = forced_js_end {
                        rt.scratch_forward_js.push(sample);
                    }

                    let mut cur_pt = POINT { x: 0, y: 0 };
                    let cursor_pos = if GetCursorPos(&mut cur_pt) != 0 {
                        Some((cur_pt.x, cur_pt.y))
                    } else {
                        None
                    };

                    // Resolve ONE consistent Y-orientation mode across the ENTIRE packet burst
                    // (eliminating the 48px center-screen recoil hook when strokes begin near
                    // the vertical midpoint before orientation locks).
                    let newest = rt.scratch_pkts[count - 1];
                    let burst_y_mode = rt.coord_mapper.resolve_burst_mode(
                        newest.pk_x,
                        newest.pk_y,
                        rt.out_org_x,
                        rt.out_org_y,
                        rt.out_ext_x,
                        rt.out_ext_y,
                        rt.sys_org_x,
                        rt.sys_org_y,
                        rt.sys_ext_x,
                        rt.sys_ext_y,
                        cursor_pos,
                    );

                    // Compute burst timestamps via rolling median hardware packet cadence
                    // (eliminating `+0.5 ms` = 2000 Hz = 8x velocity spikes on integer pk_time ties).
                    rt.scratch_pk_times.clear();
                    rt.scratch_pk_times
                        .extend(rt.scratch_pkts.iter().map(|p| p.pk_time));
                    let prev_ts = rt.last_ts_ms;
                    let mut cadence = rt.cadence;
                    assign_wintab_burst_timestamps_into(
                        &rt.scratch_pk_times,
                        ts_now,
                        prev_ts,
                        &mut cadence,
                        &mut rt.scratch_timestamps,
                    );
                    rt.cadence = cadence;
                    if let Some(&final_ts) = rt.scratch_timestamps.last() {
                        rt.last_ts_ms = final_ts;
                    }
                    let has_engine = rt.engine_tx.is_some();

                    for idx in 0..count {
                        let pkt = rt.scratch_pkts[idx];
                        let sample_ts = rt.scratch_timestamps[idx];
                        // Map WinTab high-res output space -> sub-pixel virtual screen -> physical + CSS client pixels.
                        // Every packet in the burst uses the exact same `burst_y_mode` and pure affine mapping
                        // (never snapping the tail packet back to a parked or lagged Win32 GetCursorPos).
                        let (sx, sy) = rt.coord_mapper.map_to_screen_with_mode(
                            burst_y_mode,
                            pkt.pk_x,
                            pkt.pk_y,
                            rt.out_org_x,
                            rt.out_org_y,
                            rt.out_ext_x,
                            rt.out_ext_y,
                            rt.sys_org_x,
                            rt.sys_org_y,
                            rt.sys_ext_x,
                            rt.sys_ext_y,
                            None,
                        );
                        let ((phys_x, phys_y), (cx, cy)) = coord_xform.map(sx, sy);

                        let tip_button_down = rt.pkt_layout.off_buttons.is_some()
                            && (rt.pkt_mode & PK_BUTTONS) == 0
                            && (pkt.pk_buttons & 1) != 0;
                        let device_idx = rt.device_for(&pkt);
                        let device = &mut rt.devices[device_idx];
                        let raw_pressure = if rt.pkt_layout.off_normal_pressure.is_some() {
                            device.normalize_pressure(pkt.pk_normal_pressure)
                        } else if tip_button_down {
                            0.5
                        } else {
                            0.0
                        };
                        let (tilt_x, tilt_y, twist) = if rt.pkt_layout.off_orientation.is_some() {
                            device.orientation_to_tilt(pkt.or_azimuth, pkt.or_altitude, pkt.or_twist)
                        } else {
                            (0.0, 0.0, 0.0)
                        };
                        let alt_max = device.alt_max;

                        let out_of_proximity = (pkt.pk_status & TPS_PROXIMITY) != 0;

                        // If the stylus leaves proximity directly while still marked down (0-packet
                        // lift into proximity leave), emit an anchored phase=3 cleanly before phase=4.
                        if out_of_proximity && rt.contact.was_down {
                            let (ax, ay, acx, acy) = if rt.has_contact_pos {
                                rt.has_contact_pos = false;
                                (
                                    rt.last_contact_phys.0,
                                    rt.last_contact_phys.1,
                                    rt.last_contact_css.0,
                                    rt.last_contact_css.1,
                                )
                            } else {
                                (phys_x, phys_y, cx, cy)
                            };
                            let up_ns = ink_engine::NativeInputSample {
                                phys_x: ax,
                                phys_y: ay,
                                pressure: 0.0,
                                tilt_x,
                                tilt_y,
                                twist,
                                timestamp_ms: sample_ts,
                                buttons: mod_bits,
                                phase: 3,
                                backend: 1,
                            };
                            let (up_ring, up_owned) = if has_engine {
                                route_and_filter_native_sample(
                                    up_ns,
                                    rt.hit_test.as_ref(),
                                    &mut rt.native_stroke_owned,
                                    &mut rt.was_hovering_canvas,
                                )
                            } else {
                                (None, false)
                            };
                            if let Some(filtered) = up_ring {
                                rt.scratch_ring_samples.push(filtered);
                            }
                            if has_js_sink && !up_owned {
                                rt.scratch_forward_js.push(TabletSample {
                                    client_x: acx,
                                    client_y: acy,
                                    pressure: 0.0,
                                    tilt_x,
                                    tilt_y,
                                    twist,
                                    timestamp_ms: sample_ts,
                                    buttons: 0,
                                    phase: 3,
                                    backend: 1,
                                });
                            }
                        }

                        let Some((phase, pressure, eff_tip_down)) = rt.contact.step(
                            out_of_proximity,
                            raw_pressure,
                            tip_button_down,
                            sample_ts,
                        ) else {
                            // Single-packet zero-pressure debounce hold: keep stroke alive without
                            // feeding post-lift hover coordinates into the stroke.
                            WINTAB_IN_PROXIMITY.store(!out_of_proximity, Ordering::Release);
                            WINTAB_STROKE_ACTIVE.store(true, Ordering::Release);
                            LAST_WINTAB_CONTACT_MS_BITS.store(ts_now.to_bits(), Ordering::Relaxed);
                            STYLUS_IN_CONTACT.store(true, Ordering::Release);
                            continue;
                        };
                        WINTAB_IN_PROXIMITY.store(!out_of_proximity, Ordering::Release);
                        if phase == 1 || phase == 2 {
                            LAST_WINTAB_CONTACT_MS_BITS.store(ts_now.to_bits(), Ordering::Relaxed);
                            WINTAB_STROKE_ACTIVE.store(true, Ordering::Release);
                            STYLUS_IN_CONTACT.store(true, Ordering::Release);
                        } else {
                            WINTAB_STROKE_ACTIVE.store(eff_tip_down, Ordering::Release);
                            STYLUS_IN_CONTACT.store(
                                eff_tip_down || WEBVIEW_STROKE_ACTIVE_ATOMIC.load(Ordering::Acquire),
                                Ordering::Release,
                            );
                        }

                        // Record exact last in-contact coordinates and anchor pen-up (phase 3)
                        // there so post-lift hover recoil never injects a hook at stroke end.
                        let (emit_phys_x, emit_phys_y, emit_cx, emit_cy) = if phase == 1 || phase == 2 {
                            rt.last_contact_phys = (phys_x, phys_y);
                            rt.last_contact_css = (cx, cy);
                            rt.has_contact_pos = true;
                            (phys_x, phys_y, cx, cy)
                        } else if phase == 3 && rt.has_contact_pos {
                            rt.has_contact_pos = false;
                            (
                                rt.last_contact_phys.0,
                                rt.last_contact_phys.1,
                                rt.last_contact_css.0,
                                rt.last_contact_css.1,
                            )
                        } else {
                            if phase == 4 {
                                rt.has_contact_pos = false;
                            }
                            (phys_x, phys_y, cx, cy)
                        };

                        let buttons = decode_wintab_buttons(
                            eff_tip_down,
                            pkt.pk_status,
                            pkt.or_altitude,
                            alt_max > 0 && rt.pkt_layout.off_orientation.is_some(),
                        );
                        #[cfg(debug_assertions)]
                        if phase == 1 && !rt.logged_first_contact {
                            rt.logged_first_contact = true;
                            eprintln!(
                                "[ink-tablet] wintab first contact: pk_mask=0x{:X} pk_buttons=0x{:X} pkt_mode=0x{:X} pk_status=0x{:X} or_alt={} alt_max={} buttons=0x{:X} mod=0x{:X} pressure={:.3}",
                                rt.pkt_layout.mask,
                                pkt.pk_buttons,
                                rt.pkt_mode,
                                pkt.pk_status,
                                pkt.or_altitude,
                                alt_max,
                                buttons,
                                mod_bits,
                                pressure
                            );
                        }

                        let ns = ink_engine::NativeInputSample {
                            phys_x: emit_phys_x,
                            phys_y: emit_phys_y,
                            pressure,
                            tilt_x,
                            tilt_y,
                            twist,
                            timestamp_ms: sample_ts,
                            buttons: buttons | mod_bits,
                            phase,
                            backend: 1,
                        };

                        let (ring_opt, owned_by_engine) = if has_engine {
                            route_and_filter_native_sample(
                                ns,
                                rt.hit_test.as_ref(),
                                &mut rt.native_stroke_owned,
                                &mut rt.was_hovering_canvas,
                            )
                        } else {
                            (None, false)
                        };

                        if let Some(filtered) = ring_opt {
                            rt.scratch_ring_samples.push(filtered);
                        }

                        if has_js_sink && !owned_by_engine {
                            rt.scratch_forward_js.push(TabletSample {
                                client_x: emit_cx,
                                client_y: emit_cy,
                                pressure,
                                tilt_x,
                                tilt_y,
                                twist,
                                timestamp_ms: sample_ts,
                                buttons,
                                phase,
                                backend: 1,
                            });
                        }
                    }

                    // Arm/disarm the 14 ms lift debounce timer so 0-follow-up-packet clean lifts
                    // always finish cleanly instead of hanging in contact until the next touch.
                    if rt.contact.is_debouncing_lift() {
                        if !rt.lift_timer_armed {
                            SetTimer(hwnd, WINTAB_LIFT_TIMER_ID, 14, None);
                            rt.lift_timer_armed = true;
                        }
                    } else if rt.lift_timer_armed {
                        KillTimer(hwnd, WINTAB_LIFT_TIMER_ID);
                        rt.lift_timer_armed = false;
                    }

                    // Lock-free SPSC push directly into `ink-engine` ONLY when there are samples
                    // relevant to the canvas (zero wakeups when hovering sidebars/toolbars!)
                    if !rt.scratch_ring_samples.is_empty() {
                        if let Some(tx) = rt.engine_tx.as_mut() {
                            tx.push_batch(&rt.scratch_ring_samples);
                        }
                    }
                    if has_js_sink && !rt.scratch_forward_js.is_empty() {
                        Some(std::mem::take(&mut rt.scratch_forward_js))
                    } else {
                        None
                    }
                });
                // Dispatch JS IPC strictly OUTSIDE `WT_RT` borrow so COM message pumping cannot
                // re-enter `wintab_wnd_proc` and trigger a RefCell panic.
                if let Some(samples) = js_batch {
                    send_samples(&samples);
                }
            } else if msg == WT_PROXIMITY {
                let entering = (lparam & 0xFFFF) != 0;
                if entering {
                    // Never mark WinTab in proximity while another app (e.g. Paint) is foreground.
                    let is_fg = WT_RT.with(|cell| {
                        cell.try_borrow()
                            .ok()
                            .and_then(|b| {
                                b.as_ref().map(|rt| {
                                    let fg = GetForegroundWindow();
                                    fg == rt.main_hwnd
                                        || (!fg.is_null()
                                            && GetAncestor(fg, GA_ROOT) == rt.main_hwnd)
                                })
                            })
                            .unwrap_or(false)
                    });
                    if is_fg {
                        WINTAB_IN_PROXIMITY.store(true, Ordering::Release);
                    }
                } else {
                    WINTAB_IN_PROXIMITY.store(false, Ordering::Release);
                    WINTAB_STROKE_ACTIVE.store(false, Ordering::Release);
                    STYLUS_IN_CONTACT.store(
                        WEBVIEW_STROKE_ACTIVE_ATOMIC.load(Ordering::Acquire),
                        Ordering::Release,
                    );
                    let ts = qpc_now_ms();
                    let (was_native, was_down, anchor_css) = WT_RT.with(|cell| {
                        if let Ok(mut guard) = cell.try_borrow_mut() {
                            if let Some(rt) = guard.as_mut() {
                                if rt.lift_timer_armed {
                                    KillTimer(hwnd, WINTAB_LIFT_TIMER_ID);
                                    rt.lift_timer_armed = false;
                                }
                                let was_down = rt.contact.was_down;
                                rt.contact.reset();
                                let (ax, ay) = if rt.has_contact_pos {
                                    rt.has_contact_pos = false;
                                    rt.last_contact_phys
                                } else {
                                    (0.0, 0.0)
                                };
                                let acss = rt.last_contact_css;
                                let owned = rt.native_stroke_owned;
                                let was_hovering = rt.was_hovering_canvas;
                                rt.native_stroke_owned = false;
                                rt.was_hovering_canvas = false;
                                if owned || was_hovering {
                                    if let Some(tx) = rt.engine_tx.as_mut() {
                                        if was_down && owned {
                                            tx.push(ink_engine::NativeInputSample {
                                                phys_x: ax,
                                                phys_y: ay,
                                                pressure: 0.0,
                                                tilt_x: 0.0,
                                                tilt_y: 0.0,
                                                twist: 0.0,
                                                timestamp_ms: ts,
                                                buttons: 0,
                                                phase: 3,
                                                backend: 1,
                                            });
                                        }
                                        tx.push(ink_engine::NativeInputSample {
                                            phys_x: ax,
                                            phys_y: ay,
                                            pressure: 0.0,
                                            tilt_x: 0.0,
                                            tilt_y: 0.0,
                                            twist: 0.0,
                                            timestamp_ms: ts,
                                            buttons: 0,
                                            phase: 4,
                                            backend: 1,
                                        });
                                    }
                                }
                                return (owned, was_down, acss);
                            }
                        }
                        (false, false, (0.0, 0.0))
                    });
                    if !was_native {
                        let mut js_end = Vec::with_capacity(2);
                        if was_down {
                            js_end.push(TabletSample {
                                client_x: anchor_css.0,
                                client_y: anchor_css.1,
                                pressure: 0.0,
                                tilt_x: 0.0,
                                tilt_y: 0.0,
                                twist: 0.0,
                                timestamp_ms: ts,
                                buttons: 0,
                                phase: 3,
                                backend: 1,
                            });
                        }
                        js_end.push(TabletSample {
                            client_x: anchor_css.0,
                            client_y: anchor_css.1,
                            pressure: 0.0,
                            tilt_x: 0.0,
                            tilt_y: 0.0,
                            twist: 0.0,
                            timestamp_ms: ts,
                            buttons: 0,
                            phase: 4,
                            backend: 1,
                        });
                        send_samples(&js_end);
                    }
                }
            }
        });
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    // ---- WinTab crash/hang guard -------------------------------------------------------------
    // Some installed `wintab32.dll` drivers (stale Huion / XP-Pen / Gaomon / Wacom leftovers
    // whose tablet service is not running) hang inside WTInfo/WTOpen and then take the whole
    // process down with a native fault that no Rust panic hook can observe. Before entering the
    // driver we write a guard file fingerprinting the DLL; it is cleared only once the driver
    // answers (or an abandoned hung call returns and the process stays alive for a grace period).
    // If the process dies first, the file survives and later launches skip WinTab entirely
    // (Windows Ink still provides pressure) until the driver DLL changes or the file is deleted.

    const WINTAB_GUARD_FILE: &str = "wintab_guard.txt";
    const WINTAB_ABANDONED_GRACE: std::time::Duration = std::time::Duration::from_secs(30);

    fn wintab_guard_path() -> std::path::PathBuf {
        crate::native_engine::engine_log_path().with_file_name(WINTAB_GUARD_FILE)
    }

    fn wintab_dll_fingerprint() -> String {
        let sys_root = std::env::var("SystemRoot")
            .or_else(|_| std::env::var("WINDIR"))
            .unwrap_or_else(|_| "C:\\Windows".to_string());
        let path = std::path::Path::new(&sys_root)
            .join("System32")
            .join("wintab32.dll");
        match std::fs::metadata(&path) {
            Ok(meta) => {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                format!("{}|{}|{}", path.display(), meta.len(), mtime)
            }
            Err(_) => "not-in-system32".to_string(),
        }
    }

    /// Returns a human-readable reason when WinTab must be skipped because the current driver
    /// hung or crashed the app during an earlier initialization.
    fn wintab_blocked_reason() -> Option<String> {
        let contents = std::fs::read_to_string(wintab_guard_path()).ok()?;
        let fingerprint = contents.lines().next()?.trim();
        if fingerprint != wintab_dll_fingerprint() {
            // Driver was updated / reinstalled: give it a fresh chance.
            let _ = std::fs::remove_file(wintab_guard_path());
            return None;
        }
        Some(format!(
            "WinTab skipped: wintab32.dll hung or crashed during a previous launch (delete {} to retry)",
            wintab_guard_path().display()
        ))
    }

    fn wintab_guard_arm() {
        let path = wintab_guard_path();
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&path, format!("{}\n", wintab_dll_fingerprint()));
    }

    fn wintab_guard_disarm() {
        let _ = std::fs::remove_file(wintab_guard_path());
    }

    #[inline]
    fn wintab_attempt_abandoned(generation: u64) -> bool {
        WINTAB_GENERATION.load(Ordering::SeqCst) != generation
    }

    pub fn probe_wintab() -> (bool, Option<String>, u32) {
        if WINTAB_ABANDONED_THREADS.load(Ordering::SeqCst) > 0 || wintab_blocked_reason().is_some()
        {
            return (false, None, 1024);
        }
        // Run `LoadLibraryW("wintab32.dll")` + `WTInfoW` on a dedicated helper thread with a hard
        // 2 s timeout so a hung OEM tablet driver NEVER blocks startup, settings, or tablet status.
        wintab_guard_arm();
        let (tx, rx) = std::sync::mpsc::channel::<(bool, Option<String>, u32)>();
        let lifecycle = Arc::new(std::sync::atomic::AtomicU8::new(WT_LIFE_LIVE));
        let lifecycle_bg = Arc::clone(&lifecycle);
        let spawned = std::thread::Builder::new()
            .name("inkstudio-wintab-probe".to_string())
            .spawn(move || {
                let result = std::panic::catch_unwind(|| unsafe {
                    let Some(lib) = WintabLib::load() else {
                        return (false, None, 1024);
                    };
                    let id_len = (lib.wt_info)(WTI_INTERFACE, IFC_WINTABID, std::ptr::null_mut());
                    if id_len == 0 {
                        return (false, None, 1024);
                    }
                    let device_name = query_wintab_device_name(&lib);

                    let mut p_axis: Axis = std::mem::zeroed();
                    let max_p = if query_wintab_struct(&lib, WTI_DEVICES, DVC_NPRESSURE, &mut p_axis)
                        && p_axis.ax_max > 0
                    {
                        p_axis.ax_max as u32
                    } else {
                        1024
                    };
                    (true, device_name, max_p)
                })
                .unwrap_or((false, None, 1024));
                // Send BEFORE marking exit so a waiter that loses the abandon CAS can still
                // collect the result.
                let _ = tx.send(result);
                wintab_thread_exited(&lifecycle_bg, "probe");
            });
        if spawned.is_err() {
            wintab_guard_disarm();
            return (false, None, 1024);
        }
        match rx.recv_timeout(std::time::Duration::from_secs(2)) {
            Ok(result) => {
                wintab_guard_disarm();
                result
            }
            Err(_) => {
                if wintab_try_abandon(&lifecycle) {
                    crate::native_engine::log_engine_line(
                        "WinTab probe_wintab() timed out after 2 s; abandoning WinTab for this session",
                    );
                    (false, None, 1024)
                } else {
                    // The probe finished right at the deadline: its result is already queued.
                    wintab_guard_disarm();
                    rx.try_recv().unwrap_or((false, None, 1024))
                }
            }
        }
    }

    fn start_wintab_thread(
        main_hwnd: isize,
        install_focus_hook_now: bool,
    ) -> Result<(Option<String>, u32), String> {
        stop_wintab_thread();
        if WINTAB_ABANDONED_THREADS.load(Ordering::SeqCst) > 0 {
            // Never re-enter a driver that still has a hung call in flight on another thread.
            return Err("a previous WinTab driver call is still hung".to_string());
        }
        if let Some(reason) = wintab_blocked_reason() {
            return Err(reason);
        }
        let (tx, rx) = std::sync::mpsc::channel::<Result<(Option<String>, u32), String>>();
        let generation = WINTAB_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
        let done_signal = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let done_signal_bg = Arc::clone(&done_signal);
        let lifecycle = Arc::new(std::sync::atomic::AtomicU8::new(WT_LIFE_LIVE));
        let lifecycle_bg = Arc::clone(&lifecycle);
        WINTAB_RUNNING.store(true, Ordering::SeqCst);
        wintab_guard_arm();

        let handle = std::thread::Builder::new()
            .name("inkstudio-wintab".to_string())
            .spawn(move || {
              struct WintabExitGuard {
                  done: Arc<(Mutex<bool>, std::sync::Condvar)>,
                  lifecycle: Arc<std::sync::atomic::AtomicU8>,
              }
              impl Drop for WintabExitGuard {
                  fn drop(&mut self) {
                      if let Ok(mut finished) = self.done.0.lock() {
                          *finished = true;
                          self.done.1.notify_all();
                      }
                      wintab_thread_exited(&self.lifecycle, "driver call");
                  }
              }
              let _exit_guard = WintabExitGuard {
                  done: done_signal_bg,
                  lifecycle: lifecycle_bg,
              };
              (move || unsafe {
                SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
                let tid = GetCurrentThreadId();
                WINTAB_THREAD_ID.store(tid as isize, Ordering::SeqCst);

                let Some(lib) = WintabLib::load() else {
                    let _ = tx.send(Err("wintab32.dll not available".to_string()));
                    WINTAB_RUNNING.store(false, Ordering::SeqCst);
                    return;
                };
                if wintab_attempt_abandoned(generation) {
                    return;
                }

                let Some(mut spec) = query_wintab_context_spec(&lib) else {
                    let _ = tx.send(Err("WinTab driver reported no compatible default system context".to_string()));
                    WINTAB_RUNNING.store(false, Ordering::SeqCst);
                    return;
                };

                // A driver query above hung past the init timeout: do not go on to WTOpen.
                if wintab_attempt_abandoned(generation) {
                    return;
                }

                // Register lightweight message-only window class
                let class_name: Vec<u16> = "InkStudioWinTabSink\0".encode_utf16().collect();
                let wc = WNDCLASSW {
                    style: 0,
                    lpfnWndProc: Some(wintab_wnd_proc),
                    cbClsExtra: 0,
                    cbWndExtra: 0,
                    hInstance: std::ptr::null_mut(),
                    hIcon: std::ptr::null_mut(),
                    hCursor: std::ptr::null_mut(),
                    hbrBackground: std::ptr::null_mut(),
                    lpszMenuName: std::ptr::null(),
                    lpszClassName: class_name.as_ptr(),
                };
                RegisterClassW(&wc);

                let msg_hwnd = CreateWindowExW(
                    0,
                    class_name.as_ptr(),
                    class_name.as_ptr(),
                    0,
                    0,
                    0,
                    0,
                    0,
                    HWND_MESSAGE,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null(),
                );
                if msg_hwnd.is_null() {
                    let _ = tx.send(Err("Failed to create WinTab message window".to_string()));
                    WINTAB_RUNNING.store(false, Ordering::SeqCst);
                    return;
                }

                let (hctx, pkt_layout) = match open_wintab_context(&lib, msg_hwnd, &mut spec) {
                    Ok(opened) => opened,
                    Err(err) => {
                        DestroyWindow(msg_hwnd);
                        let _ = tx.send(Err(err));
                        WINTAB_RUNNING.store(false, Ordering::SeqCst);
                        return;
                    }
                };
                // WTOpen (or a call after it) hung past the init timeout: the caller already fell
                // back to Windows Ink, so close our context without touching shared state.
                if wintab_attempt_abandoned(generation) {
                    (lib.wt_close)(hctx);
                    DestroyWindow(msg_hwnd);
                    return;
                }
                WINTAB_MSG_HWND.store(msg_hwnd as isize, Ordering::Release);
                crate::native_engine::log_engine_line(&format!(
                    "WinTab context opened ({})",
                    spec.describe()
                ));
                let WintabContextSpec {
                    lc,
                    device_name,
                    devices,
                    default_device,
                } = spec;
                let max_pressure = devices[default_device].max_pressure;

                let (engine_tx, hit_test) = take_wintab_engine_binding();

                let (initial_fg, _) = is_wintab_main_window_foreground(main_hwnd as HWND);
                WINTAB_CONTEXT_FOREGROUND.store(initial_fg, Ordering::Release);

                let raw_word_cap = (pkt_layout.stride * 64).div_ceil(std::mem::size_of::<u64>());
                WT_RT.with(|cell| {
                    *cell.borrow_mut() = Some(WintabRuntime {
                        lib,
                        hctx,
                        main_hwnd: main_hwnd as HWND,
                        devices,
                        default_device,
                        lc_device: lc.lc_device,
                        devices_changed: false,
                        last_device_reopen_ms: f64::NEG_INFINITY,
                        context_obscured: false,
                        last_raise_ms: f64::NEG_INFINITY,
                        pkt_mode: lc.lc_pkt_mode,
                        pkt_layout,
                        #[cfg(debug_assertions)]
                        logged_first_contact: false,
                        out_org_x: lc.lc_out_org_x,
                        out_org_y: lc.lc_out_org_y,
                        out_ext_x: lc.lc_out_ext_x,
                        out_ext_y: lc.lc_out_ext_y,
                        sys_org_x: lc.lc_sys_org_x,
                        sys_org_y: lc.lc_sys_org_y,
                        sys_ext_x: lc.lc_sys_ext_x,
                        sys_ext_y: lc.lc_sys_ext_y,
                        coord_mapper: WintabCoordMapper::default(),
                        contact: WintabContactState::default(),
                        cadence: PacketCadenceEstimator::default(),
                        lift_timer_armed: false,
                        focus_settle_timer_armed: false,
                        focus_settle_retries: 0,
                        context_enabled: true,
                        poll_timer_armed: false,
                        logged_missed_notification: false,
                        stall_click_ms: 0.0,
                        stall_attempts: 0,
                        stall_last_attempt_ms: 0.0,
                        last_contact_phys: (0.0, 0.0),
                        last_contact_css: (0.0, 0.0),
                        has_contact_pos: false,
                        was_foreground: initial_fg,
                        last_ts_ms: 0.0,
                        engine_tx,
                        hit_test,
                        native_stroke_owned: false,
                        was_hovering_canvas: false,
                        scratch_raw_words: vec![0u64; raw_word_cap],
                        scratch_pkts: Vec::with_capacity(128),
                        scratch_pk_times: Vec::with_capacity(128),
                        scratch_timestamps: Vec::with_capacity(128),
                        scratch_ring_samples: Vec::with_capacity(128),
                        scratch_forward_js: Vec::with_capacity(64),
                    });
                });

                let _ = tx.send(Ok((device_name, max_pressure)));

                let mut msg: MSG = std::mem::zeroed();
                while WINTAB_RUNNING.load(Ordering::Relaxed)
                    && GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0
                {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                WINTAB_MSG_HWND.store(0, Ordering::Release);
                // Bind `taken_rt` before `if let` so the RefCell RefMut drops before `wt_close` runs!
                let taken_rt = WT_RT.with(|cell| cell.borrow_mut().take());
                if let Some(mut rt) = taken_rt {
                    // Preserve SPSC producer across WinTab restarts while engine is attached
                    if ENGINE_ATTACHED.load(Ordering::Acquire) {
                        if let Some(producer) = rt.engine_tx.take() {
                            if let Ok(mut slot) = WINTAB_RING_SLOT.lock() {
                                *slot = Some(producer);
                                WINTAB_RING_PENDING.store(true, Ordering::Release);
                            }
                        }
                    }
                    (rt.lib.wt_close)(rt.hctx);
                }
                DestroyWindow(msg_hwnd);
                WINTAB_THREAD_ID.store(0, Ordering::SeqCst);
                WINTAB_RUNNING.store(false, Ordering::SeqCst);
              })();
            })
            .map_err(|e| {
                wintab_guard_disarm();
                format!("Failed to spawn WinTab thread: {}", e)
            })?;

        let init_res = match rx.recv_timeout(std::time::Duration::from_secs(2)) {
            Ok(res) => {
                // The driver answered (success or a clean failure): it did not hang.
                wintab_guard_disarm();
                res
            }
            Err(_) => {
                // The driver is hung inside a WinTab call. Abandon this thread (it bails out as
                // soon as the call returns) and leave the guard file armed so that, if the driver
                // brings the process down, the next launch skips WinTab entirely.
                WINTAB_GENERATION.fetch_add(1, Ordering::SeqCst);
                if !wintab_try_abandon(&lifecycle) {
                    // The thread exited right at the deadline (clean init failure): nothing hung.
                    wintab_guard_disarm();
                    let _ = handle.join();
                    WINTAB_RUNNING.store(false, Ordering::SeqCst);
                    return Err(rx
                        .try_recv()
                        .ok()
                        .and_then(|r| r.err())
                        .unwrap_or_else(|| "WinTab initialization failed".to_string()));
                }
                crate::native_engine::log_engine_line(
                    "WinTab driver did not answer within 2 s; abandoning WinTab for this session",
                );
                WINTAB_RUNNING.store(false, Ordering::SeqCst);
                let tid = WINTAB_THREAD_ID.load(Ordering::SeqCst);
                if tid != 0 {
                    unsafe {
                        PostThreadMessageW(tid as u32, WM_QUIT, 0, 0);
                    }
                }
                return Err("WinTab initialization timed out".to_string());
            }
        };

        match init_res {
            Ok(info) => {
                if let Ok(mut guard) = WINTAB_THREAD.lock() {
                    *guard = Some(WintabThreadHandle {
                        join: handle,
                        done: done_signal,
                        lifecycle,
                    });
                }
                if install_focus_hook_now {
                    install_wintab_focus_hook(main_hwnd as HWND);
                }
                Ok(info)
            }
            Err(e) => {
                let _ = handle.join();
                Err(e)
            }
        }
    }

    fn stop_wintab_thread() {
        uninstall_wintab_focus_hook();
        WINTAB_RUNNING.store(false, Ordering::SeqCst);
        WINTAB_MSG_HWND.store(0, Ordering::SeqCst);
        WINTAB_STROKE_ACTIVE.store(false, Ordering::SeqCst);
        WINTAB_IN_PROXIMITY.store(false, Ordering::SeqCst);
        WINTAB_CONTEXT_FOREGROUND.store(false, Ordering::SeqCst);
        WINTAB_FORCE_RELEASE_REQUESTED.store(false, Ordering::SeqCst);
        LAST_WINTAB_PACKET_MS_BITS.store(0, Ordering::Relaxed);
        LAST_WINTAB_DELIVERY_MS_BITS.store(0, Ordering::Relaxed);
        LAST_WINTAB_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
        let tid = WINTAB_THREAD_ID.load(Ordering::SeqCst);
        if tid != 0 {
            unsafe {
                PostThreadMessageW(tid as u32, WM_QUIT, 0, 0);
            }
        }
        let thread_handle = WINTAB_THREAD.lock().ok().and_then(|mut g| g.take());
        if let Some(wt) = thread_handle {
            let finished = if let Ok(guard) = wt.done.0.lock() {
                wt.done
                    .1
                    .wait_timeout_while(guard, std::time::Duration::from_secs(2), |done| !*done)
                    .map(|(g, _)| *g)
                    .unwrap_or(false)
            } else {
                false
            };
            if finished || !wintab_try_abandon(&wt.lifecycle) {
                let _ = wt.join.join();
            } else {
                // OEM `WTClose` hung on teardown: detach instead of deadlocking shutdown/mode-switch.
                crate::native_engine::log_engine_line(
                    "WinTab WTClose did not finish within 2 s; detaching WinTab thread",
                );
            }
        }
    }

    pub fn start(
        window: &tauri::WebviewWindow,
        mode: &str,
        channel: Channel<InvokeResponseBody>,
    ) -> Result<TabletStatus, String> {
        let _lifecycle_guard = TABLET_LIFECYCLE_LOCK.lock();
        stop_locked();

        let hwnd = window
            .hwnd()
            .map_err(|e| format!("Failed to acquire window HWND: {}", e))?;
        let main_hwnd_raw = hwnd.0 as isize;

        {
            let mut sink = ACTIVE_SINK
                .lock()
                .map_err(|_| "Failed to lock tablet sink".to_string())?;
            *sink = Some(ActiveSink { channel });
            HAS_JS_SINK.store(true, Ordering::Release);
        }

        let (wt_avail, _, _) = probe_wintab();
        let mut need_focus_hook = false;
        let mut need_ink_hooks = false;

        let (chosen_backend, device_name, max_pressure) = match mode {
            "wintab" => {
                let (dev, mp) = start_wintab_thread(main_hwnd_raw, false)?;
                need_focus_hook = true;
                ("wintab".to_string(), dev, mp)
            }
            "windows-ink" => {
                need_ink_hooks = true;
                (
                    "windows-ink".to_string(),
                    Some("Windows Ink Digitizer".to_string()),
                    1024,
                )
            }
            "off" | "pointer-events" => {
                stop_locked();
                return Ok(get_status_locked());
            }
            _ => {
                // "auto": prefer WinTab if driver + tablet context opens, and ALSO install Windows Ink
                // WM_POINTER hooks as a live fallback (arbitrated by LAST_WINTAB_PACKET_MS_BITS) so
                // toggling "Windows Ink" ON/OFF in Wacom/XP-Pen/Huion drivers always delivers full pressure.
                if wt_avail {
                    match start_wintab_thread(main_hwnd_raw, false) {
                        Ok((dev, mp)) => {
                            need_focus_hook = true;
                            need_ink_hooks = true;
                            ("wintab".to_string(), dev, mp)
                        }
                        Err(_) => {
                            need_ink_hooks = true;
                            (
                                "windows-ink".to_string(),
                                Some("Windows Ink Digitizer".to_string()),
                                1024,
                            )
                        }
                    }
                } else {
                    need_ink_hooks = true;
                    (
                        "windows-ink".to_string(),
                        Some("Windows Ink Digitizer".to_string()),
                        1024,
                    )
                }
            }
        };

        let status = TabletStatus {
            active: true,
            backend: chosen_backend,
            wintab_available: wt_avail,
            windows_ink_available: true,
            device_name,
            max_pressure,
        };
        if let Ok(mut st) = CURRENT_STATUS.lock() {
            *st = status.clone();
        }

        // Always install comctl32 Win32 subclasses strictly on the UI thread owning `main_hwnd`
        // (even when `start()` runs off-UI on a blocking worker thread).
        let hook_gen = SUBCLASS_HOOK_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = window.run_on_main_thread(move || {
            if SUBCLASS_HOOK_GEN.load(Ordering::Acquire) != hook_gen {
                return;
            }
            let main_hwnd = main_hwnd_raw as HWND;
            if need_focus_hook {
                install_wintab_focus_hook(main_hwnd);
            }
            if need_ink_hooks {
                let _ = install_windows_ink_hooks(main_hwnd);
            }
        });

        Ok(status)
    }

    fn stop_locked() {
        SUBCLASS_HOOK_GEN.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut slot) = WINTAB_LATE_START.lock() {
            *slot = None;
        }
        stop_wintab_thread();
        uninstall_windows_ink_hooks();
        STYLUS_IN_CONTACT.store(false, Ordering::SeqCst);
        WINTAB_IN_PROXIMITY.store(false, Ordering::SeqCst);
        WINTAB_STROKE_ACTIVE.store(false, Ordering::SeqCst);
        WEBVIEW_STROKE_ACTIVE_ATOMIC.store(false, Ordering::SeqCst);
        LAST_WEBVIEW_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
        HAS_JS_SINK.store(false, Ordering::SeqCst);
        if let Ok(mut sink) = ACTIVE_SINK.lock() {
            *sink = None;
        }
        if let Ok(mut st) = CURRENT_STATUS.lock() {
            st.active = false;
            st.backend = "none".to_string();
        }
    }

    pub fn stop() {
        let _lifecycle_guard = TABLET_LIFECYCLE_LOCK.lock();
        stop_locked();
    }

    /// Set while the automatic start-up settled for Windows Ink because WinTab offered no tablet
    /// or refused to open.
    /// Holds what a later WinTab start needs.
    static WINTAB_LATE_START: LazyLock<Mutex<Option<(tauri::AppHandle, isize)>>> =
        LazyLock::new(|| Mutex::new(None));
    static WINTAB_LATE_START_RUNNING: AtomicBool = AtomicBool::new(false);

    /// Called on `WM_DEVICECHANGE`. WinTab reports nothing while no tablet is plugged in, so one
    /// connected after launch would stay on Windows Ink until a restart, without any pressure if
    /// its driver has Windows Ink turned off. Never blocks. Once WinTab runs, `WT_INFOCHANGE`
    /// covers later changes.
    pub fn notify_devices_changed() {
        // The driver's service needs a few seconds to pick up a new tablet.
        schedule_wintab_late_start(&[1500, 2500, 5000]);
    }

    /// Tries WinTab again in the background while the session runs on Windows Ink. The driver may
    /// refuse a context at launch (its service is still starting, or another app holds the tablet),
    /// and Windows Ink only delivers pen positions rounded to whole pixels, so thin lines wobble.
    /// Does nothing when WinTab already runs or was not asked for. Never blocks.
    fn schedule_wintab_late_start(waits_ms: &'static [u64]) {
        let driver_missing = matches!(WINTAB_LIB_CACHE.get(), Some(None));
        if driver_missing
            || WINTAB_RUNNING.load(Ordering::Acquire)
            || !WINTAB_LATE_START.try_lock().is_ok_and(|slot| slot.is_some())
            || WINTAB_LATE_START_RUNNING.swap(true, Ordering::AcqRel)
        {
            return;
        }
        let spawned = std::thread::Builder::new()
            .name("inkstudio-wintab-late".to_string())
            .spawn(move || {
                for &wait_ms in waits_ms {
                    std::thread::sleep(std::time::Duration::from_millis(wait_ms));
                    // Taking the pen over in the middle of a stroke would split it.
                    while is_stylus_recently_active(400.0) {
                        std::thread::sleep(std::time::Duration::from_millis(200));
                    }
                    if std::panic::catch_unwind(late_start_wintab).unwrap_or(true) {
                        break;
                    }
                }
                WINTAB_LATE_START_RUNNING.store(false, Ordering::Release);
            });
        if spawned.is_err() {
            WINTAB_LATE_START_RUNNING.store(false, Ordering::Release);
        }
    }

    /// Returns `true` when there is nothing left to try.
    fn late_start_wintab() -> bool {
        let _lifecycle_guard = TABLET_LIFECYCLE_LOCK.lock();
        let Some((app, main_hwnd_raw)) = WINTAB_LATE_START.lock().ok().and_then(|slot| slot.clone())
        else {
            return true;
        };
        let (available, _, _) = probe_wintab();
        if !available {
            return false;
        }
        let Ok((device_name, max_pressure)) = start_wintab_thread(main_hwnd_raw, false) else {
            return false;
        };
        if let Ok(mut slot) = WINTAB_LATE_START.lock() {
            *slot = None;
        }
        crate::native_engine::log_engine_line(&format!(
            "WinTab took over from Windows Ink (device={device_name:?})"
        ));
        if let Ok(mut st) = CURRENT_STATUS.lock() {
            st.backend = "wintab".to_string();
            st.wintab_available = true;
            st.device_name = device_name;
            st.max_pressure = max_pressure;
        }
        let hook_gen = SUBCLASS_HOOK_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = app.run_on_main_thread(move || {
            if SUBCLASS_HOOK_GEN.load(Ordering::Acquire) == hook_gen {
                install_wintab_focus_hook(main_hwnd_raw as HWND);
                notify_window_activated();
            }
        });
        true
    }

    /// Runs WinTab driver probing & context opening OFF the main UI thread (so buggy/slow
    /// OEM `wintab32.dll` drivers never freeze splash handoff or `ShowWindow`), then dispatches
    /// only the lightweight Win32 `SetWindowSubclass` hooks onto the main UI thread.
    pub fn start_native_only_if_idle_async(
        main_window: tauri::WebviewWindow,
        main_hwnd_raw: isize,
    ) {
        if main_hwnd_raw == 0 {
            return;
        }
        let already_active = CURRENT_STATUS
            .lock()
            .map(|st| st.active)
            .unwrap_or(false);
        if already_active {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("inkstudio-tablet-init".to_string())
            .spawn(move || {
                let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let _lifecycle_guard = TABLET_LIFECYCLE_LOCK.lock();
                    crate::native_engine::log_engine_line(
                        "Starting background tablet input initialization (WinTab / Windows Ink)",
                    );
                    let already_active_now = CURRENT_STATUS
                        .lock()
                        .map(|st| st.active)
                        .unwrap_or(false);
                    if already_active_now {
                        return;
                    }
                    if let Some(reason) = wintab_blocked_reason() {
                        crate::native_engine::log_engine_line(&reason);
                    }
                    let (wt_avail, _, _) = probe_wintab();
                    let (chosen_backend, device_name, max_pressure, wintab_started) = if wt_avail {
                        match start_wintab_thread(main_hwnd_raw, false) {
                            Ok((dev, mp)) => ("wintab".to_string(), dev, mp, true),
                            Err(err) => {
                                crate::native_engine::log_engine_line(&format!(
                                    "WinTab open failed ({err}); falling back to Windows Ink"
                                ));
                                (
                                    "windows-ink".to_string(),
                                    Some("Windows Ink Digitizer".to_string()),
                                    1024,
                                    false,
                                )
                            }
                        }
                    } else {
                        (
                            "windows-ink".to_string(),
                            Some("Windows Ink Digitizer".to_string()),
                            1024,
                            false,
                        )
                    };

                    if let Ok(mut st) = CURRENT_STATUS.lock() {
                        if !st.active {
                            *st = TabletStatus {
                                active: true,
                                backend: chosen_backend.clone(),
                                wintab_available: wt_avail,
                                windows_ink_available: true,
                                device_name: device_name.clone(),
                                max_pressure,
                            };
                        } else {
                            return;
                        }
                    }

                    if !wintab_started {
                        if let Ok(mut slot) = WINTAB_LATE_START.lock() {
                            *slot = Some((
                                tauri::Manager::app_handle(&main_window).clone(),
                                main_hwnd_raw,
                            ));
                        }
                        schedule_wintab_late_start(&[1000, 2000, 4000, 8000, 15000, 30000]);
                    }

                    crate::native_engine::log_engine_line(&format!(
                        "Tablet input ready (backend='{}', wintab_available={}, device={:?})",
                        chosen_backend, wt_avail, device_name
                    ));

                    // Install Win32 subclasses strictly on the UI thread owning `main_hwnd`
                    let hook_gen = SUBCLASS_HOOK_GEN.fetch_add(1, Ordering::SeqCst) + 1;
                    let _ = main_window.run_on_main_thread(move || {
                        if SUBCLASS_HOOK_GEN.load(Ordering::Acquire) != hook_gen {
                            return;
                        }
                        let still_active = CURRENT_STATUS
                            .lock()
                            .map(|st| st.active)
                            .unwrap_or(false);
                        if !still_active {
                            return;
                        }
                        let hwnd = main_hwnd_raw as HWND;
                        if wintab_started {
                            install_wintab_focus_hook(hwnd);
                            // If splash handoff already revealed & focused `main_hwnd` before
                            // WinTab finished initializing, assert WinTab foreground overlap now.
                            unsafe {
                                if !hwnd.is_null()
                                    && IsWindow(hwnd) != 0
                                    && IsWindowVisible(hwnd) != 0
                                    && IsIconic(hwnd) == 0
                                {
                                    notify_window_activated();
                                }
                            }
                        }
                        let _ = install_windows_ink_hooks(hwnd);
                    });
                }));
                if res.is_err() {
                    crate::native_engine::log_engine_line(
                        "Tablet input initialization panicked (continuing with DOM PointerEvents fallback)",
                    );
                }
            });
    }

    #[allow(dead_code)]
    pub fn start_native_only_if_idle(main_hwnd_raw: isize) {
        if main_hwnd_raw == 0 {
            return;
        }
        let _lifecycle_guard = TABLET_LIFECYCLE_LOCK.lock();
        let already_active = CURRENT_STATUS
            .lock()
            .map(|st| st.active)
            .unwrap_or(false);
        if already_active {
            return;
        }
        let (wt_avail, _, _) = probe_wintab();
        let (chosen_backend, device_name, max_pressure) = if wt_avail {
            match start_wintab_thread(main_hwnd_raw, true) {
                Ok((dev, mp)) => {
                    let _ = install_windows_ink_hooks(main_hwnd_raw as HWND);
                    ("wintab".to_string(), dev, mp)
                }
                Err(_) => {
                    let _ = install_windows_ink_hooks(main_hwnd_raw as HWND);
                    (
                        "windows-ink".to_string(),
                        Some("Windows Ink Digitizer".to_string()),
                        1024,
                    )
                }
            }
        } else {
            let _ = install_windows_ink_hooks(main_hwnd_raw as HWND);
            (
                "windows-ink".to_string(),
                Some("Windows Ink Digitizer".to_string()),
                1024,
            )
        };
        if let Ok(mut st) = CURRENT_STATUS.lock() {
            *st = TabletStatus {
                active: true,
                backend: chosen_backend,
                wintab_available: wt_avail,
                windows_ink_available: true,
                device_name,
                max_pressure,
            };
        }
    }

    pub fn get_status() -> TabletStatus {
        if let Ok(st) = CURRENT_STATUS.lock() {
            if st.active {
                return st.clone();
            }
        }
        // `probe_wintab()` arms/disarms `wintab_guard.txt` and loads the driver: serialize it with
        // `start()`/`stop()` so a status poll can never race their guard-file handling.
        let _lifecycle_guard = TABLET_LIFECYCLE_LOCK.lock();
        get_status_locked()
    }

    /// `get_status` body for callers that already hold `TABLET_LIFECYCLE_LOCK`.
    fn get_status_locked() -> TabletStatus {
        if let Ok(st) = CURRENT_STATUS.lock() {
            if st.active {
                return st.clone();
            }
        }
        let (wt_avail, dev, mp) = probe_wintab();
        TabletStatus {
            active: false,
            backend: "none".to_string(),
            wintab_available: wt_avail,
            windows_ink_available: true,
            device_name: dev,
            max_pressure: mp,
        }
    }
}

/// Linux: GDK3 stylus packets from `linux_input` (Wayland `zwp_tablet_v2` or X11 XInput2) go
/// to the engine's first tablet ring with `backend = 1`; the WebKitGTK DOM fallback goes to the
/// second ring with `backend = 2` (pen) and `backend = 4` (touch), as on Windows.
///
/// The native ring is written from the UI main thread only, the DOM ring from IPC threads:
/// each sits behind its own mutex, so neither path waits for the other.
///
/// macOS shares this pipeline: AppKit packets come from `macos_host::input`, DOM packets from
/// WKWebView.
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod linux_impl {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
    use std::sync::LazyLock;

    struct NativeShared {
        tx: Option<ink_engine::TabletRingProducer>,
        hit_test: Option<ink_engine::SharedHitTest>,
        stroke_owned: bool,
        was_hovering_canvas: bool,
        last_contact_phys: Option<(f32, f32)>,
    }

    struct WebviewShared {
        tx: Option<ink_engine::TabletRingProducer>,
        hit_test: Option<ink_engine::SharedHitTest>,
        native_stroke_owned: bool,
        was_hovering_canvas: bool,
        cadence: PacketCadenceEstimator,
        last_ts_ms: f64,
        last_dom_ts_ms: f64,
        last_contact_phys: Option<(f32, f32)>,
        stroke_active: bool,
        stroke_last_ms: f64,
        touch_stroke_owned: bool,
        touch_cadence: PacketCadenceEstimator,
        touch_last_ts_ms: f64,
        touch_last_dom_ts_ms: f64,
        touch_last_contact_phys: Option<(f32, f32)>,
    }

    impl WebviewShared {
        const fn empty() -> Self {
            Self {
                tx: None,
                hit_test: None,
                native_stroke_owned: false,
                was_hovering_canvas: false,
                cadence: PacketCadenceEstimator { samples: [4.0; 16], len: 0, cursor: 0 },
                last_ts_ms: 0.0,
                last_dom_ts_ms: 0.0,
                last_contact_phys: None,
                stroke_active: false,
                stroke_last_ms: 0.0,
                touch_stroke_owned: false,
                touch_cadence: PacketCadenceEstimator { samples: [4.0; 16], len: 0, cursor: 0 },
                touch_last_ts_ms: 0.0,
                touch_last_dom_ts_ms: 0.0,
                touch_last_contact_phys: None,
            }
        }
    }

    static NATIVE: parking_lot::Mutex<NativeShared> = parking_lot::const_mutex(NativeShared {
        tx: None,
        hit_test: None,
        stroke_owned: false,
        was_hovering_canvas: false,
        last_contact_phys: None,
    });
    static WEBVIEW: parking_lot::Mutex<WebviewShared> = parking_lot::const_mutex(WebviewShared::empty());
    static ENGINE_ATTACHED: AtomicBool = AtomicBool::new(false);
    /// `false` after `start_tablet_input(mode = "off")`: GDK stylus packets are left to WebKit.
    static NATIVE_ENABLED: AtomicBool = AtomicBool::new(true);
    static NATIVE_STROKE_ACTIVE: AtomicBool = AtomicBool::new(false);
    static WEBVIEW_STROKE_ACTIVE: AtomicBool = AtomicBool::new(false);
    static LAST_NATIVE_PACKET_MS_BITS: AtomicU64 = AtomicU64::new(0);
    static LAST_NATIVE_CONTACT_MS_BITS: AtomicU64 = AtomicU64::new(0);
    /// Keyboard modifiers as `NativeInputSample::buttons` high bits, kept by `linux_input`.
    static MODIFIER_BITS: AtomicU16 = AtomicU16::new(0);
    /// `"wayland-tablet"`, `"xinput2"` or `"cocoa-tablet"`, set when native input attaches.
    static SESSION_BACKEND: parking_lot::Mutex<&'static str> = parking_lot::const_mutex("none");
    static DEVICE_NAME: LazyLock<parking_lot::Mutex<Option<String>>> =
        LazyLock::new(|| parking_lot::Mutex::new(None));

    fn load_ms(bits: &AtomicU64) -> f64 {
        f64::from_bits(bits.load(Ordering::Relaxed))
    }

    fn sync_webview_contact(eng: &WebviewShared) {
        WEBVIEW_STROKE_ACTIVE.store(eng.stroke_active, Ordering::Release);
    }

    pub fn attach_engine_rings(
        native_tx: ink_engine::TabletRingProducer,
        webview_tx: ink_engine::TabletRingProducer,
        hit_test: ink_engine::SharedHitTest,
    ) {
        {
            let mut n = NATIVE.lock();
            n.tx = Some(native_tx);
            n.hit_test = Some(hit_test.clone());
            n.stroke_owned = false;
            n.was_hovering_canvas = false;
            n.last_contact_phys = None;
        }
        {
            let mut w = WEBVIEW.lock();
            *w = WebviewShared::empty();
            w.tx = Some(webview_tx);
            w.hit_test = Some(hit_test);
            sync_webview_contact(&w);
        }
        NATIVE_STROKE_ACTIVE.store(false, Ordering::Release);
        LAST_NATIVE_PACKET_MS_BITS.store(0, Ordering::Relaxed);
        LAST_NATIVE_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
        ENGINE_ATTACHED.store(true, Ordering::Release);
    }

    pub fn detach_engine_rings() {
        ENGINE_ATTACHED.store(false, Ordering::SeqCst);
        {
            let mut n = NATIVE.lock();
            n.tx = None;
            n.hit_test = None;
            n.stroke_owned = false;
            n.was_hovering_canvas = false;
            n.last_contact_phys = None;
        }
        {
            let mut w = WEBVIEW.lock();
            *w = WebviewShared::empty();
            sync_webview_contact(&w);
        }
        NATIVE_STROKE_ACTIVE.store(false, Ordering::Release);
        LAST_NATIVE_PACKET_MS_BITS.store(0, Ordering::Relaxed);
        LAST_NATIVE_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
        MODIFIER_BITS.store(0, Ordering::Relaxed);
    }

    pub fn set_session_backend(backend: &'static str) {
        *SESSION_BACKEND.lock() = backend;
    }

    pub fn note_stylus_device(name: &str) {
        let mut guard = DEVICE_NAME.lock();
        if guard.as_deref() != Some(name) {
            *guard = Some(name.to_string());
        }
    }

    pub fn set_modifier_bits(bits: u16) {
        MODIFIER_BITS.store(bits, Ordering::Relaxed);
    }

    pub fn native_enabled() -> bool {
        NATIVE_ENABLED.load(Ordering::Relaxed) && ENGINE_ATTACHED.load(Ordering::Acquire)
    }

    pub fn is_stylus_in_contact() -> bool {
        NATIVE_STROKE_ACTIVE.load(Ordering::Acquire) || WEBVIEW_STROKE_ACTIVE.load(Ordering::Acquire)
    }

    /// Routes one GDK stylus sample (`backend = 1`) into the engine. Returns `true` when the
    /// engine owns it (a stroke or a stylus navigation gesture), so GTK must not pass it on.
    pub fn push_native_stylus_sample(sample: ink_engine::NativeInputSample) -> bool {
        if !native_enabled() {
            return false;
        }
        let now_ms = ink_engine::clock::now_ms();
        LAST_NATIVE_PACKET_MS_BITS.store(now_ms.to_bits(), Ordering::Relaxed);
        let mut guard = NATIVE.lock();
        let n = &mut *guard;
        if n.tx.is_none() {
            return false;
        }
        let (ring, owned) = route_and_filter_native_sample(
            sample,
            n.hit_test.as_ref(),
            &mut n.stroke_owned,
            &mut n.was_hovering_canvas,
        );
        match sample.phase {
            1 | 2 if owned => {
                n.last_contact_phys = Some((sample.phys_x, sample.phys_y));
                NATIVE_STROKE_ACTIVE.store(true, Ordering::Release);
                LAST_NATIVE_CONTACT_MS_BITS.store(now_ms.to_bits(), Ordering::Relaxed);
            }
            3 | 4 => {
                n.last_contact_phys = None;
                NATIVE_STROKE_ACTIVE.store(false, Ordering::Release);
            }
            _ => {}
        }
        if let (Some(s), Some(tx)) = (ring, n.tx.as_mut()) {
            tx.push(s);
        }
        owned
    }

    /// Ends a native stroke the GDK stream can no longer finish (focus loss, broken grab):
    /// `phase = 3` at the last contact point, then `phase = 4`. Returns `true` if one was active.
    pub fn cancel_native_stroke() -> bool {
        let mut guard = NATIVE.lock();
        let n = &mut *guard;
        let was_owned = n.stroke_owned;
        let hovering = n.was_hovering_canvas;
        let anchor = n.last_contact_phys.take().unwrap_or((0.0, 0.0));
        n.stroke_owned = false;
        n.was_hovering_canvas = false;
        NATIVE_STROKE_ACTIVE.store(false, Ordering::Release);
        if !was_owned && !hovering {
            return false;
        }
        let now_ms = ink_engine::clock::now_ms();
        let base = ink_engine::NativeInputSample {
            phys_x: anchor.0,
            phys_y: anchor.1,
            pressure: 0.0,
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: now_ms,
            buttons: 0,
            phase: 3,
            backend: 1,
        };
        if let Some(tx) = n.tx.as_mut() {
            if was_owned {
                tx.push(base);
            }
            tx.push(ink_engine::NativeInputSample { phase: 4, timestamp_ms: now_ms + 0.01, ..base });
        }
        was_owned
    }

    pub fn start(
        _window: &tauri::WebviewWindow,
        mode: &str,
        _channel: Channel<InvokeResponseBody>,
    ) -> Result<TabletStatus, String> {
        NATIVE_ENABLED.store(!mode.eq_ignore_ascii_case("off"), Ordering::Relaxed);
        Ok(get_status())
    }

    pub fn stop() {}

    pub fn get_status() -> TabletStatus {
        let backend = *SESSION_BACKEND.lock();
        let active = native_enabled() && backend != "none";
        TabletStatus {
            active,
            backend: if active { backend } else { "none" }.to_string(),
            wintab_available: false,
            windows_ink_available: false,
            device_name: DEVICE_NAME.lock().clone(),
            // zwp_tablet_tool_v2 pressure is 0..65535; GDK normalizes either session to 0..1.
            max_pressure: if matches!(backend, "wayland-tablet" | "cocoa-tablet") { 65535 } else { 1024 },
        }
    }

    /// DOM pen samples from WebKitGTK. GDK packets win whenever they are live: the DOM only
    /// sees pen events the native handler let through, plus hover, which this drops.
    pub fn push_webview_pen_samples(samples: &[WebviewPenSample]) -> bool {
        if !ENGINE_ATTACHED.load(Ordering::Acquire) {
            return false;
        }
        if samples.is_empty() {
            return true;
        }
        let now_ms = ink_engine::clock::now_ms();
        let has_down = samples.iter().any(|s| s.phase == 1);
        let has_move = samples.iter().any(|s| s.phase == 2);
        let has_up = samples.iter().any(|s| s.phase == 3);
        let is_hover_or_leave_only =
            !has_down && !has_move && !has_up && samples.iter().all(|s| s.phase == 0 || s.phase == 4);
        let native_running = NATIVE_ENABLED.load(Ordering::Relaxed);
        let mod_bits = MODIFIER_BITS.load(Ordering::Relaxed);

        let mut guard = WEBVIEW.lock();
        let eng = &mut *guard;
        if eng.tx.is_none() {
            return false;
        }
        let decision = evaluate_webview_pen_arbitration(WebviewArbitrationInput {
            now_ms,
            has_down,
            has_move,
            has_up,
            is_hover_or_leave_only,
            wt_running: native_running,
            wt_stroke_active: NATIVE_STROKE_ACTIVE.load(Ordering::Acquire),
            last_wt_pkt_ms: load_ms(&LAST_NATIVE_PACKET_MS_BITS),
            last_wt_contact_ms: load_ms(&LAST_NATIVE_CONTACT_MS_BITS),
            win32_stroke_active: false,
            win32_contact_ref_ms: 0.0,
            webview_stroke_active: eng.stroke_active,
            webview_stroke_last_ms: eng.stroke_last_ms,
            native_stroke_owned: eng.native_stroke_owned,
        });
        let mut promote_first_move_to_down = match decision {
            WebviewArbitrationDecision::Reject => return false,
            WebviewArbitrationDecision::YieldOrphanedAndReject => {
                let anchor = eng.last_contact_phys.take().unwrap_or((0.0, 0.0));
                if let Some(tx) = eng.tx.as_mut() {
                    tx.push(ink_engine::NativeInputSample {
                        phys_x: anchor.0,
                        phys_y: anchor.1,
                        pressure: 0.0,
                        tilt_x: 0.0,
                        tilt_y: 0.0,
                        twist: 0.0,
                        timestamp_ms: now_ms,
                        buttons: 0,
                        phase: 3,
                        backend: 2,
                    });
                }
                eng.stroke_active = false;
                eng.stroke_last_ms = 0.0;
                eng.native_stroke_owned = false;
                sync_webview_contact(eng);
                return false;
            }
            WebviewArbitrationDecision::Accept { release_stalled_wintab, promote_first_move_to_down, .. } => {
                if release_stalled_wintab {
                    NATIVE_STROKE_ACTIVE.store(false, Ordering::Release);
                    LAST_NATIVE_CONTACT_MS_BITS.store(0, Ordering::Relaxed);
                }
                promote_first_move_to_down
            }
        };

        let dom_ts: Vec<f64> = samples.iter().map(|s| s.timestamp_ms).collect();
        let timestamps =
            assign_webview_burst_timestamps(&dom_ts, now_ms, eng.last_ts_ms, eng.last_dom_ts_ms, &mut eng.cadence);
        if let Some(&final_ts) = timestamps.last() {
            eng.last_ts_ms = final_ts;
        }
        if let Some(last_valid_dom) = dom_ts.iter().rev().copied().find(|t| t.is_finite()) {
            eng.last_dom_ts_ms = last_valid_dom;
        }

        let mut batch = Vec::with_capacity(samples.len());
        for (idx, s) in samples.iter().enumerate() {
            if !s.phys_x.is_finite() || !s.phys_y.is_finite() {
                continue;
            }
            let mut phase = s.phase.min(4);
            if phase == 2 && promote_first_move_to_down {
                phase = 1;
                promote_first_move_to_down = false;
            }
            let (emit_x, emit_y) = match phase {
                1 | 2 => (s.phys_x, s.phys_y),
                3 => eng.last_contact_phys.take().unwrap_or((s.phys_x, s.phys_y)),
                _ => {
                    if phase == 4 {
                        eng.last_contact_phys = None;
                    }
                    (s.phys_x, s.phys_y)
                }
            };
            let pressure = if phase == 1 || phase == 2 {
                if s.pressure.is_finite() && s.pressure > 0.0 {
                    s.pressure.clamp(0.006, 1.0)
                } else {
                    0.006
                }
            } else {
                0.0
            };
            let finite_or_zero = |v: f32| if v.is_finite() { v } else { 0.0 };
            let ns = ink_engine::NativeInputSample {
                phys_x: emit_x,
                phys_y: emit_y,
                pressure,
                tilt_x: finite_or_zero(s.tilt_x).clamp(-90.0, 90.0),
                tilt_y: finite_or_zero(s.tilt_y).clamp(-90.0, 90.0),
                twist: finite_or_zero(s.twist).rem_euclid(360.0),
                timestamp_ms: timestamps[idx],
                buttons: decode_webview_pen_buttons(phase, s.is_eraser) | mod_bits | decode_webview_pen_modifiers(s),
                phase,
                backend: 2,
            };
            let (ring_opt, owned) = route_and_filter_native_sample(
                ns,
                eng.hit_test.as_ref(),
                &mut eng.native_stroke_owned,
                &mut eng.was_hovering_canvas,
            );
            if owned && (phase == 1 || phase == 2) {
                eng.last_contact_phys = Some((emit_x, emit_y));
                eng.stroke_active = true;
                eng.stroke_last_ms = now_ms;
            } else if !eng.native_stroke_owned || phase == 3 || phase == 4 {
                eng.stroke_active = false;
                if phase == 3 || phase == 4 {
                    eng.stroke_last_ms = 0.0;
                    eng.last_contact_phys = None;
                }
            }
            if let Some(filtered) = ring_opt {
                batch.push(filtered);
            }
        }
        sync_webview_contact(eng);
        if !batch.is_empty() {
            if let Some(tx) = eng.tx.as_mut() {
                tx.push_batch(&batch);
            }
        }
        true
    }

    /// DOM single-finger touch samples from WebKitGTK, `backend = 4`. Touch never interrupts a
    /// stylus in contact, but a lift/cancel always finishes a touch stroke already running.
    pub fn push_webview_touch_samples(samples: &[WebviewTouchSample]) -> bool {
        if !ENGINE_ATTACHED.load(Ordering::Acquire) {
            return false;
        }
        if samples.is_empty() {
            return true;
        }
        let stylus_down = is_stylus_in_contact();
        let filtered: Vec<WebviewTouchSample>;
        let effective: &[WebviewTouchSample] = if stylus_down {
            filtered = samples.iter().copied().filter(|s| s.phase == 3 || s.phase == 4).collect();
            if filtered.is_empty() {
                return false;
            }
            &filtered
        } else {
            samples
        };
        let now_ms = ink_engine::clock::now_ms();
        let mod_bits = MODIFIER_BITS.load(Ordering::Relaxed);

        let mut guard = WEBVIEW.lock();
        let eng = &mut *guard;
        if eng.tx.is_none() {
            return false;
        }
        if stylus_down && !eng.touch_stroke_owned {
            return false;
        }
        let dom_ts: Vec<f64> = effective.iter().map(|s| s.timestamp_ms).collect();
        let timestamps = assign_webview_burst_timestamps(
            &dom_ts,
            now_ms,
            eng.touch_last_ts_ms,
            eng.touch_last_dom_ts_ms,
            &mut eng.touch_cadence,
        );
        if let Some(&final_ts) = timestamps.last() {
            eng.touch_last_ts_ms = final_ts;
        }
        if let Some(last_valid_dom) = dom_ts.iter().rev().copied().find(|t| t.is_finite()) {
            eng.touch_last_dom_ts_ms = last_valid_dom;
        }

        let mut batch = Vec::with_capacity(effective.len());
        let mut dummy_hover = false;
        for (idx, s) in effective.iter().enumerate() {
            if !s.phys_x.is_finite() || !s.phys_y.is_finite() {
                continue;
            }
            let phase = s.phase.clamp(1, 4);
            let (emit_x, emit_y) = match phase {
                1 | 2 => (s.phys_x, s.phys_y),
                3 => eng.touch_last_contact_phys.take().unwrap_or((s.phys_x, s.phys_y)),
                _ => {
                    eng.touch_last_contact_phys = None;
                    (s.phys_x, s.phys_y)
                }
            };
            let pressure = if phase == 1 || phase == 2 { normalize_touch_pressure(s.pressure) } else { 0.0 };
            let mut buttons = decode_webview_pen_buttons(phase, s.is_eraser) | mod_bits;
            if s.shift_key {
                buttons |= 0x0100;
            }
            if s.alt_key {
                buttons |= 0x0200;
            }
            if s.ctrl_key {
                buttons |= 0x0800;
            }
            let ns = ink_engine::NativeInputSample {
                phys_x: emit_x,
                phys_y: emit_y,
                pressure,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: timestamps[idx],
                buttons,
                phase,
                backend: 4,
            };
            let (ring_opt, owned) =
                route_and_filter_native_sample(ns, eng.hit_test.as_ref(), &mut eng.touch_stroke_owned, &mut dummy_hover);
            if owned && (phase == 1 || phase == 2) {
                eng.touch_last_contact_phys = Some((emit_x, emit_y));
            } else if phase == 3 || phase == 4 {
                eng.touch_last_contact_phys = None;
            }
            if let Some(filtered) = ring_opt {
                batch.push(filtered);
            }
        }
        if !batch.is_empty() {
            if let Some(tx) = eng.tx.as_mut() {
                tx.push_batch(&batch);
            }
        }
        true
    }
}

#[cfg(target_os = "android")]
mod android_impl {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    static ANDROID_ATTACHED: AtomicBool = AtomicBool::new(false);

    pub fn start(
        _window: &tauri::WebviewWindow,
        _mode: &str,
        _channel: Channel<InvokeResponseBody>,
    ) -> Result<TabletStatus, String> {
        Ok(get_status())
    }

    pub fn stop() {}

    pub fn get_status() -> TabletStatus {
        TabletStatus {
            active: ANDROID_ATTACHED.load(Ordering::Acquire),
            backend: "android-winink".to_string(),
            wintab_available: false,
            windows_ink_available: ANDROID_ATTACHED.load(Ordering::Acquire),
            device_name: Some("Android stylus (MotionEvent)".to_string()),
            max_pressure: 1024,
        }
    }

    pub fn push_webview_pen_samples(samples: &[WebviewPenSample]) -> bool {
        // TASK-204: real Android bridge (was a stub returning false, which
        // discarded every WebView pen sample incl. hover). There is no
        // competing WinTab/Win32 source on Android, so arbitration is
        // minimal: hover(0)/leave(4) always forward (preview); contact
        // (1/2/3) forwards as the fallback path for when the WebView got
        // the pen (Kotlin released it — non-fast-path tools, or activation
        // handoff). Contact samples are stamped with the HOST twist store
        // (PointerEvent.twist is always 0 from Android WebView; the vendor
        // posture stream is the only roll source, exactly like Krita).
        if !ANDROID_ATTACHED.load(Ordering::Acquire) {
            return false;
        }
        if samples.is_empty() {
            return true;
        }
        let now_ms = ink_engine::clock::now_ms();
        let finite_or_zero = |v: f32| if v.is_finite() { v } else { 0.0 };
        let mut pushed = 0usize;
        // TASK-204 proof (throttled): count bridge arrivals by phase.
        static BRIDGE_COUNT: std::sync::atomic::AtomicU64 =
            std::sync::atomic::AtomicU64::new(0);
        let first_phase = samples[0].phase;
        let n = BRIDGE_COUNT.fetch_add(1, Ordering::Relaxed) + 1;
        if n == 1 || n % 120 == 0 {
            crate::native_engine::log_engine_line(&format!(
                "Android webview-pen bridge #{n} first_phase={first_phase} len={}",
                samples.len()
            ));
        }
        // TASK-205: React bridge coords are window/client physical px,
        // but the Android engine viewport is surface-local @0,0 (the JNI
        // path subtracts the cutout origin). Convert the same way here —
        // otherwise bridge hover/contact samples fall outside
        // `contains_phys`, the engine clears the cursor, and the preview
        // never shows even though samples arrive.
        let (origin_x, origin_y) = crate::native_engine::cutout_origin_phys();
        if let Ok(mut guard) = crate::native_engine::ANDROID_WININK_PRODUCER.lock() {
            if let Some(tx) = guard.as_mut() {
                let mut batch: Vec<ink_engine::NativeInputSample> =
                    Vec::with_capacity(samples.len());
                for s in samples {
                    if !s.phys_x.is_finite() || !s.phys_y.is_finite() {
                        continue;
                    }
                    let phase = s.phase.min(4);
                    let pressure = if phase == 1 || phase == 2 {
                        if s.pressure.is_finite() && s.pressure > 0.0 {
                            s.pressure.clamp(0.006, 1.0)
                        } else {
                            0.006
                        }
                    } else {
                        0.0
                    };
                    let ts = if s.timestamp_ms.is_finite() && s.timestamp_ms > 0.0 {
                        s.timestamp_ms
                    } else {
                        now_ms
                    };
                    // Host twist wins over the DOM event's twist (which
                    // Android WebView leaves at 0); fall back to DOM only
                    // before the vendor stream has reported anything.
                    let twist = crate::native_engine::current_sample_twist(ts)
                        .unwrap_or_else(|| finite_or_zero(s.twist).rem_euclid(360.0));
                    let mut buttons: u16 = match phase {
                        1 | 2 => 1,
                        _ => 0,
                    };
                    if s.is_eraser {
                        buttons |= 8;
                    }
                    if s.space_key {
                        buttons |= 0x0200;
                    }
                    if s.ctrl_key {
                        buttons |= 0x0400;
                    }
                    if s.shift_key {
                        buttons |= 0x0800;
                    }
                    if s.alt_key {
                        buttons |= 0x1000;
                    }
                    batch.push(ink_engine::NativeInputSample {
                        phys_x: s.phys_x - origin_x,
                        phys_y: s.phys_y - origin_y,
                        pressure,
                        tilt_x: finite_or_zero(s.tilt_x).clamp(-90.0, 90.0),
                        tilt_y: finite_or_zero(s.tilt_y).clamp(-90.0, 90.0),
                        twist,
                        timestamp_ms: ts,
                        buttons,
                        phase,
                        backend: 2,
                    });
                }
                pushed = batch.len();
                tx.push_batch(&batch);
            }
        }
        pushed > 0
    }

    pub fn push_webview_touch_samples(_samples: &[WebviewTouchSample]) -> bool {
        false
    }

    /// Attach: the android host owns the winink ring itself (SPSC
    /// producers cannot be cloned) and stashes it in
    /// `ANDROID_WININK_PRODUCER`; tablet_input flips its status flag and
    /// the bridge above pushes through that same producer (TASK-204).
    /// Kept separate from the shared signature on purpose.
    pub fn attach_status_only(_hit_test: ink_engine::SharedHitTest) {
        ANDROID_ATTACHED.store(true, Ordering::Release);
    }

    pub fn detach_status_only() {
        ANDROID_ATTACHED.store(false, Ordering::SeqCst);
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "android")))]
#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
mod fallback_impl {
    use super::*;

    pub fn start(
        _window: &tauri::WebviewWindow,
        _mode: &str,
        _channel: Channel<InvokeResponseBody>,
    ) -> Result<TabletStatus, String> {
        Ok(get_status())
    }

    pub fn stop() {}

    pub fn get_status() -> TabletStatus {
        TabletStatus {
            active: false,
            backend: "none".to_string(),
            wintab_available: false,
            windows_ink_available: false,
            device_name: None,
            max_pressure: 1024,
        }
    }

    pub fn push_webview_pen_samples(_samples: &[WebviewPenSample]) -> bool {
        false
    }

    pub fn push_webview_touch_samples(_samples: &[WebviewTouchSample]) -> bool {
        false
    }
}

pub fn start_tablet_input(
    window: &tauri::WebviewWindow,
    mode: &str,
    channel: Channel<InvokeResponseBody>,
) -> Result<TabletStatus, String> {
    #[cfg(target_os = "windows")]
    {
        win_impl::start(window, mode, channel)
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        linux_impl::start(window, mode, channel)
    }
    #[cfg(target_os = "android")]
    {
        android_impl::start(window, mode, channel)
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "android")))]
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        fallback_impl::start(window, mode, channel)
    }
}

pub fn stop_tablet_input() {
    #[cfg(target_os = "windows")]
    win_impl::stop();
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    linux_impl::stop();
    #[cfg(target_os = "android")]
    android_impl::stop();
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "android")))]
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    fallback_impl::stop();
}

pub fn get_tablet_status() -> TabletStatus {
    #[cfg(target_os = "windows")]
    {
        win_impl::get_status()
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        linux_impl::get_status()
    }
    #[cfg(target_os = "android")]
    {
        android_impl::get_status()
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "android")))]
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        fallback_impl::get_status()
    }
}

pub fn push_webview_pen_samples(samples: &[WebviewPenSample]) -> bool {
    #[cfg(target_os = "windows")]
    {
        win_impl::push_webview_pen_samples(samples)
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        linux_impl::push_webview_pen_samples(samples)
    }
    #[cfg(target_os = "android")]
    {
        android_impl::push_webview_pen_samples(samples)
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "android")))]
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        fallback_impl::push_webview_pen_samples(samples)
    }
}

pub fn push_webview_touch_samples(samples: &[WebviewTouchSample]) -> bool {
    #[cfg(target_os = "windows")]
    {
        win_impl::push_webview_touch_samples(samples)
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        linux_impl::push_webview_touch_samples(samples)
    }
    #[cfg(target_os = "android")]
    {
        android_impl::push_webview_touch_samples(samples)
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "android")))]
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        fallback_impl::push_webview_touch_samples(samples)
    }
}

#[cfg(target_os = "android")]
pub fn attach_engine_rings_android(hit_test: ink_engine::SharedHitTest) {
    android_impl::attach_status_only(hit_test);
}

#[cfg(target_os = "android")]
pub fn detach_engine_rings_android() {
    android_impl::detach_status_only();
}

#[cfg(target_os = "linux")]
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn attach_engine_rings(
    native_tx: ink_engine::TabletRingProducer,
    webview_tx: ink_engine::TabletRingProducer,
    hit_test: ink_engine::SharedHitTest,
) {
    linux_impl::attach_engine_rings(native_tx, webview_tx, hit_test);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn detach_engine_rings() {
    linux_impl::detach_engine_rings();
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub use linux_impl::{
    cancel_native_stroke, is_stylus_in_contact, note_stylus_device,
    push_native_stylus_sample, set_modifier_bits, set_session_backend,
};

#[cfg(target_os = "macos")]
pub use linux_impl::native_enabled;

#[cfg(target_os = "windows")]
pub fn attach_engine_rings(
    wintab_tx: ink_engine::TabletRingProducer,
    winink_tx: ink_engine::TabletRingProducer,
    hit_test: ink_engine::SharedHitTest,
) {
    win_impl::attach_engine_rings(wintab_tx, winink_tx, hit_test);
}

#[cfg(target_os = "windows")]
pub fn detach_engine_rings() {
    win_impl::detach_engine_rings();
}

#[cfg(target_os = "windows")]
pub fn start_native_only_if_idle_async(
    main_window: tauri::WebviewWindow,
    main_hwnd_raw: isize,
) {
    win_impl::start_native_only_if_idle_async(main_window, main_hwnd_raw);
}

#[cfg(target_os = "windows")]
#[allow(dead_code)]
pub fn start_native_only_if_idle(main_hwnd_raw: isize) {
    win_impl::start_native_only_if_idle(main_hwnd_raw);
}

#[cfg(target_os = "windows")]
#[allow(dead_code)]
pub fn last_stylus_activity_ms() -> f64 {
    win_impl::last_stylus_activity_ms()
}

#[cfg(target_os = "windows")]
#[allow(dead_code)]
pub fn last_wintab_activity_ms() -> f64 {
    win_impl::last_wintab_activity_ms()
}

#[cfg(target_os = "windows")]
pub fn is_stylus_in_contact() -> bool {
    win_impl::is_stylus_in_contact()
}

#[cfg(target_os = "windows")]
#[allow(dead_code)]
pub fn is_wintab_in_proximity() -> bool {
    win_impl::is_wintab_in_proximity()
}

#[cfg(target_os = "windows")]
pub fn is_wintab_feeding_hover_recently() -> bool {
    win_impl::is_wintab_feeding_hover_recently()
}

#[cfg(target_os = "windows")]
pub fn is_wintab_in_proximity_recently() -> bool {
    win_impl::is_wintab_in_proximity_recently()
}

#[cfg(target_os = "windows")]
pub fn is_stylus_recently_active(window_ms: f64) -> bool {
    win_impl::is_stylus_recently_active(window_ms)
}

#[cfg(target_os = "windows")]
pub fn is_native_win32_ink_active_recently() -> bool {
    win_impl::is_native_win32_ink_active_recently()
}

#[cfg(target_os = "windows")]
pub fn try_release_stale_stylus_contact_nonblocking() -> bool {
    win_impl::try_release_stale_stylus_contact_nonblocking()
}

#[cfg(target_os = "windows")]
pub fn note_canvas_click_for_wintab() {
    win_impl::note_canvas_click_for_wintab();
}

#[cfg(target_os = "windows")]
pub fn notify_display_metrics_changed() {
    win_impl::notify_display_metrics_changed();
}

#[cfg(target_os = "windows")]
pub fn notify_window_activated() {
    win_impl::notify_window_activated();
}

#[cfg(target_os = "windows")]
pub fn notify_devices_changed() {
    win_impl::notify_devices_changed();
}

#[cfg(target_os = "windows")]
pub fn notify_window_deactivated() {
    win_impl::notify_window_deactivated();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pack_tablet_samples_binary_layout() {
        let s = TabletSample {
            client_x: 123.5,
            client_y: 456.25,
            pressure: 0.75,
            tilt_x: -15.0,
            tilt_y: 30.0,
            twist: 90.0,
            timestamp_ms: 123456.789,
            buttons: 9,
            phase: 2,
            backend: 1,
        };
        let buf = pack_tablet_samples(&[s]);
        assert_eq!(buf.len(), 4 + SAMPLE_WIRE_BYTES);
        assert_eq!(u32::from_le_bytes(buf[0..4].try_into().unwrap()), 1);
        assert_eq!(f32::from_le_bytes(buf[4..8].try_into().unwrap()), 123.5);
        assert_eq!(f32::from_le_bytes(buf[8..12].try_into().unwrap()), 456.25);
        assert_eq!(f32::from_le_bytes(buf[12..16].try_into().unwrap()), 0.75);
        assert_eq!(f32::from_le_bytes(buf[16..20].try_into().unwrap()), -15.0);
        assert_eq!(f32::from_le_bytes(buf[20..24].try_into().unwrap()), 30.0);
        assert_eq!(f32::from_le_bytes(buf[24..28].try_into().unwrap()), 90.0);
        assert_eq!(
            f64::from_le_bytes(buf[28..36].try_into().unwrap()),
            123456.789
        );
        assert_eq!(u16::from_le_bytes(buf[36..38].try_into().unwrap()), 9);
        assert_eq!(buf[38], 2);
        assert_eq!(buf[39], 1);
    }

    #[test]
    fn test_ink_state_machine_ignores_child_hwnd_leave_during_active_contact() {
        let mut sm = InkStateMachine::default();
        let main_hwnd: isize = 1000;
        let child_hwnd: isize = 2000;
        let pid: u32 = 42;

        // 1. Pen down on child HWND
        let d1 = sm
            .process_message(child_hwnd, main_hwnd, pid, 1, 100, true)
            .expect("pen down should emit");
        assert_eq!(d1.emit_phase, 1);

        // 2. Duplicate pen down on main HWND with same frameId is dropped
        assert!(sm
            .process_message(main_hwnd, main_hwnd, pid, 1, 100, true)
            .is_none());

        // 3. Normal drag update
        let d2 = sm
            .process_message(child_hwnd, main_hwnd, pid, 2, 101, true)
            .expect("drag should emit");
        assert_eq!(d2.emit_phase, 2);

        // 4. Spurious WM_POINTERLEAVE from child HWND while INCONTACT is still set -> dropped
        assert!(sm
            .process_message(child_hwnd, main_hwnd, pid, 4, 101, true)
            .is_none());

        // 5. Spurious WM_POINTERLEAVE from child HWND transition even with INCONTACT=false -> dropped
        assert!(sm
            .process_message(child_hwnd, main_hwnd, pid, 4, 102, false)
            .is_none());

        // 6. Out-of-order older frame from parent HWND -> dropped
        assert!(sm
            .process_message(main_hwnd, main_hwnd, pid, 2, 100, true)
            .is_none());

        // 7. Subsequent drag continues uninterrupted
        let d3 = sm
            .process_message(main_hwnd, main_hwnd, pid, 2, 103, true)
            .expect("subsequent drag should continue");
        assert_eq!(d3.emit_phase, 2);

        // 8. Single !in_contact update glitch does not end stroke
        assert!(sm
            .process_message(main_hwnd, main_hwnd, pid, 2, 104, false)
            .is_none());

        // 9. Recovery frame with in_contact=true resets streak and keeps stroke alive
        let d4 = sm
            .process_message(main_hwnd, main_hwnd, pid, 2, 105, true)
            .expect("recovery drag should emit");
        assert_eq!(d4.emit_phase, 2);

        // 10. Genuine WM_POINTERUP with in_contact=false cleanly ends stroke
        let d5 = sm
            .process_message(child_hwnd, main_hwnd, pid, 3, 106, false)
            .expect("genuine pen up should emit");
        assert_eq!(d5.emit_phase, 3);

        // 11. Duplicate WM_POINTERUP from main HWND is dropped
        assert!(sm
            .process_message(main_hwnd, main_hwnd, pid, 3, 106, false)
            .is_none());

        // 12. Consecutive !in_contact updates without WM_POINTERUP cleanly end stroke on 2nd frame
        let d6 = sm
            .process_message(main_hwnd, main_hwnd, pid, 1, 200, true)
            .expect("second stroke down");
        assert_eq!(d6.emit_phase, 1);
        assert!(sm
            .process_message(main_hwnd, main_hwnd, pid, 2, 201, false)
            .is_none());
        let d7 = sm
            .process_message(main_hwnd, main_hwnd, pid, 2, 202, false)
            .expect("second consecutive !in_contact frame ends stroke");
        assert_eq!(d7.emit_phase, 3);
    }

    #[test]
    fn test_ink_state_machine_ends_stroke_on_main_hwnd_leave_and_window_deactivation() {
        let mut sm = InkStateMachine::default();
        let main_hwnd: isize = 1000;
        let child_hwnd: isize = 2000;
        let pid: u32 = 77;

        // 1. Start stroke on child HWND
        let d1 = sm
            .process_message(child_hwnd, main_hwnd, pid, 1, 10, true)
            .expect("pen down should emit");
        assert_eq!(d1.emit_phase, 1);

        // 2. Single WM_POINTERLEAVE on main_hwnd while !in_contact MUST end stroke immediately
        //    (Windows only delivers one leave when stylus exits the app window).
        let leave_end = sm
            .process_message(main_hwnd, main_hwnd, pid, 4, 11, false)
            .expect("main HWND leave with !in_contact must emit phase=3 immediately");
        assert_eq!(leave_end.emit_phase, 3);

        // 3. Subsequent pen down starts a brand-new stroke cleanly (phase=1, not stuck as phase=2)
        let d2 = sm
            .process_message(main_hwnd, main_hwnd, pid, 1, 20, true)
            .expect("next pen down should emit phase=1");
        assert_eq!(d2.emit_phase, 1);

        // 4. Window deactivation force_end_all_active clears stuck contact so next down emits phase=1
        assert!(sm.force_end_all_active());
        assert!(!sm.force_end_all_active());

        let d3 = sm
            .process_message(main_hwnd, main_hwnd, pid, 1, 25, true)
            .expect("pen down after deactivation reset must emit phase=1");
        assert_eq!(d3.emit_phase, 1);
    }

    #[test]
    fn test_wintab_contact_debounces_single_packet_pressure_dip() {
        let mut wt = WintabContactState::default();

        // 1. Light pen down (e.g. 4 / 8192 = 0.000488, previously dropped by > 0.001 check!)
        let (p1, pr1, down1) = wt.step(false, 0.0005, false, 100.0).unwrap();
        assert_eq!(p1, 1);
        assert!(down1);
        assert!(pr1 >= 0.006);

        // 2. Normal drag
        let (p2, pr2, down2) = wt.step(false, 0.35, true, 104.0).unwrap();
        assert_eq!(p2, 2);
        assert!(down2);
        assert!((pr2 - 0.35).abs() < 1e-5);

        // 3. Single-packet zero-pressure micro-dip while still in proximity -> held silently
        //    (does NOT end stroke AND does NOT emit post-lift hover coordinates into the stroke!)
        assert!(wt.step(false, 0.0, false, 108.0).is_none());
        assert!(wt.was_down);

        // 4. Next packet recovers light pressure -> continues seamlessly as phase=2
        let (p4, pr4, down4) = wt.step(false, 0.02, false, 112.0).unwrap();
        assert_eq!(p4, 2);
        assert!(down4);
        assert!((pr4 - 0.02).abs() < 1e-5);

        // 5. Genuine lift: 1st zero-pressure packet is suppressed (no hover hook),
        //    2nd consecutive zero-pressure packet cleanly emits phase=3
        assert!(wt.step(false, 0.0, false, 116.0).is_none());
        let (p6, pr6, down6) = wt.step(false, 0.0, false, 120.0).unwrap();
        assert_eq!(p6, 3);
        assert!(!down6);
        assert_eq!(pr6, 0.0);

        // 6. Hover packets stay phase=0
        let (p7, pr7, down7) = wt.step(false, 0.0, false, 124.0).unwrap();
        assert_eq!(p7, 0);
        assert!(!down7);
        assert_eq!(pr7, 0.0);
    }

    #[test]
    fn test_wintab_coord_mapper_handles_negative_out_ext_y_without_offscreen_y() {
        // WinTab 1.4 spec: lcOutExtY = -vh * 16 flips Y so pk_y spans [0, +vh * 16] (positive).
        // Previously dividing positive pk_y by negative out_ext_y yielded negative off-screen sy!
        let mut mapper = WintabCoordMapper::default();
        let (sx, sy) = mapper.map_to_screen(
            1280 * 16 + 8, // 1280.5px
            400 * 16 + 4,  // 400.25px (positive!)
            0,
            0,
            2560 * 16,
            -1600 * 16, // negative lcOutExtY
            0,
            0,
            2560,
            1600,
            Some((1280, 400)),
        );
        assert!((sx - 1280.5).abs() < 1e-4, "expected 1280.5, got {}", sx);
        assert!((sy - 400.25).abs() < 1e-4, "expected +400.25 (not -400.25!), got {}", sy);
        assert_eq!(mapper.locked_mode(), Some(WintabYMode::StandardPos));

        // Subsequent history samples without cursor_pos preserve exact sub-pixel coordinates
        let (sx2, sy2) = mapper.map_to_screen(
            640 * 16 + 12,
            1200 * 16 + 8,
            0,
            0,
            2560 * 16,
            -1600 * 16,
            0,
            0,
            2560,
            1600,
            None,
        );
        assert!((sx2 - 640.75).abs() < 1e-4);
        assert!((sy2 - 1200.5).abs() < 1e-4);

        // Driver that outputs bottom-up pk_y despite negative lcOutExtY auto-calibrates to FlippedPos
        let mut flipped = WintabCoordMapper::default();
        let (_, sy_f) = flipped.map_to_screen(
            500 * 16,
            1300 * 16, // bottom-up value for screen y=300 on 1600px tall screen
            0,
            0,
            2560 * 16,
            -1600 * 16,
            0,
            0,
            2560,
            1600,
            Some((500, 300)),
        );
        assert!((sy_f - 300.0).abs() < 1e-4);
        assert_eq!(flipped.locked_mode(), Some(WintabYMode::FlippedPos));

        // Driver that outputs signed-negative pk_y in [-H, 0] auto-calibrates to SignedNeg
        let mut neg = WintabCoordMapper::default();
        let (_, sy_n) = neg.map_to_screen(
            500 * 16,
            -300 * 16,
            0,
            0,
            2560 * 16,
            -1600 * 16,
            0,
            0,
            2560,
            1600,
            Some((500, 300)),
        );
        assert!((sy_n - 300.0).abs() < 1e-4);
        assert_eq!(neg.locked_mode(), Some(WintabYMode::SignedNeg));

        // Once orientation is locked, fast manga flicks (e.g. 90px ahead of lagged Win32 GetCursorPos)
        // must preserve exact sub-pixel WinTab coordinates instead of snapping back to integer cursor_pos!
        let (sx_fast, sy_fast) = mapper.map_to_screen(
            1370 * 16 + 8, // 1370.5px (90.5px ahead of lagged cursor_x=1280)
            460 * 16 + 4,  // 460.25px (60.25px ahead of lagged cursor_y=400)
            0,
            0,
            2560 * 16,
            -1600 * 16,
            0,
            0,
            2560,
            1600,
            Some((1280, 400)),
        );
        assert!((sx_fast - 1370.5).abs() < 1e-4, "fast flick snapped back to cursor: {}", sx_fast);
        assert!((sy_fast - 460.25).abs() < 1e-4, "fast flick snapped back to cursor: {}", sy_fast);
    }

    #[test]
    fn test_coalesced_pointerdown_assigns_phase_1_to_first_in_contact_sample() {
        // 1. All 3 coalesced WM_POINTERDOWN samples are in contact -> oldest gets phase=1, later get phase=2
        let mut emitted_down = false;
        let in_contact_flags = [true, true, true];
        let phases: Vec<u8> = in_contact_flags
            .iter()
            .enumerate()
            .map(|(i, &ic)| {
                assign_coalesced_ink_sample_phase(
                    1,
                    ic,
                    i + 1 == in_contact_flags.len(),
                    &mut emitted_down,
                )
            })
            .collect();
        assert_eq!(
            phases,
            vec![1, 2, 2],
            "first in-contact sample must receive phase=1, never phase=2 before phase=1"
        );

        // 2. Leading hover sample before pen touches down -> [0, 1, 2]
        let mut emitted_down = false;
        let flags_with_hover = [false, true, true];
        let phases_hover: Vec<u8> = flags_with_hover
            .iter()
            .enumerate()
            .map(|(i, &ic)| {
                assign_coalesced_ink_sample_phase(
                    1,
                    ic,
                    i + 1 == flags_with_hover.len(),
                    &mut emitted_down,
                )
            })
            .collect();
        assert_eq!(phases_hover, vec![0, 1, 2]);

        // 3. Edge case: WM_POINTERDOWN without INCONTACT bit set -> newest still gets phase=1
        let mut emitted_down = false;
        let no_contact = [false, false];
        let phases_fallback: Vec<u8> = no_contact
            .iter()
            .enumerate()
            .map(|(i, &ic)| {
                assign_coalesced_ink_sample_phase(
                    1,
                    ic,
                    i + 1 == no_contact.len(),
                    &mut emitted_down,
                )
            })
            .collect();
        assert_eq!(phases_fallback, vec![0, 1]);

        // 4. Coalesced WM_POINTERUP with trailing drag points before lift -> [2, 2, 3]
        let mut emitted_down = false;
        let up_flags = [true, true, false];
        let phases_up: Vec<u8> = up_flags
            .iter()
            .enumerate()
            .map(|(i, &ic)| {
                assign_coalesced_ink_sample_phase(
                    3,
                    ic,
                    i + 1 == up_flags.len(),
                    &mut emitted_down,
                )
            })
            .collect();
        assert_eq!(phases_up, vec![2, 2, 3]);
    }

    #[test]
    fn test_non_canvas_hover_does_not_wake_render_ring() {
        let ht = ink_engine::SharedHitTest::new();
        ht.set_visible(true);
        ht.set_viewport(ink_engine::ViewportRect {
            x_px: 200,
            y_px: 80,
            width_px: 1000,
            height_px: 700,
            dpr: 1.0,
        });
        // Occluded floating brush pill inside viewport
        ht.set_occluded_rects(vec![ink_engine::UiRect {
            x: 212.0,
            y: 280.0,
            width: 48.0,
            height: 260.0,
        }]);
        ht.set_policy(ink_engine::InteractionPolicy::default());

        let mk_hover = |x: f32, y: f32, ts: f64| ink_engine::NativeInputSample {
            phys_x: x,
            phys_y: y,
            pressure: 0.0,
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: ts,
            buttons: 0,
            phase: 0,
            backend: 1,
        };

        let mut native_owned = false;
        let mut was_hovering = false;

        // 1. Hovering outside canvas (left sidebar) NEVER pushes to render ring
        for i in 0..20 {
            let (ring_opt, owned) = route_and_filter_native_sample(
                mk_hover(50.0, 200.0 + i as f32, i as f64 * 4.0),
                Some(&ht),
                &mut native_owned,
                &mut was_hovering,
            );
            assert!(ring_opt.is_none(), "sidebar hover must not wake render ring");
            assert!(!owned);
            assert!(!was_hovering);
        }

        // 2. Entering unoccluded canvas pushes hover sample & suppresses JS flood
        let (ring_in, owned_in) = route_and_filter_native_sample(
            mk_hover(600.0, 400.0, 100.0),
            Some(&ht),
            &mut native_owned,
            &mut was_hovering,
        );
        assert_eq!(ring_in.map(|s| s.phase), Some(0));
        assert!(owned_in);
        assert!(was_hovering);

        // 3. Moving over occluded FloatingBrushPill emits ONE phase=4 leave transition,
        //    then ZERO subsequent wakeups while hovering the pill
        let (ring_leave_pill, owned_pill) = route_and_filter_native_sample(
            mk_hover(230.0, 350.0, 104.0),
            Some(&ht),
            &mut native_owned,
            &mut was_hovering,
        );
        assert_eq!(ring_leave_pill.map(|s| s.phase), Some(4));
        assert!(!owned_pill);
        assert!(!was_hovering);

        for i in 0..10 {
            let (ring_opt, _) = route_and_filter_native_sample(
                mk_hover(232.0, 355.0 + i as f32, 108.0 + i as f64 * 4.0),
                Some(&ht),
                &mut native_owned,
                &mut was_hovering,
            );
            assert!(ring_opt.is_none(), "occluded UI hover must not wake render ring");
        }

        // 4. Re-enter canvas, then exit to sidebar -> exactly ONE phase=4 leave transition
        let (ring_reenter, _) = route_and_filter_native_sample(
            mk_hover(500.0, 300.0, 200.0),
            Some(&ht),
            &mut native_owned,
            &mut was_hovering,
        );
        assert_eq!(ring_reenter.map(|s| s.phase), Some(0));
        assert!(was_hovering);

        let (ring_exit, _) = route_and_filter_native_sample(
            mk_hover(40.0, 300.0, 204.0),
            Some(&ht),
            &mut native_owned,
            &mut was_hovering,
        );
        assert_eq!(ring_exit.map(|s| s.phase), Some(4));
        assert!(!was_hovering);

        let (ring_outside_again, _) = route_and_filter_native_sample(
            mk_hover(30.0, 300.0, 208.0),
            Some(&ht),
            &mut native_owned,
            &mut was_hovering,
        );
        assert!(ring_outside_again.is_none());
    }

    #[test]
    fn test_ink_state_machine_carries_perf_and_frame_cutoff_into_pointer_up() {
        let mut sm = InkStateMachine::default();
        let main_hwnd: isize = 1000;
        let pid: u32 = 99;

        let d1 = sm.process_message(main_hwnd, main_hwnd, pid, 1, 50, true).unwrap();
        assert_eq!(d1.emit_phase, 1);
        sm.record_emitted(pid, 1, 1000, 10.0);

        let d2 = sm.process_message(main_hwnd, main_hwnd, pid, 2, 51, true).unwrap();
        assert_eq!(d2.emit_phase, 2);
        assert_eq!(d2.prev_perf_cutoff, 1000);
        assert_eq!(d2.prev_frame_id, 50);
        sm.record_emitted(pid, 2, 2000, 14.0);

        // WM_POINTERUP MUST receive prior perf & frame cutoffs so overlapping coalesced history
        // samples from frame 51 are never replayed backward at the end of the stroke!
        let d3 = sm.process_message(main_hwnd, main_hwnd, pid, 3, 52, false).unwrap();
        assert_eq!(d3.emit_phase, 3);
        assert_eq!(d3.prev_perf_cutoff, 2000);
        assert_eq!(d3.prev_frame_id, 51);
    }

    #[test]
    fn test_packet_cadence_estimator_eliminates_half_ms_velocity_spikes() {
        let mut cadence = PacketCadenceEstimator::default();
        let mut ts = Vec::new();

        // Warm up with a 250 Hz (4 ms) burst
        assign_wintab_burst_timestamps_into(&[1000, 1004, 1008, 1012], 512.0, 0.0, &mut cadence, &mut ts);
        assert_eq!(ts.len(), 4);
        assert!((cadence.median_ms() - 4.0).abs() < 1e-6);
        for w in ts.windows(2) {
            let dt = w[1] - w[0];
            assert!((dt - 4.0).abs() < 0.01, "expected 4ms spacing, got {dt}");
        }

        // Tied integer pk_time in middle of burst: [1016, 1016, 1024] -> smooth 4ms intervals, never 0.5ms!
        let prev = *ts.last().unwrap();
        assign_wintab_burst_timestamps_into(&[1016, 1016, 1024], 524.0, prev, &mut cadence, &mut ts);
        assert_eq!(ts.len(), 3);
        let mut last = prev;
        for &t in &ts {
            let dt = t - last;
            assert!(dt >= 2.0, "tied pk_time produced velocity spike dt={dt}ms");
            last = t;
        }

        // All-tied burst arriving on top of previous timestamp -> advances by median cadence (~4ms), never +0.5ms!
        assign_wintab_burst_timestamps_into(&[1024, 1024, 1024], last, last, &mut cadence, &mut ts);
        assert_eq!(ts.len(), 3);
        for &t in &ts {
            let dt = t - last;
            assert!(
                (dt - 4.0).abs() < 0.5,
                "all-tied burst should space by median cadence (~4ms), got dt={dt}ms"
            );
            last = t;
        }
    }

    #[test]
    fn test_wintab_burst_mode_eliminates_center_screen_recoil_hook() {
        // Bottom-up FlippedPos driver on 2560x1600 display, stroke begins right near vertical
        // center (y = 810, within 6% of mid_y = 800 so orientation does not permanently lock yet).
        let mut mapper = WintabCoordMapper::default();
        let pk_xs = [1200 * 16, 1210 * 16, 1220 * 16, 1230 * 16];
        // Bottom-up pk_y values corresponding to screen y = [800, 804, 808, 812]
        let pk_ys = [(1600 - 800) * 16, (1600 - 804) * 16, (1600 - 808) * 16, (1600 - 812) * 16];
        // Lagged cursor_pos near newest packet (screen y = 812)
        let cursor_pos = Some((1225, 812));

        let burst_mode = mapper.resolve_burst_mode(
            pk_xs[3],
            pk_ys[3],
            0,
            0,
            2560 * 16,
            -1600 * 16,
            0,
            0,
            2560,
            1600,
            cursor_pos,
        );
        assert_eq!(burst_mode, WintabYMode::FlippedPos);

        let mut mapped_ys = Vec::new();
        for i in 0..4 {
            let pkt_cursor = if i == 3 { cursor_pos } else { None };
            let (_, sy) = mapper.map_to_screen_with_mode(
                burst_mode,
                pk_xs[i],
                pk_ys[i],
                0,
                0,
                2560 * 16,
                -1600 * 16,
                0,
                0,
                2560,
                1600,
                pkt_cursor,
            );
            mapped_ys.push(sy);
        }
        // Every packet in the burst must smoothly ascend 800 -> 804 -> 808 -> 812 with ZERO recoil hook!
        assert!((mapped_ys[0] - 800.0).abs() < 1e-4);
        assert!((mapped_ys[1] - 804.0).abs() < 1e-4);
        assert!((mapped_ys[2] - 808.0).abs() < 1e-4);
        assert!((mapped_ys[3] - 812.0).abs() < 1e-4);

        // Display change reset clears locked orientation cleanly
        let _ = mapper.resolve_burst_mode(
            500 * 16,
            1300 * 16,
            0,
            0,
            2560 * 16,
            -1600 * 16,
            0,
            0,
            2560,
            1600,
            Some((500, 300)),
        );
        assert_eq!(mapper.locked_mode(), Some(WintabYMode::FlippedPos));
        mapper.reset();
        assert_eq!(mapper.locked_mode(), None);
    }

    #[test]
    fn test_wintab_inverted_eraser_checks_negative_altitude_and_tps_invert() {
        assert!(!wintab_is_inverted_eraser(0, 450));
        assert!(wintab_is_inverted_eraser(0x0010, 450)); // TPS_INVERT
        assert!(wintab_is_inverted_eraser(0, -300)); // Negative or_altitude
        assert!(wintab_is_inverted_eraser(0x0010, -300)); // Both
    }

    #[test]
    fn test_wintab_contact_zero_packet_clean_lift_timeout() {
        let mut wt = WintabContactState::default();
        assert_eq!(wt.step(false, 0.4, true, 100.0).unwrap().0, 1);
        assert!(!wt.is_debouncing_lift());

        // Single zero-pressure lift packet followed by ZERO hover packets:
        assert!(wt.step(false, 0.0, false, 104.0).is_none());
        assert!(wt.is_debouncing_lift());
        assert!(wt.poll_timeout(110.0).is_none()); // Only 6ms elapsed

        // At >= 12ms after lift packet, timeout timer cleanly emits phase=3!
        let (phase, p, down) = wt.poll_timeout(117.0).expect("lift timeout must emit phase=3");
        assert_eq!(phase, 3);
        assert_eq!(p, 0.0);
        assert!(!down);
        assert!(!wt.was_down);
        assert!(!wt.is_debouncing_lift());
    }

    #[test]
    fn test_winink_pressure_removes_non_pressure_jump_and_anchors_pen_up() {
        // 1. Non-pressure stylus: consistent 0.5 from phase 1 onward (no 0.006 -> 0.5 jump!)
        let mut last_p = None;
        let p1 = resolve_ink_pressure(false, 0, true, &mut last_p, false);
        let p2 = resolve_ink_pressure(false, 0, true, &mut last_p, false);
        assert_eq!(p1, 0.5);
        assert_eq!(p2, 0.5);

        // 2. Pressure-capable digitizer omitting PEN_MASK_PRESSURE mid-stroke holds previous real pressure!
        let mut last_p2 = None;
        let p_down = resolve_ink_pressure(true, 128, true, &mut last_p2, true);
        assert!((p_down - 0.125).abs() < 1e-4);
        let p_drop = resolve_ink_pressure(false, 0, true, &mut last_p2, true);
        assert!((p_drop - p_down).abs() < 1e-6, "mid-stroke missing mask must hold prior pressure");

        // 3. InkStateMachine anchors pen-up and focus-loss deactivation at last contact position
        let mut sm = InkStateMachine::default();
        let _ = sm.process_message(100, 100, 7, 1, 1, true).unwrap();
        sm.update_contact_anchor(7, (420.5, 310.25));
        assert_eq!(sm.take_contact_anchor(7), Some((420.5, 310.25)));

        // Focus loss deactivation returns last contact anchor instead of (0, 0)
        let _ = sm.process_message(100, 100, 7, 1, 2, true).unwrap();
        sm.update_contact_anchor(7, (512.0, 256.0));
        let forced = sm.force_end_all_active_with_anchor();
        assert_eq!(forced, Some(Some((512.0, 256.0))));
    }

    #[test]
    fn test_wintab_decode_buttons_never_emits_spurious_barrel_or_no_tilt_eraser() {
        // Normal contact: only tip bit (1), never barrel bits (2 | 4) that could trigger Pan/Hand
        assert_eq!(decode_wintab_buttons(true, 0, 450, true), 1);
        assert_eq!(decode_wintab_buttons(false, 0, 450, true), 0);
        // Non-tilt tablets (has_altitude_axis == false) with junk negative or_altitude must NOT trigger eraser!
        assert_eq!(decode_wintab_buttons(true, 0, -1, false), 1);
        // Genuine inverted eraser via TPS_INVERT or real negative altitude on tilt-capable tablet:
        assert_eq!(decode_wintab_buttons(true, 0x0010, 450, true), 1 | 8);
        assert_eq!(decode_wintab_buttons(true, 0, -300, true), 1 | 8);
    }

    #[test]
    fn test_wintab_packet_layout_decodes_full_non_tilt_and_context_masks() {
        // 1. Full mask (with PK_ORIENTATION): stride == 40 bytes
        let full_mask = WT_PK_STATUS
            | WT_PK_TIME
            | WT_PK_CURSOR
            | WT_PK_BUTTONS
            | WT_PK_X
            | WT_PK_Y
            | WT_PK_NORMAL_PRESSURE
            | WT_PK_ORIENTATION;
        let full = WintabPacketLayout::from_mask(full_mask).expect("full mask must parse");
        assert_eq!(full.stride, 40);
        assert_eq!(full.off_orientation, Some(28));

        let mut raw_full = vec![0u8; full.stride];
        raw_full[0..4].copy_from_slice(&0x0010u32.to_ne_bytes()); // pk_status
        raw_full[4..8].copy_from_slice(&12345u32.to_ne_bytes()); // pk_time
        raw_full[8..12].copy_from_slice(&2u32.to_ne_bytes()); // pk_cursor
        raw_full[12..16].copy_from_slice(&1u32.to_ne_bytes()); // pk_buttons
        raw_full[16..20].copy_from_slice(&6400i32.to_ne_bytes()); // pk_x
        raw_full[20..24].copy_from_slice(&3200i32.to_ne_bytes()); // pk_y
        raw_full[24..28].copy_from_slice(&4096u32.to_ne_bytes()); // pk_normal_pressure
        raw_full[28..32].copy_from_slice(&900i32.to_ne_bytes()); // or_azimuth
        raw_full[32..36].copy_from_slice(&600i32.to_ne_bytes()); // or_altitude
        raw_full[36..40].copy_from_slice(&45i32.to_ne_bytes()); // or_twist
        let dec_full = full.decode_packet(&raw_full).unwrap();
        assert_eq!(dec_full.pk_status, 0x0010);
        assert_eq!(dec_full.pk_time, 12345);
        assert_eq!(dec_full.pk_cursor, 2);
        assert_eq!(dec_full.pk_buttons, 1);
        assert_eq!(dec_full.pk_x, 6400);
        assert_eq!(dec_full.pk_y, 3200);
        assert_eq!(dec_full.pk_normal_pressure, 4096);
        assert_eq!(dec_full.or_azimuth, 900);
        assert_eq!(dec_full.or_altitude, 600);
        assert_eq!(dec_full.or_twist, 45);

        // 2. Non-tilt tablet mask (driver strips PK_ORIENTATION): must succeed with stride == 28!
        let no_tilt_mask = full_mask & !WT_PK_ORIENTATION;
        let no_tilt = WintabPacketLayout::from_mask(no_tilt_mask).expect("non-tilt mask must parse");
        assert_eq!(no_tilt.stride, 28);
        assert_eq!(no_tilt.off_orientation, None);
        let dec_nt = no_tilt.decode_packet(&raw_full[..28]).unwrap();
        assert_eq!(dec_nt.pk_x, 6400);
        assert_eq!(dec_nt.pk_y, 3200);
        assert_eq!(dec_nt.pk_normal_pressure, 4096);
        assert_eq!((dec_nt.or_azimuth, dec_nt.or_altitude, dec_nt.or_twist), (0, 0, 0));

        // 3. Driver enforcing PK_CONTEXT aligns to pointer size and decodes X/Y/pressure accurately
        let ctx_mask = WT_PK_CONTEXT | WT_PK_X | WT_PK_Y | WT_PK_NORMAL_PRESSURE;
        let ctx_layout = WintabPacketLayout::from_mask(ctx_mask).expect("context mask must parse");
        let ptr_sz = std::mem::size_of::<usize>();
        assert_eq!(ctx_layout.off_x, ptr_sz);
        assert_eq!(ctx_layout.off_y, ptr_sz + 4);
        assert_eq!(ctx_layout.off_normal_pressure, Some(ptr_sz + 8));
        assert_eq!(ctx_layout.stride % std::mem::align_of::<usize>(), 0);

        // 4. Invalid masks rejected cleanly
        assert!(WintabPacketLayout::from_mask(WT_PK_X).is_none());
        assert!(WintabPacketLayout::from_mask(WT_PK_X | WT_PK_Y | 0x8000_0000).is_none());
    }

    #[test]
    fn test_webview_pen_buttons_and_burst_timestamps() {
        // Tip & eraser contact never emit barrel/pan bits (2 | 4)
        assert_eq!(decode_webview_pen_buttons(1, false), 1);
        assert_eq!(decode_webview_pen_buttons(2, false), 1);
        assert_eq!(decode_webview_pen_buttons(1, true), 1 | 8);
        assert_eq!(decode_webview_pen_buttons(2, true), 1 | 8);
        assert_eq!(decode_webview_pen_buttons(3, false), 0);
        assert_eq!(decode_webview_pen_buttons(0, true), 8);

        // Burst timestamp assignment preserves genuine 4ms coalesced intervals and smoothly spaces ties
        let mut cadence = PacketCadenceEstimator::default();
        let ts1 = assign_webview_burst_timestamps(&[100.0], 500.0, 0.0, 0.0, &mut cadence);
        assert_eq!(ts1, vec![500.0]);

        let ts2 = assign_webview_burst_timestamps(
            &[104.0, 108.0, 112.0, 116.0],
            516.0,
            ts1[0],
            100.0,
            &mut cadence,
        );
        assert_eq!(ts2.len(), 4);
        for w in ts2.windows(2) {
            assert!((w[1] - w[0] - 4.0).abs() < 1e-6);
        }

        // Tied DOM timestamps advance monotonically by median cadence (~4ms), zero velocity spike
        let prev = *ts2.last().unwrap();
        let ts3 = assign_webview_burst_timestamps(
            &[116.0, 116.0, 116.0],
            prev,
            prev,
            116.0,
            &mut cadence,
        );
        let mut last = prev;
        for &t in &ts3 {
            assert!(t - last >= 3.5, "tied DOM timestamp must not spike velocity: dt={}", t - last);
            last = t;
        }
    }

    #[test]
    fn test_route_and_filter_routes_stylus_space_pan_on_non_native_tools_and_decodes_modifiers() {
        // 1. Modifier decoding matches query_modifier_bits() bit layout
        let wps = WebviewPenSample {
            phys_x: 300.0,
            phys_y: 200.0,
            pressure: 0.5,
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: 100.0,
            phase: 1,
            is_eraser: false,
            space_key: true,
            ctrl_key: false,
            shift_key: true,
            alt_key: false,
        };
        assert_eq!(decode_webview_pen_modifiers(&wps), 0x0400 | 0x0100);

        // 2. Non-native tool (e.g. Selection / Lasso / Liquify) with native_stroke_enabled = false:
        //    - Ordinary stylus pen-down MUST NOT be captured by native ring.
        //    - Space+stylus pen-down/move/up MUST be routed into DX12 ring for smooth native pan!
        let ht = ink_engine::SharedHitTest::new();
        ht.set_visible(true);
        ht.set_viewport(ink_engine::ViewportRect {
            x_px: 0,
            y_px: 0,
            width_px: 1200,
            height_px: 800,
            dpr: 1.0,
        });
        ht.set_policy(ink_engine::InteractionPolicy {
            active_tool: ink_engine::NativeToolKind::Other,
            native_stroke_enabled: false,
            ..Default::default()
        });

        let mut owned = false;
        let mut hovering = false;

        let normal_down = ink_engine::NativeInputSample {
            phys_x: 400.0,
            phys_y: 300.0,
            pressure: 0.6,
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: 10.0,
            buttons: 1,
            phase: 1,
            backend: 1,
        };
        let (ring_opt, is_owned) =
            route_and_filter_native_sample(normal_down, Some(&ht), &mut owned, &mut hovering);
        assert!(ring_opt.is_none());
        assert!(!is_owned);
        assert!(!owned);

        let space_down = ink_engine::NativeInputSample {
            buttons: 1 | 0x0400, // Tip + Space
            ..normal_down
        };
        let (ring_down, owned_down) =
            route_and_filter_native_sample(space_down, Some(&ht), &mut owned, &mut hovering);
        assert!(ring_down.is_some(), "Space+stylus pan down must route to DX12 even on non-native tools");
        assert!(owned_down);
        assert!(owned);

        let space_move = ink_engine::NativeInputSample {
            phys_x: 460.0,
            phys_y: 340.0,
            timestamp_ms: 18.0,
            buttons: 1 | 0x0400,
            phase: 2,
            ..normal_down
        };
        let (ring_move, owned_move) =
            route_and_filter_native_sample(space_move, Some(&ht), &mut owned, &mut hovering);
        assert!(ring_move.is_some());
        assert!(owned_move);

        let space_up = ink_engine::NativeInputSample {
            phys_x: 460.0,
            phys_y: 340.0,
            pressure: 0.0,
            timestamp_ms: 26.0,
            buttons: 0x0400,
            phase: 3,
            ..normal_down
        };
        let (ring_up, owned_up) =
            route_and_filter_native_sample(space_up, Some(&ht), &mut owned, &mut hovering);
        assert!(ring_up.is_some());
        assert!(owned_up);
        assert!(!owned);
    }

    #[test]
    fn test_pressure_ceiling_auto_promotes_for_8192_and_16384_digitizers() {
        // Default Windows Ink ceiling is 1024. If a driver emits 8192-level raw pressure
        // (e.g. XP-Pen Deco 01 v2), auto-promotion must raise the ceiling to 8191 so medium
        // pressure (~4096) maps to ~0.5 instead of clamping to 100% (1.0).
        assert_eq!(promote_pressure_ceiling(1024, 512), 1024);
        assert_eq!(promote_pressure_ceiling(1024, 1024), 1024);
        assert_eq!(promote_pressure_ceiling(1024, 2000), 2047);
        assert_eq!(promote_pressure_ceiling(1024, 2500), 4095);
        assert_eq!(promote_pressure_ceiling(1024, 5000), 8191);
        // Off-by-one inclusive max (8192 on 8191 axis) stays 8192 instead of jumping to 16383
        assert_eq!(promote_pressure_ceiling(8191, 8192), 8192);
        assert_eq!(promote_pressure_ceiling(8192, 10000), 16383);
        assert_eq!(promote_pressure_ceiling(16383, 30000), 32767);

        let mut sm = InkStateMachine::default();
        assert_eq!(sm.max_pressure(), 1024);
        let mut last_known: Option<f32> = None;
        // Simulate a driver reporting raw pressure = 4500 (>4095 -> promotes to 8191 tier)
        let ceil = sm.observe_raw_pressure(4500);
        assert_eq!(ceil, 8191);
        let p_mid = resolve_ink_pressure_with_max(true, 4096, ceil, true, &mut last_known, true);
        assert!(
            (p_mid - 0.5).abs() < 0.01,
            "4096 / 8191 must resolve to ~0.5 pressure, not 1.0 (got {})",
            p_mid
        );
        let p_light = resolve_ink_pressure_with_max(
            true,
            1024,
            sm.max_pressure(),
            true,
            &mut last_known,
            true,
        );
        assert!(
            (p_light - 0.125).abs() < 0.01,
            "1024 / 8191 must resolve to ~0.125 pressure, not 1.0 (got {})",
            p_light
        );
        // Hover with no contact still yields 0.0
        assert_eq!(
            resolve_ink_pressure_with_max(true, 0, sm.max_pressure(), false, &mut last_known, true),
            0.0
        );
    }

    #[test]
    fn test_wintab_rapid_burst_with_parked_cursor_never_snaps_or_flips_y() {
        // Reproduces Issue #4 on a 3240x2160 HiDPI display where Win32 GetCursorPos() remains
        // parked at (826, 1732) while the stylus draws a rapid arc >600px away in X and/or Y.
        // Previously, passing cursor_pos on the tail packet of multi-packet bursts snapped
        // idx == count - 1 back to (826, 1732) whenever |dx| > 600 || |dy| > 600, creating
        // straight-line spikes straight to the parked cursor point.
        let vw = 3240;
        let vh = 2160;
        let out_ext_x = vw * 16;
        let out_ext_y = -vh * 16;
        let parked_cursor = Some((826, 1732));

        let mut mapper = WintabCoordMapper::default();
        // Rapid right-to-left arc crossing both >600px in X (x=1500) and >600px in Y (y=1110 -> 1050)
        // AND crossing the vertical midpoint (1080), plus passing over the exact vertical mirror
        // of the parked cursor (826, 2160 - 1732 = 428).
        let bursts: [&[(i32, i32)]; 4] = [
            &[(1500, 1220), (1470, 1185), (1440, 1150), (1410, 1120)],
            &[(1380, 1110), (1340, 1105), (1300, 1100), (1260, 1095)],
            &[(1220, 1070), (1180, 1040), (1140, 1010), (1100, 980)],
            &[(860, 480), (845, 460), (832, 440), (826, 428)],
        ];

        for burst in bursts {
            let newest = *burst.last().unwrap();
            let mode = mapper.resolve_burst_mode(
                newest.0 * 16,
                newest.1 * 16,
                0,
                0,
                out_ext_x,
                out_ext_y,
                0,
                0,
                vw,
                vh,
                parked_cursor,
            );
            assert_eq!(
                mode,
                WintabYMode::StandardPos,
                "parked cursor must never flip unlocked orientation across screen center or mirror point"
            );
            assert_eq!(
                mapper.locked_mode(),
                None,
                "parked/stationary cursor must never false-lock Y orientation even on mirror point"
            );

            for &(x, y) in burst {
                let (sx, sy) = mapper.map_to_screen_with_mode(
                    mode,
                    x * 16,
                    y * 16,
                    0,
                    0,
                    out_ext_x,
                    out_ext_y,
                    0,
                    0,
                    vw,
                    vh,
                    parked_cursor,
                );
                assert!(
                    (sx - x as f64).abs() < 1e-4 && (sy - y as f64).abs() < 1e-4,
                    "packet ({x}, {y}) snapped to parked cursor ({sx}, {sy})!"
                );
            }
        }

        // Also verify an already-locked StandardPos mapper never flips mid-stroke when passing
        // over the vertical mirror of a parked cursor >600px away.
        let mut locked_mapper = WintabCoordMapper::default();
        let _ = locked_mapper.resolve_burst_mode(
            826 * 16,
            1732 * 16,
            0,
            0,
            out_ext_x,
            out_ext_y,
            0,
            0,
            vw,
            vh,
            parked_cursor,
        );
        assert_eq!(locked_mapper.locked_mode(), Some(WintabYMode::StandardPos));

        // Now cursor stays parked at (826, 1732) while stylus passes directly over (826, 428)
        let mirror_mode = locked_mapper.resolve_burst_mode(
            826 * 16,
            428 * 16,
            0,
            0,
            out_ext_x,
            out_ext_y,
            0,
            0,
            vw,
            vh,
            parked_cursor,
        );
        assert_eq!(mirror_mode, WintabYMode::StandardPos);
        assert_eq!(locked_mapper.locked_mode(), Some(WintabYMode::StandardPos));
    }

    #[test]
    fn test_ink_state_machine_blocks_secondary_pointer_interleaving_mid_stroke() {
        let mut sm = InkStateMachine::default();
        let hwnd: isize = 1000;

        // 1. Primary pen pointer_id=10 starts a stroke
        let d1 = sm.process_message(hwnd, hwnd, 10, 1, 100, true).unwrap();
        assert_eq!(d1.emit_phase, 1);

        // 2. Stray hover/update/up/leave from another pointer_id=20 must be dropped mid-stroke
        assert!(sm.process_message(hwnd, hwnd, 20, 0, 101, false).is_none());
        assert!(sm.process_message(hwnd, hwnd, 20, 2, 102, true).is_none());
        assert!(sm.process_message(hwnd, hwnd, 20, 3, 103, false).is_none());
        assert!(sm.process_message(hwnd, hwnd, 20, 4, 104, false).is_none());

        // 3. Primary pen continues and finishes cleanly
        let d2 = sm.process_message(hwnd, hwnd, 10, 2, 105, true).unwrap();
        assert_eq!(d2.emit_phase, 2);
        let d3 = sm.process_message(hwnd, hwnd, 10, 3, 106, false).unwrap();
        assert_eq!(d3.emit_phase, 3);

        // 4. Subsequent stroke from pointer_id=20 starts cleanly once primary ended
        let d4 = sm.process_message(hwnd, hwnd, 20, 1, 200, true).unwrap();
        assert_eq!(d4.emit_phase, 1);

        // 5. If pointer_id=20 misses WM_POINTERUP and a new pen pointer_id=30 touches down,
        //    the new phase=1 cleanly supersedes the orphaned pointer without wedging.
        let d5 = sm.process_message(hwnd, hwnd, 30, 1, 300, true).unwrap();
        assert_eq!(d5.emit_phase, 1);
        assert!(sm.process_message(hwnd, hwnd, 20, 2, 301, true).is_none());
        let d6 = sm.process_message(hwnd, hwnd, 30, 3, 302, false).unwrap();
        assert_eq!(d6.emit_phase, 3);
    }

    #[test]
    fn test_wintab_and_win32_liveness_arbitration_never_freezes_pen_on_proximity_or_stall() {
        let now = 10_000.0;

        // 1. Bare WinTab running with ZERO packets (e.g. stuck WT_PROXIMITY in Windows Ink mode):
        //    must NEVER lock out hover or contact strokes.
        assert!(!wintab_owns_hover(true, 0.0, now));
        assert!(!wintab_owns_contact(true, false, 0.0, 0.0, now));
        assert!(!wintab_owns_contact(true, true, 0.0, 0.0, now));

        // 2. Hover-only WinTab stream (driver routes contact via Windows Ink, never reports pressure
        //    over WinTab): owns hover, but MUST NOT block Windows Ink / WebView2 contact strokes!
        assert!(wintab_owns_hover(true, now - 8.0, now));
        assert!(!wintab_owns_contact(true, false, 0.0, now - 8.0, now));

        // 3. Healthy live WinTab contact stroke owns contact (prevents duplicate strokes).
        assert!(wintab_owns_contact(true, true, now - 12.0, now - 12.0, now));

        // 4. Back-to-back healthy WinTab stroke right after a recent WinTab contact while hover
        //    packets are actively streaming (< 200ms) still defers cleanly to WinTab.
        assert!(wintab_owns_contact(
            true,
            false,
            now - 400.0,
            now - 10.0,
            now
        ));

        // 5. Mid-stroke WinTab stall (active stroke went silent >= 220ms): MUST release ownership
        //    immediately so WebView2 / Windows Ink rescues the brush instead of freezing!
        assert!(!wintab_owns_contact(
            true,
            true,
            now - (WINTAB_ACTIVE_CONTACT_LIVENESS_MS + 10.0),
            now - (WINTAB_ACTIVE_CONTACT_LIVENESS_MS + 10.0),
            now
        ));

        // 6. Cross-process Win32 capture split (`WM_POINTERDOWN` hit main_hwnd, then WebView2
        //    captured drag/up): active Win32 owns for < 200ms, then releases so WebView2 rescues!
        assert!(win32_ink_owns_contact(true, now - 16.0, now));
        assert!(!win32_ink_owns_contact(
            true,
            now - (WIN32_INK_ACTIVE_CONTACT_LIVENESS_MS + 10.0),
            now
        ));
        // Post-lift grace prevents delayed async IPC replays (< 150ms) without blocking next stroke.
        assert!(win32_ink_owns_contact(false, now - 50.0, now));
        assert!(!win32_ink_owns_contact(
            false,
            now - (WIN32_INK_POST_LIFT_GRACE_MS + 10.0),
            now
        ));

        // 7. Live WebView2 stroke ownership tracks freshness without falsely expiring immediately.
        assert!(webview_owns_active_stroke(true, now - 100.0, now));
        assert!(!webview_owns_active_stroke(
            true,
            now - (WEBVIEW_STROKE_LIVENESS_MS + 10.0),
            now
        ));
    }

    #[test]
    fn test_webview_pen_arbitration_rescues_stalled_backends_and_never_wedges_mid_stroke() {
        let now = 20_000.0;
        let base = WebviewArbitrationInput {
            now_ms: now,
            has_down: false,
            has_move: false,
            has_up: false,
            is_hover_or_leave_only: false,
            wt_running: true,
            wt_stroke_active: false,
            last_wt_pkt_ms: 0.0,
            last_wt_contact_ms: 0.0,
            win32_stroke_active: false,
            win32_contact_ref_ms: 0.0,
            webview_stroke_active: false,
            webview_stroke_last_ms: 0.0,
            native_stroke_owned: false,
        };

        // 1. Active WebView2 stroke MUST NEVER be rejected mid-stroke even if WinTab suddenly
        //    reports contact or hover packets (prevents wedging webview_stroke_active & STYLUS_IN_CONTACT).
        assert_eq!(
            evaluate_webview_pen_arbitration(WebviewArbitrationInput {
                has_move: true,
                wt_stroke_active: true,
                last_wt_pkt_ms: now - 4.0,
                last_wt_contact_ms: now - 4.0,
                webview_stroke_active: true,
                webview_stroke_last_ms: now - 8.0,
                native_stroke_owned: true,
                ..base
            }),
            WebviewArbitrationDecision::Accept {
                release_stalled_wintab: false,
                clear_stale_win32: false,
                promote_first_move_to_down: false,
            }
        );

        // 2. Pen-up (phase 3) for an active WebView2 stroke ALWAYS commits cleanly.
        assert_eq!(
            evaluate_webview_pen_arbitration(WebviewArbitrationInput {
                has_up: true,
                wt_stroke_active: true,
                last_wt_pkt_ms: now - 4.0,
                last_wt_contact_ms: now - 4.0,
                webview_stroke_active: true,
                webview_stroke_last_ms: now - 8.0,
                native_stroke_owned: true,
                ..base
            }),
            WebviewArbitrationDecision::Accept {
                release_stalled_wintab: false,
                clear_stale_win32: false,
                promote_first_move_to_down: false,
            }
        );

        // 3. Stalled WinTab mid-stroke (`wt_stroke_active = true`, silent 300ms): WebView2 phase=2
        //    probe rescues it, clears stalled WinTab, and promotes first move to phase=1!
        assert_eq!(
            evaluate_webview_pen_arbitration(WebviewArbitrationInput {
                has_move: true,
                wt_stroke_active: true,
                last_wt_pkt_ms: now - 300.0,
                last_wt_contact_ms: now - 300.0,
                native_stroke_owned: false,
                ..base
            }),
            WebviewArbitrationDecision::Accept {
                release_stalled_wintab: true,
                clear_stale_win32: false,
                promote_first_move_to_down: true,
            }
        );

        // 4. Cross-process Win32 capture split (`win32_stroke_active = true`, `native_stroke_owned = true`,
        //    silent 250ms): WebView2 phase=2 rescues seamlessly on the same backend=2 ring without
        //    re-promoting to phase=1 (zero stroke split!).
        assert_eq!(
            evaluate_webview_pen_arbitration(WebviewArbitrationInput {
                has_move: true,
                win32_stroke_active: true,
                win32_contact_ref_ms: now - 250.0,
                native_stroke_owned: true,
                ..base
            }),
            WebviewArbitrationDecision::Accept {
                release_stalled_wintab: false,
                clear_stale_win32: true,
                promote_first_move_to_down: false,
            }
        );

        // 5. Healthy live WinTab stroke rejects competing WebView2 phase=1 / phase=2 (no double stroke).
        assert_eq!(
            evaluate_webview_pen_arbitration(WebviewArbitrationInput {
                has_down: true,
                wt_stroke_active: true,
                last_wt_pkt_ms: now - 4.0,
                last_wt_contact_ms: now - 4.0,
                ..base
            }),
            WebviewArbitrationDecision::Reject
        );

        // 6. Orphaned stale WebView2 stroke + brand-new phase=1 while WinTab is live yields cleanly.
        assert_eq!(
            evaluate_webview_pen_arbitration(WebviewArbitrationInput {
                has_down: true,
                wt_stroke_active: true,
                last_wt_pkt_ms: now - 4.0,
                last_wt_contact_ms: now - 4.0,
                webview_stroke_active: true,
                webview_stroke_last_ms: now - 500.0,
                native_stroke_owned: true,
                ..base
            }),
            WebviewArbitrationDecision::YieldOrphanedAndReject
        );
    }

    #[test]
    fn test_wintab_focus_transition_defers_when_iconic_or_unfocused_and_preserves_mid_stroke_bounce() {
        // 1. Pre-restore minimized race or background activation must defer instead of prematurely
        //    claiming foreground or running WTOverlap while still iconic.
        assert_eq!(
            evaluate_wintab_focus_transition(false, false, false, false, false),
            WintabFocusDecision::DeferUntilForeground
        );
        assert_eq!(
            evaluate_wintab_focus_transition(true, true, false, false, false),
            WintabFocusDecision::DeferUntilForeground
        );
        assert_eq!(
            evaluate_wintab_focus_transition(true, true, true, true, true),
            WintabFocusDecision::DeferUntilForeground
        );

        // 2. Spurious mid-stroke focus bounce while already foreground + context enabled must
        //    NEVER drain live packets or wipe active stylus contact.
        assert_eq!(
            evaluate_wintab_focus_transition(true, false, true, true, true),
            WintabFocusDecision::KeepActiveStroke
        );

        // 3. Genuine foreground reactivation (after blur/minimize where was_foreground or
        //    context_enabled is false) must re-enable WinTab, raise overlap, and drain stale queue
        //    even if a prior contact flag remained down.
        assert_eq!(
            evaluate_wintab_focus_transition(true, false, false, false, false),
            WintabFocusDecision::ReacquireAndDrain
        );
        assert_eq!(
            evaluate_wintab_focus_transition(true, false, false, false, true),
            WintabFocusDecision::ReacquireAndDrain
        );
        assert_eq!(
            evaluate_wintab_focus_transition(true, false, true, false, true),
            WintabFocusDecision::ReacquireAndDrain
        );
        // Idle foreground sync (no active contact) also reacquires/reasserts top overlap safely.
        assert_eq!(
            evaluate_wintab_focus_transition(true, false, true, true, false),
            WintabFocusDecision::ReacquireAndDrain
        );
    }

    #[test]
    fn test_wintab_stall_recovery_escalates_and_stays_bounded() {
        // Not running, or streaming: a click is not suspicious.
        assert!(!wintab_click_is_suspicious(false, 1000.0, 5000.0));
        assert!(!wintab_click_is_suspicious(true, 4990.0, 5000.0));
        // Silent, or never delivered anything.
        assert!(wintab_click_is_suspicious(true, 4000.0, 5000.0));
        assert!(wintab_click_is_suspicious(true, 0.0, 5000.0));

        // Packets arrived after the click: healthy.
        assert_eq!(
            evaluate_wintab_stall(5000.0, 5010.0, 0, 0.0, 5060.0),
            WintabStallAction::None
        );
        // Stalled pen: re-assert on the first stroke, reopen on the very next one.
        assert_eq!(
            evaluate_wintab_stall(5000.0, 4000.0, 0, 0.0, 5060.0),
            WintabStallAction::Reassert
        );
        assert_eq!(
            evaluate_wintab_stall(5300.0, 4000.0, 1, 5060.0, 5360.0),
            WintabStallAction::Reopen
        );
        // Further reopens back off, then stop (physical mouse after the pen).
        assert_eq!(
            evaluate_wintab_stall(5600.0, 4000.0, 2, 5360.0, 5660.0),
            WintabStallAction::None
        );
        assert_eq!(
            evaluate_wintab_stall(6600.0, 4000.0, 2, 5360.0, 6660.0),
            WintabStallAction::Reopen
        );
        assert_eq!(
            evaluate_wintab_stall(
                9_000.0,
                4000.0,
                WINTAB_MAX_RECOVERY_ATTEMPTS,
                6660.0,
                9_060.0
            ),
            WintabStallAction::None
        );
        // Never gives up for good: a pen that stalls much later still gets its pressure back.
        assert_eq!(
            evaluate_wintab_stall(
                99_000.0,
                4000.0,
                WINTAB_MAX_RECOVERY_ATTEMPTS,
                6660.0,
                99_060.0
            ),
            WintabStallAction::Reopen
        );
    }

    #[test]
    fn test_wintab_stall_recovery_for_a_context_that_never_delivered() {
        assert_eq!(
            evaluate_wintab_stall(5000.0, 0.0, 0, 0.0, 5060.0),
            WintabStallAction::Reassert
        );
        assert_eq!(
            evaluate_wintab_stall(5300.0, 0.0, 1, 5060.0, 5360.0),
            WintabStallAction::Reopen
        );
        // Then it is taken for a mouse: no periodic reopens.
        assert_eq!(
            evaluate_wintab_stall(99_000.0, 0.0, 2, 5360.0, 99_060.0),
            WintabStallAction::None
        );
    }

    fn wintab_axes(first_cursor: u32, max_pressure: u32, alt_max: i32) -> WintabDeviceAxes {
        WintabDeviceAxes {
            first_cursor,
            cursor_count: 3,
            min_pressure: 0,
            max_pressure,
            az_max: if alt_max > 0 { 3600 } else { 0 },
            alt_max,
            twist_max: 0,
        }
    }

    #[test]
    fn test_wintab_pressure_uses_the_scale_of_the_tablet_that_sent_the_packet() {
        // A 4096-level pen display and a 2048-level pen tablet on the same driver.
        let mut devices = [wintab_axes(0, 4095, 900), wintab_axes(3, 2047, 0)];
        let display = wintab_device_for_cursor(&devices, Some(1), 0);
        let tablet = wintab_device_for_cursor(&devices, Some(4), 0);
        assert_eq!((display, tablet), (0, 1));
        assert_eq!(devices[display].normalize_pressure(4095), 1.0);
        assert_eq!(devices[tablet].normalize_pressure(2047), 1.0);
        assert!((devices[tablet].normalize_pressure(1024) - 0.5).abs() < 0.001);

        // A tablet that exceeds its advertised range raises its own ceiling only.
        assert!(devices[tablet].normalize_pressure(4000) < 1.0);
        assert_eq!(devices[tablet].max_pressure, 4095);
        assert_eq!(devices[display].max_pressure, 4095);
    }

    #[test]
    fn test_wintab_device_lookup_falls_back_to_the_context_device() {
        let devices = [wintab_axes(0, 4095, 900), wintab_axes(3, 2047, 0)];
        // Unknown cursor, or a driver that omits it.
        assert_eq!(wintab_device_for_cursor(&devices, Some(9), 1), 1);
        assert_eq!(wintab_device_for_cursor(&devices, None, 1), 1);
        // Ranges that overlap say nothing about the tablet.
        let ambiguous = [wintab_axes(0, 4095, 900), wintab_axes(0, 2047, 0)];
        assert_eq!(wintab_device_for_cursor(&ambiguous, Some(1), 1), 1);
        // A single tablet always uses its own scale, whatever the cursor says.
        assert_eq!(wintab_device_for_cursor(&devices[..1], Some(4), 0), 0);
        // Ranges near the end of u32 must not overflow.
        let far = [wintab_axes(u32::MAX, 4095, 0), wintab_axes(3, 2047, 0)];
        assert_eq!(wintab_device_for_cursor(&far, Some(u32::MAX), 1), 0);
    }

    #[test]
    fn test_wintab_tilt_of_tablets_without_tilt_is_zero() {
        // The driver advertises the axes, but the pen always reports 0.
        let axes = wintab_axes(0, 2047, 900);
        assert_eq!(axes.orientation_to_tilt(0, 0, 0), (0.0, 0.0, 0.0));
        // Upright pen and no axes at all.
        let (tx, ty, _) = axes.orientation_to_tilt(1800, 900, 0);
        assert!(tx.abs() < 0.01 && ty.abs() < 0.01);
        assert_eq!(
            wintab_axes(0, 2047, 0).orientation_to_tilt(1800, 450, 0),
            (0.0, 0.0, 0.0)
        );
        // A real 45 degree tilt to the right (east), pen tip or inverted.
        let (tx, ty, _) = axes.orientation_to_tilt(900, 450, 0);
        assert!((tx - 45.0).abs() < 0.1 && ty.abs() < 0.1);
        assert_eq!(axes.orientation_to_tilt(900, -450, 0).0, tx);
    }

    #[test]
    fn test_wintab_raise_delay_prevents_overlap_fights() {
        assert_eq!(wintab_raise_delay_ms(f64::NEG_INFINITY, 5000.0), 10);
        assert_eq!(wintab_raise_delay_ms(4900.0, 5000.0), 400);
        assert_eq!(wintab_raise_delay_ms(1000.0, 5000.0), 10);
    }

    #[test]
    fn test_wintab_coord_mapper_clear_transient_cursor_state_preserves_locked_y_mode() {
        let mut mapper = WintabCoordMapper::default();
        let vw = 2560;
        let vh = 1600;
        let out_ext_x = vw * 16;
        let out_ext_y = -vh * 16;

        // Calibrate StandardPos and enter parked-cursor state (simulating mouse parked on taskbar
        // after switching back from Clip Studio Paint).
        let _ = mapper.resolve_burst_mode(
            1200 * 16,
            500 * 16,
            0,
            0,
            out_ext_x,
            out_ext_y,
            0,
            0,
            vw,
            vh,
            Some((1200, 500)),
        );
        assert_eq!(mapper.locked_mode(), Some(WintabYMode::StandardPos));

        // Simulate cursor staying parked at (1200, 500) while pk moves across canvas -> sets cursor_parked
        let _ = mapper.resolve_burst_mode(
            1800 * 16,
            900 * 16,
            0,
            0,
            out_ext_x,
            out_ext_y,
            0,
            0,
            vw,
            vh,
            Some((1200, 500)),
        );
        assert!(mapper.cursor_parked);
        assert!(mapper.last_cursor_pos.is_some());
        assert!(mapper.last_pk_pos.is_some());

        // Focus transition clears transient parked/last-pos/relock state while keeping locked_y_mode
        mapper.clear_transient_cursor_state();
        assert_eq!(mapper.locked_mode(), Some(WintabYMode::StandardPos));
        assert!(!mapper.cursor_parked);
        assert_eq!(mapper.last_cursor_pos, None);
        assert_eq!(mapper.last_pk_pos, None);
        assert_eq!(mapper.pending_relock_mode, None);
        assert_eq!(mapper.pending_relock_hits, 0);
    }

    #[test]
    fn test_ink_state_machine_reset_on_deactivation_clears_stale_frame_id_and_preserves_pressure_scale() {
        let mut sm = InkStateMachine::default();
        let hwnd: isize = 1000;
        let pid: u32 = 55;

        // 1. Begin a stroke with a high frame_id and auto-promoted 4096-level pressure ceiling
        let d1 = sm
            .process_message(hwnd, hwnd, pid, 1, 50_000, true)
            .expect("initial pen down should emit");
        assert_eq!(d1.emit_phase, 1);
        sm.record_emitted(pid, 1, 900_000, 120.0);
        sm.update_contact_anchor(pid, (375.0, 811.0));
        sm.mark_device_reported_pressure();
        assert_eq!(sm.observe_raw_pressure(3500), 4095);

        // 2. App deactivates mid-stroke: returns anchor, clears pointers/frameId, preserves pressure scale
        let anchor = sm.reset_on_deactivation_with_anchor();
        assert_eq!(anchor, Some(Some((375.0, 811.0))));
        assert!(sm.device_reported_pressure());
        assert_eq!(sm.max_pressure(), 4095);
        assert_eq!(sm.reset_on_deactivation_with_anchor(), None);

        // 3. User returns to InkStudio and Windows emits a fresh stroke with a LOWER frame_id on
        //    the same pointer_id (e.g. after switching apps or driver reset): must NEVER be dropped!
        let d2 = sm
            .process_message(hwnd, hwnd, pid, 1, 12, true)
            .expect("post-activation pen down with smaller frame_id must be accepted");
        assert_eq!(d2.emit_phase, 1);
        let d3 = sm
            .process_message(hwnd, hwnd, pid, 2, 13, true)
            .expect("post-activation pen move must be accepted");
        assert_eq!(d3.emit_phase, 2);
        let d4 = sm
            .process_message(hwnd, hwnd, pid, 3, 14, false)
            .expect("post-activation pen up must be accepted");
        assert_eq!(d4.emit_phase, 3);
    }

    #[test]
    fn test_normalize_touch_pressure_handles_standard_and_force_touch() {
        assert_eq!(normalize_touch_pressure(0.0), 1.0);
        assert_eq!(normalize_touch_pressure(-0.2), 1.0);
        assert_eq!(normalize_touch_pressure(f32::NAN), 1.0);
        assert_eq!(normalize_touch_pressure(0.5), 1.0);
        assert_eq!(normalize_touch_pressure(0.5005), 1.0);
        assert!((normalize_touch_pressure(0.78) - 0.78).abs() < 1e-6);
        assert!((normalize_touch_pressure(0.001) - 0.006).abs() < 1e-6);
        assert!((normalize_touch_pressure(1.5) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn test_webview_touch_sample_deserializes_camel_case() {
        let json = r#"{"physX":420.5,"physY":310.25,"pressure":0.5,"timestampMs":1234.5,"phase":1,"isEraser":true,"shiftKey":true}"#;
        let sample: WebviewTouchSample = serde_json::from_str(json).expect("valid touch sample json");
        assert!((sample.phys_x - 420.5).abs() < 1e-4);
        assert!((sample.phys_y - 310.25).abs() < 1e-4);
        assert_eq!(sample.phase, 1);
        assert!(sample.is_eraser);
        assert!(sample.shift_key);
        assert!(!sample.ctrl_key);
        assert!(!sample.alt_key);
    }
}
