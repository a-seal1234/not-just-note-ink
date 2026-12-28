import { t } from '../i18n';

export type BuiltinStudio3DModelId =
  | 'asaro-male'
  | 'asaro-female';

export interface BuiltinStudio3DModelDef {
  id: BuiltinStudio3DModelId;
  name: string;
  shortName: string;
  category: 'head' | 'body';
  fileName: string;
  /** Default camera framing distance for standalone view */
  defaultDistance: number;
  /** Default camera vertical target offset */
  defaultTargetY: number;
  /** Subtle accent swatch for gallery card badge */
  swatch: string;
}

export const BUILTIN_STUDIO_3D_MODELS: readonly BuiltinStudio3DModelDef[] = [
  {
    id: 'asaro-male',
    name: 'Asaro Male',
    shortName: 'Male Head',
    category: 'head',
    fileName: 'AsaroMale.glb',
    defaultDistance: 3.15,
    defaultTargetY: 0.02,
    swatch: '#d7b49a',
  },
  {
    id: 'asaro-female',
    name: 'Female',
    shortName: 'Female Head',
    category: 'head',
    fileName: 'AsaroFemale.glb',
    defaultDistance: 3.15,
    defaultTargetY: 0.02,
    swatch: '#e0b9a4',
  },
] as const;

export function getBuiltinStudio3DModel(id: string): BuiltinStudio3DModelDef | undefined {
  return BUILTIN_STUDIO_3D_MODELS.find((m) => m.id === id);
}

export function getBuiltinModelUrl(model: BuiltinStudio3DModelDef): string {
  const base =
    typeof import.meta !== 'undefined' &&
    import.meta.env &&
    typeof import.meta.env.BASE_URL === 'string'
      ? import.meta.env.BASE_URL
      : '/';
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  return `${normalizedBase}models/studio3d/${model.fileName}`;
}

export type Studio3DLightType = 'directional' | 'spot' | 'point';

export interface Studio3DLight {
  id: string;
  name: string;
  type: Studio3DLightType;
  enabled: boolean;
  color: string;
  /** Light brightness (0..20 for spot/point, 0..8 typical for directional; unified 0..20 slider) */
  intensity: number;
  /** Horizontal orbit angle in degrees (-180..180, 0 = front +Z, -90 = left -X, +90 = right +X) */
  azimuth: number;
  /** Vertical elevation angle in degrees (-85..85, + = above, - = below) */
  elevation: number;
  /** Distance from scene origin (used for Spot & Point lights and directional shadow frustum) */
  distance: number;
  /** Spotlight cone half-angle in degrees (8..82) */
  coneAngle: number;
  /** Spotlight edge softness / penumbra (0..1) */
  coneEdge: number;
  /** Distance attenuation decay (0..2) */
  decay: number;
  castShadow: boolean;
}

export interface Studio3DSkyConfig {
  enabled: boolean;
  skyColor: string;
  groundColor: string;
  intensity: number;
  showSkyBehindModel: boolean;
}

export interface Studio3DShadowConfig {
  enabled: boolean;
  /** Shadow blur/PCF softness (0..6) */
  softness: number;
  /** Painterly shadow tint strength (0..1) */
  depth: number;
  /** Painterly shadow tint color (similar to Light Sphere shadow slot) */
  color: string;
  /** Render shadow catcher plane beneath models */
  groundShadow: boolean;
  /** Opacity of ground catcher shadow (0..0.85) */
  groundShadowOpacity: number;
}

export interface Studio3DBounceConfig {
  /** Soft bounce fill rising from below (0..2) */
  intensity: number;
  color: string;
}

export interface Studio3DRimConfig {
  /** Global grazing Fresnel rim accent (0..1.5, similar to Light Sphere rim slot) */
  intensity: number;
  color: string;
  /** Fresnel tightness power (1.2..6) */
  power: number;
}

export type Studio3DBackgroundMode = 'vignette' | 'solid' | 'sky' | 'transparent';

export interface Studio3DGradingConfig {
  /** Scene exposure multiplier (0.2..2.5) */
  exposure: number;
  /** Global ambient fill light (0..1.5) */
  ambientIntensity: number;
  /** Perceptual S-curve contrast (0.45..2.0) */
  contrast: number;
  /** Chroma saturation (0..1.8; 0 = B&W) */
  saturation: number;
  /** 1-click B&W Value Study override */
  bwMode: boolean;
  /** Studio backdrop color when not showing sky */
  backgroundColor: string;
  backgroundMode: Studio3DBackgroundMode;
}

export interface Studio3DLightingState {
  activePresetId: string;
  selectedLightId: string | null;
  interactiveLights: boolean;
  lights: Studio3DLight[];
  sky: Studio3DSkyConfig;
  shadow: Studio3DShadowConfig;
  bounce: Studio3DBounceConfig;
  rim: Studio3DRimConfig;
  grading: Studio3DGradingConfig;
}

export type Studio3DMaterialPresetId =
  | 'plaster'
  | 'skin'
  | 'clay'
  | 'porcelain'
  | 'matte'
  | 'metal'
  | 'cel-ink';

export interface Studio3DMaterialState {
  preset: Studio3DMaterialPresetId;
  color: string;
  /** PBR surface roughness (0.04..1.0) */
  roughness: number;
  /** PBR metalness (0..1) */
  metalness: number;
  /** Specular intensity (0..1.5) */
  specular: number;
  /** Environment reflection / clearcoat strength (0..1) */
  reflection: number;
  /** Subsurface terminator scatter strength (0..1) */
  subsurface: number;
  /** Subsurface scatter color (warm skin / terracotta glow along terminator) */
  scatterColor: string;
  /** Cel / Toon stepped shading toggle */
  celEnabled: boolean;
  /** Number of cel shading bands (2..5) */
  celSteps: number;
  /** Transition softness between cel bands (0.01..0.35) */
  celSoftness: number;
  /** Shadow tint for cel shading mode */
  celShadowColor: string;
  /** Screen-space GPU ink outline (silhouette + creases) */
  outlineEnabled: boolean;
  outlineColor: string;
  /** Line thickness in pixels (0.5..3.5) */
  outlineWidth: number;
  /** Crease & normal edge sensitivity (0.1..1.5) */
  outlineSensitivity: number;
  /** Preserve embedded textures/materials on user-uploaded models when true */
  useOriginalTextures: boolean;
}

export interface Studio3DModelTransform {
  position: [number, number, number];
  rotation: [number, number, number]; // degrees
  scale: [number, number, number];
  uniformScale: boolean;
}

export interface Studio3DSceneItem {
  id: string;
  name: string;
  sourceType: 'builtin' | 'custom';
  sourceId: string;
  visible: boolean;
  locked: boolean;
  transform: Studio3DModelTransform;
  /** Optional per-model color/surface override (null = follow global scene material) */
  materialOverride: Partial<Studio3DMaterialState> | null;
}

export type Studio3DProjection = 'perspective' | 'orthographic';
export type Studio3DGizmoMode = 'none' | 'translate' | 'rotate' | 'scale';
export type Studio3DGizmoSpace = 'local' | 'world';
export type Studio3DQuality = 'low' | 'medium' | 'high';
export type Studio3DInspectorTab = 'stage' | 'lights' | 'material' | 'camera';

export interface Studio3DCameraState {
  projection: Studio3DProjection;
  fov: number;
  position: [number, number, number];
  target: [number, number, number];
  orthoZoom: number;
}

export interface Studio3DCustomModelMeta {
  id: string;
  name: string;
  format: 'glb' | 'gltf' | 'obj';
  sizeBytes: number;
  addedAt: string;
}

export interface Studio3DSavedScene {
  id: string;
  name: string;
  updatedAt: string;
  items: Studio3DSceneItem[];
  lighting: Studio3DLightingState;
  material: Studio3DMaterialState;
  camera: Studio3DCameraState;
  showGrid: boolean;
}

export interface Studio3DSavedLightingPreset {
  id: string;
  name: string;
  lighting: Studio3DLightingState;
}

export interface Studio3DLightingPresetDef {
  id: string;
  label: string;
  swatch: string;
  lighting: Omit<Studio3DLightingState, 'activePresetId' | 'selectedLightId' | 'interactiveLights'>;
  /** Optional paired surface tweak (e.g. Cel Ink Study enables cel+outline, Warm Skin enables SSS) */
  materialPatch?: Partial<Studio3DMaterialState>;
}

export interface Studio3DMaterialPresetDef {
  id: Studio3DMaterialPresetId;
  label: string;
  swatch: string;
  material: Omit<Studio3DMaterialState, 'preset' | 'useOriginalTextures'>;
}

export interface Studio3DCameraPresetDef {
  id: string;
  label: string;
  azimuthDeg: number;
  elevationDeg: number;
  distanceMultiplier: number;
}

export interface Studio3DKelvinPreset {
  label: string;
  kelvin: number;
  hex: string;
}

export const STUDIO_3D_KELVIN_PRESETS: readonly Studio3DKelvinPreset[] = [
  { label: '2400K', kelvin: 2400, hex: '#ff9d52' },
  { label: '3200K', kelvin: 3200, hex: '#ffc38c' },
  { label: '4500K', kelvin: 4500, hex: '#ffe4c8' },
  { label: '5600K', kelvin: 5600, hex: '#ffffff' },
  { label: '7500K', kelvin: 7500, hex: '#cfe2ff' },
  { label: '10000K', kelvin: 10000, hex: '#9bc2ff' },
] as const;

export const STUDIO_3D_CAMERA_PRESETS: readonly Studio3DCameraPresetDef[] = [
  { id: 'front', label: 'Front', azimuthDeg: 0, elevationDeg: 4, distanceMultiplier: 1.0 },
  { id: 'three-quarter-l', label: '3/4 L', azimuthDeg: -34, elevationDeg: 10, distanceMultiplier: 1.02 },
  { id: 'three-quarter-r', label: '3/4 R', azimuthDeg: 34, elevationDeg: 10, distanceMultiplier: 1.02 },
  { id: 'left', label: 'Left', azimuthDeg: -90, elevationDeg: 4, distanceMultiplier: 1.05 },
  { id: 'right', label: 'Right', azimuthDeg: 90, elevationDeg: 4, distanceMultiplier: 1.05 },
  { id: 'low-hero', label: 'Hero', azimuthDeg: -22, elevationDeg: -22, distanceMultiplier: 0.98 },
  { id: 'high', label: 'High', azimuthDeg: 24, elevationDeg: 38, distanceMultiplier: 1.06 },
  { id: 'back', label: 'Back', azimuthDeg: 180, elevationDeg: 6, distanceMultiplier: 1.05 },
] as const;

export const STUDIO_3D_MATERIAL_PRESETS: readonly Studio3DMaterialPresetDef[] = [
  {
    id: 'plaster',
    label: 'Plaster',
    swatch: '#dcdad5',
    material: {
      color: '#dedcd8',
      roughness: 0.62,
      metalness: 0.0,
      specular: 0.28,
      reflection: 0.08,
      subsurface: 0.08,
      scatterColor: '#b78972',
      celEnabled: false,
      celSteps: 3,
      celSoftness: 0.08,
      celShadowColor: '#6f6c82',
      outlineEnabled: false,
      outlineColor: '#7a2515',
      outlineWidth: 1.4,
      outlineSensitivity: 0.65,
    },
  },
  {
    id: 'skin',
    label: 'Skin',
    swatch: '#dfba9a',
    material: {
      color: '#dfbe9f',
      roughness: 0.5,
      metalness: 0.0,
      specular: 0.4,
      reflection: 0.15,
      subsurface: 0.84,
      scatterColor: '#b85b3f',
      celEnabled: false,
      celSteps: 3,
      celSoftness: 0.08,
      celShadowColor: '#6f5b6b',
      outlineEnabled: false,
      outlineColor: '#6e2318',
      outlineWidth: 1.35,
      outlineSensitivity: 0.65,
    },
  },
  {
    id: 'clay',
    label: 'Sculpt Clay',
    swatch: '#a6826c',
    material: {
      color: '#ab8671',
      roughness: 0.56,
      metalness: 0.0,
      specular: 0.34,
      reflection: 0.1,
      subsurface: 0.32,
      scatterColor: '#914228',
      celEnabled: false,
      celSteps: 3,
      celSoftness: 0.08,
      celShadowColor: '#543c38',
      outlineEnabled: false,
      outlineColor: '#4c1e16',
      outlineWidth: 1.4,
      outlineSensitivity: 0.65,
    },
  },
  {
    id: 'porcelain',
    label: 'Porcelain',
    swatch: '#f3f1ed',
    material: {
      color: '#f2f0ec',
      roughness: 0.16,
      metalness: 0.0,
      specular: 0.95,
      reflection: 0.62,
      subsurface: 0.24,
      scatterColor: '#d9b5a6',
      celEnabled: false,
      celSteps: 3,
      celSoftness: 0.08,
      celShadowColor: '#787e91',
      outlineEnabled: false,
      outlineColor: '#3a3438',
      outlineWidth: 1.25,
      outlineSensitivity: 0.65,
    },
  },
  {
    id: 'matte',
    label: 'Studio Matte',
    swatch: '#9a9c99',
    material: {
      color: '#b4b6b2',
      roughness: 0.88,
      metalness: 0.0,
      specular: 0.1,
      reflection: 0.02,
      subsurface: 0.0,
      scatterColor: '#8d6c5d',
      celEnabled: false,
      celSteps: 3,
      celSoftness: 0.08,
      celShadowColor: '#5b5e6b',
      outlineEnabled: false,
      outlineColor: '#222222',
      outlineWidth: 1.35,
      outlineSensitivity: 0.65,
    },
  },
  {
    id: 'metal',
    label: 'Brushed Metal',
    swatch: '#9ca8b8',
    material: {
      color: '#c4cdd6',
      roughness: 0.28,
      metalness: 0.88,
      specular: 1.1,
      reflection: 0.82,
      subsurface: 0.0,
      scatterColor: '#7a8a9c',
      celEnabled: false,
      celSteps: 3,
      celSoftness: 0.08,
      celShadowColor: '#3c485c',
      outlineEnabled: false,
      outlineColor: '#1a202c',
      outlineWidth: 1.3,
      outlineSensitivity: 0.7,
    },
  },
  {
    id: 'cel-ink',
    label: 'Cel + Ink',
    swatch: '#e8d8d4',
    material: {
      color: '#f2f0ee',
      roughness: 0.85,
      metalness: 0.0,
      specular: 0.05,
      reflection: 0.0,
      subsurface: 0.0,
      scatterColor: '#c47b69',
      celEnabled: true,
      celSteps: 2,
      celSoftness: 0.03,
      celShadowColor: '#8f8ba5',
      outlineEnabled: true,
      outlineColor: '#912914',
      outlineWidth: 1.45,
      outlineSensitivity: 0.72,
    },
  },
] as const;

export function createDefaultMaterial(preset: Studio3DMaterialPresetId = 'plaster'): Studio3DMaterialState {
  const found =
    STUDIO_3D_MATERIAL_PRESETS.find((p) => p.id === preset) ?? STUDIO_3D_MATERIAL_PRESETS[0];
  return {
    preset: found.id,
    ...found.material,
    useOriginalTextures: true,
  };
}

export const STUDIO_3D_LIGHTING_PRESETS: readonly Studio3DLightingPresetDef[] = [
  {
    id: 'studio-three-point',
    label: 'Studio 3-Point',
    swatch: '#d6d4cf',
    lighting: {
      lights: [
        {
          id: 'light-key',
          name: 'Key',
          type: 'directional',
          enabled: true,
          color: '#fff6eb',
          intensity: 2.3,
          azimuth: -42,
          elevation: 38,
          distance: 5.0,
          coneAngle: 42,
          coneEdge: 0.55,
          decay: 1.2,
          castShadow: true,
        },
        {
          id: 'light-fill',
          name: 'Fill',
          type: 'directional',
          enabled: true,
          color: '#aac4f0',
          intensity: 0.52,
          azimuth: 62,
          elevation: 10,
          distance: 5.5,
          coneAngle: 52,
          coneEdge: 0.65,
          decay: 1.0,
          castShadow: false,
        },
        {
          id: 'light-rim',
          name: 'Rim',
          type: 'directional',
          enabled: true,
          color: '#ffe3c4',
          intensity: 1.35,
          azimuth: 146,
          elevation: 28,
          distance: 5.0,
          coneAngle: 48,
          coneEdge: 0.5,
          decay: 1.0,
          castShadow: false,
        },
      ],
      sky: {
        enabled: true,
        skyColor: '#6b82a6',
        groundColor: '#4a3d35',
        intensity: 0.42,
        showSkyBehindModel: false,
      },
      shadow: {
        enabled: true,
        softness: 2.4,
        depth: 0.3,
        color: '#29324d',
        groundShadow: true,
        groundShadowOpacity: 0.34,
      },
      bounce: {
        intensity: 0.26,
        color: '#9c8672',
      },
      rim: {
        intensity: 0.16,
        color: '#d9ecff',
        power: 3.0,
      },
      grading: {
        exposure: 1.0,
        ambientIntensity: 0.1,
        contrast: 1.14,
        saturation: 1.0,
        bwMode: false,
        backgroundColor: '#2b2d30',
        backgroundMode: 'vignette',
      },
    },
  },
  {
    id: 'bottom-spot',
    label: 'Bottom Spot',
    swatch: '#f2d9d9',
    lighting: {
      lights: [
        {
          id: 'light-spot-1',
          name: 'Spot',
          type: 'spot',
          enabled: true,
          color: '#f5dede',
          intensity: 10.5,
          azimuth: 20,
          elevation: -48,
          distance: 3.4,
          coneAngle: 38,
          coneEdge: 0.55,
          decay: 1.45,
          castShadow: true,
        },
      ],
      sky: {
        enabled: true,
        skyColor: '#606b8f',
        groundColor: '#594b4a',
        intensity: 0.38,
        showSkyBehindModel: false,
      },
      shadow: {
        enabled: true,
        softness: 2.6,
        depth: 0.44,
        color: '#393d5e',
        groundShadow: false,
        groundShadowOpacity: 0.25,
      },
      bounce: {
        intensity: 0.22,
        color: '#bfa19b',
      },
      rim: {
        intensity: 0.12,
        color: '#d9d8eb',
        power: 3.2,
      },
      grading: {
        exposure: 1.02,
        ambientIntensity: 0.12,
        contrast: 1.12,
        saturation: 1.04,
        bwMode: false,
        backgroundColor: '#8d8f93',
        backgroundMode: 'solid',
      },
    },
  },
  {
    id: 'chiaroscuro-bw',
    label: 'Chiaroscuro Dramatic',
    swatch: '#4a4a4e',
    lighting: {
      lights: [
        {
          id: 'light-key',
          name: 'Key',
          type: 'spot',
          enabled: true,
          color: '#ffffff',
          intensity: 9.8,
          azimuth: 40,
          elevation: 48,
          distance: 3.8,
          coneAngle: 31,
          coneEdge: 0.48,
          decay: 1.6,
          castShadow: true,
        },
        {
          id: 'light-fill',
          name: 'Fill',
          type: 'directional',
          enabled: true,
          color: '#d6dce8',
          intensity: 0.12,
          azimuth: -68,
          elevation: -12,
          distance: 5.0,
          coneAngle: 50,
          coneEdge: 0.6,
          decay: 1.0,
          castShadow: false,
        },
        {
          id: 'light-rim',
          name: 'Rim',
          type: 'directional',
          enabled: true,
          color: '#ffffff',
          intensity: 0.42,
          azimuth: -142,
          elevation: 24,
          distance: 5.0,
          coneAngle: 45,
          coneEdge: 0.5,
          decay: 1.0,
          castShadow: false,
        },
      ],
      sky: {
        enabled: true,
        skyColor: '#4c5e78',
        groundColor: '#4d3f34',
        intensity: 0.12,
        showSkyBehindModel: false,
      },
      shadow: {
        enabled: true,
        softness: 1.8,
        depth: 0.6,
        color: '#0e0f12',
        groundShadow: true,
        groundShadowOpacity: 0.42,
      },
      bounce: {
        intensity: 0.16,
        color: '#6e6e6e',
      },
      rim: {
        intensity: 0.12,
        color: '#ffffff',
        power: 3.6,
      },
      grading: {
        exposure: 0.96,
        ambientIntensity: 0.02,
        contrast: 1.42,
        saturation: 0.0,
        bwMode: true,
        backgroundColor: '#252629',
        backgroundMode: 'solid',
      },
    },
  },
  {
    id: 'cel-ink-study',
    label: 'Cel Ink Study',
    swatch: '#c46a52',
    lighting: {
      lights: [
        {
          id: 'light-key',
          name: 'Key',
          type: 'directional',
          enabled: true,
          color: '#fffdf8',
          intensity: 3.1,
          azimuth: -64,
          elevation: 18,
          distance: 5.0,
          coneAngle: 45,
          coneEdge: 0.2,
          decay: 1.0,
          castShadow: true,
        },
      ],
      sky: {
        enabled: false,
        skyColor: '#a6a4c2',
        groundColor: '#8d8aa6',
        intensity: 0.2,
        showSkyBehindModel: false,
      },
      shadow: {
        enabled: true,
        softness: 0.6,
        depth: 0.18,
        color: '#8f8ba5',
        groundShadow: false,
        groundShadowOpacity: 0.15,
      },
      bounce: {
        intensity: 0.05,
        color: '#9c9ab5',
      },
      rim: {
        intensity: 0.0,
        color: '#ffffff',
        power: 3.0,
      },
      grading: {
        exposure: 1.05,
        ambientIntensity: 0.22,
        contrast: 1.02,
        saturation: 1.0,
        bwMode: false,
        backgroundColor: '#d9dadc',
        backgroundMode: 'solid',
      },
    },
    materialPatch: {
      preset: 'cel-ink',
      color: '#f4f2f0',
      celEnabled: true,
      celSteps: 2,
      celSoftness: 0.025,
      celShadowColor: '#8f8aa5',
      outlineEnabled: true,
      outlineColor: '#912914',
      outlineWidth: 1.45,
      outlineSensitivity: 0.72,
    },
  },
  {
    id: 'warm-skin-sculpture',
    label: 'Warm Skin Study',
    swatch: '#df9c7a',
    lighting: {
      lights: [
        {
          id: 'light-key',
          name: 'Key',
          type: 'directional',
          enabled: true,
          color: '#ffdcc2',
          intensity: 2.65,
          azimuth: 52,
          elevation: 28,
          distance: 4.8,
          coneAngle: 44,
          coneEdge: 0.5,
          decay: 1.2,
          castShadow: true,
        },
        {
          id: 'light-fill',
          name: 'Cool Fill',
          type: 'directional',
          enabled: true,
          color: '#6b91c4',
          intensity: 0.28,
          azimuth: -74,
          elevation: 16,
          distance: 5.5,
          coneAngle: 52,
          coneEdge: 0.65,
          decay: 1.0,
          castShadow: false,
        },
        {
          id: 'light-rim',
          name: 'Warm Rim',
          type: 'directional',
          enabled: true,
          color: '#ff8a61',
          intensity: 0.72,
          azimuth: -138,
          elevation: 14,
          distance: 5.0,
          coneAngle: 48,
          coneEdge: 0.5,
          decay: 1.0,
          castShadow: false,
        },
      ],
      sky: {
        enabled: true,
        skyColor: '#4c5e78',
        groundColor: '#4a2e25',
        intensity: 0.24,
        showSkyBehindModel: false,
      },
      shadow: {
        enabled: true,
        softness: 2.0,
        depth: 0.44,
        color: '#3c2a30',
        groundShadow: true,
        groundShadowOpacity: 0.36,
      },
      bounce: {
        intensity: 0.28,
        color: '#b86246',
      },
      rim: {
        intensity: 0.18,
        color: '#ff9c78',
        power: 3.0,
      },
      grading: {
        exposure: 0.98,
        ambientIntensity: 0.05,
        contrast: 1.24,
        saturation: 1.1,
        bwMode: false,
        backgroundColor: '#232325',
        backgroundMode: 'vignette',
      },
    },
    materialPatch: {
      preset: 'skin',
      color: '#dfbe9f',
      roughness: 0.5,
      metalness: 0.0,
      specular: 0.4,
      reflection: 0.15,
      subsurface: 0.86,
      scatterColor: '#b85b3f',
      celEnabled: false,
      outlineEnabled: false,
    },
  },
  {
    id: 'warm-cool-split',
    label: 'Warm / Cool Split',
    swatch: '#e8b36b',
    lighting: {
      lights: [
        {
          id: 'light-key',
          name: 'Warm Key',
          type: 'directional',
          enabled: true,
          color: '#ffca7a',
          intensity: 3.1,
          azimuth: -48,
          elevation: 38,
          distance: 5.0,
          coneAngle: 44,
          coneEdge: 0.5,
          decay: 1.2,
          castShadow: true,
        },
        {
          id: 'light-fill',
          name: 'Cool Sky',
          type: 'directional',
          enabled: true,
          color: '#63a4ff',
          intensity: 1.1,
          azimuth: 76,
          elevation: 22,
          distance: 5.2,
          coneAngle: 55,
          coneEdge: 0.65,
          decay: 1.0,
          castShadow: false,
        },
        {
          id: 'light-rim',
          name: 'Ice Rim',
          type: 'directional',
          enabled: true,
          color: '#88d4ff',
          intensity: 1.6,
          azimuth: 145,
          elevation: 32,
          distance: 5.0,
          coneAngle: 48,
          coneEdge: 0.5,
          decay: 1.0,
          castShadow: false,
        },
      ],
      sky: {
        enabled: true,
        skyColor: '#4b78b8',
        groundColor: '#5c4128',
        intensity: 0.55,
        showSkyBehindModel: false,
      },
      shadow: {
        enabled: true,
        softness: 2.2,
        depth: 0.42,
        color: '#253966',
        groundShadow: true,
        groundShadowOpacity: 0.34,
      },
      bounce: {
        intensity: 0.36,
        color: '#b8824f',
      },
      rim: {
        intensity: 0.32,
        color: '#7cc8ff',
        power: 2.9,
      },
      grading: {
        exposure: 1.02,
        ambientIntensity: 0.12,
        contrast: 1.18,
        saturation: 1.12,
        bwMode: false,
        backgroundColor: '#1e2430',
        backgroundMode: 'vignette',
      },
    },
  },
  {
    id: 'neon-dual',
    label: 'Neon Dual-Tone',
    swatch: '#e024a8',
    lighting: {
      lights: [
        {
          id: 'light-key',
          name: 'Magenta Key',
          type: 'directional',
          enabled: true,
          color: '#ff2ba6',
          intensity: 3.3,
          azimuth: -54,
          elevation: 28,
          distance: 4.8,
          coneAngle: 44,
          coneEdge: 0.5,
          decay: 1.2,
          castShadow: true,
        },
        {
          id: 'light-rim',
          name: 'Cyan Rim',
          type: 'directional',
          enabled: true,
          color: '#19f0ff',
          intensity: 2.8,
          azimuth: 118,
          elevation: 18,
          distance: 4.8,
          coneAngle: 46,
          coneEdge: 0.45,
          decay: 1.1,
          castShadow: false,
        },
        {
          id: 'light-point',
          name: 'Violet Fill',
          type: 'point',
          enabled: true,
          color: '#6b4cff',
          intensity: 5.5,
          azimuth: 16,
          elevation: -36,
          distance: 3.6,
          coneAngle: 60,
          coneEdge: 0.7,
          decay: 1.5,
          castShadow: false,
        },
      ],
      sky: {
        enabled: true,
        skyColor: '#2d1c4d',
        groundColor: '#13283b',
        intensity: 0.48,
        showSkyBehindModel: false,
      },
      shadow: {
        enabled: true,
        softness: 2.0,
        depth: 0.55,
        color: '#1f103d',
        groundShadow: true,
        groundShadowOpacity: 0.44,
      },
      bounce: {
        intensity: 0.45,
        color: '#2e6ef2',
      },
      rim: {
        intensity: 0.78,
        color: '#18f2ff',
        power: 2.4,
      },
      grading: {
        exposure: 1.06,
        ambientIntensity: 0.08,
        contrast: 1.28,
        saturation: 1.22,
        bwMode: false,
        backgroundColor: '#14111f',
        backgroundMode: 'vignette',
      },
    },
  },
  {
    id: 'sunset-rim',
    label: 'Sunset Rim',
    swatch: '#ff6a2b',
    lighting: {
      lights: [
        {
          id: 'light-key',
          name: 'Golden Sun',
          type: 'directional',
          enabled: true,
          color: '#ff8a3d',
          intensity: 3.4,
          azimuth: -74,
          elevation: 16,
          distance: 5.0,
          coneAngle: 44,
          coneEdge: 0.5,
          decay: 1.1,
          castShadow: true,
        },
        {
          id: 'light-fill',
          name: 'Dusk Sky',
          type: 'directional',
          enabled: true,
          color: '#6c62b8',
          intensity: 0.95,
          azimuth: 64,
          elevation: 44,
          distance: 5.5,
          coneAngle: 52,
          coneEdge: 0.6,
          decay: 1.0,
          castShadow: false,
        },
        {
          id: 'light-rim',
          name: 'Ember Rim',
          type: 'directional',
          enabled: true,
          color: '#ff4d1a',
          intensity: 2.2,
          azimuth: -136,
          elevation: 12,
          distance: 5.0,
          coneAngle: 48,
          coneEdge: 0.5,
          decay: 1.0,
          castShadow: false,
        },
      ],
      sky: {
        enabled: true,
        skyColor: '#4c3f7a',
        groundColor: '#753d27',
        intensity: 0.62,
        showSkyBehindModel: true,
      },
      shadow: {
        enabled: true,
        softness: 2.3,
        depth: 0.44,
        color: '#2e1d4a',
        groundShadow: true,
        groundShadowOpacity: 0.36,
      },
      bounce: {
        intensity: 0.48,
        color: '#d96e3b',
      },
      rim: {
        intensity: 0.62,
        color: '#ff7033',
        power: 2.5,
      },
      grading: {
        exposure: 1.04,
        ambientIntensity: 0.1,
        contrast: 1.22,
        saturation: 1.15,
        bwMode: false,
        backgroundColor: '#241c2c',
        backgroundMode: 'sky',
      },
    },
  },
  {
    id: 'crimson-mood',
    label: 'Crimson Mood',
    swatch: '#c82314',
    lighting: {
      lights: [
        {
          id: 'light-key',
          name: 'Crimson Key',
          type: 'spot',
          enabled: true,
          color: '#ff3424',
          intensity: 15.0,
          azimuth: -48,
          elevation: 30,
          distance: 3.6,
          coneAngle: 40,
          coneEdge: 0.48,
          decay: 1.35,
          castShadow: true,
        },
        {
          id: 'light-rim',
          name: 'Scarlet Rim',
          type: 'directional',
          enabled: true,
          color: '#ff5d38',
          intensity: 1.85,
          azimuth: 136,
          elevation: 22,
          distance: 5.0,
          coneAngle: 46,
          coneEdge: 0.5,
          decay: 1.0,
          castShadow: false,
        },
      ],
      sky: {
        enabled: true,
        skyColor: '#2b1316',
        groundColor: '#1a0a0c',
        intensity: 0.25,
        showSkyBehindModel: false,
      },
      shadow: {
        enabled: true,
        softness: 1.8,
        depth: 0.62,
        color: '#1f0709',
        groundShadow: true,
        groundShadowOpacity: 0.45,
      },
      bounce: {
        intensity: 0.26,
        color: '#992014',
      },
      rim: {
        intensity: 0.55,
        color: '#ff492e',
        power: 2.6,
      },
      grading: {
        exposure: 1.08,
        ambientIntensity: 0.04,
        contrast: 1.32,
        saturation: 1.18,
        bwMode: false,
        backgroundColor: '#140c0d',
        backgroundMode: 'vignette',
      },
    },
  },
  {
    id: 'high-key',
    label: 'High-Key Bright',
    swatch: '#f2e8dc',
    lighting: {
      lights: [
        {
          id: 'light-key',
          name: 'Soft Key',
          type: 'directional',
          enabled: true,
          color: '#fffbf5',
          intensity: 2.8,
          azimuth: -28,
          elevation: 44,
          distance: 5.2,
          coneAngle: 52,
          coneEdge: 0.75,
          decay: 1.0,
          castShadow: true,
        },
        {
          id: 'light-fill',
          name: 'Wrap Fill',
          type: 'directional',
          enabled: true,
          color: '#edf4ff',
          intensity: 1.65,
          azimuth: 52,
          elevation: 20,
          distance: 5.5,
          coneAngle: 60,
          coneEdge: 0.8,
          decay: 1.0,
          castShadow: false,
        },
        {
          id: 'light-rim',
          name: 'Halo Rim',
          type: 'directional',
          enabled: true,
          color: '#ffffff',
          intensity: 1.35,
          azimuth: 162,
          elevation: 36,
          distance: 5.0,
          coneAngle: 55,
          coneEdge: 0.65,
          decay: 1.0,
          castShadow: false,
        },
      ],
      sky: {
        enabled: true,
        skyColor: '#dfe9f7',
        groundColor: '#d9d0c5',
        intensity: 0.95,
        showSkyBehindModel: false,
      },
      shadow: {
        enabled: true,
        softness: 3.6,
        depth: 0.12,
        color: '#8892a3',
        groundShadow: true,
        groundShadowOpacity: 0.18,
      },
      bounce: {
        intensity: 0.62,
        color: '#f0e8df',
      },
      rim: {
        intensity: 0.25,
        color: '#ffffff',
        power: 3.2,
      },
      grading: {
        exposure: 1.12,
        ambientIntensity: 0.42,
        contrast: 0.96,
        saturation: 1.0,
        bwMode: false,
        backgroundColor: '#cfd2d6',
        backgroundMode: 'solid',
      },
    },
  },
] as const;

export function cloneLightingState(src: Studio3DLightingState): Studio3DLightingState {
  return {
    activePresetId: src.activePresetId,
    selectedLightId: src.selectedLightId,
    interactiveLights: src.interactiveLights,
    lights: src.lights.map((l) => ({ ...l })),
    sky: { ...src.sky },
    shadow: { ...src.shadow },
    bounce: { ...src.bounce },
    rim: { ...src.rim },
    grading: { ...src.grading },
  };
}

export function cloneSceneItem(item: Studio3DSceneItem): Studio3DSceneItem {
  return {
    ...item,
    transform: {
      position: [...item.transform.position] as [number, number, number],
      rotation: [...item.transform.rotation] as [number, number, number],
      scale: [...item.transform.scale] as [number, number, number],
      uniformScale: item.transform.uniformScale,
    },
    materialOverride: item.materialOverride ? { ...item.materialOverride } : null,
  };
}

export function createDefaultLighting(presetId = 'studio-three-point'): Studio3DLightingState {
  const preset =
    STUDIO_3D_LIGHTING_PRESETS.find((p) => p.id === presetId) ?? STUDIO_3D_LIGHTING_PRESETS[0];
  return cloneLightingState({
    activePresetId: preset.id,
    selectedLightId: preset.lighting.lights[0]?.id ?? null,
    interactiveLights: true,
    ...preset.lighting,
  });
}

export function createDefaultCamera(modelId: BuiltinStudio3DModelId = 'asaro-male'): Studio3DCameraState {
  const def = getBuiltinStudio3DModel(modelId) ?? BUILTIN_STUDIO_3D_MODELS[0];
  return {
    projection: 'perspective',
    fov: 38,
    position: [-0.72, def.defaultTargetY + 0.16, def.defaultDistance],
    target: [0, def.defaultTargetY, 0],
    orthoZoom: 1.0,
  };
}

export function createDefaultTransform(
  offsetX = 0,
  offsetY = 0,
  offsetZ = 0
): Studio3DModelTransform {
  return {
    position: [offsetX, offsetY, offsetZ],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    uniformScale: true,
  };
}

export function createDefaultSceneItem(
  modelId: BuiltinStudio3DModelId = 'asaro-male',
  id = 'item-1',
  offsetX = 0
): Studio3DSceneItem {
  const def = getBuiltinStudio3DModel(modelId) ?? BUILTIN_STUDIO_3D_MODELS[0];
  return {
    id,
    name: def.name,
    sourceType: 'builtin',
    sourceId: def.id,
    visible: true,
    locked: false,
    transform: createDefaultTransform(offsetX, 0, 0),
    materialOverride: null,
  };
}

export function createNewStudio3DLight(
  type: Studio3DLightType,
  existingCount: number
): Studio3DLight {
  const suffix = existingCount + 1;
  const name =
    type === 'spot'
      ? t('Spot {n}', { n: suffix })
      : type === 'point'
        ? t('Point {n}', { n: suffix })
        : t('Light {n}', { n: suffix });
  // Stagger default angles so each added light immediately reveals a new side
  const presets = [
    { az: -42, el: 38, col: '#fff5e6' },
    { az: 58, el: 16, col: '#b8d4ff' },
    { az: 145, el: 28, col: '#ffd9b3' },
    { az: -125, el: -18, col: '#e3b8ff' },
    { az: 15, el: -42, col: '#ffd2d2' },
  ];
  const pick = presets[existingCount % presets.length];
  return {
    id: `light-${Date.now().toString(36)}-${suffix}`,
    name,
    type,
    enabled: true,
    color: pick.col,
    intensity: type === 'directional' ? 2.2 : type === 'spot' ? 10.5 : 7.5,
    azimuth: pick.az,
    elevation: pick.el,
    distance: type === 'directional' ? 5.0 : 3.6,
    coneAngle: 44,
    coneEdge: 0.55,
    decay: type === 'directional' ? 1.0 : 1.35,
    castShadow: type !== 'point' && existingCount === 0,
  };
}

/**
 * Convert spherical light coordinates (azimuth -180..180, elevation -85..85, distance)
 * into right-handed Three.js world coordinates where:
 *   azimuth = 0, elevation = 0 => (0, 0, +distance) (directly in front of the model facing +Z)
 *   azimuth = +90 => (+distance, 0, 0) (viewer's right)
 *   azimuth = -90 => (-distance, 0, 0) (viewer's left)
 *   elevation = +90 => (0, +distance, 0) (directly overhead)
 */
export function studioLightSphericalToCartesian(
  azimuthDeg: number,
  elevationDeg: number,
  distance = 1
): [number, number, number] {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (Math.max(-89, Math.min(89, elevationDeg)) * Math.PI) / 180;
  const cosEl = Math.cos(el);
  const x = Math.sin(az) * cosEl * distance;
  const y = Math.sin(el) * distance;
  const z = Math.cos(az) * cosEl * distance;
  return [x, y, z];
}

/**
 * Inverse conversion: Cartesian vector (x, y, z) -> spherical (azimuthDeg, elevationDeg, distance).
 */
export function studioLightCartesianToSpherical(
  x: number,
  y: number,
  z: number
): { azimuth: number; elevation: number; distance: number } {
  const dist = Math.hypot(x, y, z) || 1;
  const nx = x / dist;
  const ny = Math.max(-1, Math.min(1, y / dist));
  const nz = z / dist;
  const azimuth = Math.round(((Math.atan2(nx, nz) * 180) / Math.PI) * 10) / 10;
  const elevation = Math.round(
    Math.max(-85, Math.min(85, (Math.asin(ny) * 180) / Math.PI)) * 10
  ) / 10;
  return { azimuth, elevation, distance: Math.round(dist * 100) / 100 };
}

/**
 * Convert camera vertical FOV (degrees) to approximate 35mm full-frame equivalent focal length (mm).
 */
export function fovToFocalLengthMm(fovDeg: number): number {
  const safeFov = Math.max(10, Math.min(120, fovDeg));
  const rad = (safeFov * Math.PI) / 180;
  // 24mm vertical sensor height on 35mm full-frame
  return Math.round(24 / (2 * Math.tan(rad / 2)));
}

export function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (value === null || value === undefined || typeof value === 'boolean') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function sanitizeOptionalFinite(value: unknown, min: number, max: number): number | undefined {
  if (value === null || value === undefined || typeof value === 'boolean') return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return undefined;
  return Math.max(min, Math.min(max, num));
}

function sanitizeOptionalHexColor(value: unknown): string | undefined {
  if (typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim())) {
    return value.trim().toLowerCase();
  }
  return undefined;
}

export function sanitizeHexColor(value: unknown, fallback: string): string {
  if (typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim())) {
    return value.trim().toLowerCase();
  }
  return fallback;
}

export function sanitizeLight(raw: unknown, idx = 0): Studio3DLight {
  const fallback = createNewStudio3DLight('directional', idx);
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Partial<Studio3DLight>;
  const type: Studio3DLightType =
    r.type === 'spot' || r.type === 'point' || r.type === 'directional' ? r.type : 'directional';
  return {
    id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : fallback.id,
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 28) : fallback.name,
    type,
    enabled: r.enabled !== false,
    color: sanitizeHexColor(r.color, fallback.color),
    intensity: clampFinite(r.intensity, 0, 25, fallback.intensity),
    azimuth: clampFinite(r.azimuth, -180, 180, fallback.azimuth),
    elevation: clampFinite(r.elevation, -85, 85, fallback.elevation),
    distance: clampFinite(r.distance, 0.8, 15, fallback.distance),
    coneAngle: clampFinite(r.coneAngle, 8, 82, fallback.coneAngle),
    coneEdge: clampFinite(r.coneEdge, 0, 1, fallback.coneEdge),
    decay: clampFinite(r.decay, 0, 2.5, fallback.decay),
    castShadow: Boolean(r.castShadow),
  };
}

export function sanitizeLightingState(raw: unknown): Studio3DLightingState {
  const fallback = createDefaultLighting();
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Partial<Studio3DLightingState>;
  const lights = Array.isArray(r.lights) && r.lights.length > 0
    ? r.lights.slice(0, 8).map((l, i) => sanitizeLight(l, i))
    : fallback.lights;
  const selectedLightId =
    typeof r.selectedLightId === 'string' && lights.some((l) => l.id === r.selectedLightId)
      ? r.selectedLightId
      : lights[0]?.id ?? null;

  const skyRaw = (r.sky ?? {}) as Partial<Studio3DSkyConfig>;
  const shadowRaw = (r.shadow ?? {}) as Partial<Studio3DShadowConfig>;
  const bounceRaw = (r.bounce ?? {}) as Partial<Studio3DBounceConfig>;
  const rimRaw = (r.rim ?? {}) as Partial<Studio3DRimConfig>;
  const gradingRaw = (r.grading ?? {}) as Partial<Studio3DGradingConfig>;

  const bgMode: Studio3DBackgroundMode =
    gradingRaw.backgroundMode === 'solid' ||
    gradingRaw.backgroundMode === 'sky' ||
    gradingRaw.backgroundMode === 'transparent' ||
    gradingRaw.backgroundMode === 'vignette'
      ? gradingRaw.backgroundMode
      : fallback.grading.backgroundMode;

  return {
    activePresetId:
      typeof r.activePresetId === 'string' && r.activePresetId.trim()
        ? r.activePresetId.trim()
        : 'custom',
    selectedLightId,
    interactiveLights: r.interactiveLights !== false,
    lights,
    sky: {
      enabled: skyRaw.enabled !== false,
      skyColor: sanitizeHexColor(skyRaw.skyColor, fallback.sky.skyColor),
      groundColor: sanitizeHexColor(skyRaw.groundColor, fallback.sky.groundColor),
      intensity: clampFinite(skyRaw.intensity, 0, 3, fallback.sky.intensity),
      showSkyBehindModel: Boolean(skyRaw.showSkyBehindModel),
    },
    shadow: {
      enabled: shadowRaw.enabled !== false,
      softness: clampFinite(shadowRaw.softness, 0, 6, fallback.shadow.softness),
      depth: clampFinite(shadowRaw.depth, 0, 1, fallback.shadow.depth),
      color: sanitizeHexColor(shadowRaw.color, fallback.shadow.color),
      groundShadow: shadowRaw.groundShadow !== false,
      groundShadowOpacity: clampFinite(
        shadowRaw.groundShadowOpacity,
        0,
        0.85,
        fallback.shadow.groundShadowOpacity
      ),
    },
    bounce: {
      intensity: clampFinite(bounceRaw.intensity, 0, 2, fallback.bounce.intensity),
      color: sanitizeHexColor(bounceRaw.color, fallback.bounce.color),
    },
    rim: {
      intensity: clampFinite(rimRaw.intensity, 0, 1.5, fallback.rim.intensity),
      color: sanitizeHexColor(rimRaw.color, fallback.rim.color),
      power: clampFinite(rimRaw.power, 1.2, 6, fallback.rim.power),
    },
    grading: {
      exposure: clampFinite(gradingRaw.exposure, 0.2, 2.5, fallback.grading.exposure),
      ambientIntensity: clampFinite(
        gradingRaw.ambientIntensity,
        0,
        1.5,
        fallback.grading.ambientIntensity
      ),
      contrast: clampFinite(gradingRaw.contrast, 0.45, 2.0, fallback.grading.contrast),
      saturation: clampFinite(gradingRaw.saturation, 0, 1.8, fallback.grading.saturation),
      bwMode: Boolean(gradingRaw.bwMode),
      backgroundColor: sanitizeHexColor(
        gradingRaw.backgroundColor,
        fallback.grading.backgroundColor
      ),
      backgroundMode: bgMode,
    },
  };
}

export function sanitizeMaterialState(raw: unknown): Studio3DMaterialState {
  const fallback = createDefaultMaterial('plaster');
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Partial<Studio3DMaterialState>;
  const validPreset = STUDIO_3D_MATERIAL_PRESETS.some((p) => p.id === r.preset)
    ? (r.preset as Studio3DMaterialPresetId)
    : fallback.preset;
  return {
    preset: validPreset,
    color: sanitizeHexColor(r.color, fallback.color),
    roughness: clampFinite(r.roughness, 0.04, 1.0, fallback.roughness),
    metalness: clampFinite(r.metalness, 0, 1, fallback.metalness),
    specular: clampFinite(r.specular, 0, 1.5, fallback.specular),
    reflection: clampFinite(r.reflection, 0, 1, fallback.reflection),
    subsurface: clampFinite(r.subsurface, 0, 1, fallback.subsurface),
    scatterColor: sanitizeHexColor(r.scatterColor, fallback.scatterColor),
    celEnabled: Boolean(r.celEnabled),
    celSteps: Math.round(clampFinite(r.celSteps, 2, 5, fallback.celSteps)),
    celSoftness: clampFinite(r.celSoftness, 0.01, 0.35, fallback.celSoftness),
    celShadowColor: sanitizeHexColor(r.celShadowColor, fallback.celShadowColor),
    outlineEnabled: Boolean(r.outlineEnabled),
    outlineColor: sanitizeHexColor(r.outlineColor, fallback.outlineColor),
    outlineWidth: clampFinite(r.outlineWidth, 0.5, 3.5, fallback.outlineWidth),
    outlineSensitivity: clampFinite(r.outlineSensitivity, 0.1, 1.5, fallback.outlineSensitivity),
    useOriginalTextures: r.useOriginalTextures !== false,
  };
}

export function sanitizeTransform(raw: unknown): Studio3DModelTransform {
  const fallback = createDefaultTransform();
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Partial<Studio3DModelTransform>;
  const pos = Array.isArray(r.position) && r.position.length === 3 ? r.position : fallback.position;
  const rot = Array.isArray(r.rotation) && r.rotation.length === 3 ? r.rotation : fallback.rotation;
  const scl = Array.isArray(r.scale) && r.scale.length === 3 ? r.scale : fallback.scale;
  return {
    position: [
      clampFinite(pos[0], -20, 20, 0),
      clampFinite(pos[1], -20, 20, 0),
      clampFinite(pos[2], -20, 20, 0),
    ],
    rotation: [
      clampFinite(rot[0], -360, 360, 0),
      clampFinite(rot[1], -360, 360, 0),
      clampFinite(rot[2], -360, 360, 0),
    ],
    scale: [
      clampFinite(scl[0], 0.05, 10, 1),
      clampFinite(scl[1], 0.05, 10, 1),
      clampFinite(scl[2], 0.05, 10, 1),
    ],
    uniformScale: r.uniformScale !== false,
  };
}

export function sanitizeCameraState(raw: unknown): Studio3DCameraState {
  const fallback = createDefaultCamera();
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Partial<Studio3DCameraState>;
  const pos = Array.isArray(r.position) && r.position.length === 3 ? r.position : fallback.position;
  const tgt = Array.isArray(r.target) && r.target.length === 3 ? r.target : fallback.target;
  return {
    projection: r.projection === 'orthographic' ? 'orthographic' : 'perspective',
    fov: clampFinite(r.fov, 15, 95, fallback.fov),
    position: [
      clampFinite(pos[0], -40, 40, fallback.position[0]),
      clampFinite(pos[1], -40, 40, fallback.position[1]),
      clampFinite(pos[2], -40, 40, fallback.position[2]),
    ],
    target: [
      clampFinite(tgt[0], -20, 20, fallback.target[0]),
      clampFinite(tgt[1], -20, 20, fallback.target[1]),
      clampFinite(tgt[2], -20, 20, fallback.target[2]),
    ],
    orthoZoom: clampFinite(r.orthoZoom, 0.25, 6, fallback.orthoZoom),
  };
}

export function sanitizeSceneItem(raw: unknown, idx = 0): Studio3DSceneItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<Studio3DSceneItem>;
  const sourceType = r.sourceType === 'custom' ? 'custom' : 'builtin';
  const sourceId =
    typeof r.sourceId === 'string' && r.sourceId.trim() ? r.sourceId.trim() : 'asaro-male';
  if (sourceType === 'builtin' && !getBuiltinStudio3DModel(sourceId)) {
    return null;
  }
  const fallbackName =
    sourceType === 'builtin'
      ? getBuiltinStudio3DModel(sourceId)?.name ?? 'Model'
      : `Custom Model ${idx + 1}`;
  const rawOverride =
    r.materialOverride &&
    typeof r.materialOverride === 'object' &&
    !Array.isArray(r.materialOverride)
      ? r.materialOverride
      : null;
  let sanitizedOverride: Partial<Studio3DMaterialState> | null = null;
  if (rawOverride) {
    const next: Partial<Studio3DMaterialState> = {};
    const color = sanitizeOptionalHexColor(rawOverride.color);
    if (color !== undefined) next.color = color;
    const roughness = sanitizeOptionalFinite(rawOverride.roughness, 0.04, 1);
    if (roughness !== undefined) next.roughness = roughness;
    const metalness = sanitizeOptionalFinite(rawOverride.metalness, 0, 1);
    if (metalness !== undefined) next.metalness = metalness;
    const specular = sanitizeOptionalFinite(rawOverride.specular, 0, 1.5);
    if (specular !== undefined) next.specular = specular;
    const reflection = sanitizeOptionalFinite(rawOverride.reflection, 0, 1);
    if (reflection !== undefined) next.reflection = reflection;
    const subsurface = sanitizeOptionalFinite(rawOverride.subsurface, 0, 1);
    if (subsurface !== undefined) next.subsurface = subsurface;
    const scatterColor = sanitizeOptionalHexColor(rawOverride.scatterColor);
    if (scatterColor !== undefined) next.scatterColor = scatterColor;
    if (Object.keys(next).length > 0) {
      sanitizedOverride = next;
    }
  }

  return {
    id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `item-${idx + 1}`,
    name:
      typeof r.name === 'string' && r.name.trim()
        ? r.name.trim().slice(0, 48)
        : fallbackName,
    sourceType,
    sourceId,
    visible: r.visible !== false,
    locked: Boolean(r.locked),
    transform: sanitizeTransform(r.transform),
    materialOverride: sanitizedOverride,
  };
}

export const STUDIO_3D_SCENE_BUNDLE_FORMAT = 'ink-studio-3d-scene' as const;
export const STUDIO_3D_SCENE_BUNDLE_VERSION = 1 as const;

export interface Studio3DSceneBundle {
  format: typeof STUDIO_3D_SCENE_BUNDLE_FORMAT;
  version: typeof STUDIO_3D_SCENE_BUNDLE_VERSION;
  name: string;
  updatedAt: string;
  items: Studio3DSceneItem[];
  lighting: Studio3DLightingState;
  material: Studio3DMaterialState;
  camera: Studio3DCameraState;
  showGrid: boolean;
}

export function serializeStudio3DSceneBundle(scene: Omit<Studio3DSceneBundle, 'format' | 'version'>): string {
  const payload: Studio3DSceneBundle = {
    format: STUDIO_3D_SCENE_BUNDLE_FORMAT,
    version: STUDIO_3D_SCENE_BUNDLE_VERSION,
    ...scene,
  };
  return JSON.stringify(payload, null, 2);
}

export function parseStudio3DSceneBundle(
  rawJson: string
): { ok: true; scene: Studio3DSceneBundle } | { ok: false; error: string } {
  if (!rawJson || !rawJson.trim()) {
    return { ok: false, error: 'Scene file is empty.' };
  }
  if (rawJson.length > 512 * 1024) {
    return { ok: false, error: 'Scene file exceeds maximum size (512 KB).' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'Scene file is not valid JSON.' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'Invalid scene file format.' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== STUDIO_3D_SCENE_BUNDLE_FORMAT) {
    return { ok: false, error: 'Unsupported 3D scene format.' };
  }
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const items = rawItems
    .map((item, idx) => sanitizeSceneItem(item, idx))
    .filter((item): item is Studio3DSceneItem => item !== null);
  return {
    ok: true,
    scene: {
      format: STUDIO_3D_SCENE_BUNDLE_FORMAT,
      version: STUDIO_3D_SCENE_BUNDLE_VERSION,
      name:
        typeof obj.name === 'string' && obj.name.trim()
          ? obj.name.trim().slice(0, 48)
          : 'Imported Scene',
      updatedAt:
        typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
      items: items.length > 0 ? items : [createDefaultSceneItem()],
      lighting: sanitizeLightingState(obj.lighting),
      material: sanitizeMaterialState(obj.material),
      camera: sanitizeCameraState(obj.camera),
      showGrid: Boolean(obj.showGrid),
    },
  };
}
