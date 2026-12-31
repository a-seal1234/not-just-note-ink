import { useCallback, useEffect, useRef, useState } from 'react';

export type EyedropperSampleRadiusOption = 0 | 1 | 2 | 5;

export interface EyedropperOptionsState {
  sampleAllLayers: boolean;
  sampleRadius: EyedropperSampleRadiusOption;
}

export const EYEDROPPER_OPTIONS_STORAGE_KEY = 'ink_studio_eyedropper_options_v1';
export const EYEDROPPER_OPTIONS_CHANGE_EVENT = 'ink:eyedropper-options-change';

export const EYEDROPPER_AREA_OPTIONS: ReadonlyArray<{
  radius: EyedropperSampleRadiusOption;
  label: string;
}> = [
  { radius: 0, label: 'Point 1×1' },
  { radius: 1, label: '3×3' },
  { radius: 2, label: '5×5' },
  { radius: 5, label: '11×11' },
];

function sanitizeEyedropperRadius(raw: unknown): EyedropperSampleRadiusOption {
  if (raw === 1 || raw === 2 || raw === 5) return raw;
  return 0;
}

function readEyedropperOptionsState(): EyedropperOptionsState {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(EYEDROPPER_OPTIONS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<EyedropperOptionsState>;
        if (parsed && typeof parsed === 'object') {
          return {
            sampleAllLayers: parsed.sampleAllLayers !== false,
            sampleRadius: sanitizeEyedropperRadius(parsed.sampleRadius),
          };
        }
      }
    }
  } catch {
    // Ignore storage read errors
  }
  return { sampleAllLayers: true, sampleRadius: 0 };
}

function writeEyedropperOptionsState(next: EyedropperOptionsState): EyedropperOptionsState {
  const clean: EyedropperOptionsState = {
    sampleAllLayers: Boolean(next.sampleAllLayers),
    sampleRadius: sanitizeEyedropperRadius(next.sampleRadius),
  };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(EYEDROPPER_OPTIONS_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch {
    // Ignore storage write errors
  }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent(EYEDROPPER_OPTIONS_CHANGE_EVENT, { detail: { ...clean } })
    );
  }
  return clean;
}

/** Eyedropper source/area options, kept in sync across every panel that shows them. */
export function useEyedropperOptions() {
  const [opts, setOpts] = useState<EyedropperOptionsState>(readEyedropperOptionsState);
  const optsRef = useRef<EyedropperOptionsState>(opts);
  optsRef.current = opts;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleChange = (ev: Event) => {
      const detail = (ev as CustomEvent<Partial<EyedropperOptionsState>>).detail;
      if (detail && typeof detail === 'object') {
        const next: EyedropperOptionsState = {
          sampleAllLayers:
            typeof detail.sampleAllLayers === 'boolean'
              ? detail.sampleAllLayers
              : optsRef.current.sampleAllLayers,
          sampleRadius:
            detail.sampleRadius !== undefined
              ? sanitizeEyedropperRadius(detail.sampleRadius)
              : optsRef.current.sampleRadius,
        };
        optsRef.current = next;
        setOpts(next);
      }
    };
    const handleStorage = () => {
      const next = readEyedropperOptionsState();
      optsRef.current = next;
      setOpts(next);
    };
    window.addEventListener(EYEDROPPER_OPTIONS_CHANGE_EVENT, handleChange);
    window.addEventListener('ink:eyedropper-options-changed', handleChange);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(EYEDROPPER_OPTIONS_CHANGE_EVENT, handleChange);
      window.removeEventListener('ink:eyedropper-options-changed', handleChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  const updateOpts = useCallback((patch: Partial<EyedropperOptionsState>) => {
    const clean = writeEyedropperOptionsState({ ...optsRef.current, ...patch });
    optsRef.current = clean;
    setOpts(clean);
  }, []);

  return [opts, updateOpts] as const;
}
