import type { CspBrushCombineMode } from '../types/editor';

/** Brush blend ("combine") modes, shared by the Tool Option Bar and Tool Property panel. */
export const BRUSH_COMBINE_OPTIONS: ReadonlyArray<{ value: CspBrushCombineMode; label: string }> = [
  { value: 'normal', label: 'Normal' },
  { value: 'behind', label: 'Behind' },
  { value: 'clear', label: 'Clear' },
  { value: 'compare-density', label: 'Compare Density' },
  { value: 'multiply', label: 'Multiply' },
  { value: 'darken', label: 'Darken' },
  { value: 'color-burn', label: 'Color Burn' },
  { value: 'linear-burn', label: 'Linear Burn' },
  { value: 'lighten', label: 'Lighten' },
  { value: 'screen', label: 'Screen' },
  { value: 'add', label: 'Add (Glow)' },
  { value: 'color-dodge', label: 'Color Dodge' },
  { value: 'overlay', label: 'Overlay' },
  { value: 'soft-light', label: 'Soft Light' },
  { value: 'hard-light', label: 'Hard Light' },
  { value: 'vivid-light', label: 'Vivid Light' },
  { value: 'difference', label: 'Difference' },
  { value: 'hue', label: 'Hue' },
  { value: 'saturation', label: 'Saturation' },
  { value: 'color', label: 'Color' },
  { value: 'luminosity', label: 'Luminosity' },
];
