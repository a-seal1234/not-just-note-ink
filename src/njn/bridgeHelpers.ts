// [NJN] Bridge helpers extracted from nativeEngineBridge.ts (7d2dbd0)

export function isAndroidTauriRuntime(): boolean {
  return typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);
}

export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let out = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(out);
}

export function wrapRawBodyForAndroid(
  raw: (cmd: string, args?: unknown, options?: unknown) => Promise<unknown>
): (cmd: string, args?: unknown, options?: unknown) => Promise<unknown> {
  return async (cmd, args, options) => {
    const isBinary = args instanceof Uint8Array || args instanceof ArrayBuffer;
    const hasHeaders =
      !!options &&
      typeof options === 'object' &&
      !!(options as { headers?: unknown }).headers;
    if (isAndroidTauriRuntime() && isBinary && hasHeaders) {
      const bytes = args instanceof Uint8Array ? args : new Uint8Array(args);
      const headers = (options as { headers: Record<string, string> }).headers;
      return raw(cmd, { __rawBodyB64: bytesToBase64(bytes), __headers: headers });
    }
    if (options === undefined) {
      return args === undefined ? raw(cmd) : raw(cmd, args);
    }
    return raw(cmd, args, options);
  };
}

export interface RawPointerSample {
  screenX: number;
  screenY: number;
  pressure: number;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
  timestampMs: number;
}

export interface ActiveVectorToolStyle {
  tool: import('../types/editor').VectorTool;
  curveType: import('../types/editor').VectorCurveType;
  color: string;
  fillColor?: string;
  baseWidth: number;
  opacity: number;
  capStyle: import('../types/editor').VectorCapStyle;
  joinStyle: import('../types/editor').VectorJoinStyle;
  miterLimit?: number;
  brushId?: string;
  brushHash?: string;
  assetHash?: string;
  activeMaskHash?: string;
  brushOverrides?: import('../types/editor').BrushOverrides;
  seed?: number;
  stabilization?: number;
  usePressure?: boolean;
  minSizeFactor?: number;
  pressureCurveGamma?: number;
  pressureSmoothing?: number;
  pressureInputMin?: number;
  pressureInputMax?: number;
  ignoreGlobalPressureCurve?: boolean;
  smoothing?: boolean;
  sharpCorners?: boolean;
  postCorrection?: number;
  stabilizerMode?: 'weighted-ema' | 'pull-string';
  pullStringRadius?: number;
  enableFlickTaper?: boolean;
  naturalPressureTips?: boolean;
  taper?: import('../types/editor').CspTaperSettings;
  simplifyTolerance?: number;
  zoom?: number;
  /// D2.2: when true, baseWidth is in screen px and must be normalized to canvas space.
  brushSizeSpecifiedByScreen?: boolean;
  /// D2.2: raw screen-space brush size (px) when brushSizeSpecifiedByScreen is true.
  rawScreenSize?: number;
}

export interface VectorStrokeEndResult {
  tempId: string;
  vecNum?: number;
  pending: boolean;
  bounds: import('../types/editor').VectorBounds;
  rev: number;
  erasedVecNums?: number[];
  stroke?: import('../types/editor').VectorStroke;
}
