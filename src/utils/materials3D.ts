import type { BodyShape } from './mannequinBody';
import { PRIMITIVE_3D_ITEMS, type Primitive3DType } from './primitives3D';

export type Material3DCategory = 'body' | 'hands' | 'heads' | 'primitives' | 'mine' | 'presets';

export interface BuiltinMaterial3D {
  id: string;
  category: Exclude<Material3DCategory, 'mine' | 'presets'>;
  name: string;
  /** Path under public/models */
  file?: string;
  thumbnail?: string;
  /** Starting body sliders of the mannequin, hands, and heads */
  shape?: Partial<BodyShape>;
  primitive?: Primitive3DType;
}

export const BUILTIN_MATERIALS_3D: readonly BuiltinMaterial3D[] = [
  { id: 'body-female', category: 'body', name: 'Female Body', file: 'mannequin.glb', thumbnail: 'body-female.png', shape: { gender: 0 } },
  { id: 'body-male', category: 'body', name: 'Male Body', file: 'mannequin.glb', thumbnail: 'body-male.png', shape: { gender: 1 } },
  { id: 'hand-left', category: 'hands', name: 'Left Hand', file: 'hand-left.glb', thumbnail: 'hand-left.png' },
  { id: 'hand-right', category: 'hands', name: 'Right Hand', file: 'hand-right.glb', thumbnail: 'hand-right.png' },
  { id: 'head-female', category: 'heads', name: 'Female Head', file: 'head.glb', thumbnail: 'head-female.png', shape: { gender: 0 } },
  { id: 'head-male', category: 'heads', name: 'Male Head', file: 'head.glb', thumbnail: 'head-male.png', shape: { gender: 1 } },
  { id: 'asaro-female', category: 'heads', name: 'Female Head (Planes)', file: 'studio3d/AsaroFemale.glb', thumbnail: 'asaro-female.png' },
  { id: 'asaro-male', category: 'heads', name: 'Male Head (Planes)', file: 'studio3d/AsaroMale.glb', thumbnail: 'asaro-male.png' },
  ...PRIMITIVE_3D_ITEMS.map((p) => ({
    id: `primitive-${p.type}`,
    category: 'primitives' as const,
    name: p.label,
    primitive: p.type,
  })),
];

export const modelAssetUrl = (path: string): string => `${import.meta.env.BASE_URL}models/${path}`;
