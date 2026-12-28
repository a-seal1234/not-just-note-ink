import {
  nativeClearToolPreview,
  nativeImageOpApply,
  nativeImageOpPreview,
  type NativeImageOpSpec,
} from './nativeEngineBridge';

interface PreviewRequest {
  op: NativeImageOpSpec;
  layerId: string;
  docId: string | null;
}

// The engine has a single preview slot, so its state is shared by every dialog that uses it.
let inFlight = false;
let pending: PreviewRequest | null = null;
let whenIdle: Array<() => void> = [];
let applying = 0;

function run({ op, layerId, docId }: PreviewRequest): void {
  inFlight = true;
  void Promise.resolve(nativeImageOpPreview(op, layerId, docId))
    .catch(() => {})
    .then(() => {
      inFlight = false;
      const callbacks = whenIdle;
      whenIdle = [];
      callbacks.forEach((cb) => cb());
      const next = pending;
      pending = null;
      if (next) run(next);
    });
}

/** Drops the queued preview and calls `then` once no preview can arrive late any more. */
function stop(then: () => void): void {
  pending = null;
  if (inFlight) whenIdle.push(then);
  else then();
}

/**
 * Shows `op` on the canvas without changing the layer. While one preview is being computed only
 * the newest request is kept, so dragging a slider never builds up a backlog.
 */
export function requestImageOpPreview(
  op: NativeImageOpSpec,
  layerId: string,
  docId: string | null
): void {
  const request = { op, layerId, docId };
  if (inFlight) pending = request;
  else run(request);
}

/** Removes the preview, unless an apply is running: that one replaces it with the real result. */
export function clearImageOpPreview(): void {
  stop(() => {
    if (applying === 0) void nativeClearToolPreview();
  });
}

/** Applies `op` to the layer. The preview stays visible until the result is in place. */
export function applyImageOp(
  op: NativeImageOpSpec,
  layerId: string,
  docId: string | null
): ReturnType<typeof nativeImageOpApply> {
  applying++;
  return new Promise<Awaited<ReturnType<typeof nativeImageOpApply>>>((resolve, reject) => {
    stop(() => {
      nativeImageOpApply(op, layerId, docId).then(resolve, reject);
    });
  }).then(
    (result) => {
      applying--;
      return result;
    },
    (err) => {
      applying--;
      clearImageOpPreview();
      throw err;
    }
  );
}
