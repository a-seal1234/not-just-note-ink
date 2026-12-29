import type { EasyFillMask, NativeEasyFillPreview } from '../../utils/nativeEngineBridge';

/** The areas an Easy Fill stroke is going to fill, shown over the canvas. */
export interface FillAreaPreview {
  mask: EasyFillMask;
  color: string;
  opacity: number;
  isErase: boolean;
  /**
   * `drag`: the brush is down. `filling`: released, the engine is writing the pixels.
   * `done`: they are on the canvas, the preview fades out.
   */
  phase: 'drag' | 'filling' | 'done';
  /** The areas go on further than shown so far */
  partial: boolean;
}

/** Width of the contour on screen */
export const FILL_CONTOUR_PX = 2.25;
/** Longer sides are scaled down: enough for a sharp contour without slowing the brush down */
export const FILL_PREVIEW_MAX_SIZE = 1536;
/** Matches the fade of `.fill-area-preview[data-phase='done']` */
export const FILL_PREVIEW_FADE_MS = 140;

type PreviewRequest = (options: {
  grow: boolean;
  knownSerial: number;
}) => Promise<NativeEasyFillPreview | null>;

export interface EasyFillPreviewSession {
  /** The stroke went on */
  update: () => void;
  /** The brush was lifted: show what is already on its way, but ask for nothing new */
  finish: () => void;
  stop: () => void;
}

/**
 * Asks the engine for the crossed areas while a stroke is drawn, one request at a time and always
 * for the latest points.
 */
export function startEasyFillPreview(
  request: PreviewRequest,
  onChange: (area: { mask: EasyFillMask; partial: boolean } | null) => void
): EasyFillPreviewSession {
  let state: 'open' | 'finishing' | 'stopped' = 'open';
  const isState = (s: typeof state) => state === s;
  let busy = false;
  let outdated = false;
  let serial = 0;
  let partial = false;
  let mask: EasyFillMask | null = null;

  const run = async () => {
    busy = true;
    try {
      do {
        outdated = false;
        const res = await request({ grow: partial, knownSerial: serial });
        if (!res || isState('stopped')) return;
        const changed = res.serial !== serial || res.partial !== partial;
        ({ serial, partial } = res);
        if (serial === 0) mask = null;
        else if (res.mask) mask = res.mask;
        if (changed) onChange(mask ? { mask, partial } : null);
      } while (isState('open') && (outdated || partial));
    } catch (err) {
      // The fill itself still works and reports its own errors
      state = 'stopped';
      console.warn('Easy fill preview failed:', err);
    } finally {
      busy = false;
    }
  };

  return {
    update: () => {
      if (!isState('open')) return;
      if (busy) outdated = true;
      else void run();
    },
    finish: () => {
      if (isState('open')) state = 'finishing';
    },
    stop: () => {
      state = 'stopped';
    },
  };
}
