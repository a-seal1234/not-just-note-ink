/**
 * Canvas-local coalesced raw pointer input batcher for the Rust-first Vector runtime.
 *
 * Converts DOM `PointerEvent`s (+ `getCoalescedEvents()`) into canvas-local CSS
 * pixels (`clientX - rect.left`, `clientY - rect.top`), batches samples per
 * `requestAnimationFrame`, and flushes directly to `native_engine_vector_*`.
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
    pressure: ev.pressure > 0 ? ev.pressure : ev.buttons > 0 ? 0.5 : 0.0,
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
    const sample = pointerEventToRawSample(ev, canvasRect);
    return vectorStrokeBegin({ docId, layerId, tempId, style, sample });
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
      this.flushNow();
    });
  }

  private async flushNow(): Promise<void> {
    if (!this.active || this.queue.length === 0) return;
    const batch = this.queue;
    this.queue = [];
    await vectorStrokePushPoints({
      docId: this.docId,
      layerId: this.layerId,
      tempId: this.tempId,
      samples: batch,
    });
  }

  async end(deferToHost = false): Promise<VectorStrokeEndResult | null> {
    if (!this.active) return null;
    this.clearTimer();
    await this.flushNow();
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
    void vectorStrokeCancel({ docId, layerId, tempId });
  }

  private clearTimer(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }
}
