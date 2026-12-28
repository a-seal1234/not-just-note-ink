//! macOS input for the native canvas: a local `NSEvent` monitor, the counterpart of the GDK
//! handlers in `linux_input`.
//!
//! `WKWebView` reports a graphics tablet as a plain mouse (no `pointerType: "pen"`, no
//! pressure or tilt in the DOM), so strokes are read from AppKit here:
//! - tablet pen / eraser (pressure, tilt, rotation) goes to the engine's native tablet ring;
//! - mouse drawing, hover, navigation drags, trackpad scroll and pinch go to the nav ring.
//!
//! An event the engine takes is swallowed (the web view never sees it); everything else is
//! passed on unchanged. Main thread only.

use std::cell::RefCell;
use std::ptr::NonNull;
use std::rc::Rc;

use block2::RcBlock;
use ink_engine::{NativeInputSample, NativeNavEvent, NativeNavGesture, NavRingProducer, SharedHitTest, WheelNavMode};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSEvent, NSEventButtonMask, NSEventMask, NSEventModifierFlags, NSEventPhase, NSEventSubtype,
    NSEventType, NSPointingDeviceType, NSView, NSWindow,
};
use tauri::Emitter;

use crate::linux_input_mapping::{self as mapping, EventClock};

/// Sent when a press was taken over, so the UI can blur text fields and close popovers.
const EVENT_CANVAS_POINTER_DOWN: &str = "native-engine://canvas-pointer-down";
/// Virtual key code of the space bar.
const KEY_SPACE: u16 = 49;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CanvasPointerDownPayload {
    phys_x: f32,
    phys_y: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NavButton {
    None,
    Left,
    Middle,
}

#[derive(Debug, Clone, Copy)]
struct TrackpadPan {
    origin: (f32, f32),
    /// Accumulated scroll in physical pixels.
    acc: (f64, f64),
}

/// What to do with the event once the state borrow is over.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Outcome {
    Proceed,
    Stop,
    /// A press the engine took: the web view never sees it.
    CapturedPress(f32, f32),
}

struct InputState {
    webview: Retained<NSView>,
    window: Retained<NSWindow>,
    nav: NavRingProducer,
    hit_test: SharedHitTest,
    space_held: bool,
    nav_button: NavButton,
    mouse_drawing: bool,
    hovering_canvas: bool,
    last_mouse_phys: (f32, f32),
    pen_down: bool,
    /// The stylus in proximity is the eraser end.
    eraser: bool,
    last_pen_phys: (f32, f32),
    pen_clock: EventClock,
    trackpad_pan: Option<TrackpadPan>,
}

thread_local! {
    static STATE: RefCell<Option<InputState>> = const { RefCell::new(None) };
    static MONITOR: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
}

fn now_ms() -> f64 {
    ink_engine::clock::now_ms()
}

/// `(shift, alt, ctrl)`. Command counts as Ctrl, as in the web UI's shortcuts.
fn mods_of(flags: NSEventModifierFlags) -> (bool, bool, bool) {
    (
        flags.contains(NSEventModifierFlags::Shift),
        flags.contains(NSEventModifierFlags::Option),
        flags.contains(NSEventModifierFlags::Control) || flags.contains(NSEventModifierFlags::Command),
    )
}

fn is_tablet_event(ev: &NSEvent) -> bool {
    ev.subtype() == NSEventSubtype::TabletPoint
}

impl InputState {
    fn scale(&self) -> f64 {
        self.window.backingScaleFactor().max(1.0)
    }

    /// Pointer position in web view points, origin at the top left (as in the DOM).
    fn view_point(&self, ev: &NSEvent) -> (f64, f64) {
        let p = self.webview.convertPoint_fromView(ev.locationInWindow(), None);
        let y = if self.webview.isFlipped() { p.y } else { self.webview.bounds().size.height - p.y };
        (p.x, y)
    }

    /// The same position in the physical pixels the frontend measures the canvas in.
    fn phys(&self, ev: &NSEvent) -> (f32, f32) {
        let (x, y) = self.view_point(ev);
        let s = self.scale();
        ((x * s) as f32, (y * s) as f32)
    }

    fn modifier_bits(&self, flags: NSEventModifierFlags) -> u16 {
        let (shift, alt, ctrl) = mods_of(flags);
        mapping::modifier_bits(shift, alt, self.space_held, ctrl)
    }

    fn publish_modifiers(&self, flags: NSEventModifierFlags) {
        crate::tablet_input::set_modifier_bits(self.modifier_bits(flags));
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

    fn end_trackpad_pan(&mut self, ts: f64) {
        if self.trackpad_pan.take().is_some() {
            self.nav.push(NativeNavEvent::GestureEnd { timestamp_ms: ts });
        }
    }

    fn hover_leave(&mut self) {
        if self.hovering_canvas {
            self.hovering_canvas = false;
            self.nav.push(NativeNavEvent::HoverLeave);
        }
    }

    /// Ends whatever AppKit can no longer finish (focus lost, detach).
    fn reset_all(&mut self) {
        let ts = now_ms();
        self.space_held = false;
        crate::tablet_input::set_modifier_bits(0);
        self.end_mouse_draw(ts);
        self.end_nav(ts);
        self.end_trackpad_pan(ts);
        self.pen_down = false;
        crate::tablet_input::cancel_native_stroke();
        self.pen_clock.reset();
        self.hover_leave();
    }

    fn capturing(&self) -> bool {
        self.mouse_drawing
            || self.nav_button != NavButton::None
            || (self.pen_down && crate::tablet_input::is_stylus_in_contact())
    }

    // ----- pen / eraser -------------------------------------------------------------

    /// `ev` must be a tablet point (mouse event with the tablet subtype, or `TabletPoint`).
    fn pen_sample(&mut self, ev: &NSEvent, phys: (f32, f32), phase: u8) -> NativeInputSample {
        let tip = phase == 1 || phase == 2;
        self.last_pen_phys = phys;
        let mask = ev.buttonMask();
        let buttons = mapping::stylus_buttons(
            tip,
            self.eraser,
            mask.contains(NSEventButtonMask::PenLowerSide),
            mask.contains(NSEventButtonMask::PenUpperSide),
            self.modifier_bits(ev.modifierFlags()),
        );
        let tilt = ev.tilt();
        let time_ms = (ev.timestamp() * 1000.0) as u64 as u32;
        NativeInputSample {
            phys_x: phys.0,
            phys_y: phys.1,
            pressure: mapping::pressure(Some(f64::from(ev.pressure())), tip),
            tilt_x: mapping::tilt_deg(Some(tilt.x)),
            // AppKit's positive y leans away from the user, the DOM's towards them.
            tilt_y: mapping::tilt_deg(Some(-tilt.y)),
            twist: f64::from(ev.rotation()).rem_euclid(360.0) as f32,
            timestamp_ms: self.pen_clock.stamp(time_ms, now_ms()),
            buttons,
            phase,
            backend: 1,
        }
    }

    fn pen_press(&mut self, ev: &NSEvent) -> Outcome {
        crate::tablet_input::note_stylus_device("macOS tablet");
        let phys = self.phys(ev);
        if self.pen_down {
            let s = self.pen_sample(ev, phys, 3);
            crate::tablet_input::push_native_stylus_sample(s);
        }
        // A stylus takes over from any mouse gesture still open.
        let ts = now_ms();
        self.end_mouse_draw(ts);
        self.end_nav(ts);
        self.end_trackpad_pan(ts);
        self.pen_down = true;
        let s = self.pen_sample(ev, phys, 1);
        if crate::tablet_input::push_native_stylus_sample(s) {
            Outcome::CapturedPress(phys.0, phys.1)
        } else {
            Outcome::Proceed
        }
    }

    /// Drag (tip down) or hover.
    fn pen_motion(&mut self, ev: &NSEvent, dragging: bool) -> Outcome {
        let phys = self.phys(ev);
        if self.pen_down && !dragging {
            // The release went elsewhere: finish the stroke here.
            self.pen_down = false;
            let s = self.pen_sample(ev, phys, 3);
            crate::tablet_input::push_native_stylus_sample(s);
        }
        let phase = if self.pen_down { 2 } else { 0 };
        let s = self.pen_sample(ev, phys, phase);
        let owned = crate::tablet_input::push_native_stylus_sample(s);
        if phase == 2 && owned {
            Outcome::Stop
        } else {
            Outcome::Proceed
        }
    }

    fn pen_release(&mut self, ev: &NSEvent) -> Outcome {
        if !self.pen_down {
            return Outcome::Proceed;
        }
        self.pen_down = false;
        let phys = self.phys(ev);
        let s = self.pen_sample(ev, phys, 3);
        if crate::tablet_input::push_native_stylus_sample(s) {
            Outcome::Stop
        } else {
            Outcome::Proceed
        }
    }

    fn proximity(&mut self, ev: &NSEvent) {
        if ev.isEnteringProximity() {
            self.eraser = ev.pointingDeviceType() == NSPointingDeviceType::Eraser;
        } else if !self.pen_down {
            // Proximity events carry no tablet point data: leave at the last pen position.
            let (x, y) = self.last_pen_phys;
            crate::tablet_input::push_native_stylus_sample(NativeInputSample {
                phys_x: x,
                phys_y: y,
                pressure: 0.0,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: now_ms(),
                buttons: 0,
                phase: 4,
                backend: 1,
            });
        }
    }

    // ----- mouse --------------------------------------------------------------------

    /// A press on the outer border of an unzoomed window belongs to AppKit's frameless resize.
    fn on_resize_edge(&self, ev: &NSEvent) -> bool {
        if self.window.isZoomed() {
            return false;
        }
        let (x, y) = self.view_point(ev);
        let size = self.webview.bounds().size;
        mapping::hit_test_resize_edge(x, y, size.width, size.height, 5.0, 10.0).is_some()
    }

    fn mouse_press(&mut self, ev: &NSEvent, middle: bool) -> Outcome {
        let phys = self.phys(ev);
        self.last_mouse_phys = phys;
        let ts = now_ms();
        let (shift, alt, ctrl) = mods_of(ev.modifierFlags());
        // A fresh press proves an earlier gesture missed its release.
        self.end_trackpad_pan(ts);
        self.end_nav(ts);
        if crate::tablet_input::is_stylus_in_contact() {
            return Outcome::Proceed;
        }
        let ht = self.hit_test.clone();
        let mk = ht.try_modifier_keys();
        if middle {
            if !ht.try_should_capture_native_nav(phys.0, phys.1) {
                return Outcome::Proceed;
            }
            let Some(base) = mk.middle_click.to_nav_gesture() else {
                return Outcome::Proceed;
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
            return Outcome::CapturedPress(phys.0, phys.1);
        }
        if !ht.try_is_unoccluded_canvas_point(phys.0, phys.1) {
            return Outcome::Proceed;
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
                return Outcome::CapturedPress(phys.0, phys.1);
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
            return Outcome::CapturedPress(phys.0, phys.1);
        }
        Outcome::Proceed
    }

    /// Mouse moved (`dragging == None`) or dragged with the given button.
    fn mouse_motion(&mut self, ev: &NSEvent, dragging: Option<NavButton>) -> Outcome {
        let phys = self.phys(ev);
        self.last_mouse_phys = phys;
        let ts = now_ms();
        let (shift, alt, ctrl) = mods_of(ev.modifierFlags());
        if self.nav_button != NavButton::None {
            if dragging != Some(self.nav_button) {
                self.end_nav(ts);
                return Outcome::Proceed;
            }
            let mk = self.hit_test.try_modifier_keys();
            self.nav.push(NativeNavEvent::GestureMove {
                phys_x: phys.0,
                phys_y: phys.1,
                snap_15_deg: mk.should_snap_rotation_15_deg(self.space_held, ctrl, alt),
                timestamp_ms: ts,
            });
            return Outcome::Stop;
        }
        if self.mouse_drawing {
            if dragging != Some(NavButton::Left) || crate::tablet_input::is_stylus_in_contact() {
                self.end_mouse_draw(ts);
                return Outcome::Proceed;
            }
            self.nav.push(NativeNavEvent::MouseDraw {
                phys_x: phys.0,
                phys_y: phys.1,
                phase: 2,
                shift_held: shift,
                alt_held: alt,
                timestamp_ms: ts,
            });
            return Outcome::Stop;
        }
        if crate::tablet_input::is_stylus_in_contact() {
            return Outcome::Proceed;
        }
        if self.hit_test.try_is_unoccluded_canvas_point(phys.0, phys.1) {
            self.hovering_canvas = true;
            self.nav.push(NativeNavEvent::Hover { phys_x: phys.0, phys_y: phys.1, timestamp_ms: ts });
        } else {
            self.hover_leave();
        }
        Outcome::Proceed
    }

    fn mouse_release(&mut self, ev: &NSEvent, button: NavButton) -> Outcome {
        self.last_mouse_phys = self.phys(ev);
        let ts = now_ms();
        if self.nav_button == button {
            self.end_nav(ts);
            return Outcome::Stop;
        }
        if button == NavButton::Left && self.mouse_drawing {
            self.end_mouse_draw(ts);
            return Outcome::Stop;
        }
        Outcome::Proceed
    }

    // ----- scroll / pinch -------------------------------------------------------------

    fn scroll(&mut self, ev: &NSEvent) -> Outcome {
        let ts = now_ms();
        let phase = ev.phase();
        let momentum = ev.momentumPhase();
        let finished = [phase, momentum]
            .iter()
            .any(|p| p.contains(NSEventPhase::Ended) || p.contains(NSEventPhase::Cancelled));
        // AppKit: positive = content moves right / down. The engine takes DOM signs.
        let (dx, dy) = (-ev.scrollingDeltaX(), -ev.scrollingDeltaY());
        let (shift, _alt, ctrl) = mods_of(ev.modifierFlags());

        if let Some(pan) = self.trackpad_pan.as_mut() {
            let scale = self.window.backingScaleFactor().max(1.0);
            pan.acc.0 += dx * scale;
            pan.acc.1 += dy * scale;
            let (ox, oy) = pan.origin;
            let (ax, ay) = pan.acc;
            self.nav.push(NativeNavEvent::GestureMove {
                phys_x: ox - ax as f32,
                phys_y: oy - ay as f32,
                snap_15_deg: false,
                timestamp_ms: ts,
            });
            if finished {
                self.end_trackpad_pan(ts);
            }
            return Outcome::Stop;
        }

        let phys = self.phys(ev);
        if self.hit_test.try_wheel_mode() == WheelNavMode::BrushSize {
            // React steps the brush size.
            return Outcome::Proceed;
        }
        if !self.hit_test.try_should_capture_native_nav(phys.0, phys.1) || crate::tablet_input::is_stylus_in_contact() {
            return Outcome::Proceed;
        }
        if dx == 0.0 && dy == 0.0 {
            return Outcome::Stop;
        }
        self.end_mouse_draw(ts);
        let precise = ev.hasPreciseScrollingDeltas();
        if precise && !ctrl {
            // Trackpad / Magic Mouse: two-finger scroll pans.
            let scale = self.scale();
            let acc = (dx * scale, dy * scale);
            self.nav.push(NativeNavEvent::GestureStart {
                gesture: NativeNavGesture::Pan,
                phys_x: phys.0,
                phys_y: phys.1,
                timestamp_ms: ts,
            });
            self.nav.push(NativeNavEvent::GestureMove {
                phys_x: phys.0 - acc.0 as f32,
                phys_y: phys.1 - acc.1 as f32,
                snap_15_deg: false,
                timestamp_ms: ts,
            });
            if phase.is_empty() && momentum.is_empty() {
                // A device without scroll phases never says "ended": one gesture per event.
                self.nav.push(NativeNavEvent::GestureEnd { timestamp_ms: ts });
            } else {
                self.trackpad_pan = Some(TrackpadPan { origin: phys, acc });
            }
            return Outcome::Stop;
        }
        let (delta_x, delta_y) = if precise {
            (dx as f32, dy as f32)
        } else {
            // A wheel notch arrives as anything from 0.1 lines up: make each one count.
            let notch = |d: f64| if d == 0.0 { 0.0 } else { d.signum() * d.abs().clamp(1.0, 4.0) };
            (mapping::wheel_delta(notch(dx)), mapping::wheel_delta(notch(dy)))
        };
        // AppKit turns Shift + wheel into horizontal scrolling; the engine reads `delta_y`.
        let (delta_x, delta_y) = if shift && delta_y == 0.0 { (0.0, delta_x) } else { (delta_x, delta_y) };
        self.nav.push(NativeNavEvent::Wheel {
            phys_x: phys.0,
            phys_y: phys.1,
            delta_x,
            delta_y,
            ctrl_held: ctrl,
            shift_held: shift,
            timestamp_ms: ts,
        });
        Outcome::Stop
    }

    fn pinch(&mut self, ev: &NSEvent) -> Outcome {
        let phys = self.phys(ev);
        if !self.hit_test.try_should_capture_native_nav(phys.0, phys.1) {
            return Outcome::Proceed;
        }
        let Some(delta) = mapping::pinch_wheel_delta(1.0, 1.0 + ev.magnification()) else {
            return Outcome::Stop;
        };
        let ts = now_ms();
        self.end_mouse_draw(ts);
        self.end_trackpad_pan(ts);
        self.nav.push(NativeNavEvent::Wheel {
            phys_x: phys.0,
            phys_y: phys.1,
            delta_x: 0.0,
            delta_y: delta,
            ctrl_held: true,
            shift_held: false,
            timestamp_ms: ts,
        });
        Outcome::Stop
    }

    // ----- dispatch -------------------------------------------------------------------

    fn handle(&mut self, ev: &NSEvent) -> Outcome {
        let kind = ev.r#type();
        let pen = |ev: &NSEvent| is_tablet_event(ev) && crate::tablet_input::native_enabled();
        match kind {
            NSEventType::KeyDown | NSEventType::KeyUp => {
                if ev.keyCode() == KEY_SPACE {
                    self.space_held = kind == NSEventType::KeyDown;
                }
                self.publish_modifiers(ev.modifierFlags());
                Outcome::Proceed
            }
            NSEventType::FlagsChanged => {
                self.publish_modifiers(ev.modifierFlags());
                Outcome::Proceed
            }
            NSEventType::LeftMouseDown => {
                self.publish_modifiers(ev.modifierFlags());
                // The click that activates the window, and presses on its border, stay AppKit's.
                if !self.window.isKeyWindow() || self.on_resize_edge(ev) {
                    Outcome::Proceed
                } else if pen(ev) {
                    self.pen_press(ev)
                } else {
                    self.mouse_press(ev, false)
                }
            }
            NSEventType::LeftMouseDragged => {
                if pen(ev) {
                    self.pen_motion(ev, true)
                } else {
                    self.mouse_motion(ev, Some(NavButton::Left))
                }
            }
            NSEventType::LeftMouseUp => {
                if pen(ev) && self.pen_down {
                    self.pen_release(ev)
                } else {
                    self.mouse_release(ev, NavButton::Left)
                }
            }
            NSEventType::OtherMouseDown if ev.buttonNumber() == 2 => self.mouse_press(ev, true),
            NSEventType::OtherMouseDragged => self.mouse_motion(ev, Some(NavButton::Middle)),
            NSEventType::OtherMouseUp if ev.buttonNumber() == 2 => self.mouse_release(ev, NavButton::Middle),
            NSEventType::MouseMoved => {
                if pen(ev) {
                    self.pen_motion(ev, false)
                } else {
                    self.mouse_motion(ev, None)
                }
            }
            NSEventType::TabletPoint => {
                // Hover only: during contact the drag events carry the same data.
                if !self.pen_down && crate::tablet_input::native_enabled() {
                    self.pen_motion(ev, false)
                } else {
                    Outcome::Proceed
                }
            }
            NSEventType::TabletProximity => {
                self.proximity(ev);
                Outcome::Proceed
            }
            NSEventType::MouseExited => {
                if !self.capturing() {
                    self.hover_leave();
                }
                Outcome::Proceed
            }
            NSEventType::ScrollWheel => self.scroll(ev),
            NSEventType::Magnify => self.pinch(ev),
            _ => Outcome::Proceed,
        }
    }
}

fn with_state<R>(f: impl FnOnce(&mut InputState) -> R) -> Option<R> {
    STATE.with(|s| s.try_borrow_mut().ok().and_then(|mut g| g.as_mut().map(f)))
}

/// Handles one monitored event; `true` swallows it.
fn dispatch(app: &tauri::AppHandle, ev: &NSEvent, mtm: MainThreadMarker) -> bool {
    let Some((outcome, window, webview)) = with_state(|s| {
        // Other windows (splash, file panels) keep their events.
        let ours = ev.window(mtm).is_some_and(|w| Retained::as_ptr(&w) == Retained::as_ptr(&s.window));
        let outcome = if ours { s.handle(ev) } else { Outcome::Proceed };
        (outcome, s.window.clone(), s.webview.clone())
    }) else {
        return false;
    };
    match outcome {
        Outcome::Proceed => false,
        Outcome::Stop => true,
        Outcome::CapturedPress(phys_x, phys_y) => {
            // The press never reached WebKit: keep the keyboard focus on the page.
            window.makeFirstResponder(Some(&webview));
            let _ = app.emit(EVENT_CANVAS_POINTER_DOWN, CanvasPointerDownPayload { phys_x, phys_y });
            true
        }
    }
}

/// Installs the event monitor. Main thread only.
pub fn attach(
    app: tauri::AppHandle,
    webview: Retained<NSView>,
    window: Retained<NSWindow>,
    nav: NavRingProducer,
    hit_test: SharedHitTest,
) {
    detach();
    // Every stylus sample, not one per display frame.
    NSEvent::setMouseCoalescingEnabled(false);
    crate::tablet_input::set_session_backend("cocoa-tablet");
    STATE.with(|cell| {
        *cell.borrow_mut() = Some(InputState {
            webview,
            window,
            nav,
            hit_test,
            space_held: false,
            nav_button: NavButton::None,
            mouse_drawing: false,
            hovering_canvas: false,
            last_mouse_phys: (0.0, 0.0),
            pen_down: false,
            eraser: false,
            last_pen_phys: (0.0, 0.0),
            pen_clock: EventClock::default(),
            trackpad_pan: None,
        });
    });
    let mask = NSEventMask::LeftMouseDown
        | NSEventMask::LeftMouseDragged
        | NSEventMask::LeftMouseUp
        | NSEventMask::OtherMouseDown
        | NSEventMask::OtherMouseDragged
        | NSEventMask::OtherMouseUp
        | NSEventMask::MouseMoved
        | NSEventMask::MouseExited
        | NSEventMask::TabletPoint
        | NSEventMask::TabletProximity
        | NSEventMask::ScrollWheel
        | NSEventMask::Magnify
        | NSEventMask::KeyDown
        | NSEventMask::KeyUp
        | NSEventMask::FlagsChanged;
    let app = Rc::new(app);
    let block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit passes a live event, and local monitors run on the main thread.
        let ev = unsafe { event.as_ref() };
        match MainThreadMarker::new() {
            Some(mtm) if dispatch(&app, ev, mtm) => std::ptr::null_mut(),
            _ => event.as_ptr(),
        }
    });
    // SAFETY: the block returns either the event it was given or null, as AppKit requires.
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &block) };
    MONITOR.with(|m| *m.borrow_mut() = monitor);
}

/// Ends any gesture in flight but keeps the monitor (the window lost focus). Main thread only.
pub fn reset() {
    with_state(InputState::reset_all);
}

/// Removes the monitor and ends any gesture in flight. Main thread only; idempotent.
pub fn detach() {
    if let Some(monitor) = MONITOR.with(|m| m.borrow_mut().take()) {
        // SAFETY: the token came from `addLocalMonitorForEventsMatchingMask` and is removed once.
        unsafe { NSEvent::removeMonitor(&monitor) };
    }
    let state = STATE.with(|cell| cell.try_borrow_mut().ok().and_then(|mut g| g.take()));
    let Some(mut s) = state else {
        return;
    };
    s.reset_all();
    crate::tablet_input::set_session_backend("none");
}
