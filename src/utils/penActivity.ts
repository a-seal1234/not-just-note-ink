/**
 * Where the stylus is right now, shared by palm rejection and the multi-touch gestures.
 *
 * Two sources feed it: DOM `PointerEvent`s with `pointerType === 'pen'`, and on Linux the Rust
 * event `native-engine://pen-activity`. There GDK hands the pen to the native engine before
 * WebKit sees it (and WebKitGTK reports what is left as a mouse), so without that event the
 * frontend would never know a pen is in use while a palm rests on the touchscreen.
 */

export const EVENT_PEN_ACTIVITY = 'native-engine://pen-activity';

/** Touches this soon after the pen lifts are still the hand that was drawing. */
export const TOUCH_NAV_PEN_LIFT_DEBOUNCE_MS = 120;

export type PenActivityPhase = 'hover' | 'down' | 'up';
export type PenActivitySource = 'dom' | 'native';

interface PenActivityState {
  lastActivityMs: number;
  inContact: boolean;
  lastContactEndMs: number;
}

const state: PenActivityState = {
  lastActivityMs: -Infinity,
  inContact: false,
  lastContactEndMs: -Infinity,
};

const contactStartListeners = new Set<(source: PenActivitySource) => void>();

const nowPerfMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export function getPenActivity(): Readonly<PenActivityState> {
  return state;
}

export function notePenActivity(phase: PenActivityPhase, source: PenActivitySource = 'dom'): void {
  const now = nowPerfMs();
  state.lastActivityMs = now;
  if (phase === 'down') {
    const started = !state.inContact;
    state.inContact = true;
    if (started) {
      for (const listener of Array.from(contactStartListeners)) listener(source);
    }
  } else if (state.inContact) {
    state.inContact = false;
    state.lastContactEndMs = now;
  }
}

/** Forgets a contact whose lift can no longer arrive (window blur). */
export function clearPenContact(): void {
  state.inContact = false;
}

export function resetPenActivity(): void {
  state.lastActivityMs = -Infinity;
  state.inContact = false;
  state.lastContactEndMs = -Infinity;
}

/** Runs `listener` each time the pen tip touches down; returns the unsubscribe function. */
export function subscribePenContactStart(
  listener: (source: PenActivitySource) => void
): () => void {
  contactStartListeners.add(listener);
  return () => {
    contactStartListeners.delete(listener);
  };
}

/**
 * `true` while the pen draws or has only just lifted. A hovering pen does not count, so two-finger
 * navigation with the other hand keeps working.
 */
export function isPenBlockingTouchGestures(nowMs: number = nowPerfMs()): boolean {
  return state.inContact || nowMs - state.lastContactEndMs <= TOUCH_NAV_PEN_LIFT_DEBOUNCE_MS;
}

/** Subscribes to the Rust event; returns the unsubscribe function. */
export function installNativePenActivityBridge(): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void import('@tauri-apps/api/event')
    .then(({ listen }) =>
      listen<PenActivityPhase>(EVENT_PEN_ACTIVITY, (event) => {
        if (!disposed) notePenActivity(event.payload, 'native');
      })
    )
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch((err) => console.warn('Native pen activity bridge unavailable:', err));
  return () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
}
