//! Brush-feel reference metrics for line-art inking (G-Pen class brushes).
//!
//! These tests drive the real [`NativeStrokePipeline`] with synthetic, timestamped stylus
//! traces (240 Hz WinInk cadence) and measure the three things an inker actually feels:
//! 1. Pressure response: latency of the pressure path and exactness of the curve.
//! 2. Taper: how thin the ends of a fast stroke really get when the pen lifts mid-motion.
//! 3. Stabilizer: lag, settle time after the hand stops, and the shape of the pen-up tail.

use crate::brush::{CspSensorConfig, NativeBrushConfig, StrokeDabEmitter};
use crate::natural_paint::{BristleRibbonSimulator, RibbonMeshBuilder};
use crate::stroke::{
    apply_pen_pressure_input_calibration, calculate_stroke_width, CompiledCurveLut,
    GlobalPressureCurve, InputStabilizer, NativeStrokePipeline, StabilizerConfig,
    StrokePipelineConfig, StrokePoint,
};

const HZ: f64 = 240.0;
const DT: f64 = 1000.0 / HZ;

fn gpen_cfg(stabilization: f32) -> StrokePipelineConfig {
    StrokePipelineConfig {
        base_size: 12.0,
        min_size_factor: 0.0,
        use_pressure: true,
        stabilization,
        enable_flick_taper: true,
        zoom: 1.0,
        ..Default::default()
    }
}

/// Runs a trace `(x, y, pressure, t_ms)` through the pipeline and returns the finalized points.
fn run_trace(trace: &[(f64, f64, f32, f64)], cfg: StrokePipelineConfig) -> Vec<StrokePoint> {
    let mut pipe = NativeStrokePipeline::new();
    let (x0, y0, p0, t0) = trace[0];
    pipe.begin(x0, y0, p0, 0.0, 0.0, 0.0, t0, false, None, cfg);
    for &(x, y, p, t) in &trace[1..] {
        pipe.push_move(x, y, p, 0.0, 0.0, 0.0, t, false);
    }
    let lift_t = trace.last().unwrap().3 + DT;
    pipe.end(lift_t).finalized_points.unwrap()
}

/// A fast flick: 3 px/ms, pressure ramps 0 -> 0.8 over 20 ms, holds, then releases to 0
/// over the final 25 ms while the hand is still moving (classic hair/eyelash stroke).
fn fast_flick_trace() -> Vec<(f64, f64, f32, f64)> {
    let total_ms = 140.0;
    let n = (total_ms / DT) as usize;
    (0..=n)
        .map(|i| {
            let t = i as f64 * DT;
            let x = 100.0 + 3.0 * t;
            let y = 200.0;
            let p = if t < 20.0 {
                0.8 * (t / 20.0)
            } else if t > total_ms - 25.0 {
                0.8 * ((total_ms - t) / 25.0).max(0.0)
            } else {
                0.8
            } as f32;
            (x, y, p, t)
        })
        .collect()
}

#[test]
fn brush_feel_pressure_path_has_low_latency() {
    // Step response of the pressure path: 0.2 -> 0.8 while moving slowly.
    let mut stab = InputStabilizer::new(StabilizerConfig {
        stabilization: 0.0,
        ..Default::default()
    });
    let mut t = 0.0;
    for i in 0..24 {
        stab.process(i as f64, 0.0, 0.2, 0.0, 0.0, 0.0, t);
        t += DT;
    }
    let mut rise_ms = None;
    for i in 0..120 {
        let s = stab.process(24.0 + i as f64, 0.0, 0.8, 0.0, 0.0, 0.0, t);
        if rise_ms.is_none() && s.pressure >= 0.2 + 0.9 * 0.6 {
            rise_ms = Some(i as f64 * DT);
        }
        t += DT;
    }
    let mut fall_ms = None;
    for i in 0..120 {
        let s = stab.process(144.0 + i as f64, 0.0, 0.2, 0.0, 0.0, 0.0, t);
        if fall_ms.is_none() && s.pressure <= 0.8 - 0.9 * 0.6 {
            fall_ms = Some(i as f64 * DT);
        }
        t += DT;
    }
    let rise = rise_ms.expect("pressure never rose");
    let fall = fall_ms.expect("pressure never fell");
    eprintln!("[brush-feel] pressure 90% rise = {rise:.1} ms, 90% fall = {fall:.1} ms");
    assert!(rise <= 17.0, "pressure attack too sluggish: {rise} ms");
    assert!(fall <= 21.0, "pressure release too sluggish (blunt tapers): {fall} ms");

    // Steady pressure must be reproduced exactly (predictable curve, no filter bias).
    let mut steady = 0.0;
    for i in 0..60 {
        steady = stab
            .process(300.0 + i as f64, 0.0, 0.437, 0.0, 0.0, 0.0, t)
            .pressure;
        t += DT;
    }
    assert!((steady - 0.437).abs() < 1e-3, "steady pressure biased: {steady}");
}

#[test]
fn brush_feel_pressure_jitter_is_still_suppressed() {
    // Cheap-tablet ±0.02 alternating pressure noise at constant hand pressure.
    // Phase A: stabilization 0.0 is a true raw bypass (pressure is emitted unfiltered),
    // so the filter is exercised at a normal stabilization level.
    let mut stab = InputStabilizer::new(StabilizerConfig {
        stabilization: 10.0,
        ..StabilizerConfig::default()
    });
    let mut t = 0.0;
    let mut outs = Vec::new();
    for i in 0..200 {
        let noise = if i % 2 == 0 { 0.02 } else { -0.02 };
        let s = stab.process(i as f64 * 0.8, 0.0, 0.5 + noise, 0.0, 0.0, 0.0, t);
        if i > 40 {
            outs.push(s.pressure);
        }
        t += DT;
    }
    let max = outs.iter().cloned().fold(f32::MIN, f32::max);
    let min = outs.iter().cloned().fold(f32::MAX, f32::min);
    eprintln!("[brush-feel] jitter ripple = {:.4}", max - min);
    assert!(max - min < 0.03, "pressure jitter leaks through: ripple {}", max - min);
}

#[test]
fn brush_feel_fast_stroke_tapers_to_a_point() {
    let trace = fast_flick_trace();
    for stab in [0.0f32, 6.0, 15.0] {
        let pts = run_trace(&trace, gpen_cfg(stab));
        let first = pts.first().unwrap();
        let last = pts.last().unwrap();
        let max_w = pts.iter().map(|p| p.width).fold(0.0f32, f32::max);
        eprintln!(
            "[brush-feel] stab={stab:>4}: start w={:.2}  end w={:.2}  max w={:.2}  pts={}",
            first.width,
            last.width,
            max_w,
            pts.len()
        );
        assert!(max_w > 8.0, "stroke body never reached full width (stab={stab})");
        assert!(
            first.width <= 0.12 * max_w + 0.3,
            "start is blunt (stab={stab}): {}",
            first.width
        );
        assert!(
            last.width <= 0.12 * max_w + 0.3,
            "end is blunt on a fast release (stab={stab}): {}",
            last.width
        );
        // Width over the last quarter of the stroke must decrease monotonically
        // (no "bulb" or re-thickening at the tail).
        let tail_start = pts.len() * 3 / 4;
        let mut prev = f32::MAX;
        for p in &pts[tail_start..] {
            assert!(
                p.width <= prev + 0.05,
                "tail re-thickens (stab={stab}): {} after {}",
                p.width,
                prev
            );
            prev = p.width;
        }
    }
}

#[test]
fn brush_feel_stabilizer_settles_without_rubber_banding() {
    // Hand moves at 1.2 px/ms then stops dead; tablet keeps reporting the resting position.
    for level in [6.0f32, 15.0, 30.0] {
        let mut stab = InputStabilizer::new(StabilizerConfig {
            stabilization: level,
            zoom: 1.0,
            ..Default::default()
        });
        let mut t = 0.0;
        let mut x = 0.0;
        for _ in 0..96 {
            stab.process(x, 0.0, 0.6, 0.0, 0.0, 0.0, t);
            x += 1.2 * DT;
            t += DT;
        }
        let stop_x = x - 1.2 * DT;
        let mut settle_ms = None;
        let mut overshoot = 0.0f64;
        for i in 0..240 {
            let s = stab.process(stop_x, 0.0, 0.6, 0.0, 0.0, 0.0, t);
            overshoot = overshoot.max(s.x - stop_x);
            if settle_ms.is_none() && (stop_x - s.x).abs() < 0.5 {
                settle_ms = Some(i as f64 * DT);
            }
            t += DT;
        }
        let settle = settle_ms.unwrap_or(f64::INFINITY);
        eprintln!("[brush-feel] stab={level:>4}: settle after stop = {settle:.1} ms, overshoot = {overshoot:.3}px");
        assert!(overshoot < 0.05, "stabilizer overshoots (rubber band) at {level}");
        assert!(
            settle < 120.0 + level as f64 * 4.0,
            "stabilizer drags after the hand stops at level {level}: {settle} ms"
        );
    }
}

/// Slow careful line (0.15 px/ms) with 10 Hz ±1.5 px hand tremor; returns lateral RMS of output.
fn tremor_rms(level: f32, hz: f64) -> f64 {
    let dt = 1000.0 / hz;
    let mut stab = InputStabilizer::new(StabilizerConfig {
        stabilization: level,
        zoom: 1.0,
        ..Default::default()
    });
    let n = (2000.0 / dt) as usize;
    let mut sum = 0.0;
    let mut cnt = 0usize;
    for i in 0..n {
        let t = i as f64 * dt;
        let x = 0.15 * t;
        let y = 1.5 * (2.0 * std::f64::consts::PI * 10.0 * t / 1000.0).sin();
        let s = stab.process(x, y, 0.6, 0.0, 0.0, 0.0, t);
        if t > 300.0 {
            sum += s.y * s.y;
            cnt += 1;
        }
    }
    (sum / cnt as f64).sqrt()
}

#[test]
fn brush_feel_slow_line_tremor_is_smoothed() {
    let raw_rms = 1.5 / 2f64.sqrt();
    let mut prev_rms = raw_rms;
    for (level, limit) in [(6.0f32, 0.62), (15.0f32, 0.28), (30.0f32, 0.14)] {
        let rms = tremor_rms(level, 240.0);
        eprintln!(
            "[brush-feel] tremor stab={level:>4}: output RMS {rms:.3}px ({:.0}% of raw)",
            100.0 * rms / raw_rms
        );
        assert!(
            rms < raw_rms * limit,
            "tremor not smoothed at level {level}: {rms:.3} (limit {:.3})",
            raw_rms * limit
        );
        assert!(
            rms < prev_rms,
            "higher stabilization must monotonically reduce tremor: level={level} rms={rms:.3} >= prev={prev_rms:.3}"
        );
        prev_rms = rms;
    }
}

#[test]
fn brush_feel_settle_is_sample_rate_invariant() {
    // Same gesture sampled at 60 Hz (mouse), 240 Hz (Windows Ink) and 1 kHz (WinTab).
    let settle = |hz: f64| -> f64 {
        let dt = 1000.0 / hz;
        let mut stab = InputStabilizer::new(StabilizerConfig {
            stabilization: 15.0,
            zoom: 1.0,
            ..Default::default()
        });
        let mut t = 0.0;
        while t < 400.0 {
            stab.process(t * 1.0, 0.0, 0.6, 0.0, 0.0, 0.0, t);
            t += dt;
        }
        let stop_x = (t - dt) * 1.0;
        let start = t;
        loop {
            let s = stab.process(stop_x, 0.0, 0.6, 0.0, 0.0, 0.0, t);
            if (stop_x - s.x).abs() < 0.5 || t - start > 2000.0 {
                return t - start;
            }
            t += dt;
        }
    };
    let (a, b, c) = (settle(60.0), settle(240.0), settle(1000.0));
    eprintln!("[brush-feel] settle @60Hz={a:.0}ms @240Hz={b:.0}ms @1kHz={c:.0}ms");
    let lo = a.min(b).min(c);
    let hi = a.max(b).max(c);
    assert!(hi < 200.0, "settle too slow at some sample rate: {a} / {b} / {c}");
    assert!(hi - lo < 60.0, "settle differs too much across sample rates: {a} / {b} / {c}");
}

#[test]
fn brush_feel_pen_up_tail_follows_the_curve() {
    // Quarter-circle arc (r = 80) drawn quickly with heavy stabilization, lift at the end.
    let r = 80.0;
    let n = 60;
    let trace: Vec<(f64, f64, f32, f64)> = (0..=n)
        .map(|i| {
            let a = std::f64::consts::FRAC_PI_2 * i as f64 / n as f64;
            (200.0 + r * a.cos(), 200.0 + r * a.sin(), 0.6, i as f64 * DT)
        })
        .collect();
    let pts = run_trace(
        &trace,
        StrokePipelineConfig {
            enable_flick_taper: false,
            ..gpen_cfg(30.0)
        },
    );
    // Every finalized point must stay close to the true arc (radius 80).
    let mut worst = 0.0f64;
    for p in &pts {
        let d = ((p.x - 200.0).hypot(p.y - 200.0) - r).abs();
        worst = worst.max(d);
    }
    let last = pts.last().unwrap();
    eprintln!("[brush-feel] arc stab=30: worst radial error = {worst:.2}px, pts={}", pts.len());
    assert!((last.x - 200.0).abs() < 1e-3 && (last.y - 280.0).abs() < 1e-3, "tail must land on the lift point");
    assert!(worst < 6.0, "pen-up tail cuts the curve (straight chord): {worst}px");
}

#[test]
fn brush_feel_pressure_curve_is_monotone_and_exact() {
    // Width must be a strictly non-decreasing function of pressure for a plain G-Pen.
    let mut prev = 0.0f32;
    for i in 0..=1000 {
        let p = i as f32 / 1000.0;
        let w = calculate_stroke_width(p, 12.0, true, 0.0, 1.0, None);
        assert!(w + 1e-6 >= prev, "width not monotone at p={p}: {w} < {prev}");
        prev = w;
    }
    assert!((calculate_stroke_width(1.0, 12.0, true, 0.0, 1.0, None) - 12.0).abs() < 1e-5);
    assert!((calculate_stroke_width(0.5, 12.0, true, 0.0, 1.0, None) - 6.0).abs() < 1e-5);
}

#[test]
fn brush_feel_diagonal_after_vertical_touchdown_never_bends_or_elbows() {
    // Reproduces the exact initial-tangent lock bug: pen touches down, slips 1px vertically
    // on contact, then pulls smoothly down-left along a straight diagonal with G-Pen defaults
    // (stabilization = 10, sharp_corners = true). Must never track vertically or kink!
    let mut trace = vec![
        (400.0, 100.0, 0.08f32, 0.0),
        (400.0, 101.0, 0.20, DT), // 1px vertical touchdown skid
    ];
    let dir_x = -0.55;
    let dir_y = 0.8351646544245033; // unit vector down-left
    for i in 2..=70 {
        let s = (i - 1) as f64 * 3.5;
        trace.push((400.0 + dir_x * s, 101.0 + dir_y * s, 0.65, i as f64 * DT));
    }

    let pts = run_trace(
        &trace,
        StrokePipelineConfig {
            sharp_corners: true,
            enable_flick_taper: false,
            ..gpen_cfg(10.0)
        },
    );

    let mut max_perp_err = 0.0f64;
    let mut false_corners = 0usize;
    for p in &pts {
        if p.is_corner {
            false_corners += 1;
        }
        // Perpendicular distance to the diagonal ray starting at (400, 101)
        let rx = p.x - 400.0;
        let ry = p.y - 101.0;
        let perp = (rx * (-dir_y) + ry * dir_x).abs();
        max_perp_err = max_perp_err.max(perp);
    }
    eprintln!(
        "[brush-feel] diagonal w/ vertical touchdown: max_perp_err={max_perp_err:.3}px, false_corners={false_corners}"
    );
    assert_eq!(
        false_corners, 0,
        "diagonal stroke must not trigger false sharp corners"
    );
    assert!(
        max_perp_err < 1.25,
        "diagonal stroke bent off-axis after vertical touchdown: {max_perp_err:.3}px"
    );
}

#[test]
fn brush_feel_freehand_line_rejects_micro_twitches_and_liftoff_hooks() {
    // Freehand diagonal stroke with:
    // 1. A 4px touchdown skid at start,
    // 2. A 1-sample 5px sideways digitizer twitch mid-stroke,
    // 3. A 7px sideways 90-degree stylus lift-off wobble as pressure collapses to near-zero.
    // With G-Pen defaults (stab=10, sharp_corners=true), NONE of these may cause a 90° hook!
    let mut trace = Vec::new();
    let mut t = 0.0;
    trace.push((300.0, 100.0, 0.05f32, t));
    t += DT;
    // Slight touchdown jitter
    trace.push((297.5, 100.5, 0.12, t));
    t += DT;
    for i in 1..=50 {
        let mut x = 300.0 - i as f64 * 2.0;
        let mut y = 100.0 + i as f64 * 3.5;
        let p = if i < 45 {
            0.65
        } else {
            (0.65 * (50 - i) as f32 / 5.0).max(0.02)
        };
        // Mid-stroke 1-sample 5px sideways twitch
        if i == 25 {
            x -= 5.0;
            y -= 2.0;
        }
        trace.push((x, y, p, t));
        t += DT;
    }
    // Lift-off 90-degree sideways tilt hook right as pressure collapses to 0.01
    let (lx, ly, _, _) = *trace.last().unwrap();
    trace.push((lx - 7.0, ly - 4.0, 0.01, t));

    let pts = run_trace(
        &trace,
        StrokePipelineConfig {
            sharp_corners: true,
            enable_flick_taper: false,
            ..gpen_cfg(10.0)
        },
    );

    let corners = pts.iter().filter(|p| p.is_corner).count();
    let last = pts.last().unwrap();
    let end_err = (last.x - lx).hypot(last.y - ly);
    eprintln!(
        "[brush-feel] twitch+liftoff guard: corners={corners}, end_err_from_clean_end={end_err:.3}px"
    );
    assert_eq!(corners, 0, "micro-twitches must never snap sharp corners");
    assert!(
        end_err < 1.5,
        "stylus lift-off sideways wobble leaked into stroke end: {end_err:.3}px"
    );
}

#[test]
fn brush_feel_intentional_240hz_sharp_corner_still_snaps_cleanly() {
    // Real intentional 90-degree L-corner at 240Hz (~3.5px/sample) MUST still trigger sharp corner!
    let mut stab = InputStabilizer::new(StabilizerConfig {
        stabilization: 12.0,
        sharp_corners: true,
        zoom: 1.0,
        pressure_smoothing: 0.35,
    });
    let mut t = 0.0;
    for i in 0..20 {
        stab.process(100.0 + i as f64 * 3.5, 100.0, 0.7, 0.0, 0.0, 0.0, t);
        t += DT;
    }
    let apex_x = 100.0 + 19.0 * 3.5;
    let mut snapped_apex = None;
    for j in 1..=8 {
        let s = stab.process(apex_x, 100.0 + j as f64 * 3.5, 0.7, 0.0, 0.0, 0.0, t);
        if s.is_corner {
            snapped_apex = Some((s.x, s.y));
            break;
        }
        t += DT;
    }
    let (ax, ay) = snapped_apex.expect("intentional 240Hz 90-degree corner must snap");
    assert!(
        (ax - apex_x).abs() < 4.0 && (ay - 100.0).abs() < 4.0,
        "corner apex drifted too far: ({ax}, {ay}) vs ({apex_x}, 100.0)"
    );
}

#[test]
fn per_pen_pressure_input_calibration_handles_deadzone_ceiling_and_gamma() {
    // Defaults are exact identity
    for p in [0.0f32, 0.25, 0.5, 0.75, 1.0] {
        let out = apply_pen_pressure_input_calibration(p, 0.0, 1.0, 1.0);
        assert!((out - p).abs() < 1e-6, "identity failed at {p}: {out}");
    }

    // Deadzone [0.2, 0.8]
    assert_eq!(apply_pen_pressure_input_calibration(0.15, 0.2, 0.8, 1.0), 0.0);
    assert!((apply_pen_pressure_input_calibration(0.5, 0.2, 0.8, 1.0) - 0.5).abs() < 1e-5);
    assert_eq!(apply_pen_pressure_input_calibration(0.85, 0.2, 0.8, 1.0), 1.0);

    // Sensitivity gamma composes with custom brush curve LUT in calculate_stroke_width
    let gpen_lut = CompiledCurveLut::compile(&[
        [0.0, 0.0],
        [0.25, 0.12],
        [0.5, 0.35],
        [0.75, 0.7],
        [1.0, 1.0],
    ]);
    let w_neutral = calculate_stroke_width(0.4, 40.0, true, 0.05, 1.0, Some(&gpen_lut));
    let w_soft = calculate_stroke_width(0.4, 40.0, true, 0.05, 0.55, Some(&gpen_lut));
    let w_firm = calculate_stroke_width(0.4, 40.0, true, 0.05, 1.85, Some(&gpen_lut));
    assert!(
        w_soft > w_neutral + 4.0,
        "soft gamma must increase width even with custom LUT: soft={w_soft}, neutral={w_neutral}"
    );
    assert!(
        w_firm < w_neutral - 3.0,
        "firm gamma must decrease width even with custom LUT: firm={w_firm}, neutral={w_neutral}"
    );
}

#[test]
fn per_pen_pressure_pipeline_honors_gamma_input_range_smoothing_and_global_bypass() {
    let global_hard_curve = GlobalPressureCurve {
        enabled: true,
        points: vec![[0.0, 0.0], [0.6, 0.18], [1.0, 1.0]],
        gamma: 1.0,
    };
    let global_hard_lut = global_hard_curve.compile_lut();
    let steady_trace: Vec<(f64, f64, f32, f64)> = (0..=40)
        .map(|i| (100.0 + i as f64 * 4.0, 120.0, 0.45f32, i as f64 * DT))
        .collect();

    // 1. Global curve applied vs bypassed per pen
    let run_with_global = |ignore_global: bool, gamma: f32, in_min: f32, in_max: f32| {
        let mut pipe = NativeStrokePipeline::new();
        let cfg = StrokePipelineConfig {
            base_size: 40.0,
            min_size_factor: 0.05,
            use_pressure: true,
            pressure_curve_gamma: gamma,
            pressure_input_min: in_min,
            pressure_input_max: in_max,
            ignore_global_pressure_curve: ignore_global,
            global_pressure_curve: global_hard_curve.clone(),
            global_pressure_lut: global_hard_lut.clone(),
            stabilization: 0.0,
            enable_flick_taper: false,
            zoom: 1.0,
            ..Default::default()
        };
        let (x0, y0, p0, t0) = steady_trace[0];
        pipe.begin(x0, y0, p0, 0.0, 0.0, 0.0, t0, false, None, cfg);
        for &(x, y, p, t) in &steady_trace[1..] {
            pipe.push_move(x, y, p, 0.0, 0.0, 0.0, t, false);
        }
        let pts = pipe
            .end(steady_trace.last().unwrap().3 + DT)
            .finalized_points
            .unwrap();
        pts[pts.len() / 2]
    };

    let with_global = run_with_global(false, 1.0, 0.0, 1.0);
    let bypassed = run_with_global(true, 1.0, 0.0, 1.0);
    assert!(
        bypassed.width > with_global.width + 6.0,
        "ignore_global_pressure_curve must bypass global hard curve: bypassed={} vs with_global={}",
        bypassed.width,
        with_global.width
    );

    // 2. Per-pen soft vs firm gamma & ceiling saturation
    let soft_pen = run_with_global(true, 0.55, 0.0, 0.85);
    let firm_pen = run_with_global(true, 1.85, 0.0, 1.0);
    assert!(
        soft_pen.width > bypassed.width + 6.0 && bypassed.width > firm_pen.width + 6.0,
        "per-pen sensitivity gamma/range must differentiate pens: soft={}, neutral={}, firm={}",
        soft_pen.width,
        bypassed.width,
        firm_pen.width
    );

    // 3. Deadzone input_min suppresses light touches below threshold
    let deadzone_pt = run_with_global(true, 1.0, 0.55, 1.0);
    assert!(
        deadzone_pt.pressure <= 1e-4,
        "input below pressure_input_min must clamp to 0.0, got {}",
        deadzone_pt.pressure
    );

    // 4. Per-pen pressure_smoothing controls ripple suppression
    let measure_ripple = |smoothing: f32| -> f32 {
        let mut pipe = NativeStrokePipeline::new();
        let cfg = StrokePipelineConfig {
            base_size: 20.0,
            min_size_factor: 0.0,
            use_pressure: true,
            pressure_smoothing: smoothing,
            // Phase A: stabilization 0.0 is a raw bypass that also skips pressure smoothing;
            // use a normal stabilization level so the pressure filter is exercised.
            stabilization: 10.0,
            enable_flick_taper: false,
            zoom: 1.0,
            ..Default::default()
        };
        pipe.begin(100.0, 100.0, 0.5, 0.0, 0.0, 0.0, 0.0, false, None, cfg);
        for i in 1..=120 {
            let noise = if i % 2 == 0 { 0.04 } else { -0.04 };
            pipe.push_move(100.0 + i as f64 * 2.0, 100.0, 0.5 + noise, 0.0, 0.0, 0.0, i as f64 * DT, false);
        }
        // Measure the committed live body BEFORE `end()`: the pen-up catch-up tail
        // intentionally replays raw stylus pressure and would mask the filter comparison.
        let body = pipe.committed_points().to_vec();
        let _ = pipe.end(121.0 * DT);
        let slice = &body[body.len() / 3..];
        let max = slice.iter().map(|p| p.pressure).fold(f32::MIN, f32::max);
        let min = slice.iter().map(|p| p.pressure).fold(f32::MAX, f32::min);
        max - min
    };
    let raw_ripple = measure_ripple(0.0);
    let smooth_ripple = measure_ripple(0.9);
    assert!(
        smooth_ripple < raw_ripple * 0.5,
        "high pressure_smoothing must attenuate ripple: smooth={smooth_ripple}, raw={raw_ripple}"
    );
}

#[test]
fn per_pen_pressure_use_pressure_false_and_curves_propagate_across_stamp_ribbon_bristle() {
    let soft_curve = vec![[0.0, 0.0], [0.3, 0.85], [1.0, 1.0]];
    let firm_curve = vec![[0.0, 0.0], [0.7, 0.15], [1.0, 1.0]];

    let make_pt = |x: f64, p: f32, width: f32, t: f64| StrokePoint {
        x,
        y: 100.0,
        pressure: p,
        width,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        velocity: 0.2,
        timestamp_ms: t,
        is_corner: false,
    };

    // 1. Stamp emitter: use_pressure = false MUST override size_sensor.use_pressure = true & opacity_sensor.use_pressure = true!
    let mut disabled_cfg = NativeBrushConfig::default();
    disabled_cfg.size = 30.0;
    disabled_cfg.use_pressure = false;
    disabled_cfg.min_size_factor = 0.05;
    disabled_cfg.size_sensor = Some(CspSensorConfig {
        use_pressure: true,
        pressure_min: 0.05,
        ..Default::default()
    });
    disabled_cfg.opacity_sensor = Some(CspSensorConfig {
        use_pressure: true,
        pressure_min: 0.1,
        ..Default::default()
    });

    let mut emitter = StrokeDabEmitter::new(disabled_cfg.clone(), 42, 1, 1.0);
    let mut low_dabs = Vec::new();
    let mut high_dabs = Vec::new();
    emitter.emit_initial_point(&make_pt(10.0, 0.15, 30.0, 0.0), None, 0.0, &mut low_dabs);
    let mut emitter_hi = StrokeDabEmitter::new(disabled_cfg, 42, 1, 1.0);
    emitter_hi.emit_initial_point(&make_pt(10.0, 0.95, 30.0, 0.0), None, 0.0, &mut high_dabs);
    assert!(
        (low_dabs[0].pos_size[2] - high_dabs[0].pos_size[2]).abs() < 1e-4,
        "Stamp size must ignore pressure when use_pressure=false: low={} vs high={}",
        low_dabs[0].pos_size[2],
        high_dabs[0].pos_size[2]
    );
    assert!(
        (low_dabs[0].color_rgba[3] - high_dabs[0].color_rgba[3]).abs() < 1e-4,
        "Stamp alpha must ignore pressure when use_pressure=false: low={} vs high={}",
        low_dabs[0].color_rgba[3],
        high_dabs[0].color_rgba[3]
    );

    // 2. Stamp emitter: per-pen pressure_curve falls back cleanly into opacity_sensor when sensor has no custom curve
    let mut op_soft = NativeBrushConfig::default();
    op_soft.size = 24.0;
    op_soft.use_pressure = true;
    op_soft.pressure_curve = Some(soft_curve.clone());
    op_soft.opacity_sensor = Some(CspSensorConfig {
        use_pressure: true,
        pressure_min: 0.0,
        ..Default::default()
    });
    let mut op_firm = op_soft.clone();
    op_firm.pressure_curve = Some(firm_curve.clone());

    let mut e_soft = StrokeDabEmitter::new(op_soft, 7, 1, 1.0);
    let mut e_firm = StrokeDabEmitter::new(op_firm, 7, 1, 1.0);
    let mut d_soft = Vec::new();
    let mut d_firm = Vec::new();
    e_soft.emit_initial_point(&make_pt(20.0, 0.35, 16.0, 0.0), None, 0.0, &mut d_soft);
    e_firm.emit_initial_point(&make_pt(20.0, 0.35, 16.0, 0.0), None, 0.0, &mut d_firm);
    assert!(
        d_soft[0].color_rgba[3] > d_firm[0].color_rgba[3] + 0.35,
        "Per-pen pressure_curve must modulate opacity_sensor fallback: soft={} vs firm={}",
        d_soft[0].color_rgba[3],
        d_firm[0].color_rgba[3]
    );

    // 3. RibbonMeshBuilder honors per-pen pressure_curve (size_sensor = None) and use_pressure = false
    let ribbon_span_y = |cfg: &NativeBrushConfig, p: f32| -> f32 {
        let mut rb = RibbonMeshBuilder::new(64, 64, 1, 99);
        let mut verts = Vec::new();
        let pts = [
            make_pt(10.0, p, cfg.size, 0.0),
            make_pt(60.0, p, cfg.size, 8.0),
            make_pt(110.0, p, cfg.size, 16.0),
        ];
        rb.push_points(&pts, cfg, &mut verts);
        rb.finish(cfg, &mut verts);
        let min_y = verts.iter().map(|v| v.doc_pos[1]).fold(f32::MAX, f32::min);
        let max_y = verts.iter().map(|v| v.doc_pos[1]).fold(f32::MIN, f32::max);
        max_y - min_y
    };

    let mut rib_soft = NativeBrushConfig::default();
    rib_soft.size = 40.0;
    rib_soft.is_ribbon = true;
    rib_soft.use_pressure = true;
    rib_soft.min_size_factor = 0.05;
    rib_soft.pressure_curve = Some(soft_curve.clone());
    let mut rib_firm = rib_soft.clone();
    rib_firm.pressure_curve = Some(firm_curve.clone());
    assert!(
        ribbon_span_y(&rib_soft, 0.35) > ribbon_span_y(&rib_firm, 0.35) + 12.0,
        "RibbonMeshBuilder must honor per-pen pressure_curve"
    );

    let mut rib_off = rib_soft.clone();
    rib_off.use_pressure = false;
    rib_off.size_sensor = Some(CspSensorConfig {
        use_pressure: true,
        pressure_min: 0.05,
        ..Default::default()
    });
    assert!(
        (ribbon_span_y(&rib_off, 0.15) - ribbon_span_y(&rib_off, 0.95)).abs() < 1e-3,
        "RibbonMeshBuilder must ignore pressure when use_pressure=false"
    );

    // 4. BristleRibbonSimulator honors per-pen pressure_curve and use_pressure = false
    let bristle_span_y = |cfg: &NativeBrushConfig, p: f32| -> f32 {
        let mut sim = BristleRibbonSimulator::new(cfg, 123);
        let mut caps = Vec::new();
        let pts = [
            make_pt(20.0, p, cfg.size, 0.0),
            make_pt(50.0, p, cfg.size, 8.0),
            make_pt(80.0, p, cfg.size, 16.0),
        ];
        sim.step_points(&pts, cfg, &mut caps);
        let min_y = caps
            .iter()
            .map(|c| c.p0_p1[1].min(c.p0_p1[3]))
            .fold(f32::MAX, f32::min);
        let max_y = caps
            .iter()
            .map(|c| c.p0_p1[1].max(c.p0_p1[3]))
            .fold(f32::MIN, f32::max);
        max_y - min_y
    };

    let mut br_soft = NativeBrushConfig::default();
    br_soft.size = 44.0;
    br_soft.use_pressure = true;
    br_soft.min_size_factor = 0.05;
    br_soft.pressure_curve = Some(soft_curve);
    let mut br_firm = br_soft.clone();
    br_firm.pressure_curve = Some(firm_curve);
    assert!(
        bristle_span_y(&br_soft, 0.35) > bristle_span_y(&br_firm, 0.35) + 10.0,
        "BristleRibbonSimulator must honor per-pen pressure_curve"
    );

    let mut br_off = br_soft.clone();
    br_off.use_pressure = false;
    br_off.size_sensor = Some(CspSensorConfig {
        use_pressure: true,
        pressure_min: 0.05,
        ..Default::default()
    });
    assert!(
        (bristle_span_y(&br_off, 0.15) - bristle_span_y(&br_off, 0.95)).abs() < 1e-2,
        "BristleRibbonSimulator must ignore pressure when use_pressure=false"
    );
}

#[test]
fn native_brush_config_deserializes_legacy_and_per_pen_pressure_json() {
    let legacy_json = r#"{"size": 16.0, "usePressure": true}"#;
    let legacy: NativeBrushConfig =
        serde_json::from_str(legacy_json).expect("legacy NativeBrushConfig json must parse");
    assert!((legacy.pressure_smoothing - 0.35).abs() < 1e-5);
    assert!((legacy.pressure_input_min - 0.0).abs() < 1e-5);
    assert!((legacy.pressure_input_max - 1.0).abs() < 1e-5);
    assert!(!legacy.ignore_global_pressure_curve);

    let custom_json = r#"{
        "size": 22.0,
        "usePressure": true,
        "pressureCurveGamma": 0.62,
        "pressureSmoothing": 0.78,
        "pressureInputMin": 0.12,
        "pressureInputMax": 0.84,
        "ignoreGlobalPressureCurve": true
    }"#;
    let custom: NativeBrushConfig =
        serde_json::from_str(custom_json).expect("custom NativeBrushConfig json must parse");
    assert!((custom.pressure_curve_gamma - 0.62).abs() < 1e-5);
    assert!((custom.pressure_smoothing - 0.78).abs() < 1e-5);
    assert!((custom.pressure_input_min - 0.12).abs() < 1e-5);
    assert!((custom.pressure_input_max - 0.84).abs() < 1e-5);
    assert!(custom.ignore_global_pressure_curve);
}

// ============================================================================
// Wave 1 Brush & Stroke Engine Feel Regression Tests (#7, #9, #12, #17)
// ============================================================================

fn mk_pt(x: f64, y: f64, pressure: f32, width: f32, timestamp_ms: f64) -> StrokePoint {
    StrokePoint {
        x,
        y,
        pressure,
        width,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        velocity: 0.0,
        timestamp_ms,
        is_corner: false,
    }
}

#[test]
fn wave1_no_double_start_dab_and_no_directional_bowtie() {
    use crate::brush::CspAngleDynamicsMode;
    use crate::stroke::polyline_to_bezier_segments;

    // 1. Round non-directional brush: emit_initial_point + emit_segment must NEVER double-stamp s=0
    let round_cfg = NativeBrushConfig {
        size: 20.0,
        spacing: 0.25,
        use_pressure: false,
        ..Default::default()
    };
    let pts = [
        mk_pt(50.0, 50.0, 0.8, 20.0, 0.0),
        mk_pt(150.0, 50.0, 0.8, 20.0, 20.0),
    ];
    let segs = polyline_to_bezier_segments(&pts, 0.0);
    let mut emitter = StrokeDabEmitter::new(round_cfg, 101, 1, 1.0);
    let mut dabs = Vec::new();
    emitter.emit_initial_point(&pts[0], None, 0.0, &mut dabs);
    for seg in &segs {
        emitter.emit_segment(seg, None, 0.0, &mut dabs);
    }
    assert!(dabs.len() >= 10, "expected >= 10 dabs, got {}", dabs.len());
    let d01 = (dabs[1].pos_size[0] - dabs[0].pos_size[0])
        .hypot(dabs[1].pos_size[1] - dabs[0].pos_size[1]);
    assert!(
        d01 >= 4.0,
        "No double start dab at s=0! dist(dab0, dab1)={d01:.3} (expected ~5.0)"
    );

    // 2. Directional flat nib dragged vertically (90 deg): initial dab defers until tangent is known!
    let dir_cfg = NativeBrushConfig {
        size: 32.0,
        thickness: 0.25,
        spacing: 0.25,
        use_pressure: false,
        custom_tip_angle_dynamics: CspAngleDynamicsMode::Direction,
        ..Default::default()
    };
    let v_pts = [
        mk_pt(100.0, 50.0, 0.8, 32.0, 0.0),
        mk_pt(100.0, 200.0, 0.8, 32.0, 30.0),
    ];
    let v_segs = polyline_to_bezier_segments(&v_pts, 0.0);
    let mut dir_em = StrokeDabEmitter::new(dir_cfg.clone(), 202, 1, 1.0);
    let mut v_dabs = Vec::new();
    dir_em.emit_initial_point(&v_pts[0], None, 0.0, &mut v_dabs);
    assert_eq!(
        v_dabs.len(),
        0,
        "Directional tip must defer initial dab until first tangent is known"
    );
    for seg in &v_segs {
        dir_em.emit_segment(seg, None, 0.0, &mut v_dabs);
    }
    assert!(!v_dabs.is_empty());
    let first_ang = v_dabs[0].rot_tip[1].atan2(v_dabs[0].rot_tip[0]);
    assert!(
        (first_ang.abs() - std::f32::consts::FRAC_PI_2).abs() < 0.15,
        "First dab on vertical stroke must align with 90 deg tangent (no horizontal bowtie!), got {:.1} deg",
        first_ang.to_degrees()
    );

    // 3. Pure pen-up tap without motion still flushes 1 dab
    let mut tap_em = StrokeDabEmitter::new(dir_cfg, 303, 1, 1.0);
    let mut tap_dabs = Vec::new();
    tap_em.emit_initial_point(&v_pts[0], None, 0.0, &mut tap_dabs);
    assert_eq!(tap_dabs.len(), 0);
    tap_em.flush_pending_initial_point(None, 0.0, &mut tap_dabs);
    assert_eq!(
        tap_dabs.len(),
        1,
        "Pen-up tap without drag must flush deferred initial dab"
    );
}

#[test]
fn wave1_csp_tilt_curves_altitude_linear_invert_and_mouse_bypass() {
    use crate::brush::{evaluate_csp_sensor, CompiledSensorLuts};

    // 1. CSP altitude convention when tilt_curve is present: x=0 is flat, x=1 is upright
    let gpen_tilt = CspSensorConfig {
        use_tilt: true,
        tilt_min: 0.0,
        tilt_max: 1.5,
        tilt_curve: Some(vec![[0.0, 1.0], [1.0, 0.6667]]),
        ..Default::default()
    };
    let gpen_luts = CompiledSensorLuts::from_sensor(Some(&gpen_tilt));
    let upright_v = evaluate_csp_sensor(&gpen_tilt, Some(&gpen_luts), 0.8, 0.05, 0.0, 0.0, 0.5);
    let flat_v = evaluate_csp_sensor(&gpen_tilt, Some(&gpen_luts), 0.8, 0.90, 0.0, 0.0, 0.5);
    assert!(
        flat_v > upright_v + 0.35,
        "CSP tilt curve must evaluate in altitude convention (flat > upright): flat={flat_v:.3}, upright={upright_v:.3}"
    );

    // 2. Mouse / zero-tilt input bypasses tilt scaling completely
    let mouse_v = evaluate_csp_sensor(&gpen_tilt, Some(&gpen_luts), 0.8, 0.0, 0.0, 0.0, 0.5);
    assert!(
        (mouse_v - 1.0).abs() < 1e-4,
        "Zero-tilt mouse input must bypass tilt scaling (=1.0), got {mouse_v:.4}"
    );

    // 3. Linear tilt preset (NO tilt_curve): raw tilt_mag (upright -> tilt_min, flat -> tilt_max)
    let linear_tilt = CspSensorConfig {
        use_tilt: true,
        tilt_min: 0.3,
        tilt_max: 1.0,
        tilt_curve: None,
        ..Default::default()
    };
    let lin_upright = evaluate_csp_sensor(&linear_tilt, None, 0.8, 0.05, 0.0, 0.0, 0.5);
    let lin_flat = evaluate_csp_sensor(&linear_tilt, None, 0.8, 0.95, 0.0, 0.0, 0.5);
    assert!(
        lin_flat > lin_upright + 0.5,
        "Linear tilt preset without curve must grow with tilt_mag: flat={lin_flat:.3}, upright={lin_upright:.3}"
    );

    // 4. tilt_invert (and TS alias invertTilt) flips evaluation direction cleanly
    let inv_json = r#"{"useTilt":true,"tiltMin":0.2,"tiltMax":1.0,"invertTilt":true}"#;
    let inv_sensor: CspSensorConfig =
        serde_json::from_str(inv_json).expect("invertTilt alias must deserialize");
    assert!(inv_sensor.tilt_invert);
    let inv_upright = evaluate_csp_sensor(&inv_sensor, None, 0.8, 0.05, 0.0, 0.0, 0.5);
    let inv_flat = evaluate_csp_sensor(&inv_sensor, None, 0.8, 0.95, 0.0, 0.0, 0.5);
    assert!(
        inv_upright > inv_flat + 0.5,
        "tilt_invert=true must flip tilt response: upright={inv_upright:.3}, flat={inv_flat:.3}"
    );
}

#[test]
fn wave1_canvas_rotation_and_flip_transforms_tilt_and_twist() {
    use crate::stroke::transform_screen_tilt_twist_to_doc;

    // 90 deg CW canvas rotation: tilting pen right (+30, 0) on screen points UP (0, -30) in doc space
    let (tx90, ty90, tw90) =
        transform_screen_tilt_twist_to_doc(30.0, 0.0, 45.0, 90.0, false, false, true);
    assert!(tx90.abs() < 1e-3 && (ty90 + 30.0).abs() < 1e-3, "got ({tx90}, {ty90})");
    assert!((tw90 - 315.0).abs() < 1e-2 || (tw90 + 45.0).abs() < 1e-2, "got tw={tw90}");

    // Horizontal flip mirrors tilt_x and negates twist sign
    let (txf, tyf, twf) =
        transform_screen_tilt_twist_to_doc(25.0, 10.0, 30.0, 0.0, true, false, true);
    assert!((txf + 25.0).abs() < 1e-3 && (tyf - 10.0).abs() < 1e-3);
    assert!((twf - 330.0).abs() < 1e-2 || (twf + 30.0).abs() < 1e-2, "got twf={twf}");

    // Combined rot = +90 deg CW + flip_x = true (must match Camera::viewport_css_to_doc: Flip * R(-rot)):
    // screen (+30, 0) -> R(-90) -> (0, -30) -> Flip(-1, 1) -> (0, -30) (NOT (0, +30)!)
    let (tx_rfx, ty_rfx, _) =
        transform_screen_tilt_twist_to_doc(30.0, 0.0, 0.0, 90.0, true, false, false);
    assert!(
        tx_rfx.abs() < 1e-3 && (ty_rfx + 30.0).abs() < 1e-3,
        "rot=90 + flip_x must apply R(-rot) BEFORE flip (matching viewport_css_to_doc), got ({tx_rfx}, {ty_rfx})"
    );
    // Combined rot = +90 deg CW + flip_y = true: screen (+30, 0) -> R(-90) -> (0, -30) -> Flip(1, -1) -> (0, +30)
    let (tx_rfy, ty_rfy, _) =
        transform_screen_tilt_twist_to_doc(30.0, 0.0, 0.0, 90.0, false, true, false);
    assert!(
        tx_rfy.abs() < 1e-3 && (ty_rfy - 30.0).abs() < 1e-3,
        "rot=90 + flip_y must yield (0, +30), got ({tx_rfy}, {ty_rfy})"
    );

    // Non-Art-Pen guard: transform_twist=false preserves zero twist on rotated canvas
    let (_, _, tw_guard) =
        transform_screen_tilt_twist_to_doc(20.0, 0.0, 0.0, 120.0, false, false, false);
    assert!(
        tw_guard.abs() < 1e-6,
        "Zero-twist non-Art-Pen stylus must stay 0.0 when transform_twist=false, got {tw_guard}"
    );
}

#[test]
fn wave1_dimensionless_resampler_taper_no_beads_and_8k_non_truncation() {
    use crate::stroke::polyline_to_bezier_segments;

    // 1. Rapid 200px -> 4px taper: normalized phase must keep continuous spacing (no dotty beads!)
    let taper_cfg = NativeBrushConfig {
        size: 200.0,
        spacing: 0.2,
        min_size_factor: 0.0,
        use_pressure: true,
        ..Default::default()
    };
    let taper_pts = [
        mk_pt(0.0, 100.0, 1.0, 200.0, 0.0),
        mk_pt(400.0, 100.0, 0.02, 4.0, 40.0),
    ];
    let taper_segs = polyline_to_bezier_segments(&taper_pts, 0.0);
    let mut em = StrokeDabEmitter::new(taper_cfg, 404, 1, 1.0);
    let mut dabs = Vec::new();
    em.emit_initial_point(&taper_pts[0], None, 0.0, &mut dabs);
    for seg in &taper_segs {
        em.emit_segment(seg, None, 0.0, &mut dabs);
    }
    assert!(dabs.len() >= 15);
    for w in dabs.windows(2) {
        let dist = (w[1].pos_size[0] - w[0].pos_size[0]).hypot(w[1].pos_size[1] - w[0].pos_size[1]);
        let avg_diam = (w[0].pos_size[2] + w[1].pos_size[2]).max(0.5);
        let ratio = dist / (avg_diam * 0.2);
        assert!(
            (0.55..=1.65).contains(&ratio),
            "Taper spacing ratio must stay smooth without beads! dist={dist:.2}, avg_diam={avg_diam:.2}, ratio={ratio:.2}"
        );
    }
    let last_x = dabs.last().unwrap().pos_size[0];
    assert!(last_x >= 395.0, "Taper must reach end of segment: last_x={last_x}");

    // 2. 4K/8K Shift-line non-truncation (#17.2): 3500px fine 2px brush (> 2048 dabs!)
    let fine_cfg = NativeBrushConfig {
        size: 2.0,
        spacing: 0.25, // step = 0.5px -> ~7000 dabs across 3500px!
        use_pressure: false,
        ..Default::default()
    };
    let long_pts = [
        mk_pt(0.0, 0.0, 1.0, 2.0, 0.0),
        mk_pt(3500.0, 0.0, 1.0, 2.0, 100.0),
    ];
    let long_segs = polyline_to_bezier_segments(&long_pts, 0.0);
    let mut fine_em = StrokeDabEmitter::new(fine_cfg, 505, 1, 1.0);
    let mut fine_dabs = Vec::new();
    fine_em.emit_initial_point(&long_pts[0], None, 0.0, &mut fine_dabs);
    for seg in &long_segs {
        fine_em.emit_segment(seg, None, 0.0, &mut fine_dabs);
    }
    assert!(
        fine_dabs.len() > 5000,
        "3500px fine line must emit >5000 dabs without 2048 cap, got {}",
        fine_dabs.len()
    );
    let end_x = fine_dabs.last().unwrap().pos_size[0];
    assert!(
        end_x >= 3495.0,
        "3500px fine straight line must reach x>=3495 without truncation, got {end_x}"
    );
}

#[test]
fn wave1_dual_brush_sizing_unclamped_thickness_and_no_white_halo() {
    use crate::brush::{compute_tip_stamp_dimensions, CspDualBrushConfig, DualBrushCompositeMode};
    use crate::stroke::polyline_to_bezier_segments;

    // 1. Secondary brush preserves fg_color/bg_color (#17.3) & respects independent size (#7.8)
    let primary = NativeBrushConfig {
        fg_color: [0.85, 0.15, 0.25],
        bg_color: [0.1, 0.2, 0.9],
        size: 80.0,
        dual_brush: true,
        dual_brush_config: Some(CspDualBrushConfig {
            enabled: true,
            combine_mode: DualBrushCompositeMode::Screen,
            link_size: false,
            size: 16.0,
            spacing: 0.25,
            scatter: 0.3,
            thickness: 1.8,
            ..Default::default()
        }),
        ..Default::default()
    };
    let sec = primary
        .build_secondary_brush_config()
        .expect("secondary brush config");
    assert_eq!(sec.fg_color, primary.fg_color, "Secondary must preserve fg_color (no white halo!)");
    assert_eq!(sec.bg_color, primary.bg_color);
    assert!((sec.dynamics.scatter - 0.3).abs() < 1e-5);
    assert!((sec.thickness - 1.8).abs() < 1e-5, "Secondary thickness > 1.0 must not be clamped");

    // Emit secondary dabs from primary-width segment (width = 80.0): secondary must still be ~16px!
    let pts = [
        mk_pt(0.0, 0.0, 1.0, 80.0, 0.0),
        mk_pt(100.0, 0.0, 1.0, 80.0, 20.0),
    ];
    let segs = polyline_to_bezier_segments(&pts, 0.0);
    let mut sec_em = StrokeDabEmitter::new(sec, 606, 1, 1.0);
    let mut s_dabs = Vec::new();
    sec_em.emit_initial_point(&pts[0], None, 0.0, &mut s_dabs);
    for seg in &segs {
        sec_em.emit_segment(seg, None, 0.0, &mut s_dabs);
    }
    assert!(!s_dabs.is_empty());
    let max_diam = s_dabs
        .iter()
        .map(|d| d.pos_size[2].max(d.pos_size[3]) * 2.0)
        .fold(0.0_f32, f32::max);
    assert!(
        (max_diam - 16.0).abs() < 1.5,
        "Unlinked Dual Brush size=16 on primary=80 must emit ~16px dabs, got {max_diam:.2}"
    );

    // 2. Unclamped thickness > 1.0 (#17.4): Rough Pen (1.5) & .sut (4.0) produce elongated ellipses
    let (hw15, hh15) = compute_tip_stamp_dimensions(40.0, 1.5, false, 1.0);
    assert!(
        (hh15 / hw15 - 1.5).abs() < 0.05,
        "thickness=1.5 must elongate vertical axis: hw={hw15:.2}, hh={hh15:.2}"
    );
    let (hw40, hh40) = compute_tip_stamp_dimensions(40.0, 4.0, false, 1.0);
    assert!(
        (hh40 / hw40 - 4.0).abs() < 0.1,
        "thickness=4.0 (.sut) must preserve 4:1 ratio: hw={hw40:.2}, hh={hh40:.2}"
    );

    // 3. Backward-compatible camelCase TS serde aliases
    let ts_json = r#"{
        "size": 24.0,
        "stabilizerMode": "pull-string",
        "pullStringRadius": 18.0,
        "dualBrush": true,
        "dualBrushConfig": {
            "enabled": true,
            "compositeMode": "subtract",
            "linkSizeWithMain": false,
            "size": 14.0,
            "scatter": 0.4
        },
        "naturalPaint": {
            "enabled": true,
            "penetrationCurvePoints": [[0.0, 0.0], [0.5, 0.72], [1.0, 1.0]]
        }
    }"#;
    let parsed: NativeBrushConfig =
        serde_json::from_str(ts_json).expect("TS camelCase aliases must deserialize");
    assert_eq!(parsed.stabilizer_mode, crate::stroke::StabilizerMode::PullString);
    assert!((parsed.pull_string_radius - 18.0).abs() < 1e-4);
    let dc = parsed.dual_brush_config.unwrap();
    assert_eq!(dc.combine_mode, DualBrushCompositeMode::Subtract);
    assert!(!dc.link_size);
    assert!((dc.scatter - 0.4).abs() < 1e-4);
    assert_eq!(
        parsed.natural_paint.unwrap().penetration_curve_points.unwrap().len(),
        3
    );
}

#[test]
fn wave1_flick_taper_high_zoom_no_panic_and_honest_dwell_gate() {
    use crate::stroke::{FlickTaperConfig, TaperEngine};

    // 1. P0 #17.1 regression: flick taper at zoom=8.0, 32.0, 64.0 must NEVER panic and must taper!
    for &zoom in &[1.0_f64, 4.0, 8.0, 32.0, 64.0] {
        let mut pts = Vec::new();
        for i in 0..=16 {
            let t = i as f64 * 4.0;
            // Fast 2.5 screen-px/ms motion scaled to doc space at `zoom`
            let x = 100.0 + (2.5 / zoom) * t;
            pts.push(mk_pt(x, 100.0, 0.6, 12.0, t));
        }
        let lift_ms = pts.last().unwrap().timestamp_ms + 4.0;
        let tail = TaperEngine::compute_flick_taper_with_raw_motion(
            &pts,
            lift_ms,
            zoom,
            12.0,
            FlickTaperConfig::default(),
            None,
        );
        assert!(
            !tail.is_empty(),
            "Fast flick at zoom={zoom} must produce a tapered tail without panicking!"
        );
        assert!(
            tail.last().unwrap().width < pts.last().unwrap().width * 0.4,
            "Flick tail at zoom={zoom} must narrow toward a point"
        );
    }

    // 2. Honest pre-catch-up dwell gate (#7.12): pausing 65ms before pen-up suppresses flick
    //    even under heavy stabilization where flush_catch_up generates trailing points!
    let mut pipe = NativeStrokePipeline::new();
    pipe.begin(100.0, 200.0, 0.8, 0.0, 0.0, 0.0, 0.0, false, None, gpen_cfg(45.0));
    for i in 1..=25 {
        let t = i as f64 * DT;
        pipe.push_move(100.0 + 3.0 * t, 200.0, 0.8, 0.0, 0.0, 0.0, t, false);
    }
    let last_move_x = 100.0 + 3.0 * 25.0 * DT;
    let last_move_t = 25.0 * DT;
    // Hold stationary for 65ms before lifting
    for k in 1..=15 {
        pipe.push_move(last_move_x, 200.0, 0.8, 0.0, 0.0, 0.0, last_move_t + k as f64 * DT, false);
    }
    let finalized = pipe.end(last_move_t + 70.0).finalized_points.unwrap();
    let end_x = finalized.last().unwrap().x;
    assert!(
        end_x <= last_move_x + 4.0,
        "Paused pen-up must NOT fire a ballistic flick tail! end_x={end_x:.2} vs stop={last_move_x:.2}"
    );
}

#[test]
fn wave1_stabilizer_circular_twist_pull_string_stationary_swell_post_correction_and_ruler_zoom() {
    use crate::brush::resolve_dab_angle_rad_independent;
    use crate::stroke::{
        PerspectiveMode, PerspectiveRulerConfig, PerspectiveSnapSession, StabilizerMode,
        VanishingPoint,
    };

    // 1. Circular twist EMA across 350 -> 10 deg wrap passes cleanly through 0 deg (not 180 deg!)
    let mut stab = InputStabilizer::new(StabilizerConfig::default());
    stab.reset();
    let _ = stab.process(100.0, 100.0, 0.7, 0.0, 0.0, 350.0, 0.0);
    let mut last_twist = 350.0;
    for i in 1..=12 {
        let s = stab.process(100.0 + i as f64 * 4.0, 100.0, 0.7, 0.0, 0.0, 10.0, i as f64 * 8.0);
        last_twist = s.twist;
        assert!(
            !(90.0..270.0).contains(&last_twist),
            "Twist EMA must wrap shortest-arc across 0/360, never sweep through 180! got {last_twist}"
        );
    }
    assert!(last_twist < 25.0 || last_twist > 345.0, "got {last_twist}");

    // 2. Pull-String ("Lazy Mouse") mode holds inside radius, then follows cleanly outside
    let mut pipe = NativeStrokePipeline::new();
    pipe.set_stabilizer_mode(StabilizerMode::PullString, 20.0);
    pipe.begin(100.0, 100.0, 0.8, 0.0, 0.0, 0.0, 0.0, false, None, gpen_cfg(0.0));
    let s_inside = pipe.push_move(110.0, 100.0, 0.8, 0.0, 0.0, 0.0, 8.0, false);
    assert!(
        s_inside.sealed_segments.is_empty() && pipe.committed_points().len() == 1,
        "Pull-String must not advance inside pull_string_radius"
    );
    assert!(
        pipe.build_predicted_head_at(8.0).is_empty(),
        "Pull-String must not emit spear prediction"
    );
    let _ = pipe.push_move(160.0, 100.0, 0.8, 0.0, 0.0, 0.0, 16.0, false);
    assert_eq!(
        pipe.committed_points().len(),
        2,
        "Pull-String must advance committed knot once pointer exceeds radius"
    );
    let s_outside = pipe.push_move(200.0, 100.0, 0.8, 0.0, 0.0, 0.0, 24.0, false);
    assert!(
        !s_outside.sealed_segments.is_empty(),
        "Pull-String must seal spline segments cleanly as pointer drags past radius"
    );

    // 3. Stationary press-and-swell emits initial_point with wider width
    let mut swell_pipe = NativeStrokePipeline::new();
    swell_pipe.begin(200.0, 200.0, 0.15, 0.0, 0.0, 0.0, 0.0, false, None, gpen_cfg(10.0));
    let mut swelled_width = 0.0_f32;
    for i in 1..=8 {
        let p = (0.15 + i as f32 * 0.1).min(0.95);
        let st = swell_pipe.push_move(200.0, 200.0, p, 0.0, 0.0, 0.0, i as f64 * 10.0, false);
        if let Some(pt) = st.initial_point {
            swelled_width = swelled_width.max(pt.width);
        }
    }
    assert!(
        swelled_width > 8.0,
        "Stationary press-and-swell must emit wider initial_point (got {swelled_width:.2})"
    );

    // 4. Hairline width with min_size_factor == 0.0 has NO 0.02 bloat on large 200px brush (#7.23)
    let hairline_w = calculate_stroke_width(0.002, 200.0, true, 0.0, 1.0, None);
    assert!(
        hairline_w < 1.0,
        "200px brush at p=0.002 with min_size_factor=0.0 must stay hairline (<1px, not 4px!), got {hairline_w:.3}"
    );

    // 5. Post-correction recomputes exact width via calculate_stroke_width
    let mut pc_cfg = gpen_cfg(10.0);
    pc_cfg.post_correction = 8;
    let trace: Vec<_> = (0..=20)
        .map(|i| {
            let t = i as f64 * 5.0;
            let p = if i < 10 { 0.2 + i as f32 * 0.07 } else { 0.9 - (i - 10) as f32 * 0.08 };
            (50.0 + i as f64 * 10.0, 50.0 + (i as f64 * 0.4).sin() * 5.0, p, t)
        })
        .collect();
    let pc_pts = run_trace(&trace, pc_cfg);
    assert!(pc_pts.len() >= 10);
    for pt in &pc_pts {
        let expected_w = calculate_stroke_width(pt.pressure, 12.0, true, 0.0, 1.0, None);
        assert!(
            (pt.width - expected_w).abs() < 0.05,
            "Post-corrected width must match smoothed pressure exactly: w={:.3} vs expected={:.3}",
            pt.width,
            expected_w
        );
    }

    // 6. Independent RNG draws for angle_random vs angle_jitter (#7.27)
    let a_no_j = resolve_dab_angle_rad_independent(
        0.0,
        crate::brush::CspAngleDynamicsMode::Random,
        1.0,
        0.0,
        0.0,
        0.0,
        0.0,
        0.0,
        0.0,
        0.4,
        -0.7,
    );
    let a_with_j = resolve_dab_angle_rad_independent(
        0.0,
        crate::brush::CspAngleDynamicsMode::Random,
        1.0,
        0.5,
        0.0,
        0.0,
        0.0,
        0.0,
        0.0,
        0.4,
        -0.7,
    );
    assert!(
        (a_no_j - a_with_j).abs() > 0.5,
        "angle_jitter must perturb independently from angle_random"
    );

    // 7. Perspective ruler lock threshold scales inversely with zoom (#17.5)
    let pr = PerspectiveRulerConfig {
        enabled: true,
        visible: true,
        snap_enabled: true,
        mode: PerspectiveMode::TwoPoint,
        horizon_angle: 0.0,
        vanishing_points: vec![
            VanishingPoint {
                id: "vp1".to_string(),
                x: 500.0,
                y: 0.0,
                enabled: true,
            },
            VanishingPoint {
                id: "vp2".to_string(),
                x: 0.0,
                y: 500.0,
                enabled: true,
            },
        ],
    };
    let mut sess_1x = PerspectiveSnapSession::begin_with_zoom(&pr, 100.0, 100.0, 1.0, false);
    let mut sess_8x = PerspectiveSnapSession::begin_with_zoom(&pr, 100.0, 100.0, 8.0, false);
    // Move 2.5 doc px (= 20 screen px at 8x, only 2.5 screen px at 1x)
    let _ = sess_1x.snap(102.5, 100.0, false);
    let _ = sess_8x.snap(102.5, 100.0, false);
    assert!(
        sess_8x.locked_axis().is_some() && sess_1x.locked_axis().is_none(),
        "Perspective ruler lock threshold must scale inversely with zoom (locked at 8x, unlocked at 1x)"
    );
}

#[test]
fn wave1_ephemeral_prediction_dwell_decay_and_curvature_damping() {
    use crate::stroke::{build_predicted_segments_at, PredictionConfig};

    let mut pipe = NativeStrokePipeline::new();
    pipe.begin(100.0, 100.0, 0.8, 0.0, 0.0, 0.0, 0.0, false, None, gpen_cfg(25.0));
    for i in 1..=20 {
        let t = i as f64 * DT;
        pipe.push_move(100.0 + i as f64 * 12.0, 100.0, 0.8, 0.0, 0.0, 0.0, t, false);
    }
    let last_t = 20.0 * DT;
    let committed_tip_x = pipe.committed_points().last().unwrap().x;
    let raw_tip_x = pipe.stabilizer().last_raw().0;

    let lead_past_tip = |segs: &[crate::stroke::CubicBezierSegment]| -> f64 {
        segs.last()
            .map(|s| (s.p3.x - committed_tip_x).max(0.0))
            .unwrap_or(0.0)
    };

    // 1. Default live head renders strictly the unsealed provisional spline tail:
    //    NEVER overshoots past committed tip or raw cursor (eliminates jelly spear & raw-bridge jitter!).
    let default_head = pipe.build_predicted_head_at(last_t);
    assert!(
        !default_head.is_empty(),
        "Active stroke should still expose its unsealed provisional tail segment"
    );
    assert!(
        lead_past_tip(&default_head) <= 1e-6,
        "Default live head must NEVER shoot past committed tip, got {:.2}px",
        lead_past_tip(&default_head)
    );
    assert!(
        default_head.last().unwrap().p3.x <= raw_tip_x + 1e-6,
        "Default live head must NEVER overshoot raw cursor"
    );

    // 2. Explicit opt-in speculative config still honors dwell decay cleanly
    let opt_in = PredictionConfig {
        lookahead_ms: 12.0,
        max_lookahead_screen_px: 28.0,
        max_catchup_screen_px: 64.0,
    };
    let pred_fresh =
        build_predicted_segments_at(pipe.spline(), pipe.stabilizer(), 1.0, last_t, opt_in);
    let pred_stale =
        build_predicted_segments_at(pipe.spline(), pipe.stabilizer(), 1.0, last_t + 80.0, opt_in);
    let fresh_lead = lead_past_tip(&pred_fresh);
    let stale_lead = lead_past_tip(&pred_stale);
    assert!(
        fresh_lead > 10.0,
        "Opt-in speculative prediction should lead beyond committed tip, got {fresh_lead:.2}"
    );
    assert!(
        stale_lead < 1.0,
        "Stationary dwell (80ms) must decay opt-in prediction lead to ~0: fresh={fresh_lead:.2}, stale={stale_lead:.2}"
    );
}

#[test]
fn wave1_ribbon_single_opacity_taper_color_jitter_and_tangent_subtip() {
    use crate::brush::{BrushDynamics, CspSubTipOrder};
    use crate::stroke::CspTaperSettings;

    let mut cfg = NativeBrushConfig {
        size: 32.0,
        opacity: 0.45,
        flow: 1.0,
        brush_density: 1.0,
        use_pressure: false,
        is_ribbon: true,
        sub_tip_order: CspSubTipOrder::Direction,
        dynamics: BrushDynamics {
            color_jitter_enabled: true,
            color_jitter_per_dab: false,
            hue_jitter: 0.4,
            ..Default::default()
        },
        taper: Some(CspTaperSettings {
            use_in: true,
            use_out: true,
            in_length: 40.0,
            out_length: 40.0,
            in_out_type: 2,
            affect_size: true,
            min_size_ratio: 0.1,
            ..Default::default()
        }),
        ..Default::default()
    };
    cfg.fg_color = [0.9, 0.2, 0.2];

    let pts: Vec<StrokePoint> = (0..=20)
        .map(|i| {
            let x = if i <= 10 { i as f64 * 12.0 } else { 120.0 };
            let y = if i <= 10 { 100.0 } else { 100.0 + (i - 10) as f64 * 12.0 };
            mk_pt(x, y, 1.0, 32.0, i as f64 * 8.0)
        })
        .collect();
    let total_len = 240.0;
    let mut rb = RibbonMeshBuilder::new(64, 64, 4, 777);
    let mut verts = Vec::new();
    let _ = rb.push_points_with_taper(&pts, &cfg, Some(total_len), 0.0, &mut verts);
    let _ = rb.finish(&cfg, &mut verts);
    assert!(verts.len() >= 12);

    // 1. Single opacity: vertex fg_alpha[3] must NOT bake config.opacity=0.45 (TILE_COMMIT applies it ONCE!)
    let max_vert_a = verts.iter().map(|v| v.fg_alpha[3]).fold(0.0_f32, f32::max);
    assert!(
        max_vert_a > 0.90,
        "Ribbon vertex alpha must stay near flow*density (~1.0), NOT multiply config.opacity^2! got {max_vert_a:.3}"
    );

    // 2. Per-stroke color jitter stays uniform across all vertices
    let first_rgb = [verts[0].fg_alpha[0], verts[0].fg_alpha[1], verts[0].fg_alpha[2]];
    for v in &verts {
        assert!((v.fg_alpha[0] - first_rgb[0]).abs() < 1e-4);
        assert!((v.fg_alpha[1] - first_rgb[1]).abs() < 1e-4);
        assert!((v.fg_alpha[2] - first_rgb[2]).abs() < 1e-4);
    }

    // 3. Real tangent passed to sub_tip_order=Direction produces distinct sub-tip indices on 0 vs 90 deg legs
    let first_sub = verts.first().unwrap().sub_bg[0];
    let last_sub = verts.last().unwrap().sub_bg[0];
    assert!(
        (first_sub - last_sub).abs() > 0.5,
        "Direction sub-tip selection must respond to real ribbon tangent: first={first_sub}, last={last_sub}"
    );
}

#[test]
fn wave1_telemetry_no_leak_and_hybrid_accum_no_windup() {
    use crate::brush::{BrushRenderMode, CspDualBrushConfig, NaturalPaintSettings};
    use crate::stroke::polyline_to_bezier_segments;

    let pts = [
        mk_pt(0.0, 100.0, 0.9, 24.0, 0.0),
        mk_pt(400.0, 100.0, 0.9, 24.0, 40.0),
    ];
    let segs = polyline_to_bezier_segments(&pts, 0.0);

    // 1. Standard Stamp primary & Dual Brush secondary emitters never accumulate telemetry
    let stamp_cfg = NativeBrushConfig {
        size: 24.0,
        spacing: 0.1,
        dual_brush: true,
        dual_brush_config: Some(CspDualBrushConfig {
            enabled: true,
            spacing: 0.1,
            ..Default::default()
        }),
        ..Default::default()
    };
    let mut stamp_em = StrokeDabEmitter::new(stamp_cfg.clone(), 1, 1, 1.0);
    let mut sec_em = StrokeDabEmitter::new(stamp_cfg.build_secondary_brush_config().unwrap(), 2, 1, 1.0);
    let mut dabs = Vec::new();
    let mut s_dabs = Vec::new();
    stamp_em.emit_initial_point(&pts[0], None, 0.0, &mut dabs);
    sec_em.emit_initial_point(&pts[0], None, 0.0, &mut s_dabs);
    for seg in &segs {
        stamp_em.emit_segment(seg, None, 0.0, &mut dabs);
        sec_em.emit_segment(seg, None, 0.0, &mut s_dabs);
    }
    assert!(dabs.len() > 100 && s_dabs.len() > 100);
    assert!(
        stamp_em.take_telemetry().is_empty(),
        "Standard Stamp emitter must never accumulate telemetry"
    );
    assert!(
        sec_em.take_telemetry().is_empty(),
        "Secondary Dual Brush emitter must never accumulate telemetry"
    );

    // 2. ColorMixingStamp primary records 1:1 telemetry while clone_for_prediction is O(1) empty
    let cmix_cfg = NativeBrushConfig {
        size: 24.0,
        spacing: 0.1,
        color_mixing: true,
        ..Default::default()
    };
    let mut cmix_em = StrokeDabEmitter::new(cmix_cfg, 3, 1, 1.0);
    let mut cm_dabs = Vec::new();
    cmix_em.emit_initial_point(&pts[0], None, 0.0, &mut cm_dabs);
    for seg in &segs {
        cmix_em.emit_segment(seg, None, 0.0, &mut cm_dabs);
    }
    let mut pred_em = cmix_em.clone_for_prediction();
    assert!(
        pred_em.take_telemetry().is_empty(),
        "clone_for_prediction must not clone accumulated telemetry"
    );
    let mut pred_dabs = Vec::new();
    pred_em.emit_segment(&segs[0], None, 0.0, &mut pred_dabs);
    assert!(
        pred_em.take_telemetry().is_empty(),
        "prediction emitter must keep telemetry recording disabled"
    );
    assert_eq!(
        cmix_em.take_telemetry().len(),
        cm_dabs.len(),
        "ColorMixingStamp primary must preserve exact 1:1 telemetry"
    );

    // 3. BristleHybrid accumulator never winds up across fast strokes & dumps no backlog on slow end
    let hybrid_cfg = NativeBrushConfig {
        size: 40.0,
        spacing: 0.12,
        render_mode: BrushRenderMode::BristleHybrid,
        natural_paint: Some(NaturalPaintSettings {
            enabled: true,
            ..Default::default()
        }),
        ..Default::default()
    };
    let mut sim = BristleRibbonSimulator::new(&hybrid_cfg, 42);
    let fast_pts: Vec<StrokePoint> = (0..=20)
        .map(|i| mk_pt(i as f64 * 35.0, 100.0, 0.85, 40.0, i as f64 * 4.0))
        .collect();
    let mut fast_caps = Vec::new();
    sim.step_points(&fast_pts, &hybrid_cfg, &mut fast_caps);
    let fast_hybrid = fast_caps
        .iter()
        .filter(|c| (c.strand[3] as u32 & 2) != 0)
        .count();
    assert!(
        fast_hybrid >= 80,
        "700px BristleHybrid stroke at spacing=0.12 (~4.8px) must emit ~145 hybrid stamps during fast motion (not 1/substep!), got {fast_hybrid}"
    );
    // Slow tiny final step (3px < hybrid_spacing 4.8px) must emit at most 1 hybrid stamp (zero backlog dump!)
    let mut slow_caps = Vec::new();
    sim.step_points(
        &[mk_pt(703.0, 100.0, 0.85, 40.0, 100.0)],
        &hybrid_cfg,
        &mut slow_caps,
    );
    let slow_hybrid = slow_caps
        .iter()
        .filter(|c| (c.strand[3] as u32 & 2) != 0)
        .count();
    assert!(
        slow_hybrid <= 1,
        "Slow 3px step after fast BristleHybrid stroke must NOT dump backlog stamps! got {slow_hybrid}"
    );
}

#[test]
fn brush_feel_no_overshoot_or_jelly_head_during_live_stroke() {
    // At stab=0, stab=10 (G-Pen default), and stab=25, live head geometry must NEVER extend past
    // either the committed stabilized tip or the raw cursor position.
    for stab in [0.0f32, 10.0, 25.0] {
        let mut pipe = NativeStrokePipeline::new();
        pipe.begin(50.0, 100.0, 0.8, 0.0, 0.0, 0.0, 0.0, false, None, gpen_cfg(stab));
        for i in 1..=25 {
            let t = i as f64 * DT;
            let raw_x = 50.0 + i as f64 * 10.0;
            let raw_y = 100.0 + (i as f64 * 0.25).sin() * 20.0;
            pipe.push_move(raw_x, raw_y, 0.8, 0.0, 0.0, 0.0, t, false);
            let head = pipe.build_predicted_head_at(t);
            let committed_last = pipe.committed_points().last().unwrap();
            if let Some(last_seg) = head.last() {
                assert!(
                    (last_seg.p3.x - committed_last.x).hypot(last_seg.p3.y - committed_last.y) < 1e-6,
                    "Live head must end strictly on committed tip (stab={stab}): head=({:.2},{:.2}) vs tip=({:.2},{:.2})",
                    last_seg.p3.x,
                    last_seg.p3.y,
                    committed_last.x,
                    committed_last.y
                );
                assert!(
                    last_seg.p3.x <= raw_x + 1e-6,
                    "Live head must never shoot past raw cursor X (stab={stab}): {:.2} > {:.2}",
                    last_seg.p3.x,
                    raw_x
                );
            }
        }
    }
}

#[test]
fn brush_feel_zero_inertial_slip_on_sharp_turn_and_reversal() {
    // 1. 90-degree turn with sharp_corners=false: single-stage tracker must IMMEDIATELY steer
    //    into +Y on the very first downward step (zero 3-stage horizontal slide-out!).
    let mut stab = InputStabilizer::new(StabilizerConfig {
        stabilization: 15.0,
        sharp_corners: false,
        zoom: 1.0,
        pressure_smoothing: 0.35,
    });
    let mut t = 0.0;
    for i in 0..30 {
        stab.process(100.0 + i as f64 * 4.0, 100.0, 0.7, 0.0, 0.0, 0.0, t);
        t += DT;
    }
    let corner_x = 100.0 + 29.0 * 4.0;
    let before = stab.last_output();
    let s_turn = stab.process(corner_x, 104.0, 0.7, 0.0, 0.0, 0.0, t);
    let dx = s_turn.x - before.0;
    let dy = s_turn.y - before.1;
    let lag_x = corner_x - before.0;
    // Direction vector (dx, dy) must point directly toward (corner_x, 104.0) from `before`
    let expected_slope = 4.0 / lag_x.max(1e-6);
    let actual_slope = dy / dx.max(1e-6);
    assert!(
        dy > 0.3 && (actual_slope - expected_slope).abs() < 0.05,
        "Turn step must steer straight toward pen (zero inertia): dy={dy:.3}, actual_slope={actual_slope:.3} vs expected={expected_slope:.3}"
    );

    // 2. 180-degree reversal: once cursor moves left of the stabilized tip, the tip must NEVER
    //    keep sliding right away from the cursor (the classic 3-stage cascade jelly bug!).
    let mut rev = InputStabilizer::new(StabilizerConfig {
        stabilization: 20.0,
        sharp_corners: false,
        zoom: 1.0,
        pressure_smoothing: 0.35,
    });
    let mut tr = 0.0;
    for i in 0..30 {
        rev.process(100.0 + i as f64 * 5.0, 100.0, 0.7, 0.0, 0.0, 0.0, tr);
        tr += DT;
    }
    let peak_x = 100.0 + 29.0 * 5.0;
    let mut prev_x = rev.last_output().0;
    for k in 1..=20 {
        let cur_raw_x = peak_x - k as f64 * 5.0;
        let s = rev.process(cur_raw_x, 100.0, 0.7, 0.0, 0.0, 0.0, tr);
        if cur_raw_x < prev_x {
            assert!(
                s.x <= prev_x + 1e-9,
                "Stabilizer slid RIGHT (+X) away from reversing cursor at step {k}: prev={prev_x:.2} -> now={:.2} while cursor={cur_raw_x:.2}",
                s.x
            );
        }
        prev_x = s.x;
        tr += DT;
    }
}

#[test]
fn brush_feel_no_gain_pumping_on_quantized_slow_stroke() {
    // 1. Alternating quantized 0px / 1px steps (typical slow integer mouse/tablet packets at 240Hz):
    //    must hold rock-steady spatial lag with ZERO `k_time` pumping on 0px packets and ZERO overshoot.
    let mut stab = InputStabilizer::new(StabilizerConfig {
        stabilization: 10.0,
        sharp_corners: false,
        zoom: 1.0,
        pressure_smoothing: 0.35,
    });
    let mut raw_x = 100.0;
    let mut prev_out_x = 100.0;
    let mut min_lag = f64::INFINITY;
    let mut max_lag = 0.0f64;
    let mut max_zero_pkt_drift = 0.0f64;
    let mut t = 0.0;
    stab.process(raw_x, 100.0, 0.7, 0.0, 0.0, 0.0, t);
    for i in 1..=160 {
        t += DT;
        let moved_raw = i % 2 == 1;
        if moved_raw {
            raw_x += 1.0;
        }
        let s = stab.process(raw_x, 100.0, 0.7, 0.0, 0.0, 0.0, t);
        let dx = s.x - prev_out_x;
        assert!(dx >= -1e-9, "Slow stroke moved backward: dx={dx}");
        assert!(s.x <= raw_x + 1e-9, "Slow stroke overshot raw cursor");
        if i > 60 {
            let lag = raw_x - s.x;
            min_lag = min_lag.min(lag);
            max_lag = max_lag.max(lag);
            if !moved_raw {
                max_zero_pkt_drift = max_zero_pkt_drift.max(dx.abs());
            }
        }
        prev_out_x = s.x;
    }
    assert!(
        max_zero_pkt_drift < 1e-6,
        "0px packets during slow stroke must not trigger k_time pumping drift, got {max_zero_pkt_drift:.4}px"
    );
    assert!(
        max_lag - min_lag < 0.05,
        "Quantized slow stroke lag must stay steady without pumping: min={min_lag:.3}, max={max_lag:.3}"
    );

    // 2. Integer 45-degree mouse staircase (+1 X on odd, +1 Y on even) glides smoothly along y == x
    let mut stair = InputStabilizer::new(StabilizerConfig {
        stabilization: 10.0,
        sharp_corners: false,
        zoom: 1.0,
        pressure_smoothing: 0.35,
    });
    let mut sx = 100.0;
    let mut sy = 100.0;
    let mut max_perp = 0.0f64;
    let mut ts = 0.0;
    stair.process(sx, sy, 0.7, 0.0, 0.0, 0.0, ts);
    for i in 1..=120 {
        ts += DT;
        if i % 2 == 1 {
            sx += 1.0;
        } else {
            sy += 1.0;
        }
        let s = stair.process(sx, sy, 0.7, 0.0, 0.0, 0.0, ts);
        if i > 20 {
            // Alternating (+1 X, +1 Y) staircase has mean centerline y = x - 0.5
            let perp = ((s.x - s.y) - 0.5).abs() / std::f64::consts::SQRT_2;
            max_perp = max_perp.max(perp);
        }
    }
    assert!(
        max_perp < 0.10,
        "45-degree quantized staircase should smooth cleanly around centerline, got max_perp={max_perp:.3}px"
    );
}

#[test]
fn brush_feel_zero_stab_filters_coil_noise_without_dropping_slow_500hz_strokes() {
    // Phase A: stabilization 0.0 is a true raw bypass — every raw sample is emitted 1:1
    // (no min-emit coalescing, no pressure/tilt/twist filtering). Zig-zag micro-knots are
    // intentionally preserved here; simplification/cleanup belongs to a non-zero tolerance.
    let mut noise_pipe = NativeStrokePipeline::new();
    noise_pipe.begin(200.0, 200.0, 0.6, 0.0, 0.0, 0.0, 0.0, false, None, gpen_cfg(0.0));
    for i in 1..=40 {
        let jitter = if i % 2 == 0 { 0.15 } else { -0.15 };
        noise_pipe.push_move(200.0 + jitter, 200.0 - jitter, 0.6, 0.0, 0.0, 0.0, i as f64 * 2.0, false);
    }
    assert_eq!(
        noise_pipe.committed_points().len(),
        41,
        "Raw bypass at stab=0 must emit every sample 1:1 (touchdown + 40 moves)"
    );
    let last_noise = noise_pipe.committed_points().last().unwrap();
    assert!((last_noise.x - (200.0 + 0.15)).abs() < 1e-9);
    assert!((last_noise.y - (200.0 - 0.15)).abs() < 1e-9);

    // 2. Very slow 500 Hz stroke (0.04 px/packet for 200 packets = 8.0 px total) at stab=0
    //    must emit every sample and track to the exact final coordinate.
    let mut slow_pipe = NativeStrokePipeline::new();
    slow_pipe.begin(100.0, 100.0, 0.6, 0.0, 0.0, 0.0, 0.0, false, None, gpen_cfg(0.0));
    for i in 1..=200 {
        slow_pipe.push_move(100.0 + i as f64 * 0.04, 100.0, 0.6, 0.0, 0.0, 0.0, i as f64 * 2.0, false);
    }
    assert_eq!(
        slow_pipe.committed_points().len(),
        201,
        "Raw bypass at stab=0 must not drop any of the 200 slow samples"
    );
    let last_x = slow_pipe.committed_points().last().unwrap().x;
    assert!(
        (last_x - 108.0).abs() < 1e-9,
        "Raw bypass must track to the exact final x=108.0, got {last_x:.4}"
    );
}

#[test]
fn brush_feel_normal_speed_lift_never_slides_past_pen_up() {
    // Ordinary drawing speed (0.8 px/ms, previously above the old 0.55 px/ms flick threshold)
    // must stop cleanly at the exact pen-up coordinate without sliding further than intended.
    let mut trace = Vec::new();
    for i in 0..=40 {
        let t = i as f64 * DT;
        trace.push((100.0 + 0.8 * t, 200.0, 0.65f32, t));
    }
    let lift_x = trace.last().unwrap().0;
    let pts = run_trace(&trace, gpen_cfg(10.0));
    let end_x = pts.last().unwrap().x;
    assert!(
        (end_x - lift_x).abs() < 0.1,
        "Normal 0.8px/ms stroke slid past pen-up! end_x={end_x:.2} vs lift_x={lift_x:.2}"
    );

    // Genuine brisk flick (3.0 px/ms) with enable_flick_taper still tapers cleanly, capped <= 24.5px.
    let flick_trace = fast_flick_trace();
    let flick_lift_x = flick_trace.last().unwrap().0;
    let flick_pts = run_trace(&flick_trace, gpen_cfg(10.0));
    let flick_ext = flick_pts.last().unwrap().x - flick_lift_x;
    assert!(
        flick_ext > 2.0 && flick_ext <= 24.5,
        "Fast 3.0px/ms flick tail should stay crisp and tightly capped (<=24.5px), got {flick_ext:.2}px"
    );
}

#[test]
fn brush_feel_fast_curvy_three_has_no_ink_bumps_across_zooms() {
    // Regression for Huion Kamvas 13 / Windows 11 bug: drawing a fast curvy '3' with
    // G-Pen size 12 (stabilization=10, sharp_corners=true) at 50%–83% zoom previously
    // triggered false sharp-corner snaps on smooth curved arcs and backtracking snaps at
    // tight cusps, producing visible protruding "ink bumps".
    let eval_cubic = |p0: (f64, f64), p1: (f64, f64), p2: (f64, f64), p3: (f64, f64), t: f64| {
        let u = 1.0 - t;
        let u2 = u * u;
        let t2 = t * t;
        (
            u2 * u * p0.0 + 3.0 * u2 * t * p1.0 + 3.0 * u * t2 * p2.0 + t2 * t * p3.0,
            u2 * u * p0.1 + 3.0 * u2 * t * p1.1 + 3.0 * u * t2 * p2.1 + t2 * t * p3.1,
        )
    };

    let build_three = |scale: f64, n_per_seg: usize, dt_ms: f64, narrow: bool| {
        let (c1, c2) = if narrow {
            (
                (
                    (20.0 * scale, 35.0 * scale),
                    (110.0 * scale, -15.0 * scale),
                    (95.0 * scale, 20.0 * scale),
                    (35.0 * scale, 70.0 * scale),
                ),
                (
                    (35.0 * scale, 70.0 * scale),
                    (95.0 * scale, 65.0 * scale),
                    (80.0 * scale, 100.0 * scale),
                    (15.0 * scale, 155.0 * scale),
                ),
            )
        } else {
            (
                (
                    (20.0 * scale, 25.0 * scale),
                    (120.0 * scale, -5.0 * scale),
                    (120.0 * scale, 45.0 * scale),
                    (40.0 * scale, 75.0 * scale),
                ),
                (
                    (40.0 * scale, 75.0 * scale),
                    (130.0 * scale, 75.0 * scale),
                    (115.0 * scale, 130.0 * scale),
                    (20.0 * scale, 160.0 * scale),
                ),
            )
        };
        let mut pts = Vec::new();
        let mut t = 0.0;
        for i in 0..n_per_seg {
            let (x, y) = eval_cubic(c1.0, c1.1, c1.2, c1.3, i as f64 / n_per_seg as f64);
            pts.push((x, y, 0.72f32, t));
            t += dt_ms;
        }
        for i in 0..=n_per_seg {
            let (x, y) = eval_cubic(c2.0, c2.1, c2.2, c2.3, i as f64 / n_per_seg as f64);
            pts.push((x, y, 0.72f32, t));
            t += dt_ms;
        }
        pts
    };

    let zooms = [0.50f64, 0.65, 0.728, 0.83, 1.0, 1.5];
    let variants = [
        ("curvy-3 266Hz scale=0.85", build_three(0.85, 16, 3.76, false), 0.85),
        ("curvy-3 266Hz scale=0.70", build_three(0.70, 16, 3.76, false), 0.70),
        ("narrow-3 266Hz scale=1.0", build_three(1.0, 14, 3.76, true), 1.0),
        ("narrow-3 266Hz scale=0.65", build_three(0.65, 12, 3.76, true), 0.65),
        ("narrow-3 120Hz scale=1.0", build_three(1.0, 10, 8.33, true), 1.0),
    ];

    for (label, trace, scale) in &variants {
        for &zoom in &zooms {
            let pts = run_trace(
                trace,
                StrokePipelineConfig {
                    base_size: 12.0,
                    stabilization: 10.0,
                    sharp_corners: true,
                    enable_flick_taper: false,
                    zoom,
                    ..gpen_cfg(10.0)
                },
            );

            // Top smooth arc (y < 52*scale) and bottom smooth arc (y > 85*scale) must NEVER
            // trigger false sharp-corner snaps at any zoom level!
            for p in &pts {
                if p.is_corner {
                    assert!(
                        p.y >= 52.0 * scale && p.y <= 85.0 * scale,
                        "{label} @ zoom={:.1}% triggered false sharp corner on smooth arc at ({:.2}, {:.2})",
                        zoom * 100.0,
                        p.x,
                        p.y
                    );
                }
            }

            // Even at the middle cusp, no snap may yank backwards into a protruding left hook:
            // every emitted corner's incoming step must not reverse past the subsequent outgoing leg.
            for w in pts.windows(3) {
                if w[1].is_corner {
                    let dx_in = w[1].x - w[0].x;
                    let dy_in = w[1].y - w[0].y;
                    let dx_out = w[2].x - w[1].x;
                    let dy_out = w[2].y - w[1].y;
                    let lin = dx_in.hypot(dy_in);
                    let lout = dx_out.hypot(dy_out);
                    if lin > 1.0 && lout > 1.0 {
                        let cos_turn = (dx_in * dx_out + dy_in * dy_out) / (lin * lout);
                        assert!(
                            cos_turn > -0.92,
                            "{label} @ zoom={:.1}% produced a backtracking hairpin ink bump at ({:.2},{:.2}) cos={cos_turn:.3}",
                            zoom * 100.0,
                            w[1].x,
                            w[1].y
                        );
                    }
                }
            }
        }
    }

    // Tight smooth circles at zoomed-out 50%–83% zoom must never trigger false sharp corners.
    for &radius in &[12.0f64, 18.0] {
        let mut circle = Vec::new();
        for i in 0..=24 {
            let a = -std::f64::consts::FRAC_PI_2 + std::f64::consts::TAU * (i as f64 / 24.0);
            circle.push((100.0 + radius * a.cos(), 100.0 + radius * a.sin(), 0.7f32, i as f64 * 3.76));
        }
        for &zoom in &zooms {
            let pts = run_trace(
                &circle,
                StrokePipelineConfig {
                    base_size: 12.0,
                    stabilization: 10.0,
                    sharp_corners: true,
                    enable_flick_taper: false,
                    zoom,
                    ..gpen_cfg(10.0)
                },
            );
            let corners = pts.iter().filter(|p| p.is_corner).count();
            assert_eq!(
                corners, 0,
                "Smooth circle r={radius} @ zoom={:.1}% must produce 0 sharp corners, got {corners}",
                zoom * 100.0
            );
        }
    }
}

#[test]
fn brush_feel_sharp_corner_snaps_without_backtrack_hook_across_zooms() {
    // Genuine intentional 90-degree L-corners must still snap crisply across zoomed-out and
    // zoomed-in views (50%..150%), AND must never backtrack upward (negative dy) into a hook!
    for &zoom in &[0.50f32, 0.728, 0.83, 1.0, 1.5] {
        let mut stab = InputStabilizer::new(StabilizerConfig {
            stabilization: 12.0,
            sharp_corners: true,
            zoom,
            pressure_smoothing: 0.35,
        });
        let mut t = 0.0;
        let mut emitted = Vec::new();
        for i in 0..20 {
            let s = stab.process(100.0 + i as f64 * 3.5, 100.0, 0.7, 0.0, 0.0, 0.0, t);
            if s.should_emit {
                emitted.push(s);
            }
            t += DT;
        }
        let apex_x = 100.0 + 19.0 * 3.5;
        let mut snapped = None;
        for j in 1..=12 {
            let s = stab.process(apex_x, 100.0 + j as f64 * 3.5, 0.7, 0.0, 0.0, 0.0, t);
            if s.should_emit {
                if let Some(conv) = s.corner_convergence {
                    let prev_y = emitted.last().map(|e| e.y).unwrap_or(100.0);
                    assert!(
                        conv.mid_y >= prev_y - 1e-6 && conv.apex_y >= conv.mid_y - 1e-6,
                        "L-corner @ zoom={:.1}% hooked upward: prev_y={prev_y:.2} -> mid_y={:.2} -> apex_y={:.2}",
                        zoom * 100.0,
                        conv.mid_y,
                        conv.apex_y
                    );
                }
                if s.is_corner {
                    let prev_y = emitted.last().map(|e| e.y).unwrap_or(100.0);
                    assert!(
                        s.y >= prev_y - 1e-6,
                        "L-corner @ zoom={:.1}% backtracked upward: prev_y={prev_y:.2} -> apex_y={:.2}",
                        zoom * 100.0,
                        s.y
                    );
                    snapped = Some((s.x, s.y));
                }
                emitted.push(s);
            }
            t += DT;
        }
        let (ax, ay) = snapped.unwrap_or_else(|| {
            panic!("Intentional 240Hz 90-degree L-corner failed to snap at zoom={:.1}%", zoom * 100.0)
        });
        assert!(
            (ax - apex_x).abs() < 1.0 && (ay - 100.0).abs() < 5.0,
            "L-corner @ zoom={:.1}% drifted too far: ({ax:.2}, {ay:.2}) vs ({apex_x:.2}, 100.0)",
            zoom * 100.0
        );
    }
}

// -----------------------------------------------------------------------------------------
// Stroke ends follow the real pressure release ("shoelace" end regression)
// -----------------------------------------------------------------------------------------

/// Pressure the pen really had at `(x, y)`: projects onto the raw trace polyline and
/// interpolates the raw pressure there.
fn true_pressure_at(trace: &[(f64, f64, f32, f64)], x: f64, y: f64) -> f32 {
    let mut best = (f64::MAX, trace[0].2);
    for w in trace.windows(2) {
        let (ax, ay, ap, _) = w[0];
        let (bx, by, bp, _) = w[1];
        let (dx, dy) = (bx - ax, by - ay);
        let len2 = dx * dx + dy * dy;
        let t = if len2 > 1e-12 {
            (((x - ax) * dx + (y - ay) * dy) / len2).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let (px, py) = (ax + dx * t, ay + dy * t);
        let d2 = (x - px).powi(2) + (y - py).powi(2);
        if d2 < best.0 {
            best = (d2, ap + (bp - ap) * t as f32);
        }
    }
    best.1
}

/// Straight downward hatch at 266 Hz: 60 body samples at 1.4 px/sample-ms, then `tail`
/// `(speed px/ms, pressure)` samples while the pen lifts.
fn hatch_with_lift(tail: &[(f64, f32)]) -> Vec<(f64, f64, f32, f64)> {
    let dt = 1000.0 / 266.0;
    let mut out = Vec::new();
    let mut y = 40.0;
    let mut push = |v: f64, p: f32, out: &mut Vec<(f64, f64, f32, f64)>| {
        let i = out.len();
        out.push((100.0 + 0.08 * (y - 40.0), y, p, i as f64 * dt));
        y += v * dt;
    };
    for i in 0..60 {
        push(1.4, (0.12 + 0.63 * i as f32 / 8.0).min(0.75), &mut out);
    }
    for &(v, p) in tail {
        push(v, p, &mut out);
    }
    out
}

#[test]
fn brush_feel_stroke_end_width_follows_the_real_release_without_shoelace() {
    let size = 14.0f32;
    let cases: [(&str, Vec<(f64, f32)>); 4] = [
        ("quick release", vec![(1.4, 0.55), (1.4, 0.36), (1.4, 0.18), (1.4, 0.05)]),
        ("snap release", vec![(1.4, 0.40), (1.4, 0.04)]),
        (
            "decelerating lift",
            vec![(1.0, 0.6), (0.7, 0.45), (0.45, 0.3), (0.3, 0.17), (0.2, 0.07), (0.1, 0.02)],
        ),
        (
            "gradual release",
            vec![
                (1.4, 0.66),
                (1.4, 0.57),
                (1.4, 0.48),
                (1.4, 0.39),
                (1.4, 0.30),
                (1.4, 0.21),
                (1.4, 0.12),
                (1.4, 0.04),
            ],
        ),
    ];
    for (label, tail) in &cases {
        let trace = hatch_with_lift(tail);
        let (end_x, end_y, _, _) = *trace.last().unwrap();
        for &stab in &[0.0f32, 10.0, 20.0] {
            for &zoom in &[0.5f64, 1.0, 2.0] {
                let pts = run_trace(
                    &trace,
                    StrokePipelineConfig {
                        base_size: size,
                        min_size_factor: 0.0,
                        stabilization: stab,
                        sharp_corners: true,
                        enable_flick_taper: false,
                        zoom,
                        ..Default::default()
                    },
                );
                let last = pts.last().unwrap();
                let tag = format!("{label} (stab={stab}, zoom={zoom})");
                // The line ends where the pen lifted: no blunt stop short of it, nothing past it.
                assert!(
                    (last.x - end_x).hypot(last.y - end_y) < 0.5,
                    "{tag}: stroke ended at ({:.2}, {:.2}), pen lifted at ({end_x:.2}, {end_y:.2})",
                    last.x,
                    last.y
                );
                assert!(
                    pts.iter().all(|p| p.y <= end_y + 0.5),
                    "{tag}: ink drawn past the lift point"
                );
                // Over the last 25 px the drawn width tracks the width the pen really had at
                // that spot. Stabilization may soften a release over its smoothing length, but
                // the old pipeline drew it `L` px early, leaving a blunt end plus a near-zero
                // "needle" (errors of 0.4-0.7 of the brush size).
                let mut max_err = 0.0f32;
                for p in pts.iter().filter(|p| end_y - p.y <= 25.0) {
                    let want = size * true_pressure_at(&trace, p.x, p.y);
                    max_err = max_err.max((p.width - want).abs());
                }
                assert!(
                    max_err <= 0.3 * size,
                    "{tag}: end width strays {max_err:.2} px from the real release (limit {:.2})",
                    0.3 * size
                );
            }
        }
    }
}

#[test]
fn brush_feel_stabilized_pressure_stays_with_the_position() {
    // Pressure rises linearly with x, then falls linearly: under stabilization the width drawn
    // at every x must be the pressure the pen had at that x (no early swell, no early collapse).
    let true_p = |x: f64| -> f32 {
        if x <= 260.0 {
            (0.05 + 0.85 * ((x - 100.0) / 160.0).clamp(0.0, 1.0)) as f32
        } else {
            (0.90 - 0.85 * ((x - 260.0) / 160.0).clamp(0.0, 1.0)) as f32
        }
    };
    let trace: Vec<(f64, f64, f32, f64)> = (0..=80)
        .map(|i| {
            let x = 100.0 + i as f64 * 4.0;
            (x, 200.0, true_p(x), i as f64 * DT)
        })
        .collect();
    for &stab in &[10.0f32, 20.0, 30.0] {
        let pts = run_trace(
            &trace,
            StrokePipelineConfig {
                enable_flick_taper: false,
                ..gpen_cfg(stab)
            },
        );
        let mut max_err = 0.0f32;
        for p in pts
            .iter()
            .filter(|p| (115.0..=240.0).contains(&p.x) || (280.0..=405.0).contains(&p.x))
        {
            max_err = max_err.max((p.pressure - true_p(p.x)).abs());
        }
        assert!(
            max_err < 0.06,
            "stab={stab}: pressure drawn {max_err:.3} away from the pen's pressure at that spot"
        );
    }
}

#[test]
fn brush_feel_easing_off_in_place_keeps_the_last_point() {
    // At stabilization 10 the stationary pressure guard still prevents rewrite-on-release.
    // At stabilization 0.0 (raw bypass, Phase A) pressure is emitted unfiltered and the
    // stream is 1:1, so the stationarity behavior is checked only on the stabilized path.
    for &stab in &[10.0f32] {
        let mut pipe = NativeStrokePipeline::new();
        pipe.begin(100.0, 100.0, 0.8, 0.0, 0.0, 0.0, 0.0, false, None, gpen_cfg(stab));
        for i in 1..=25 {
            pipe.push_move(100.0 + i as f64 * 3.0, 100.0, 0.8, 0.0, 0.0, 0.0, i as f64 * DT, false);
        }
        // Let the stabilized tip settle on the pen, then release pressure without moving.
        let x = 175.0;
        let mut t = 26.0 * DT;
        for _ in 0..20 {
            pipe.push_move(x, 100.0, 0.8, 0.0, 0.0, 0.0, t, false);
            t += DT;
        }
        let width_before = pipe.committed_points().last().unwrap().width;
        for p in [0.6f32, 0.35, 0.15, 0.02] {
            let step = pipe.push_move(x, 100.0, p, 0.0, 0.0, 0.0, t, false);
            assert!(
                step.initial_point.is_none() && step.sealed_segments.is_empty(),
                "stab={stab}: easing off in place must not stamp or seal anything"
            );
            t += DT;
        }
        let width_after = pipe.committed_points().last().unwrap().width;
        assert!(
            (width_after - width_before).abs() < 1e-4,
            "stab={stab}: last point rewritten {width_before:.2} -> {width_after:.2}"
        );
        // Pressing harder in place still swells the dot.
        let step = pipe.push_move(x, 100.0, 1.0, 0.0, 0.0, 0.0, t, false);
        let swelled = (0..6).fold(step.initial_point, |acc, i| {
            acc.or(pipe
                .push_move(x, 100.0, 1.0, 0.0, 0.0, 0.0, t + (i + 1) as f64 * DT, false)
                .initial_point)
        });
        assert!(swelled.is_some(), "stab={stab}: press-and-swell in place stopped working");
    }
}

// -----------------------------------------------------------------------------
// Pressure-driven pointed tips (`natural_pressure_tips`), modelled on recorded strokes from a
// Wintab pen: pressure builds 0 -> ~0.14 while the pen rests ~60 ms at touchdown, the body is
// drawn at ~0.17, and the last contact sample before pen-up still reads ~20% of that.
// -----------------------------------------------------------------------------

const TIP_HZ: f64 = 250.0;

/// `(x, y, pressure, t_ms)` samples of a recorded-style inking stroke plus its lift time.
fn recorded_style_stroke() -> (Vec<(f64, f64, f32, f64)>, f64) {
    let dt = 1000.0 / TIP_HZ;
    let mut tr = Vec::new();
    let mut t = 0.0;
    // Touchdown: pen rests while the pressure builds.
    for i in 0..15 {
        tr.push((100.0, 100.0, 0.006 + 0.134 * (i as f32 / 14.0), t));
        t += dt;
    }
    // Body: 4 px per sample, pressure creeping up to ~0.17.
    let mut y = 100.0;
    for i in 0..60 {
        y += 4.0;
        tr.push((100.0, y, 0.15 + 0.02 * (i as f32 / 59.0), t));
        t += dt;
    }
    // Release while still moving: the last contact sample reads ~20% of the body pressure.
    for &p in &[0.15f32, 0.12, 0.07, 0.033] {
        y += 4.0;
        tr.push((100.0, y, p, t));
        t += dt;
    }
    let lift = t + dt;
    (tr, lift)
}

fn tips_cfg(stabilization: f32, tips: bool) -> StrokePipelineConfig {
    StrokePipelineConfig {
        base_size: 120.0,
        min_size_factor: 0.0,
        use_pressure: true,
        stabilization,
        sharp_corners: true,
        natural_pressure_tips: tips,
        zoom: 1.0,
        ..Default::default()
    }
}

fn run_with_lift(tr: &[(f64, f64, f32, f64)], lift: f64, cfg: StrokePipelineConfig) -> Vec<StrokePoint> {
    let mut pipe = NativeStrokePipeline::new();
    let (x0, y0, p0, t0) = tr[0];
    pipe.begin(x0, y0, p0, 0.0, 0.0, 0.0, t0, false, None, cfg);
    for &(x, y, p, t) in &tr[1..] {
        pipe.push_move(x, y, p, 0.0, 0.0, 0.0, t, false);
    }
    pipe.end(lift).finalized_points.unwrap()
}

fn with_arc(pts: &[StrokePoint]) -> Vec<(f64, f32)> {
    let mut s = 0.0;
    pts.iter()
        .enumerate()
        .map(|(i, p)| {
            if i > 0 {
                s += (p.x - pts[i - 1].x).hypot(p.y - pts[i - 1].y);
            }
            (s, p.width)
        })
        .collect()
}

#[test]
fn natural_tips_start_grows_from_a_point_instead_of_a_touchdown_blob() {
    let (tr, lift) = recorded_style_stroke();
    for stab in [0.0f32, 10.0, 20.0] {
        let pts = run_with_lift(&tr, lift, tips_cfg(stab, true));
        let aw = with_arc(&pts);
        let body = aw.iter().fold(0.0f32, |m, &(_, w)| m.max(w));
        assert!(body > 15.0, "stab={stab}: body width {body}");
        // Within the first body width of travel the line is still a thin needle ...
        for &(s, w) in aw.iter().filter(|(s, _)| *s <= body as f64) {
            assert!(w <= 0.35 * body, "stab={stab}: blob at the start: width {w} at arc {s:.1} (body {body})");
        }
        // ... and it widens without bumps until it reaches the body.
        let entry: Vec<f32> = aw.iter().filter(|(s, _)| *s <= 3.0 * body as f64).map(|&(_, w)| w).collect();
        for w in entry.windows(2) {
            assert!(w[1] + 0.02 * body >= w[0], "stab={stab}: entry width dips {} -> {}", w[0], w[1]);
        }

        // Without tip shaping the touchdown pressure build-up stamps a fat start.
        let old = with_arc(&run_with_lift(&tr, lift, tips_cfg(stab, false)));
        let old_body = old.iter().fold(0.0f32, |m, &(_, w)| m.max(w));
        let old_start = old.iter().filter(|(s, _)| *s <= old_body as f64).fold(0.0f32, |m, &(_, w)| m.max(w));
        assert!(old_start > 0.6 * old_body, "stab={stab}: reference trace no longer reproduces the blob");
    }
}

#[test]
fn natural_tips_release_ends_in_a_point_at_the_lift() {
    // A release at the speed of a real flick (~5 px/ms): the point may only reshape what was on
    // screen for a frame or two, which at this speed is a full point.
    let (mut tr, _) = recorded_style_stroke();
    let n = tr.len();
    let mut y = tr[n - 5].1;
    for s in &mut tr[n - 4..] {
        y += 20.0;
        s.1 = y;
    }
    let lift = tr[n - 1].3 + 1000.0 / TIP_HZ;
    let (lx, ly) = (tr.last().unwrap().0, tr.last().unwrap().1);
    for stab in [0.0f32, 10.0, 20.0] {
        let pts = run_with_lift(&tr, lift, tips_cfg(stab, true));
        let end = pts.last().unwrap();
        assert!((end.x - lx).hypot(end.y - ly) < 0.5, "stab={stab}: stroke must end at the lift point");
        let aw = with_arc(&pts);
        let total = aw.last().unwrap().0;
        let body = aw.iter().fold(0.0f32, |m, &(_, w)| m.max(w));
        assert!(end.width < 0.02 * body, "stab={stab}: blunt end, width {} (body {body})", end.width);
        // No knob before the point: the last stretch only narrows ...
        let tail: Vec<(f64, f32)> = aw.iter().copied().filter(|(s, _)| total - s <= 3.0 * body as f64).collect();
        for w in tail.windows(2) {
            assert!(w[1].1 <= w[0].1 + 0.02 * body, "stab={stab}: end widens {} -> {} near arc {:.1}", w[0].1, w[1].1, w[1].0);
        }
        // ... and gradually: half a width from the end it is already a needle.
        for &(s, w) in aw.iter().filter(|(s, _)| total - s <= 0.5 * body as f64) {
            assert!(w <= 0.3 * body, "stab={stab}: shoelace knob, width {w} at {:.1} from the end", total - s);
        }

        // Without tip shaping the last contact sample leaves a ~20% cap.
        let old = run_with_lift(&tr, lift, tips_cfg(stab, false));
        let old_body = old.iter().fold(0.0f32, |m, p| m.max(p.width));
        assert!(old.last().unwrap().width > 0.12 * old_body, "stab={stab}: reference cap vanished");
    }
}

#[test]
fn natural_tips_keep_taps_and_press_and_hold_dots_full() {
    let dt = 1000.0 / TIP_HZ;
    // A quick tap: no travel, pressure peaks at 0.5.
    let tap: Vec<(f64, f64, f32, f64)> =
        (0..20).map(|i| (50.0, 50.0, (0.05 + 0.05 * i as f32).min(0.5), i as f64 * dt)).collect();
    let lift = tap.last().unwrap().3 + dt;
    let full = calculate_stroke_width(0.5, 120.0, true, 0.0, 1.0, None);
    for stab in [0.0f32, 10.0] {
        let pts = run_with_lift(&tap, lift, tips_cfg(stab, true));
        let widest = pts.iter().fold(0.0f32, |m, p| m.max(p.width));
        assert!((widest - full).abs() < 0.02 * full, "stab={stab}: tap dot {widest} vs {full}");
    }

    // Press-and-hold in place: the live dot reaches full size while the pen still rests.
    let mut pipe = NativeStrokePipeline::new();
    pipe.begin(50.0, 50.0, 0.1, 0.0, 0.0, 0.0, 0.0, false, None, tips_cfg(0.0, true));
    let mut t = 0.0;
    for i in 1..=200 {
        t = i as f64 * dt;
        pipe.push_move(50.0, 50.0, (0.1 + 0.01 * i as f32).min(0.5), 0.0, 0.0, 0.0, t, false);
    }
    let live = pipe.committed_points().last().unwrap().width;
    assert!(live > 0.95 * full, "press-and-hold dot stuck at {live} of {full} after {t} ms");
}

#[test]
fn natural_tips_are_limited_to_line_art_brushes_and_off_by_default_in_the_pipeline() {
    assert!(!StrokePipelineConfig::default().natural_pressure_tips);

    let pen = NativeBrushConfig {
        use_pressure: true,
        min_size_factor: 0.0,
        ..Default::default()
    };
    assert!(pen.natural_pressure_tips());
    assert!(pen.requires_finalize_reraster(), "the reshaped release needs the pen-up re-raster");

    let no_pressure = NativeBrushConfig { use_pressure: false, ..pen.clone() };
    assert!(!no_pressure.natural_pressure_tips());
    let pencil_floor = NativeBrushConfig { min_size_factor: 0.5, ..pen.clone() };
    assert!(!pencil_floor.natural_pressure_tips());
    let flick = NativeBrushConfig { enable_flick_taper: true, ..pen.clone() };
    assert!(!flick.natural_pressure_tips());
    let own_taper = NativeBrushConfig {
        taper: Some(crate::stroke::taper::CspTaperSettings {
            use_out: true,
            out_length: 40.0,
            ..Default::default()
        }),
        ..pen.clone()
    };
    assert!(!own_taper.natural_pressure_tips());
}

/// Signed turn (degrees) at each interior point of a polyline.
fn turns_deg(pts: &[StrokePoint]) -> Vec<f64> {
    pts.windows(3)
        .map(|w| {
            let (ax, ay) = (w[1].x - w[0].x, w[1].y - w[0].y);
            let (bx, by) = (w[2].x - w[1].x, w[2].y - w[1].y);
            (ax * by - ay * bx).atan2(ax * bx + ay * by).to_degrees()
        })
        .collect()
}

#[test]
fn natural_tips_release_drops_the_lift_off_hook() {
    // Recorded-style flick: the hand swings the pen up and back over the last samples while the
    // pressure collapses (a ~100 deg hook on a real Wintab trace).
    let dt = 1000.0 / TIP_HZ;
    let mut tr = Vec::new();
    let (mut x, mut t) = (100.0f64, 0.0f64);
    for i in 0..50 {
        tr.push((x, 300.0, if i < 5 { 0.05 + 0.03 * i as f32 } else { 0.17 }, t));
        x += 6.0;
        t += dt;
    }
    let mut y = 300.0;
    for &(dx, dy, p) in &[(4.0, -1.0, 0.13f32), (1.5, -4.0, 0.077), (-0.5, -5.0, 0.035)] {
        x += dx;
        y += dy;
        tr.push((x, y, p, t));
        t += dt;
    }
    let lift = t + dt;
    for stab in [0.0f32, 10.0, 20.0] {
        let pts = run_with_lift(&tr, lift, tips_cfg(stab, true));
        let aw = with_arc(&pts);
        let total = aw.last().unwrap().0;
        let body = aw.iter().fold(0.0f32, |m, &(_, w)| m.max(w)) as f64;
        // Heading of the line before the release: +x.
        let tip: Vec<&StrokePoint> = pts.iter().zip(&aw).filter(|(_, (s, _))| total - s <= 2.0 * body).map(|(p, _)| p).collect();
        for w in tip.windows(2) {
            let (dx, dy) = (w[1].x - w[0].x, w[1].y - w[0].y);
            let len = dx.hypot(dy);
            if len < 1e-6 {
                continue;
            }
            let ang = dy.atan2(dx).to_degrees().abs();
            assert!(ang <= 20.0, "stab={stab}: tip still hooks {ang:.0} deg off the line at ({:.1}, {:.1})", w[1].x, w[1].y);
        }
        let end = pts.last().unwrap();
        assert!(end.width < 0.05 * body as f32, "stab={stab}: tip is not a point");
    }
}

#[test]
fn catch_up_tail_continues_the_line_without_a_kink() {
    // A steady arc (radius 600) drawn fast, released while moving: where the live stabilized
    // line hands over to the pen-up catch-up tail the path must keep turning the same way.
    let dt = 1000.0 / TIP_HZ;
    let r = 600.0f64;
    let n = 70;
    let tr: Vec<(f64, f64, f32, f64)> = (0..n)
        .map(|i| {
            let a = i as f64 * 6.0 / r;
            let p = if i + 4 >= n { 0.17 * (n - i) as f32 / 5.0 } else { 0.17 };
            (300.0 + r * a.sin(), 300.0 + r * (1.0 - a.cos()), p, i as f64 * dt)
        })
        .collect();
    let lift = tr.last().unwrap().3 + dt;
    for stab in [10.0f32, 20.0, 30.0] {
        for tips in [false, true] {
            let pts = run_with_lift(&tr, lift, tips_cfg(stab, tips));
            let turns = turns_deg(&pts);
            for (i, &d) in turns.iter().enumerate().skip(turns.len().saturating_sub(30)) {
                assert!(d > -1.0, "stab={stab} tips={tips}: the end bends backwards ({d:.1} deg) at knot {}", i + 1);
            }
        }
    }
}

/// A real fast flick (Wintab pen, G-Pen size 20, stabilization 27, zoom 1/3): straight down at
/// speed, then the hand slows and curls ~100 deg to the side while the pressure falls to the lift.
#[allow(clippy::approx_constant)] // recorded pressures, not constants
const RECORDED_CURL_FLICK: &[(f64, f64, f32, f64)] = &[
    (2624.2, 3457.6, 0.023, 0.0),
    (2626.4, 3450.9, 0.068, 2.6),
    (2624.2, 3446.5, 0.166, 17.9),
    (2608.7, 3450.9, 0.323, 23.0),
    (2597.5, 3459.8, 0.376, 26.9),
    (2584.2, 3473.1, 0.428, 30.7),
    (2568.6, 3488.7, 0.478, 34.8),
    (2553.1, 3508.7, 0.528, 37.8),
    (2533.1, 3535.4, 0.573, 41.6),
    (2513.1, 3564.3, 0.618, 45.4),
    (2493.1, 3602.0, 0.660, 47.4),
    (2470.9, 3639.8, 0.698, 51.4),
    (2446.4, 3686.5, 0.733, 56.0),
    (2422.0, 3737.6, 0.766, 60.2),
    (2395.3, 3791.0, 0.795, 63.9),
    (2373.1, 3846.5, 0.820, 67.9),
    (2350.8, 3902.1, 0.842, 73.0),
    (2330.8, 3957.6, 0.861, 76.8),
    (2310.8, 4015.4, 0.876, 80.7),
    (2295.3, 4071.0, 0.887, 84.7),
    (2282.0, 4124.3, 0.893, 87.7),
    (2270.8, 4175.4, 0.896, 91.6),
    (2261.9, 4219.9, 0.894, 93.4),
    (2255.3, 4262.1, 0.887, 97.3),
    (2253.1, 4295.5, 0.870, 101.4),
    (2253.1, 4322.1, 0.842, 106.3),
    (2257.5, 4346.6, 0.801, 110.2),
    (2264.2, 4362.1, 0.743, 114.0),
    (2273.1, 4375.5, 0.669, 118.0),
    (2282.0, 4382.1, 0.558, 124.0),
    (2293.1, 4384.3, 0.325, 127.8),
    (2304.2, 4382.1, 0.146, 131.7),
];

#[test]
fn heavy_stabilization_ends_without_an_s_wiggle() {
    // The stabilized line lags far behind the pen at the lift. The pen-up tail must not swing back
    // toward the raw path and then out along the curl (a "~" on the tip): the end bends one way
    // only, gently, and still ends in a point.
    let cfg = StrokePipelineConfig {
        base_size: 20.0,
        min_size_factor: 0.0,
        use_pressure: true,
        stabilization: 27.0,
        pressure_smoothing: 0.35,
        sharp_corners: true,
        natural_pressure_tips: true,
        zoom: 0.3333,
        ..Default::default()
    };
    let pts = run_with_lift(RECORDED_CURL_FLICK, 137.3, cfg);
    let aw = with_arc(&pts);
    let total = aw.last().unwrap().0;
    let body = aw.iter().fold(0.0f32, |m, &(_, w)| m.max(w)) as f64;
    let end: Vec<StrokePoint> = pts
        .iter()
        .zip(&aw)
        .filter(|(_, (s, _))| total - s <= 4.0 * body)
        .map(|(p, _)| *p)
        .collect();
    let turns = turns_deg(&end);
    let left: f64 = turns.iter().filter(|&&d| d > 0.0).sum();
    let right: f64 = -turns.iter().filter(|&&d| d < 0.0).sum::<f64>();
    assert!(
        left.min(right) < 5.0,
        "the tip wiggles: bends {left:.1} deg one way and {right:.1} deg the other"
    );
    assert!(left.max(right) < 40.0, "the tip hooks: it bends {:.1} deg", left.max(right));
    assert!(pts.last().unwrap().width < 0.05 * body as f32, "tip is not a point");
}

/// A real circle (Wintab pen, G-Pen size 20, stabilization 17, zoom 2/3), released while still
/// curving, with the usual small lift-off curl in the last samples.
#[allow(clippy::approx_constant)] // recorded pressures, not constants
const RECORDED_CIRCLE: &[(f64, f64, f32, f64)] = &[
    (487.9, 834.1, 0.011, 0.0),
    (475.7, 827.5, 0.027, 2.4),
    (462.4, 819.7, 0.045, 3.9),
    (450.2, 810.8, 0.062, 7.8),
    (439.0, 801.9, 0.078, 11.8),
    (429.0, 791.9, 0.095, 16.3),
    (421.3, 780.8, 0.110, 20.3),
    (413.5, 767.5, 0.126, 24.9),
    (407.9, 755.3, 0.141, 28.9),
    (403.5, 740.8, 0.153, 33.1),
    (401.3, 727.5, 0.166, 37.1),
    (400.2, 711.9, 0.178, 41.3),
    (400.2, 696.4, 0.188, 45.5),
    (401.3, 680.8, 0.197, 48.2),
    (404.6, 666.4, 0.205, 50.4),
    (410.2, 650.8, 0.212, 54.3),
    (415.7, 635.3, 0.219, 58.5),
    (422.4, 619.7, 0.225, 62.0),
    (431.3, 605.3, 0.230, 66.5),
    (440.2, 591.9, 0.233, 70.4),
    (451.3, 577.5, 0.237, 74.8),
    (463.5, 564.2, 0.241, 78.8),
    (475.7, 551.9, 0.245, 80.2),
    (490.2, 539.7, 0.248, 84.0),
    (505.7, 529.7, 0.251, 87.9),
    (522.4, 519.7, 0.255, 95.4),
    (540.1, 510.8, 0.257, 99.5),
    (557.9, 503.1, 0.260, 103.3),
    (577.9, 496.4, 0.262, 105.1),
    (599.0, 490.8, 0.264, 107.7),
    (619.0, 487.5, 0.266, 112.1),
    (641.3, 485.3, 0.267, 116.4),
    (662.4, 485.3, 0.269, 120.3),
    (684.6, 486.4, 0.270, 125.5),
    (705.7, 490.8, 0.271, 129.0),
    (725.7, 496.4, 0.271, 132.8),
    (745.7, 503.1, 0.271, 137.1),
    (763.5, 511.9, 0.272, 141.4),
    (780.1, 523.1, 0.273, 145.5),
    (794.6, 535.3, 0.274, 145.9),
    (807.9, 547.5, 0.275, 150.0),
    (819.0, 561.9, 0.276, 153.8),
    (827.9, 576.4, 0.277, 158.3),
    (834.6, 593.0, 0.281, 162.1),
    (839.0, 608.6, 0.285, 167.6),
    (841.2, 626.4, 0.291, 171.5),
    (840.1, 644.2, 0.297, 175.0),
    (836.8, 661.9, 0.304, 178.8),
    (831.2, 680.8, 0.309, 183.2),
    (823.5, 699.7, 0.313, 187.3),
    (812.4, 718.6, 0.318, 191.3),
    (800.1, 737.5, 0.322, 195.4),
    (785.7, 756.4, 0.326, 195.9),
    (769.0, 774.2, 0.329, 199.9),
    (750.1, 791.9, 0.333, 203.8),
    (730.1, 808.6, 0.335, 210.0),
    (707.9, 824.1, 0.333, 212.0),
    (685.7, 838.6, 0.331, 216.1),
    (662.4, 850.8, 0.326, 220.3),
    (639.0, 863.0, 0.318, 225.2),
    (615.7, 873.0, 0.309, 228.8),
    (593.5, 881.9, 0.297, 233.2),
    (573.5, 888.6, 0.285, 237.2),
    (553.5, 895.3, 0.275, 241.6),
    (535.7, 899.7, 0.265, 245.4),
    (519.0, 903.0, 0.253, 246.0),
    (505.7, 904.1, 0.239, 250.0),
    (493.5, 904.1, 0.220, 254.0),
    (483.5, 904.1, 0.184, 258.2),
    (474.6, 900.8, 0.106, 262.0),
    (469.0, 897.5, 0.048, 267.9),
];

#[test]
fn circle_end_tapers_along_the_curve_without_a_crease() {
    // The pressure eases off gradually over the last part of the circle; the tip must still be
    // long enough to cover the lift-off curl, so the end keeps bending with the circle instead of
    // creasing sharply in the last few knots.
    let cfg = StrokePipelineConfig {
        base_size: 20.0,
        min_size_factor: 0.0,
        use_pressure: true,
        stabilization: 17.0,
        pressure_smoothing: 0.35,
        sharp_corners: true,
        natural_pressure_tips: true,
        zoom: 0.6667,
        ..Default::default()
    };
    let pts = run_with_lift(RECORDED_CIRCLE, 272.5, cfg);
    let aw = with_arc(&pts);
    let total = aw.last().unwrap().0;
    let end: Vec<StrokePoint> = pts
        .iter()
        .zip(&aw)
        .filter(|(_, (s, _))| total - s <= 40.0)
        .map(|(p, _)| *p)
        .collect();
    for (i, &d) in turns_deg(&end).iter().enumerate() {
        assert!(d > -0.5, "the tip bends against the circle ({d:.1} deg) at knot {i}");
        assert!(d < 6.0, "the tip creases ({d:.1} deg) at knot {i}");
    }
    assert!(pts.last().unwrap().width < 0.3, "tip is not a point");
}

#[test]
fn natural_tips_keep_the_drawn_end_when_the_pen_rests_before_lifting() {
    // Draw, stop with the pen still pressed (as when checking the line before lifting), then
    // lift: the end was already on screen at full width and must stay exactly that, not snap
    // into a point at pen-up. Lifting while still moving keeps the point.
    let dt = 1000.0 / TIP_HZ;
    let (moving, lift_moving) = recorded_style_stroke();
    let mut resting: Vec<(f64, f64, f32, f64)> = moving[..moving.len() - 4].to_vec();
    let &(x, y, p, mut t) = resting.last().unwrap();
    for _ in 0..25 {
        t += dt;
        resting.push((x, y, p, t));
    }
    for stab in [0.0f32, 10.0, 20.0] {
        let cfg = tips_cfg(stab, true);
        let rested = run_with_lift(&resting, t + dt, cfg.clone());
        let body = rested.iter().fold(0.0f32, |m, q| m.max(q.width));
        let end = rested.last().unwrap().width;
        assert!(end > 0.8 * body, "stab={stab}: a rested end snapped into a point ({end:.1} of {body:.1})");

        let flicked = run_with_lift(&moving, lift_moving, cfg);
        let body = flicked.iter().fold(0.0f32, |m, q| m.max(q.width));
        let end = flicked.last().unwrap().width;
        assert!(end < 0.05 * body, "stab={stab}: a release while moving lost its point");
    }
}

#[test]
fn natural_tips_never_reshape_what_was_on_screen_before_the_lift() {
    // A slow ending (as recorded on video): the pressure eases off over ~50 ms while the pen
    // keeps creeping forward. Everything the live stroke showed for longer than a frame or two
    // must keep its width at pen-up instead of snapping into a needle; only the last moments and
    // the not-yet-drawn catch-up may form the point.
    let dt = 1000.0 / TIP_HZ;
    let mut tr = Vec::new();
    let (mut y, mut t) = (100.0f64, 0.0f64);
    for i in 0..40 {
        tr.push((300.0, y, if i < 5 { 0.2 + 0.1 * i as f32 } else { 0.67 }, t));
        y += 6.0;
        t += dt;
    }
    for i in 0..14 {
        tr.push((300.0, y, 0.67 - 0.04 * i as f32, t));
        y += 3.0;
        t += dt;
    }
    let lift = t + 2.0 * dt;
    for stab in [0.0f32, 17.0] {
        let mut cfg = tips_cfg(stab, true);
        cfg.base_size = 20.0;
        let mut pipe = NativeStrokePipeline::new();
        pipe.begin(tr[0].0, tr[0].1, tr[0].2, 0.0, 0.0, 0.0, tr[0].3, false, None, cfg);
        for &(x, y, p, t) in &tr[1..] {
            pipe.push_move(x, y, p, 0.0, 0.0, 0.0, t, false);
        }
        let shown: Vec<StrokePoint> = pipe.live_points().to_vec();
        let fin = pipe.end(lift).finalized_points.unwrap();
        for (a, b) in shown.iter().zip(&fin) {
            if a.timestamp_ms < lift - 40.0 {
                assert!(
                    (a.width - b.width).abs() < 0.05 * a.width.max(1.0) && (a.x - b.x).abs() + (a.y - b.y).abs() < 0.05,
                    "stab={stab}: knot at t={:.0} changed at pen-up: width {:.2} -> {:.2}",
                    a.timestamp_ms, a.width, b.width
                );
            }
        }
        assert!(fin.last().unwrap().width < 0.1 * fin.iter().fold(0.0f32, |m, p| m.max(p.width)), "stab={stab}: no point at all");
    }
}

/// Straight thin hatches must stay straight to the tip even when the pen position arrives rounded
/// to whole pixels (Windows Ink through the web view): the tip used to swerve off by 4 px / 17 deg.
#[test]
fn natural_tips_keep_straight_hatches_straight_with_whole_pixel_input() {
    for &(step, max_dev, max_turn) in &[(1.0 / 16.0, 0.15f64, 1.0f64), (1.0, 1.0, 4.5)] {
        for &speed in &[0.2f64, 0.5, 1.0, 2.0] {
            for &zoom in &[0.5f64, 1.0] {
                for k in 0..40 {
                    let ang = (80.0 + k as f64 * 0.37).to_radians();
                    let (c, s) = (ang.cos(), ang.sin());
                    let (x0, y0) = (300.3 + k as f64 * 0.13, 200.7);
                    let n = (110.0 / (speed * DT)) as usize;
                    let tr: Vec<_> = (0..=n)
                        .map(|i| {
                            let d = i as f64 * speed * DT;
                            let x = ((x0 + c * d) / step).floor() * step;
                            let y = ((y0 + s * d) / step).floor() * step;
                            let u = i as f64 / n as f64;
                            let p = 0.5 * (u / 0.1).min(1.0) * ((1.0 - u) / 0.12).clamp(0.05, 1.0);
                            (x / zoom, y / zoom, p as f32, i as f64 * DT)
                        })
                        .collect();
                    let mut cfg = tips_cfg(10.0, true);
                    cfg.zoom = zoom;
                    cfg.base_size = (8.0 / zoom) as f32;
                    let pts = run_with_lift(&tr, tr.last().unwrap().3 + DT, cfg);
                    // Distance from the true line, in screen px.
                    let dev = |p: &StrokePoint| {
                        let dx = p.x * zoom + 0.5 * step - x0;
                        let dy = p.y * zoom + 0.5 * step - y0;
                        (dy * c - dx * s).abs()
                    };
                    let worst = pts.iter().map(dev).fold(0.0, f64::max);
                    let (a, b) = (&pts[pts.len() - 3], &pts[pts.len() - 1]);
                    let turn = ((b.y - a.y).atan2(b.x - a.x) - ang).abs().to_degrees();
                    assert!(
                        worst <= max_dev && turn <= max_turn,
                        "step={step} speed={speed} zoom={zoom} k={k}: off by {worst:.2} px, tip turned {turn:.1} deg"
                    );
                }
            }
        }
    }
}
