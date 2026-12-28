/**
 * Linux and macOS: when the native input path takes over a press on the canvas (a native stroke
 * or navigation gesture), the web view never sees it. Rust then emits
 * `native-engine://canvas-pointer-down`, and this bridge does what the DOM press would have
 * done: blur a focused text field and let the existing click-outside handlers of menus and
 * popovers run, through a synthetic `pointerdown` / `mousedown` from `document.body`.
 *
 * The events start at `document.body`, outside the React root, so no canvas handler inside the
 * app sees them; only document / window listeners (the click-outside kind) do.
 */
import { getEffectivePhysicalDpr } from './interfaceScale';

export const EVENT_CANVAS_POINTER_DOWN = 'native-engine://canvas-pointer-down';

export interface CanvasPointerDownPayload {
  physX: number;
  physY: number;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

/** Text-entry elements: `<input>` of a text-like type, `<textarea>`, `contenteditable`. */
export function isTextEntryElement(el: Element | null): el is HTMLElement {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  const html = el as HTMLElement;
  return html.isContentEditable === true || (el.getAttribute('contenteditable') ?? 'false') !== 'false';
}

export function handleNativeCanvasPointerDown(payload: CanvasPointerDownPayload, doc: Document = document): void {
  const active = doc.activeElement;
  if (isTextEntryElement(active) && typeof active.blur === 'function') {
    active.blur();
  }
  const body = doc.body;
  if (!body) return;
  const dpr = getEffectivePhysicalDpr();
  const clientX = Number.isFinite(payload.physX) ? payload.physX / dpr : 0;
  const clientY = Number.isFinite(payload.physY) ? payload.physY / dpr : 0;
  const view = doc.defaultView;
  const init: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX,
    clientY,
    screenX: clientX,
    screenY: clientY,
    button: 0,
    buttons: 1,
    view,
  };
  const PointerEventCtor = view?.PointerEvent;
  if (typeof PointerEventCtor === 'function') {
    body.dispatchEvent(new PointerEventCtor('pointerdown', { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
  }
  const MouseEventCtor = view?.MouseEvent;
  if (typeof MouseEventCtor === 'function') {
    body.dispatchEvent(new MouseEventCtor('mousedown', init));
  }
}

/** Subscribes to the Rust event; returns the unsubscribe function. */
export function installNativeCanvasPointerDownBridge(): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void import('@tauri-apps/api/event')
    .then(({ listen }) =>
      listen<CanvasPointerDownPayload>(EVENT_CANVAS_POINTER_DOWN, (event) => {
        if (!disposed) handleNativeCanvasPointerDown(event.payload);
      })
    )
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch((err) => console.warn('Native canvas pointer-down bridge unavailable:', err));
  return () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
}
