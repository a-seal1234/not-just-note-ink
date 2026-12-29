/**
 * Canvas-local coalesced raw pointer input batcher for the Rust-first Vector runtime.
 *
 * Converts DOM `PointerEvent`s (+ `getCoalescedEvents()`) into canvas-local CSS
 * pixels (`clientX - rect.left`, `clientY - rect.top`), batches samples per
 * `requestAnimationFrame`, and flushes directly to `native_engine_vector_*`.
 *
 * FIFO guarantee: every engine command (begin / pushPoints / end / cancel) is
 * chained through `this.chain`, so Rust always receives them in call order even
 * when a previous IPC promise resolves late.
 */

import {
  vectorStrokeBegin,
  vectorStrokeCancel,
  vectorStrokeEnd,
  vectorStrokePushPoints,
  type ActiveVectorToolStyle,
  type RawPointerSample,
  type VectorStrokeEndResult,
} from './nativeEngineBridge';

export function pointerEventToRawSample(
  ev: PointerEvent,
  canvasRect: DOMRectReadOnly
): RawPointerSample {
  return {
    screenX: ev.clientX - canvasRect.left,
    screenY: ev.clientY - canvasRect.top,
    // Mouse parity with the raster/JS pipeline: fixed 0.8 pressure (tablets
    // report real values; the test mock has no `pointerType` and keeps 0.75).
    pressure:
      ev.pointerType === 'mouse'
        ? 0.8
        : ev.pressure > 0
          ? ev.pressure
          : ev.buttons > 0
            ? 0.5
            : 0.0,
    tiltX: typeof ev.tiltX === 'number' ? ev.tiltX : undefined,
    tiltY: typeof ev.tiltY === 'number' ? ev.tiltY : undefined,
    twist: typeof ev.twist === 'number' ? ev.twist : undefined,
    timestampMs: ev.timeStamp || performance.now(),
  };
}

export function extractCoalescedSamples(
  ev: PointerEvent,
  canvasRect: DOMRectReadOnly
): RawPointerSample[] {
  const coalesced =
    typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : undefined;
  const list = coalesced && coalesced.length > 0 ? coalesced : [ev];
  return list.map((e) => pointerEventToRawSample(e, canvasRect));
}

export class VectorInputBatcher {
  private docId = '';
  private layerId = '';
  private tempId = '';
  private active = false;
  private queue: RawPointerSample[] = [];
  private rafId: number | null = null;
  /** FIFO promise chain: guarantees begin() → pushPoints() → end() arrival order at Rust. */
  private chain: Promise<void> = Promise.resolve();

  begin(
    docId: string,
    layerId: string,
    tempId: string,
    style: ActiveVectorToolStyle,
    ev: PointerEvent,
    canvasRect: DOMRectReadOnly
  ): Promise<void> {
    this.clearTimer();
    this.docId = docId;
    this.layerId = layerId;
    this.tempId = tempId;
    this.queue = [];
    this.active = true;
    this.chain = Promise.resolve();
    const sample = pointerEventToRawSample(ev, canvasRect);
    const beginPromise = this.chain.then(() =>
      vectorStrokeBegin({ docId, layerId, tempId, style, sample })
    );
    this.chain = beginPromise.then(
      () => undefined,
      () => undefined
    );
    return beginPromise;
  }

  pushEvent(ev: PointerEvent, canvasRect: DOMRectReadOnly): void {
    if (!this.active) return;
    const samples = extractCoalescedSamples(ev, canvasRect);
    for (const s of samples) {
      this.queue.push(s);
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      void this.flushNow();
    });
  }

  private async flushNow(): Promise<void> {
    if (!this.active || this.queue.length === 0) return;
    const batch = this.queue;
    this.queue = [];
    const push = () =>
      vectorStrokePushPoints({
        docId: this.docId,
        layerId: this.layerId,
        tempId: this.tempId,
        samples: batch,
      });
    this.chain = this.chain.then(push, push);
    // Keep the chain alive even if a push fails.
    this.chain = this.chain.then(
      () => undefined,
      () => undefined
    );
    await this.chain;
  }

  async end(deferToHost = false): Promise<VectorStrokeEndResult | null> {
    if (!this.active) return null;
    this.clearTimer();
    await this.flushNow();
    // Wait for the ENTIRE chain (including any late-resolving begin/push) so
    // Rust receives end strictly after every preceding command.
    await this.chain;
    const { docId, layerId, tempId } = this;
    this.active = false;
    return vectorStrokeEnd({ docId, layerId, tempId, deferToHost });
  }

  cancel(): void {
    if (!this.active) return;
    this.clearTimer();
    this.queue = [];
    const { docId, layerId, tempId } = this;
    this.active = false;
    const sendCancel = () => vectorStrokeCancel({ docId, layerId, tempId });
    this.chain = this.chain.then(sendCancel, sendCancel);
  }

  private clearTimer(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }
}
