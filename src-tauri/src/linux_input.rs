//! Low-latency Linux input for `ink-engine`: GDK3 events on the WebKitGTK view, read before
//! WebKit's own handlers and pushed into the engine's lock-free rings.
//!
//! - Pen / eraser (Wayland `zwp_tablet_v2` or X11 XInput2, both through GDK devices): first
//!   tablet ring via `tablet_input`, `backend = 1`.
//! - Mouse, wheel, Space/modifier + drag, middle drag, touchpad scroll and pinch: the nav ring.
//! - Touchscreen: left to WebKit, so the frontend's touch settings, gestures and palm rejection
//!   apply; the DOM forwards it with `backend = 4` (`tablet_input`). WebKit never sees the pen
//!   as a pen, so `EVENT_PEN_ACTIVITY` tells palm rejection where it is.
//!
//! An event goes to WebKit (`Proceed`) unless the engine takes it over (`Stop`): a stroke or a
//! navigation gesture on the open, unoccluded canvas with a native tool. Hover always proceeds,
//! so CSS `:hover`, tooltips and cursors keep working. A press the engine takes is announced
//! to the frontend (`EVENT_CANVAS_POINTER_DOWN`) so inputs blur and menus close as they would
//! on a DOM click.
//!
//! Everything here runs on the GTK main thread; the nav ring producer lives in `STATE`.

pub mod mapping;

use gtk::gdk;
use gtk::glib;
use gtk::prelude::*;
use ink_engine::{NativeInputSample, NativeNavEvent, NativeNavGesture, NavRingProducer, SharedHitTest, WheelNavMode};
use mapping::{DeviceKind, EventClock, Source, Tool};
use std::cell::RefCell;
use std::rc::Rc;
use tauri::Emitter;

/// Sent when the engine takes over a press: the DOM never saw it.
pub const EVENT_CANVAS_POINTER_DOWN: &str = "native-engine://canvas-pointer-down";

/// Sent when the pen touches down, lifts, or hovers (at most every `PEN_HOVER_NOTIFY_MS`).
pub const EVENT_PEN_ACTIVITY: &str = "native-engine://pen-activity";
const PEN_HOVER_NOTIFY_MS: f64 = 200.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum PenActivity {
    Hover,
    Down,
    Up,
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CanvasPointerDownPayload {
    phys_x: f32,
    phys_y: f32,
}

/// Where navigation events go: the engine's nav ring (a recorder in tests).
pub trait NavSink {
    fn push(&mut self, event: NativeNavEvent);
}

impl NavSink for NavRingProducer {
    #[inline]
    fn push(&mut self, event: NativeNavEvent) {
        NavRingProducer::push(self, event);
    }
}

/// Told the physical position of every press the engine took over.
type PointerDownNotify = Rc<dyn Fn(f32, f32)>;
type PenActivityNotify = Rc<dyn Fn(PenActivity)>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NavButton {
    None,
    /// Left button with a keyboard chord (Space, Shift+Space, ...).
    Left,
    Middle,
}

struct TouchpadPan {
    origin: (f32, f32),
    acc: (f64, f64),
}

struct Pinch {
    prev_scale: f64,
    on_canvas: bool,
}

struct InputState {
    notify: PointerDownNotify,
    notify_pen: PenActivityNotify,
    webview: gtk::Widget,
    window: gtk::Window,
    nav: Box<dyn NavSink>,
    hit_test: SharedHitTest,
    handlers: Vec<(glib::Object, glib::SignalHandlerId)>,
    zoom: Option<gtk::GestureZoom>,
    pan_timer: Option<glib::SourceId>,
    space_held: bool,
    nav_button: NavButton,
    mouse_drawing: bool,
    hovering_canvas: bool,
    last_mouse_phys: (f32, f32),
    pen_down: bool,
    last_pen_phys: (f32, f32),
    pen_clock: EventClock,
    last_pen_hover_notify_ms: f64,
    touchpad_pan: Option<TouchpadPan>,
    pinch: Option<Pinch>,
}

thread_local! {
    static STATE: RefCell<Option<InputState>> = const { RefCell::new(None) };
}

/// What a handler decided, applied after `STATE` is released (focus changes and emits can
/// re-enter GTK).
#[derive(Default)]
struct Outcome {
    stop: bool,
    pointer_down: Option<(f32, f32)>,
    pen: Option<PenActivity>,
}

impl Outcome {
    fn proceed() -> Self {
        Self::default()
    }
    fn stop() -> Self {
        Self { stop: true, ..Self::default() }
    }
    fn captured_press(phys: (f32, f32)) -> Self {
        Self { stop: true, pointer_down: Some(phys), pen: None }
    }
    fn with_pen(self, pen: Option<PenActivity>) -> Self {
        Self { pen, ..self }
    }
}

const EXTRA_EVENTS: gdk::EventMask = gdk::EventMask::PROXIMITY_IN_MASK
    .union(gdk::EventMask::PROXIMITY_OUT_MASK)
    .union(gdk::EventMask::SMOOTH_SCROLL_MASK)
    .union(gdk::EventMask::TOUCHPAD_GESTURE_MASK)
    .union(gdk::EventMask::LEAVE_NOTIFY_MASK);

fn now_ms() -> f64 {
    ink_engine::clock::now_ms()
}

fn map_source(s: gdk::InputSource) -> Source {
    match s {
        gdk::InputSource::Mouse => Source::Mouse,
        gdk::InputSource::Pen => Source::Pen,
        gdk::InputSource::Eraser => Source::Eraser,
        gdk::InputSource::Cursor => Source::Cursor,
        gdk::InputSource::Keyboard => Source::Keyboard,
        gdk::InputSource::Touchscreen => Source::Touchscreen,
        gdk::InputSource::Touchpad => Source::Touchpad,
        gdk::InputSource::Trackpoint => Source::Trackpoint,
        gdk::InputSource::TabletPad => Source::TabletPad,
        _ => Source::Unknown,
    }
}

fn map_tool(t: gdk::DeviceToolType) -> Tool {
    match t {
        gdk::DeviceToolType::Pen => Tool::Pen,
        gdk::DeviceToolType::Eraser => Tool::Eraser,
        gdk::DeviceToolType::Brush => Tool::Brush,
        gdk::DeviceToolType::Pencil => Tool::Pencil,
        gdk::DeviceToolType::Airbrush => Tool::Airbrush,
        gdk::DeviceToolType::Mouse => Tool::Mouse,
        gdk::DeviceToolType::Lens => Tool::Lens,
        _ => Tool::Unknown,
    }
}

fn device_kind(ev: &gdk::Event) -> DeviceKind {
    let source = ev.source_device().map_or(Source::Unknown, |d| map_source(d.source()));
    let tool = ev.device_tool().map(|t| map_tool(t.tool_type()));
    mapping::classify(source, tool)
}

/// Offset of `window`'s origin inside `ancestor`, if `ancestor` is one of its parents.
fn offset_in(window: &gdk::Window, ancestor: &gdk::Window) -> Option<(f64, f64)> {
    let (mut x, mut y) = (0.0, 0.0);
    let mut w = window.clone();
    for _ in 0..16 {
        if &w == ancestor {
            return Some((x, y));
        }
        let (px, py) = w.coords_to_parent(x, y);
        x = px;
        y = py;
        w = w.parent()?;
    }
    None
}

/// Event coordinates (relative to `ev.window()`) in the web view's own coordinates, even when
/// GDK delivered the event on a child or parent `GdkWindow`.
fn widget_coords(widget: &gtk::Widget, ev: &gdk::Event, x: f64, y: f64) -> (f64, f64) {
    let (mut x, mut y) = (x, y);
    if let (Some(ev_win), Some(target)) = (ev.window(), widget.window()) {
        if ev_win != target {
            if let Some((ox, oy)) = offset_in(&ev_win, &target) {
                x += ox;
                y += oy;
            } else if let Some((ox, oy)) = offset_in(&target, &ev_win) {
                x -= ox;
                y -= oy;
            }
        }
    }
    if !widget.has_window() {
        // No own GdkWindow: `widget.window()` is the parent's.
        let a = widget.allocation();
        x -= f64::from(a.x());
        y -= f64::from(a.y());
    }
    (x, y)
}

fn phys_of(widget: &gtk::Widget, ev: &gdk::Event, pos: (f64, f64)) -> (f32, f32) {
    let (x, y) = widget_coords(widget, ev, pos.0, pos.1);
    mapping::to_phys(x, y, widget.scale_factor())
}

fn mods_of(state: gdk::ModifierType) -> (bool, bool, bool) {
    (
        state.contains(gdk::ModifierType::SHIFT_MASK),
        state.contains(gdk::ModifierType::MOD1_MASK),
        state.contains(gdk::ModifierType::CONTROL_MASK),
    )
}

impl InputState {
    fn modifier_bits(&self, state: gdk::ModifierType) -> u16 {
        let (shift, alt, ctrl) = mods_of(state);
        mapping::modifier_bits(shift, alt, self.space_held, ctrl)
    }

    fn publish_modifiers(&self, state: gdk::ModifierType) {
        crate::tablet_input::set_modifier_bits(self.modifier_bits(state));
    }

    fn end_mouse_draw(&mut self, ts: f64) {
        if self.mouse_drawing {
            self.mouse_drawing = false;
            let (x, y) = self.last_mouse_phys;
            self.nav.push(NativeNavEvent::MouseDraw {
                phys_x: x,
                phys_y: y,
                phase: 3,
                shift_held: false,
                alt_held: false,
                timestamp_ms: ts,
            });
        }
    }

    fn end_nav(&mut self, ts: f64) {
        if self.nav_button != NavButton::None {
            self.nav_button = NavButton::None;
            self.nav.push(NativeNavEvent::GestureEnd { timestamp_ms: ts });
        }
    }

    fn end_touchpad_pan(&mut self, ts: f64) {
        if let Some(timer) = self.pan_timer.take() {
            timer.remove();
        }
        if self.touchpad_pan.take().is_some() {
            self.nav.push(NativeNavEvent::GestureEnd { timestamp_ms: ts });
        }
    }

    fn hover_leave(&mut self) {
        if self.hovering_canvas {
            self.hovering_canvas = false;
            self.nav.push(NativeNavEvent::HoverLeave);
        }
    }

    /// Ends whatever GTK can no longer finish (focus lost, grab broken, detach).
    fn reset_all(&mut self) {
        let ts = now_ms();
        self.space_held = false;
        crate::tablet_input::set_modifier_bits(0);
        self.end_mouse_draw(ts);
        self.end_nav(ts);
        self.end_touchpad_pan(ts);
        self.pinch = None;
        self.pen_down = false;
        crate::tablet_input::cancel_native_stroke();
        self.pen_clock.reset();
        self.hover_leave();
    }

    // ----- pen / eraser -------------------------------------------------------------

    fn pen_sample(&mut self, ev: &gdk::Event, phys: (f32, f32), phase: u8, kind: DeviceKind, state: gdk::ModifierType) -> NativeInputSample {
        let tip = phase == 1 || phase == 2;
        self.last_pen_phys = phys;
        let buttons = mapping::stylus_buttons(
            tip,
            kind == DeviceKind::Eraser,
            state.contains(gdk::ModifierType::BUTTON2_MASK),
            state.contains(gdk::ModifierType::BUTTON3_MASK),
            self.modifier_bits(state),
        );
        NativeInputSample {
            phys_x: phys.0,
            phys_y: phys.1,
            pressure: mapping::pressure(ev.axis(gdk::AxisUse::Pressure), tip),
            tilt_x: mapping::tilt_deg(ev.axis(gdk::AxisUse::Xtilt)),
            tilt_y: mapping::tilt_deg(ev.axis(gdk::AxisUse::Ytilt)),
            twist: mapping::twist_deg(ev.axis(gdk::AxisUse::Rotation)),
            timestamp_ms: self.pen_clock.stamp(ev.time(), now_ms()),
            buttons,
            phase,
            backend: 1,
        }
    }

    fn pen_motion(&mut self, ev: &gdk::EventMotion, kind: DeviceKind) -> Outcome {
        let phys = phys_of(&self.webview, ev, ev.position());
        let state = ev.state();
        let mut activity = None;
        if self.pen_down && !state.contains(gdk::ModifierType::BUTTON1_MASK) {
            // The release went elsewhere: finish the stroke here.
            self.pen_down = false;
            activity = Some(PenActivity::Up);
            let s = self.pen_sample(ev, phys, 3, kind, state);
            crate::tablet_input::push_native_stylus_sample(s);
        } else if !self.pen_down {
            let ts = now_ms();
            if ts - self.last_pen_hover_notify_ms >= PEN_HOVER_NOTIFY_MS {
                self.last_pen_hover_notify_ms = ts;
                activity = Some(PenActivity::Hover);
            }
        }
        let phase = if self.pen_down { 2 } else { 0 };
        let s = self.pen_sample(ev, phys, phase, kind, state);
        let owned = crate::tablet_input::push_native_stylus_sample(s);
        let outcome = if phase == 2 && owned { Outcome::stop() } else { Outcome::proceed() };
        outcome.with_pen(activity)
    }

    fn pen_button(&mut self, ev: &gdk::EventButton, kind: DeviceKind, press: bool) -> Outcome {
        note_device(ev);
        let phys = phys_of(&self.webview, ev, ev.position());
        let state = ev.state();
        if ev.button() != 1 {
            // Barrel buttons: their state rides along in every sample's bits.
            return if self.pen_down && crate::tablet_input::is_stylus_in_contact() {
                Outcome::stop()
            } else {
                Outcome::proceed()
            };
        }
        if press {
            if self.pen_down {
                let s = self.pen_sample(ev, phys, 3, kind, state);
                crate::tablet_input::push_native_stylus_sample(s);
            }
            self.pen_down = true;
            let s = self.pen_sample(ev, phys, 1, kind, state);
            let outcome = if crate::tablet_input::push_native_stylus_sample(s) {
                Outcome::captured_press(phys)
            } else {
                Outcome::proceed()
            };
            outcome.with_pen(Some(PenActivity::Down))
        } else {
            if !self.pen_down {
                return Outcome::proceed();
            }
            self.pen_down = false;
            let s = self.pen_sample(ev, phys, 3, kind, state);
            let outcome = if crate::tablet_input::push_native_stylus_sample(s) {
                Outcome::stop()
            } else {
                Outcome::proceed()
            };
            outcome.with_pen(Some(PenActivity::Up))
        }
    }

    /// Proximity out / leave: `phase = 4` at the last pen position (proximity events carry none).
    fn pen_leave(&mut self, ev: &gdk::Event, kind: DeviceKind) {
        if self.pen_down {
            return;
        }
        let phys = self.last_pen_phys;
        let state = ev.state().unwrap_or_else(gdk::ModifierType::empty);
        let s = self.pen_sample(ev, phys, 4, kind, state);
        crate::tablet_input::push_native_stylus_sample(s);
    }

    // ----- mouse ----------------------------------------------------------------------

    fn mouse_motion(&mut self, ev: &gdk::EventMotion) -> Outcome {
        let phys = phys_of(&self.webview, ev, ev.position());
        self.last_mouse_phys = phys;
        let state = ev.state();
        let ts = now_ms();
        let (shift, alt, ctrl) = mods_of(state);
        if self.nav_button != NavButton::None {
            let held = match self.nav_button {
                NavButton::Left => state.contains(gdk::ModifierType::BUTTON1_MASK),
                NavButton::Middle => state.contains(gdk::ModifierType::BUTTON2_MASK),
                NavButton::None => false,
            };
            if !held {
                self.end_nav(ts);
                return Outcome::proceed();
            }
            let mk = self.hit_test.try_modifier_keys();
            self.nav.push(NativeNavEvent::GestureMove {
                phys_x: phys.0,
                phys_y: phys.1,
                snap_15_deg: mk.should_snap_rotation_15_deg(self.space_held, ctrl, alt),
                timestamp_ms: ts,
            });
            return Outcome::stop();
        }
        if self.mouse_drawing {
            if !state.contains(gdk::ModifierType::BUTTON1_MASK) || crate::tablet_input::is_stylus_in_contact() {
                self.end_mouse_draw(ts);
                return Outcome::proceed();
            }
            self.nav.push(NativeNavEvent::MouseDraw {
                phys_x: phys.0,
                phys_y: phys.1,
                phase: 2,
                shift_held: shift,
                alt_held: alt,
                timestamp_ms: ts,
            });
            return Outcome::stop();
        }
        if crate::tablet_input::is_stylus_in_contact() {
            return Outcome::proceed();
        }
        if self.hit_test.try_is_unoccluded_canvas_point(phys.0, phys.1) {
            self.hovering_canvas = true;
            self.nav.push(NativeNavEvent::Hover { phys_x: phys.0, phys_y: phys.1, timestamp_ms: ts });
        } else {
            self.hover_leave();
        }
        Outcome::proceed()
    }

    /// Starts a native GTK/Wayland interactive resize drag directly from the live GDK button
    /// press event (carrying the real Wayland input serial and pointer device) when the user
    /// presses on an unmaximized frameless window's outer border.
    fn try_begin_frameless_resize(&self, ev: &gdk::EventButton) -> bool {
        if self.window.is_decorated() || !self.window.is_resizable() || self.window.is_maximized() {
            return false;
        }
        let Some(gdk_win) = self.window.window() else {
            return false;
        };
        if gdk_win.state().contains(gdk::WindowState::FULLSCREEN) {
            return false;
        }
        let (wx, wy) = widget_coords(&self.webview, ev, ev.position().0, ev.position().1);
        let (ox, oy) = self.webview.translate_coordinates(&self.window, 0, 0).unwrap_or((0, 0));
        let (win_w, win_h) = self.window.size();
        let Some(edge) = mapping::hit_test_resize_edge(
            wx + f64::from(ox),
            wy + f64::from(oy),
            f64::from(win_w),
            f64::from(win_h),
            5.0,
            10.0,
        ) else {
            return false;
        };
        let gdk_edge = match edge {
            mapping::WindowResizeEdge::NorthWest => gdk::WindowEdge::NorthWest,
            mapping::WindowResizeEdge::North => gdk::WindowEdge::North,
            mapping::WindowResizeEdge::NorthEast => gdk::WindowEdge::NorthEast,
            mapping::WindowResizeEdge::West => gdk::WindowEdge::West,
            mapping::WindowResizeEdge::East => gdk::WindowEdge::East,
            mapping::WindowResizeEdge::SouthWest => gdk::WindowEdge::SouthWest,
            mapping::WindowResizeEdge::South => gdk::WindowEdge::South,
            mapping::WindowResizeEdge::SouthEast => gdk::WindowEdge::SouthEast,
        };
        let (rx, ry) = ev.root();
        if let Some(device) = ev.device() {
            gdk_win.begin_resize_drag_for_device(
                gdk_edge,
                &device,
                ev.button() as i32,
                rx as i32,
                ry as i32,
                ev.time(),
            );
        } else {
            self.window.begin_resize_drag(
                gdk_edge,
                ev.button() as i32,
                rx as i32,
                ry as i32,
                ev.time(),
            );
        }
        true
    }

    fn mouse_press(&mut self, ev: &gdk::EventButton) -> Outcome {
        let phys = phys_of(&self.webview, ev, ev.position());
        self.last_mouse_phys = phys;
        let ts = now_ms();
        let state = ev.state();
        let (shift, alt, ctrl) = mods_of(state);
        let button = ev.button();
        if button == 1 && self.try_begin_frameless_resize(ev) {
            return Outcome::stop();
        }
        if button != 1 && button != 2 {
            return Outcome::proceed();
        }
        // A fresh press proves an earlier gesture missed its release.
        self.end_touchpad_pan(ts);
        self.end_nav(ts);
        if crate::tablet_input::is_stylus_in_contact() {
            return Outcome::proceed();
        }
        let ht = self.hit_test.clone();
        let mk = ht.try_modifier_keys();
        if button == 2 {
            if !ht.try_should_capture_native_nav(phys.0, phys.1) {
                return Outcome::proceed();
            }
            let Some(base) = mk.middle_click.to_nav_gesture() else {
                return Outcome::proceed();
            };
            let gesture = if shift {
                NativeNavGesture::Rotate
            } else if ctrl {
                NativeNavGesture::ZoomDrag
            } else {
                base
            };
            self.end_mouse_draw(ts);
            self.nav_button = NavButton::Middle;
            self.nav.push(NativeNavEvent::GestureStart { gesture, phys_x: phys.0, phys_y: phys.1, timestamp_ms: ts });
            return Outcome::captured_press(phys);
        }
        if !ht.try_is_unoccluded_canvas_point(phys.0, phys.1) {
            return Outcome::proceed();
        }
        let kbd_action = if ht.try_text_input_focused() {
            ink_engine::ModifierAction::None
        } else {
            mk.resolve_keyboard_chord(self.space_held, ctrl, shift, alt)
        };
        if let Some(gesture) = kbd_action.to_nav_gesture() {
            if ht.try_should_capture_native_nav(phys.0, phys.1) {
                self.end_mouse_draw(ts);
                self.nav_button = NavButton::Left;
                self.nav.push(NativeNavEvent::GestureStart { gesture, phys_x: phys.0, phys_y: phys.1, timestamp_ms: ts });
                return Outcome::captured_press(phys);
            }
        }
        if !kbd_action.blocks_native_stroke() && ht.try_should_capture_native_stroke(phys.0, phys.1) {
            self.end_mouse_draw(ts);
            self.mouse_drawing = true;
            self.nav.push(NativeNavEvent::MouseDraw {
                phys_x: phys.0,
                phys_y: phys.1,
                phase: 1,
                shift_held: shift,
                alt_held: alt,
                timestamp_ms: ts,
            });
            return Outcome::captured_press(phys);
        }
        Outcome::proceed()
    }

    fn mouse_release(&mut self, ev: &gdk::EventButton) -> Outcome {
        let phys = phys_of(&self.webview, ev, ev.position());
        self.last_mouse_phys = phys;
        let ts = now_ms();
        match (ev.button(), self.nav_button) {
            (1, NavButton::Left) | (2, NavButton::Middle) => {
                self.end_nav(ts);
                Outcome::stop()
            }
            (1, _) if self.mouse_drawing => {
                self.end_mouse_draw(ts);
                Outcome::stop()
            }
            _ => Outcome::proceed(),
        }
    }

    fn capturing(&self) -> bool {
        self.mouse_drawing || self.nav_button != NavButton::None || (self.pen_down && crate::tablet_input::is_stylus_in_contact())
    }

    // ----- scroll / pinch -------------------------------------------------------------

    fn scroll(&mut self, ev: &gdk::EventScroll, kind: DeviceKind) -> Outcome {
        let phys = phys_of(&self.webview, ev, ev.position());
        let ts = now_ms();
        let state = ev.state();
        let (shift, _alt, ctrl) = mods_of(state);
        let smooth = ev.direction() == gdk::ScrollDirection::Smooth;
        let (dx, dy) = if smooth {
            ev.scroll_deltas().unwrap_or((0.0, 0.0))
        } else {
            match ev.direction() {
                gdk::ScrollDirection::Up => (0.0, -1.0),
                gdk::ScrollDirection::Down => (0.0, 1.0),
                gdk::ScrollDirection::Left => (-1.0, 0.0),
                gdk::ScrollDirection::Right => (1.0, 0.0),
                _ => (0.0, 0.0),
            }
        };

        if let Some(pan) = self.touchpad_pan.as_mut() {
            let scale = self.webview.scale_factor();
            pan.acc.0 += mapping::touchpad_pan_px(dx, scale);
            pan.acc.1 += mapping::touchpad_pan_px(dy, scale);
            let (ox, oy) = pan.origin;
            let (ax, ay) = pan.acc;
            self.nav.push(NativeNavEvent::GestureMove {
                phys_x: ox - ax as f32,
                phys_y: oy - ay as f32,
                snap_15_deg: false,
                timestamp_ms: ts,
            });
            if ev.is_scroll_stop_event() {
                self.end_touchpad_pan(ts);
            } else {
                self.arm_pan_timer();
            }
            return Outcome::stop();
        }

        let ht = &self.hit_test;
        if ht.try_wheel_mode() == WheelNavMode::BrushSize {
            // React steps the brush size.
            return Outcome::proceed();
        }
        if !ht.try_should_capture_native_nav(phys.0, phys.1) || crate::tablet_input::is_stylus_in_contact() {
            return Outcome::proceed();
        }
        if smooth && kind == DeviceKind::Touchpad && !ctrl {
            if ev.is_scroll_stop_event() || (dx == 0.0 && dy == 0.0) {
                return Outcome::stop();
            }
            self.end_mouse_draw(ts);
            self.nav.push(NativeNavEvent::GestureStart {
                gesture: NativeNavGesture::Pan,
                phys_x: phys.0,
                phys_y: phys.1,
                timestamp_ms: ts,
            });
            let scale = self.webview.scale_factor();
            let acc = (mapping::touchpad_pan_px(dx, scale), mapping::touchpad_pan_px(dy, scale));
            self.nav.push(NativeNavEvent::GestureMove {
                phys_x: phys.0 - acc.0 as f32,
                phys_y: phys.1 - acc.1 as f32,
                snap_15_deg: false,
                timestamp_ms: ts,
            });
            self.touchpad_pan = Some(TouchpadPan { origin: phys, acc });
            self.arm_pan_timer();
            return Outcome::stop();
        }
        if dx == 0.0 && dy == 0.0 {
            return Outcome::stop();
        }
        self.end_mouse_draw(ts);
        self.nav.push(NativeNavEvent::Wheel {
            phys_x: phys.0,
            phys_y: phys.1,
            delta_x: mapping::wheel_delta(dx),
            delta_y: mapping::wheel_delta(dy),
            ctrl_held: ctrl,
            shift_held: shift,
            timestamp_ms: ts,
        });
        Outcome::stop()
    }

    fn arm_pan_timer(&mut self) {
        if let Some(timer) = self.pan_timer.take() {
            timer.remove();
        }
        self.pan_timer = Some(glib::timeout_add_local_once(
            std::time::Duration::from_millis(u64::from(mapping::TOUCHPAD_PAN_IDLE_MS)),
            || {
                with_state(|s| {
                    // This source is finishing: never remove it again.
                    s.pan_timer = None;
                    s.end_touchpad_pan(now_ms());
                });
            },
        ));
    }

    fn pinch_center_phys(&self, g: &gtk::GestureZoom) -> Option<(f32, f32)> {
        let (x, y) = g.bounding_box_center()?;
        Some(mapping::to_phys(x, y, self.webview.scale_factor()))
    }
}

fn with_state<R>(f: impl FnOnce(&mut InputState) -> R) -> Option<R> {
    STATE.with(|s| s.try_borrow_mut().ok().and_then(|mut g| g.as_mut().map(f)))
}

fn note_device(ev: &gdk::Event) {
    if let Some(name) = ev.source_device().and_then(|d| d.name()) {
        crate::tablet_input::note_stylus_device(name.as_str());
    }
}

/// Runs a handler body and applies its side effects once `STATE` is free again.
fn dispatch(f: impl FnOnce(&mut InputState) -> Outcome) -> glib::Propagation {
    let Some((outcome, notify, notify_pen, webview)) =
        with_state(|s| (f(s), s.notify.clone(), s.notify_pen.clone(), s.webview.clone()))
    else {
        return glib::Propagation::Proceed;
    };
    if let Some(activity) = outcome.pen {
        notify_pen(activity);
    }
    if let Some((x, y)) = outcome.pointer_down {
        // The press never reached WebKit: keep the keyboard focus on the page.
        if !webview.has_focus() {
            webview.grab_focus();
        }
        notify(x, y);
    }
    if outcome.stop {
        glib::Propagation::Stop
    } else {
        glib::Propagation::Proceed
    }
}

/// `reset_all` for a lost grab or focus; also reports the pen contact it ended.
fn reset_input() -> glib::Propagation {
    dispatch(|s| {
        let activity = s.pen_down.then_some(PenActivity::Up);
        s.reset_all();
        Outcome::proceed().with_pen(activity)
    })
}

fn apply_window_flags(webview: &gtk::Widget, window: &gtk::Window) {
    // Full-rate tablet / 1000 Hz mouse packets: no motion compression on either GdkWindow.
    for w in [window.window(), webview.window()].into_iter().flatten() {
        w.set_event_compression(false);
        w.set_events(w.events() | EXTRA_EVENTS);
    }
}

fn session_backend(widget: &gtk::Widget) -> &'static str {
    if WidgetExt::display(widget).type_().name() == "GdkWaylandDisplay" {
        "wayland-tablet"
    } else {
        "xinput2"
    }
}

/// Connects the handlers. Main thread only; replaces an earlier attachment.
pub fn attach(
    app: tauri::AppHandle,
    webview: gtk::Widget,
    window: gtk::Window,
    nav: NavRingProducer,
    hit_test: SharedHitTest,
) {
    let pen_app = app.clone();
    let notify_pen: PenActivityNotify = Rc::new(move |activity| {
        let _ = pen_app.emit(EVENT_PEN_ACTIVITY, activity);
    });
    let notify: PointerDownNotify = Rc::new(move |x, y| {
        let _ = app.emit(EVENT_CANVAS_POINTER_DOWN, CanvasPointerDownPayload { phys_x: x, phys_y: y });
    });
    attach_with(notify, notify_pen, webview, window, Box::new(nav), hit_test);
}

fn attach_with(
    notify: PointerDownNotify,
    notify_pen: PenActivityNotify,
    webview: gtk::Widget,
    window: gtk::Window,
    nav: Box<dyn NavSink>,
    hit_test: SharedHitTest,
) {
    detach();
    crate::tablet_input::set_session_backend(session_backend(&webview));
    webview.add_events(EXTRA_EVENTS);
    apply_window_flags(&webview, &window);

    let view_obj: glib::Object = webview.clone().upcast();
    let win_obj: glib::Object = window.clone().upcast();
    let mut handlers = Vec::new();

    handlers.push((
        view_obj.clone(),
        webview.connect_motion_notify_event(|_, ev| {
            let kind = device_kind(ev);
            dispatch(|s| match kind {
                DeviceKind::Pen | DeviceKind::Eraser => s.pen_motion(ev, kind),
                DeviceKind::Mouse | DeviceKind::Touchpad => s.mouse_motion(ev),
                DeviceKind::Touchscreen | DeviceKind::Other => Outcome::proceed(),
            })
        }),
    ));
    handlers.push((
        view_obj.clone(),
        webview.connect_button_press_event(|_, ev| {
            let kind = device_kind(ev);
            dispatch(|s| {
                if ev.event_type() != gdk::EventType::ButtonPress {
                    // GDK_2BUTTON_PRESS / 3BUTTON_PRESS follow the real presses.
                    return if s.capturing() { Outcome::stop() } else { Outcome::proceed() };
                }
                s.publish_modifiers(ev.state());
                match kind {
                    DeviceKind::Pen | DeviceKind::Eraser => s.pen_button(ev, kind, true),
                    DeviceKind::Mouse | DeviceKind::Touchpad => s.mouse_press(ev),
                    DeviceKind::Touchscreen | DeviceKind::Other => Outcome::proceed(),
                }
            })
        }),
    ));
    handlers.push((
        view_obj.clone(),
        webview.connect_button_release_event(|_, ev| {
            let kind = device_kind(ev);
            dispatch(|s| match kind {
                DeviceKind::Pen | DeviceKind::Eraser => s.pen_button(ev, kind, false),
                DeviceKind::Mouse | DeviceKind::Touchpad => s.mouse_release(ev),
                DeviceKind::Touchscreen | DeviceKind::Other => Outcome::proceed(),
            })
        }),
    ));
    handlers.push((
        view_obj.clone(),
        webview.connect_scroll_event(|_, ev| {
            let kind = device_kind(ev);
            if kind == DeviceKind::Touchscreen {
                return glib::Propagation::Proceed;
            }
            dispatch(|s| s.scroll(ev, kind))
        }),
    ));
    handlers.push((
        view_obj.clone(),
        webview.connect_proximity_in_event(|_, ev| {
            note_device(ev);
            glib::Propagation::Proceed
        }),
    ));
    handlers.push((
        view_obj.clone(),
        webview.connect_proximity_out_event(|_, ev| {
            let kind = device_kind(ev);
            if matches!(kind, DeviceKind::Pen | DeviceKind::Eraser) {
                with_state(|s| s.pen_leave(ev, kind));
            }
            glib::Propagation::Proceed
        }),
    ));
    handlers.push((
        view_obj.clone(),
        webview.connect_leave_notify_event(|_, ev| {
            if ev.mode() != gdk::CrossingMode::Normal || ev.detail() == gdk::NotifyType::Inferior {
                return glib::Propagation::Proceed;
            }
            let kind = device_kind(ev);
            with_state(|s| match kind {
                DeviceKind::Pen | DeviceKind::Eraser => s.pen_leave(ev, kind),
                _ => {
                    if !s.capturing() {
                        s.hover_leave();
                    }
                }
            });
            glib::Propagation::Proceed
        }),
    ));
    handlers.push((
        view_obj.clone(),
        // Touchpad pinch never reaches WebKit, which would zoom the page and so the whole UI.
        // The zoom gesture below (capture phase) has already seen it.
        webview.connect_event(|_, ev| {
            if ev.event_type() == gdk::EventType::TouchpadPinch {
                glib::Propagation::Stop
            } else {
                glib::Propagation::Proceed
            }
        }),
    ));
    handlers.push((
        view_obj.clone(),
        webview.connect_grab_broken_event(|_, _| {
            reset_input()
        }),
    ));
    handlers.push((
        win_obj.clone(),
        window.connect_key_press_event(|_, ev| {
            on_key(ev, true);
            glib::Propagation::Proceed
        }),
    ));
    handlers.push((
        win_obj.clone(),
        window.connect_key_release_event(|_, ev| {
            on_key(ev, false);
            glib::Propagation::Proceed
        }),
    ));
    handlers.push((
        win_obj.clone(),
        window.connect_focus_out_event(|_, _| {
            reset_input()
        }),
    ));
    handlers.push((
        win_obj.clone(),
        window.connect_grab_broken_event(|_, _| {
            reset_input()
        }),
    ));
    handlers.push((
        win_obj.clone(),
        // A remapped window gets its GdkWindows re-shown: set the flags again.
        window.connect_local("map", true, |_| {
            with_state(|s| apply_window_flags(&s.webview, &s.window));
            None
        }),
    ));

    let zoom = gtk::GestureZoom::new(&webview);
    zoom.set_propagation_phase(gtk::PropagationPhase::Capture);
    zoom.connect_begin(|g, seq| {
        let touchscreen = seq.is_some()
            || g.last_event(seq)
                .and_then(|e| e.source_device())
                .is_some_and(|d| d.source() == gdk::InputSource::Touchscreen);
        if touchscreen {
            // Two-finger touch belongs to the frontend's touch gestures.
            g.set_state(gtk::EventSequenceState::Denied);
            return;
        }
        g.set_state(gtk::EventSequenceState::Claimed);
        with_state(|s| {
            let on_canvas = s
                .pinch_center_phys(g)
                .is_some_and(|(x, y)| s.hit_test.try_should_capture_native_nav(x, y));
            if on_canvas {
                s.end_mouse_draw(now_ms());
                s.end_touchpad_pan(now_ms());
            }
            s.pinch = Some(Pinch { prev_scale: 1.0, on_canvas });
        });
    });
    zoom.connect_scale_changed(|g, scale| {
        with_state(|s| {
            let center = s.pinch_center_phys(g);
            let Some(p) = s.pinch.as_mut() else { return };
            let Some(delta) = mapping::pinch_wheel_delta(p.prev_scale, scale) else { return };
            p.prev_scale = scale;
            if !p.on_canvas {
                return;
            }
            let (x, y) = center.unwrap_or(s.last_mouse_phys);
            s.nav.push(NativeNavEvent::Wheel {
                phys_x: x,
                phys_y: y,
                delta_x: 0.0,
                delta_y: delta,
                ctrl_held: true,
                shift_held: false,
                timestamp_ms: now_ms(),
            });
        });
    });
    zoom.connect_end(|_, _| {
        with_state(|s| s.pinch = None);
    });
    zoom.connect_cancel(|_, _| {
        with_state(|s| s.pinch = None);
    });

    STATE.with(|cell| {
        *cell.borrow_mut() = Some(InputState {
            notify,
            notify_pen,
            webview,
            window,
            nav,
            hit_test,
            handlers,
            zoom: Some(zoom),
            pan_timer: None,
            space_held: false,
            nav_button: NavButton::None,
            mouse_drawing: false,
            hovering_canvas: false,
            last_mouse_phys: (0.0, 0.0),
            pen_down: false,
            last_pen_phys: (0.0, 0.0),
            pen_clock: EventClock::default(),
            last_pen_hover_notify_ms: f64::NEG_INFINITY,
            touchpad_pan: None,
            pinch: None,
        });
    });
}

fn on_key(ev: &gdk::EventKey, press: bool) {
    use gdk::keys::constants as k;
    let key = ev.keyval();
    with_state(|s| {
        if key == k::space || key == k::KP_Space {
            s.space_held = press;
        }
        // `state` is from before this event: fold the modifier key itself in.
        let mut mods = ev.state();
        let changed = if key == k::Shift_L || key == k::Shift_R {
            Some(gdk::ModifierType::SHIFT_MASK)
        } else if key == k::Control_L || key == k::Control_R {
            Some(gdk::ModifierType::CONTROL_MASK)
        } else if key == k::Alt_L || key == k::Alt_R || key == k::Meta_L || key == k::Meta_R {
            Some(gdk::ModifierType::MOD1_MASK)
        } else {
            None
        };
        if let Some(m) = changed {
            mods.set(m, press);
        }
        s.publish_modifiers(mods);
    });
}

/// Disconnects everything and ends any gesture in flight. Main thread only; idempotent.
pub fn detach() {
    let state = STATE.with(|cell| cell.try_borrow_mut().ok().and_then(|mut g| g.take()));
    let Some(mut s) = state else {
        return;
    };
    s.reset_all();
    for (obj, id) in s.handlers.drain(..) {
        obj.disconnect(id);
    }
    if let Some(zoom) = s.zoom.take() {
        zoom.set_propagation_phase(gtk::PropagationPhase::None);
    }
    crate::tablet_input::set_session_backend("none");
}

#[cfg(test)]
mod display_tests {
    //! Real GTK widgets and GDK events, so they need an X display: CI runs them under Xvfb
    //! (`cargo test -p ink-studio --lib -- --ignored linux_input::display_tests`).
    use super::*;
    use gtk::glib::translate::{ToGlibPtr, ToGlibPtrMut};
    use ink_engine::{InteractionPolicy, NativeToolKind, UiRect, ViewportRect};
    use std::cell::Cell;

    #[derive(Clone, Default)]
    struct Recorder(Rc<RefCell<Vec<NativeNavEvent>>>);

    impl NavSink for Recorder {
        fn push(&mut self, event: NativeNavEvent) {
            self.0.borrow_mut().push(event);
        }
    }

    impl Recorder {
        fn take(&self) -> Vec<NativeNavEvent> {
            std::mem::take(&mut *self.0.borrow_mut())
        }
    }

    fn pump_until(what: &str, mut done: impl FnMut() -> bool) {
        let ctx = glib::MainContext::default();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !done() {
            assert!(std::time::Instant::now() < deadline, "main loop never got to: {what}");
            ctx.iteration(false);
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
    }

    fn pointer() -> gdk::Device {
        gdk::Display::default()
            .and_then(|d| d.default_seat())
            .and_then(|s| s.pointer())
            .expect("a pointer device")
    }

    fn new_event(kind: gdk::EventType, device: Option<&gdk::Device>) -> gdk::Event {
        let mut ev = gdk::Event::new(kind);
        if let Some(d) = device {
            ev.set_device(Some(d));
            ev.set_source_device(Some(d));
        }
        ev
    }

    fn raw<T>(ev: &mut gdk::Event) -> *mut T {
        let p: *mut gdk::ffi::GdkEvent = ev.to_glib_none_mut().0;
        p.cast()
    }

    fn button(kind: gdk::EventType, win: &gdk::Window, x: f64, y: f64, button: u32, state: gdk::ModifierType) -> gdk::Event {
        let mut ev = new_event(kind, Some(&pointer()));
        // SAFETY: a fresh button event; the event owns one reference to its window.
        unsafe {
            let b = raw::<gdk::ffi::GdkEventButton>(&mut ev);
            (*b).window = win.to_glib_full();
            (*b).time = 1_000;
            (*b).x = x;
            (*b).y = y;
            (*b).button = button;
            (*b).state = state.bits();
        }
        ev
    }

    fn motion(win: &gdk::Window, x: f64, y: f64, state: gdk::ModifierType) -> gdk::Event {
        let mut ev = new_event(gdk::EventType::MotionNotify, Some(&pointer()));
        // SAFETY: a fresh motion event; the event owns one reference to its window.
        unsafe {
            let m = raw::<gdk::ffi::GdkEventMotion>(&mut ev);
            (*m).window = win.to_glib_full();
            (*m).time = 1_004;
            (*m).x = x;
            (*m).y = y;
            (*m).state = state.bits();
        }
        ev
    }

    fn smooth_scroll(win: &gdk::Window, x: f64, y: f64, dy: f64) -> gdk::Event {
        let mut ev = new_event(gdk::EventType::Scroll, Some(&pointer()));
        // SAFETY: a fresh scroll event; the event owns one reference to its window.
        unsafe {
            let s = raw::<gdk::ffi::GdkEventScroll>(&mut ev);
            (*s).window = win.to_glib_full();
            (*s).time = 1_008;
            (*s).x = x;
            (*s).y = y;
            (*s).direction = gdk::ffi::GDK_SCROLL_SMOOTH;
            (*s).delta_y = dy;
        }
        ev
    }

    fn key(kind: gdk::EventType, win: &gdk::Window, keyval: gdk::keys::Key) -> gdk::Event {
        let mut ev = new_event(kind, None);
        // SAFETY: a fresh key event; the event owns one reference to its window.
        unsafe {
            let k = raw::<gdk::ffi::GdkEventKey>(&mut ev);
            (*k).window = win.to_glib_full();
            (*k).time = 1_010;
            (*k).keyval = *keyval;
        }
        ev
    }

    fn focus_out(win: &gdk::Window) -> gdk::Event {
        let mut ev = new_event(gdk::EventType::FocusChange, None);
        // SAFETY: a fresh focus event; the event owns one reference to its window.
        unsafe {
            let f = raw::<gdk::ffi::GdkEventFocus>(&mut ev);
            (*f).window = win.to_glib_full();
            (*f).in_ = 0;
        }
        ev
    }

    fn grab_broken(win: &gdk::Window) -> gdk::Event {
        let mut ev = new_event(gdk::EventType::GrabBroken, None);
        // SAFETY: a fresh grab-broken event; the event owns one reference to its window.
        unsafe {
            let g = raw::<gdk::ffi::GdkEventGrabBroken>(&mut ev);
            (*g).window = win.to_glib_full();
            (*g).implicit = 1;
        }
        ev
    }

    fn space_held() -> bool {
        with_state(|s| s.space_held).expect("attached")
    }

    #[test]
    #[ignore = "needs an X display (CI runs it under Xvfb)"]
    fn gdk_events_route_into_the_nav_sink_and_reset_on_focus_loss() {
        gtk::init().expect("gtk init (DISPLAY)");
        let window = gtk::Window::new(gtk::WindowType::Toplevel);
        let area = gtk::DrawingArea::new();
        area.set_size_request(320, 240);
        window.add(&area);
        window.show_all();
        pump_until("the drawing area is mapped", || area.is_mapped() && area.window().is_some());
        let area_win = area.window().unwrap();
        let top_win = window.window().unwrap();

        let ht = SharedHitTest::new();
        ht.set_visible(true);
        ht.set_viewport(ViewportRect { x_px: 0, y_px: 0, width_px: 4000, height_px: 4000, dpr: 1.0 });
        ht.set_policy(InteractionPolicy::default());
        let rec = Recorder::default();
        let notified = Rc::new(Cell::new(0u32));
        let n = Rc::clone(&notified);
        let notify: PointerDownNotify = Rc::new(move |_, _| n.set(n.get() + 1));
        attach_with(notify, Rc::new(|_| {}), area.clone().upcast(), window.clone(), Box::new(rec.clone()), ht.clone());

        // Full-rate events: compression off, proximity / smooth scroll / pinch masks on.
        for w in [&area_win, &top_win] {
            // SAFETY: a live GdkWindow.
            let compressed = unsafe { gdk::ffi::gdk_window_get_event_compression(w.to_glib_none().0) };
            assert_eq!(compressed, 0, "event compression still on");
            assert!(w.events().contains(EXTRA_EVENTS));
        }

        // Hover proceeds to the page and feeds the brush cursor.
        assert!(!area.event(&motion(&area_win, 50.0, 40.0, gdk::ModifierType::empty())));
        assert!(matches!(rec.take().as_slice(), [NativeNavEvent::Hover { .. }]));

        // Space + left press on the canvas: a native pan the page never sees.
        assert!(!window.event(&key(gdk::EventType::KeyPress, &top_win, gdk::keys::constants::space)));
        assert!(space_held());
        assert!(area.event(&button(gdk::EventType::ButtonPress, &area_win, 60.0, 60.0, 1, gdk::ModifierType::empty())));
        assert!(matches!(
            rec.take().as_slice(),
            [NativeNavEvent::GestureStart { gesture: NativeNavGesture::Pan, .. }]
        ));
        assert_eq!(notified.get(), 1, "the frontend is told about the captured press");
        assert!(area.event(&motion(&area_win, 70.0, 64.0, gdk::ModifierType::BUTTON1_MASK)));
        assert!(matches!(rec.take().as_slice(), [NativeNavEvent::GestureMove { .. }]));

        // Alt-Tab mid-pan: the gesture ends and Space no longer counts as held.
        window.event(&focus_out(&top_win));
        assert!(!space_held());
        assert!(matches!(rec.take().as_slice(), [NativeNavEvent::GestureEnd { .. }, ..]));

        // Plain press with a brush: a native mouse stroke; a broken grab (resize drag) ends it.
        assert!(area.event(&button(gdk::EventType::ButtonPress, &area_win, 80.0, 80.0, 1, gdk::ModifierType::empty())));
        assert!(matches!(rec.take().as_slice(), [NativeNavEvent::MouseDraw { phase: 1, .. }]));
        assert!(area.event(&button(gdk::EventType::DoubleButtonPress, &area_win, 80.0, 80.0, 1, gdk::ModifierType::empty())));
        area.event(&grab_broken(&area_win));
        assert!(matches!(rec.take().as_slice(), [NativeNavEvent::MouseDraw { phase: 3, .. }, ..]));
        assert_eq!(notified.get(), 2);

        // Mouse wheel over the canvas zooms natively (one notch = 100 units).
        assert!(area.event(&smooth_scroll(&area_win, 90.0, 90.0, 1.0)));
        match rec.take().as_slice() {
            [NativeNavEvent::Wheel { delta_y, ctrl_held: false, .. }] => assert_eq!(*delta_y, 100.0),
            other => panic!("expected one wheel event, got {other:?}"),
        }

        // A non-native tool leaves presses to the page.
        ht.set_policy(InteractionPolicy { active_tool: NativeToolKind::Other, ..InteractionPolicy::default() });
        assert!(!area.event(&button(gdk::EventType::ButtonPress, &area_win, 80.0, 80.0, 1, gdk::ModifierType::empty())));
        assert!(!area.event(&button(gdk::EventType::ButtonRelease, &area_win, 80.0, 80.0, 1, gdk::ModifierType::BUTTON1_MASK)));
        assert!(rec.take().is_empty());

        // Occluded UI over the canvas: hover leaves, presses go to the page.
        ht.set_policy(InteractionPolicy::default());
        assert!(!area.event(&motion(&area_win, 50.0, 40.0, gdk::ModifierType::empty())));
        ht.set_occluded_rects(vec![UiRect { x: 0.0, y: 0.0, width: 200.0, height: 200.0 }]);
        assert!(!area.event(&motion(&area_win, 50.0, 40.0, gdk::ModifierType::empty())));
        assert!(!area.event(&button(gdk::EventType::ButtonPress, &area_win, 50.0, 40.0, 1, gdk::ModifierType::empty())));
        assert!(matches!(rec.take().as_slice(), [NativeNavEvent::Hover { .. }, NativeNavEvent::HoverLeave]));

        // Detached: nothing is routed any more, and detaching twice is fine.
        ht.set_occluded_rects(Vec::new());
        detach();
        detach();
        assert!(with_state(|_| ()).is_none());
        assert!(!area.event(&button(gdk::EventType::ButtonPress, &area_win, 80.0, 80.0, 1, gdk::ModifierType::empty())));
        assert!(rec.take().is_empty());
        window.close();
    }
}
