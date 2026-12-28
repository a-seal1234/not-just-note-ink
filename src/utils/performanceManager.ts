/**
 * Central Runtime Performance, Hardware Telemetry & Optimization Manager
 *
 * Bridges AppSettings (RAM allocation, GPU renderer & power preference, VRAM cache pool,
 * HiDPI scaling, CPU worker thread limits, and Scratch Disk settings) to:
 * - ViewportCompositor (WebGL2 / Canvas2D)
 * - Native Rust DX12 `ink-engine` compositor & GPU brush engine
 * - DocumentStore (Tile RAM & Undo RAM budgets)
 * - Rust Tauri desktop backend (hardware telemetry, Rayon worker pool, custom scratch disk, WebView2 GPU flags)
 */

import {
  AppSettings,
  CanvasFilteringQuality,
  DEFAULT_APP_SETTINGS,
  DesktopGraphicsApi,
  GpuPowerPreference,
  GpuTexturePoolPreset,
  PerformancePresetId,
  Preview3DMaxResolution,
  RenderBackend,
  ScratchDiskCompression,
  ViewportResolutionScale,
  WebkitDmabufMode,
} from '../types/settings';
import { isTauriEnvironment } from './tauriEnv';
import { nativeGpuBackendLabel } from './nativeGpuApi';
import { t, td } from '../i18n';

/** Renderer name shown before the engine reports its adapter (`Native DX12 Engine` on Windows). */
export function nativeEngineGenericName(): string {
  return `Native ${nativeGpuBackendLabel()} Engine`;
}

export interface GpuAdapterInfo {
  id: string;
  name: string;
  vendor: string;
  vramMb: number;
  kind: 'discrete' | 'integrated' | 'software' | 'unknown';
  isPrimary: boolean;
}

export interface ActiveWebGlInfo {
  available: boolean;
  renderer: string;
  vendor: string;
  glVersion: string;
  maxTextureSize: number;
  maxArrayLayers: number;
}

export interface StartupPerformanceConfig {
  gpuPowerPreference: GpuPowerPreference;
  /** WebView2 (interface and 3D preview) ANGLE backend. Does not affect the canvas engine. */
  desktopGraphicsApi: DesktopGraphicsApi;
  /** Run the DX12 canvas engine on WARP (software, CPU). Missing in configs from older builds. */
  engineSoftwareAdapter?: boolean;
  /** Linux WebKitGTK DMA-BUF renderer; omitted while `auto` (the host's default). */
  webkitDmabuf?: WebkitDmabufMode;
  scratchDiskPath: string;
  scratchDiskCompression: ScratchDiskCompression;
  cpuWorkerThreads: number;
}

export interface SystemHardwareInfo {
  totalRamMb: number;
  availableRamMb: number;
  cpuLogicalCores: number;
  osPlatform: string;
  isDesktop: boolean;
  gpus: GpuAdapterInfo[];
  activeWebGl: ActiveWebGlInfo;
  scratchDiskPath: string;
  scratchDiskFreeMb: number;
  scratchDiskTotalMb: number;
  scratchDiskUsedBytes: number;
  undoCacheUsedBytes: number;
  activeCpuWorkerThreads: number;
  startupConfig: StartupPerformanceConfig;
}

export interface GpuTexturePoolSpec {
  arrayLayers: number;
  maxTexture2D: number;
  estimatedVramMb: number;
  label: string;
}

export const GPU_TEXTURE_POOL_CONFIGS: Record<GpuTexturePoolPreset, GpuTexturePoolSpec> = {
  low: {
    arrayLayers: 256,
    maxTexture2D: 512,
    estimatedVramMb: 128,
    label: 'Low (128 MB)',
  },
  balanced: {
    arrayLayers: 512,
    maxTexture2D: 1024,
    estimatedVramMb: 256,
    label: 'Balanced (256 MB)',
  },
  high: {
    arrayLayers: 1024,
    maxTexture2D: 2048,
    estimatedVramMb: 512,
    label: 'High (512 MB)',
  },
  ultra: {
    arrayLayers: 2048,
    maxTexture2D: 4096,
    estimatedVramMb: 1024,
    label: 'Ultra (1024 MB)',
  },
};

export interface RuntimePerformanceConfig {
  autoOptimizePerformance: boolean;
  tileMemoryBudgetMb: number;
  memoryAllocationPercent: number;
  maxHistorySteps: number;
  undoRamSteps: number;
  offloadInactiveTabs: boolean;
  renderBackend: RenderBackend;
  gpuPowerPreference: GpuPowerPreference;
  desktopGraphicsApi: DesktopGraphicsApi;
  gpuBrushAcceleration: boolean;
  gpuTexturePoolPreset: GpuTexturePoolPreset;
  layerStackCaching: boolean;
  viewportResolutionScale: ViewportResolutionScale;
  canvasFilteringQuality: CanvasFilteringQuality;
  scratchDiskPath: string;
  scratchDiskCompression: ScratchDiskCompression;
  cpuWorkerThreads: number;
  useNativeRustAcceleration: boolean;
  preview3DMaxResolution: Preview3DMaxResolution;
  preview3DAntialias: boolean;
}

export interface CompositorTelemetry {
  backend: 'dx12' | 'webgl2' | 'canvas2d';
  rendererName: string;
  arrayPoolUsed: number;
  arrayPoolCapacity: number;
  texture2DPoolUsed: number;
  estimatedVramMb: number;
  stackCacheHits: number;
  stackCacheRebuilds: number;
}

export interface LiveMemoryTelemetry {
  activeTileMb: number;
  tileBudgetMb: number;
  tilePercent: number;
  ramUndoSteps: number;
  diskUndoSteps: number;
  compressedRamUndoMb: number;
  scratchDiskUsedMb: number;
  undoDiskUsedMb: number;
  jsHeapUsedMb: number | null;
  jsHeapLimitMb: number | null;
  compositor: CompositorTelemetry;
}

export type PurgeScope = 'tiles' | 'undo' | 'gpu' | 'scratch' | 'all';

export interface PurgeResult {
  freedTileMb: number;
  offloadedUndoSteps: number;
  flushedGpuTextures: boolean;
  freedScratchDiskMb: number;
}

export interface AdobeMemoryLimits {
  totalRamMb: number;
  minMb: number;
  maxMb: number;
  idealMinMb: number;
  idealMaxMb: number;
  idealMinPercent: number;
  idealMaxPercent: number;
  /** Above this (70% of system RAM) the settings tab warns that other apps may slow down. */
  warnAboveMb: number;
}

export function extractPerformanceConfig(settings: AppSettings): RuntimePerformanceConfig {
  return {
    autoOptimizePerformance:
      settings.autoOptimizePerformance ?? DEFAULT_APP_SETTINGS.autoOptimizePerformance,
    tileMemoryBudgetMb: settings.tileMemoryBudgetMb || DEFAULT_APP_SETTINGS.tileMemoryBudgetMb,
    memoryAllocationPercent:
      settings.memoryAllocationPercent ?? DEFAULT_APP_SETTINGS.memoryAllocationPercent,
    maxHistorySteps: settings.maxHistorySteps ?? DEFAULT_APP_SETTINGS.maxHistorySteps,
    undoRamSteps: settings.undoRamSteps ?? DEFAULT_APP_SETTINGS.undoRamSteps,
    offloadInactiveTabs: settings.offloadInactiveTabs ?? DEFAULT_APP_SETTINGS.offloadInactiveTabs,
    renderBackend: settings.renderBackend ?? DEFAULT_APP_SETTINGS.renderBackend,
    gpuPowerPreference: settings.gpuPowerPreference ?? DEFAULT_APP_SETTINGS.gpuPowerPreference,
    desktopGraphicsApi: settings.desktopGraphicsApi ?? DEFAULT_APP_SETTINGS.desktopGraphicsApi,
    gpuBrushAcceleration:
      settings.gpuBrushAcceleration ?? DEFAULT_APP_SETTINGS.gpuBrushAcceleration,
    gpuTexturePoolPreset:
      settings.gpuTexturePoolPreset ?? DEFAULT_APP_SETTINGS.gpuTexturePoolPreset,
    layerStackCaching: settings.layerStackCaching ?? DEFAULT_APP_SETTINGS.layerStackCaching,
    viewportResolutionScale:
      settings.viewportResolutionScale ?? DEFAULT_APP_SETTINGS.viewportResolutionScale,
    canvasFilteringQuality:
      settings.canvasFilteringQuality ?? DEFAULT_APP_SETTINGS.canvasFilteringQuality,
    scratchDiskPath: settings.scratchDiskPath ?? DEFAULT_APP_SETTINGS.scratchDiskPath,
    scratchDiskCompression:
      settings.scratchDiskCompression ?? DEFAULT_APP_SETTINGS.scratchDiskCompression,
    cpuWorkerThreads: settings.cpuWorkerThreads ?? DEFAULT_APP_SETTINGS.cpuWorkerThreads,
    useNativeRustAcceleration:
      settings.useNativeRustAcceleration ?? DEFAULT_APP_SETTINGS.useNativeRustAcceleration,
    preview3DMaxResolution:
      settings.preview3DMaxResolution ?? DEFAULT_APP_SETTINGS.preview3DMaxResolution,
    preview3DAntialias: settings.preview3DAntialias ?? DEFAULT_APP_SETTINGS.preview3DAntialias,
  };
}

/**
 * RAM allocation bounds for the tile memory budget. Above the budget the engine compresses idle
 * tiles (LZ4) and pages them to the scratch disk, so a modest budget keeps the app light without
 * losing data. The ideal band is 20-40% of system RAM; Auto picks about 25%.
 */
export function computeAdobeMemoryLimits(totalRamMb: number): AdobeMemoryLimits {
  const safeTotal = Math.max(2048, Math.round(totalRamMb || 8192));
  const minMb = 256;
  const maxMb = Math.min(32768, Math.max(1024, Math.floor((safeTotal * 0.85) / 128) * 128));
  const idealMinMb = Math.max(minMb, Math.floor((safeTotal * 0.2) / 128) * 128);
  const idealMaxMb = Math.min(maxMb, Math.max(idealMinMb + 128, Math.floor((safeTotal * 0.4) / 128) * 128));
  const warnAboveMb = Math.min(maxMb, Math.floor((safeTotal * 0.7) / 128) * 128);
  return {
    totalRamMb: safeTotal,
    minMb,
    maxMb,
    idealMinMb,
    idealMaxMb,
    idealMinPercent: 20,
    idealMaxPercent: 40,
    warnAboveMb,
  };
}

/**
 * Tile RAM budget Auto picks: a quarter of system RAM, at least 1 GB (512 MB below 4 GB of RAM)
 * and at most 4 GB.
 */
export function computeCompactRamBudgetMb(totalRamMb: number): number {
  const limits = computeAdobeMemoryLimits(totalRamMb);
  const floorMb = limits.totalRamMb >= 4096 ? 1024 : 512;
  const quarterMb = Math.round((limits.totalRamMb * 0.25) / 128) * 128;
  const budgetMb = Math.max(floorMb, Math.min(4096, quarterMb));
  return Math.max(limits.minMb, Math.min(limits.maxMb, budgetMb));
}

export function memoryPercentToMb(percent: number, totalRamMb: number): number {
  const limits = computeAdobeMemoryLimits(totalRamMb);
  const clampedPct = Math.max(20, Math.min(85, percent));
  const raw = Math.round(((limits.totalRamMb * clampedPct) / 100) / 128) * 128;
  return Math.max(limits.minMb, Math.min(limits.maxMb, raw));
}

export function memoryMbToPercent(mb: number, totalRamMb: number): number {
  const safeTotal = Math.max(2048, totalRamMb || 8192);
  return Math.max(20, Math.min(85, Math.round((mb / safeTotal) * 100)));
}

/**
 * Computes effective viewport devicePixelRatio from the user's HiDPI scaling setting.
 */
export function resolveEffectiveDpr(
  rawDpr: number,
  scale: ViewportResolutionScale = 'capped-2x'
): number {
  const safeRaw = Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;
  switch (scale) {
    case 'native':
      return safeRaw;
    case 'capped-2x':
      return Math.min(safeRaw, 2);
    case '1x':
      return 1;
    case '0.75x':
      return 0.75;
    default:
      return Math.min(safeRaw, 2);
  }
}

export interface RecommendedPerformanceResult {
  settings: Partial<AppSettings>;
  profileLabel: string;
  summary: string;
}

/** The adapter the native DX12 canvas engine actually runs on (`native_engine_get_status`). */
export interface NativeAdapterHint {
  name: string;
  isSoftware: boolean;
}

function isSoftwareRendererString(name: string): boolean {
  const lower = (name || '').toLowerCase();
  return (
    lower.includes('swiftshader') ||
    lower.includes('llvmpipe') ||
    lower.includes('microsoft basic') ||
    lower.includes('software') ||
    lower.includes('warp')
  );
}

/** Builds a {@link NativeAdapterHint} from native engine status; `null` until the engine is up. */
export function nativeAdapterHintFromStatus(
  status: { active?: boolean; adapterName?: string } | null | undefined
): NativeAdapterHint | null {
  const name = (status?.adapterName || '').trim();
  if (!status?.active || !name) return null;
  return { name, isSoftware: isSoftwareRendererString(name) };
}

function formatBudgetLabel(budgetMb: number): string {
  return budgetMb >= 1024
    ? `${(budgetMb / 1024).toFixed(budgetMb % 1024 === 0 ? 0 : 1)} GB`
    : `${budgetMb} MB`;
}

/** VRAM tile pool for a dedicated GPU, from its real VRAM (0 = unknown). */
function poolPresetForDedicatedVram(vramMb: number): GpuTexturePoolPreset {
  if (!(vramMb > 0)) return 'high';
  if (vramMb >= 6144) return 'ultra';
  if (vramMb >= 3072) return 'high';
  if (vramMb >= 1536) return 'balanced';
  return 'low';
}

/** VRAM tile pool for a GPU that shares system RAM. */
function poolPresetForSharedMemory(
  gpu: GpuAdapterInfo | undefined,
  totalRamMb: number
): GpuTexturePoolPreset {
  if (totalRamMb <= 8192) return 'low';
  // The GPU of Apple Silicon can use most of the machine's fast unified memory
  if (gpu?.vendor === 'Apple') return totalRamMb >= 24576 ? 'ultra' : 'high';
  return 'balanced';
}

/**
 * The GPU the canvas engine renders on: the one the engine reports, otherwise the adapter a
 * high-performance request picks (dedicated first).
 */
function pickEngineGpu(
  hardwareGpus: GpuAdapterInfo[],
  nativeAdapter: NativeAdapterHint | null
): GpuAdapterInfo | undefined {
  if (nativeAdapter && !nativeAdapter.isSoftware) {
    const engineName = nativeAdapter.name.toLowerCase();
    const match = hardwareGpus.find((g) => {
      const gpuName = (g.name || '').toLowerCase().trim();
      return gpuName.length > 0 && (engineName.includes(gpuName) || gpuName.includes(engineName));
    });
    if (match) return match;
  }
  return (
    hardwareGpus.find((g) => g.kind === 'discrete') ??
    hardwareGpus.find((g) => g.kind === 'integrated') ??
    hardwareGpus[0]
  );
}

/**
 * Automatically calculates optimal Ink Studio performance settings from detected hardware
 * (system RAM, GPU class and VRAM, and the adapter the canvas engine really runs on) so users
 * never have to tune manually. The goal is a light footprint: about a quarter of RAM for tiles,
 * 1x viewport on integrated and software GPUs, and a VRAM pool sized from the card's real VRAM.
 */
export function computeRecommendedSettings(
  hw: Pick<SystemHardwareInfo, 'totalRamMb' | 'cpuLogicalCores' | 'gpus' | 'activeWebGl'>,
  nativeAdapter: NativeAdapterHint | null = null
): RecommendedPerformanceResult {
  const totalRamMb = Math.max(2048, Math.round(hw.totalRamMb || 8192));
  const gpus = Array.isArray(hw.gpus) ? hw.gpus : [];
  const hardwareGpus = gpus.filter(
    (g) => g.kind !== 'software' && !isSoftwareRendererString(g.name)
  );
  const hasDiscreteGpu = hardwareGpus.some((g) => g.kind === 'discrete');

  const webglAvailable = Boolean(hw.activeWebGl?.available);
  const webglIsSoftware =
    !webglAvailable || isSoftwareRendererString(hw.activeWebGl?.renderer || '');
  const noHardwareGpu = webglIsSoftware && hardwareGpus.length === 0;
  // The engine falls back to its CPU renderer when no adapter supports its DX12 requirements (for example
  // Haswell-era Intel iGPUs or pre-DX12 GeForce cards), even though the OS lists a hardware GPU.
  const engineOnSoftware = nativeAdapter?.isSoftware === true;

  const budgetMb = computeCompactRamBudgetMb(totalRamMb);
  const percent = memoryMbToPercent(budgetMb, totalRamMb);
  const ramLabel = formatBudgetLabel(budgetMb);

  if (noHardwareGpu || engineOnSoftware) {
    return {
      profileLabel: t('Auto (CPU Safe)'),
      summary: t('{ram} RAM · {gpu} · {pool} Cache', {
        ram: ramLabel,
        gpu: t('CPU (Compatibility)'),
        pool: td(GPU_TEXTURE_POOL_CONFIGS.low.label),
      }),
      settings: {
        autoOptimizePerformance: true,
        memoryAllocationPercent: percent,
        tileMemoryBudgetMb: budgetMb,
        undoRamSteps: totalRamMb <= 4096 ? 8 : 12,
        offloadInactiveTabs: true,
        // Stay on 'auto': the engine already falls back to the CPU by itself, and pinning software
        // mode would keep the canvas on the CPU even after a driver update fixes DX12.
        renderBackend: 'auto',
        gpuPowerPreference: hasDiscreteGpu ? 'high-performance' : 'default',
        desktopGraphicsApi: 'auto',
        gpuBrushAcceleration: false,
        gpuTexturePoolPreset: 'low',
        // On a CPU rasterizer the 3-slice stack cache saves far more work per frame than the two
        // viewport-sized textures it costs.
        layerStackCaching: true,
        viewportResolutionScale: '1x',
        canvasFilteringQuality: 'auto',
        scratchDiskCompression: 'lz4',
        cpuWorkerThreads: 0,
        useNativeRustAcceleration: true,
        preview3DMaxResolution: 1024,
        preview3DAntialias: false,
      },
    };
  }

  const engineGpu = pickEngineGpu(hardwareGpus, nativeAdapter);
  const onDedicatedGpu = engineGpu?.kind === 'discrete';

  // Integrated GPUs share system RAM, so their tile pool stays small (except on Apple Silicon);
  // dedicated GPUs get a pool sized from their real VRAM.
  const gpuTexturePoolPreset: GpuTexturePoolPreset = onDedicatedGpu
    ? poolPresetForDedicatedVram(engineGpu?.vramMb ?? 0)
    : poolPresetForSharedMemory(engineGpu, totalRamMb);
  const viewportResolutionScale: ViewportResolutionScale = onDedicatedGpu ? 'capped-2x' : '1x';

  let undoRamSteps = 18;
  let preview3DMaxResolution: Preview3DMaxResolution = 1920;
  let preview3DAntialias = onDedicatedGpu;
  let profileLabel = onDedicatedGpu ? t('Auto (High GPU)') : t('Auto (Balanced)');
  if (totalRamMb <= 4096) {
    undoRamSteps = 8;
    preview3DMaxResolution = 1024;
    preview3DAntialias = false;
    profileLabel = t('Auto (Compact RAM)');
  } else if (totalRamMb <= 8192) {
    undoRamSteps = 12;
    profileLabel = t('Auto (Standard)');
  } else if (totalRamMb >= 24576 && onDedicatedGpu) {
    undoRamSteps = 25;
    preview3DMaxResolution = 2560;
    profileLabel = t('Auto (Workstation)');
  }

  return {
    profileLabel,
    summary: t('{ram} RAM · {gpu} · {pool} Cache', {
      ram: ramLabel,
      gpu: onDedicatedGpu ? t('Dedicated GPU') : t('Integrated'),
      pool: td(GPU_TEXTURE_POOL_CONFIGS[gpuTexturePoolPreset].label),
    }),
    settings: {
      autoOptimizePerformance: true,
      memoryAllocationPercent: percent,
      tileMemoryBudgetMb: budgetMb,
      undoRamSteps,
      offloadInactiveTabs: true,
      renderBackend: 'auto',
      gpuPowerPreference: hasDiscreteGpu ? 'high-performance' : 'default',
      desktopGraphicsApi: 'auto',
      gpuBrushAcceleration: true,
      gpuTexturePoolPreset,
      layerStackCaching: true,
      viewportResolutionScale,
      canvasFilteringQuality: 'auto',
      scratchDiskCompression: 'lz4',
      cpuWorkerThreads: 0,
      useNativeRustAcceleration: true,
      preview3DMaxResolution,
      preview3DAntialias,
    },
  };
}

/**
 * Generates an optimized bundle of performance settings calibrated to the host machine's RAM.
 */
export function buildPerformancePreset(
  preset: PerformancePresetId,
  totalRamMb: number = 8192
): Partial<AppSettings> {
  switch (preset) {
    case 'battery': {
      const percent = 25;
      return {
        autoOptimizePerformance: false,
        memoryAllocationPercent: percent,
        tileMemoryBudgetMb: memoryPercentToMb(percent, totalRamMb),
        undoRamSteps: 8,
        offloadInactiveTabs: true,
        renderBackend: 'auto',
        desktopGraphicsApi: 'auto',
        gpuPowerPreference: 'low-power',
        gpuBrushAcceleration: true,
        gpuTexturePoolPreset: 'low',
        layerStackCaching: true,
        viewportResolutionScale: '1x',
        canvasFilteringQuality: 'auto',
        scratchDiskCompression: 'lz4',
        preview3DMaxResolution: 1024,
        preview3DAntialias: false,
      };
    }
    case 'maximum': {
      const percent = 50;
      return {
        autoOptimizePerformance: false,
        memoryAllocationPercent: percent,
        tileMemoryBudgetMb: memoryPercentToMb(percent, totalRamMb),
        undoRamSteps: 25,
        offloadInactiveTabs: true,
        renderBackend: 'auto',
        desktopGraphicsApi: 'auto',
        gpuPowerPreference: 'high-performance',
        gpuBrushAcceleration: true,
        gpuTexturePoolPreset: totalRamMb >= 16384 ? 'ultra' : 'high',
        layerStackCaching: true,
        viewportResolutionScale: 'native',
        canvasFilteringQuality: 'auto',
        scratchDiskCompression: 'lz4',
        cpuWorkerThreads: 0,
        useNativeRustAcceleration: true,
        preview3DMaxResolution: 2560,
        preview3DAntialias: true,
      };
    }
    case 'compatibility': {
      // Canvas engine on WARP (CPU). The interface keeps its own graphics API setting.
      const percent = 25;
      return {
        autoOptimizePerformance: false,
        memoryAllocationPercent: percent,
        tileMemoryBudgetMb: memoryPercentToMb(percent, totalRamMb),
        undoRamSteps: 10,
        offloadInactiveTabs: true,
        renderBackend: 'canvas2d',
        gpuPowerPreference: 'default',
        gpuBrushAcceleration: false,
        gpuTexturePoolPreset: 'low',
        layerStackCaching: true,
        viewportResolutionScale: '1x',
        canvasFilteringQuality: 'auto',
        scratchDiskCompression: 'lz4',
        preview3DMaxResolution: 1024,
        preview3DAntialias: false,
      };
    }
    case 'balanced':
    default: {
      const budgetMb = computeCompactRamBudgetMb(totalRamMb);
      return {
        autoOptimizePerformance: false,
        memoryAllocationPercent: memoryMbToPercent(budgetMb, totalRamMb),
        tileMemoryBudgetMb: budgetMb,
        undoRamSteps: 15,
        offloadInactiveTabs: true,
        renderBackend: 'auto',
        desktopGraphicsApi: 'auto',
        gpuPowerPreference: 'high-performance',
        gpuBrushAcceleration: true,
        gpuTexturePoolPreset: 'balanced',
        layerStackCaching: true,
        viewportResolutionScale: 'capped-2x',
        canvasFilteringQuality: 'auto',
        scratchDiskCompression: 'lz4',
        cpuWorkerThreads: 0,
        useNativeRustAcceleration: true,
        preview3DMaxResolution: 1920,
        preview3DAntialias: true,
      };
    }
  }
}

function isWindowsPlatform(osPlatform?: string): boolean {
  if (osPlatform && osPlatform.trim().length > 0) {
    return osPlatform.trim().toLowerCase() === 'windows';
  }
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent || '';
    const platform = navigator.platform || '';
    return /windows|win32|win64/i.test(ua) || /win/i.test(platform);
  }
  return false;
}

/**
 * Derives `ActiveWebGlInfo` from native Rust/DXGI GPU enumeration and DX12 compositor
 * telemetry on desktop without spinning up an eager WebGL2/ANGLE context in WebView2
 * (which otherwise commits +80–200 MiB of Chromium GPU-process memory on startup before
 * any 3D viewport is ever opened).
 */
function deriveDesktopGpuInfo(
  gpus: GpuAdapterInfo[],
  compositorRendererName?: string,
  osPlatform?: string
): ActiveWebGlInfo {
  const isWin = isWindowsPlatform(osPlatform);
  const nativeApiLabel = isWin
    ? 'DirectX 12 (Native)'
    : osPlatform?.trim().toLowerCase() === 'macos'
      ? 'Metal (Native)'
      : 'Native GPU';
  const safeGpus = Array.isArray(gpus) ? gpus : [];
  const preferredHwGpu =
    safeGpus.find((g) => g.kind === 'discrete' && g.isPrimary) ??
    safeGpus.find((g) => g.kind === 'discrete') ??
    safeGpus.find((g) => g.kind === 'integrated' && g.isPrimary) ??
    safeGpus.find((g) => g.kind === 'integrated') ??
    safeGpus.find((g) => g.kind === 'unknown' && !isSoftwareRendererString(g.name));

  if (preferredHwGpu) {
    // `maxArrayLayers` here is a synthetic capability tier feeding the auto profile (no WebGL
    // context is probed on desktop): only a discrete GPU may unlock the 'high'/'Workstation'
    // tiers; integrated / unknown adapters share system RAM and stay on 'balanced'.
    const isDiscrete = preferredHwGpu.kind === 'discrete';
    return {
      available: true,
      renderer: preferredHwGpu.name || compositorRendererName || (isWin ? 'DirectX 12 Hardware GPU' : 'Native Hardware GPU'),
      vendor: preferredHwGpu.vendor || 'Hardware GPU',
      glVersion: nativeApiLabel,
      maxTextureSize: 16384,
      maxArrayLayers: isDiscrete ? 2048 : 256,
    };
  }

  // All enumerated OS adapters are software-only (e.g. Microsoft Basic Render Driver / WARP)
  if (safeGpus.length > 0) {
    const softwareGpu = safeGpus[0];
    return {
      available: false,
      renderer: softwareGpu.name || 'Software Renderer',
      vendor: softwareGpu.vendor || 'Microsoft',
      glVersion: 'None',
      maxTextureSize: 0,
      maxArrayLayers: 0,
    };
  }

  const telemetryName = (compositorRendererName || '').trim();
  if (telemetryName) {
    const isSoftware = isSoftwareRendererString(telemetryName);
    return {
      available: !isSoftware,
      renderer: telemetryName,
      vendor: isSoftware ? 'Microsoft' : 'Hardware GPU',
      glVersion: isSoftware ? 'None' : nativeApiLabel,
      maxTextureSize: isSoftware ? 0 : 16384,
      // Adapter kind unknown from a bare renderer name: stay conservative.
      maxArrayLayers: isSoftware ? 0 : 256,
    };
  }

  return {
    available: true,
    renderer: nativeApiLabel,
    vendor: 'System GPU',
    glVersion: nativeApiLabel,
    maxTextureSize: 8192,
    maxArrayLayers: 256,
  };
}

export function probeWebGlRenderer(
  powerPreference: GpuPowerPreference = 'high-performance'
): ActiveWebGlInfo {
  if (typeof document === 'undefined') {
    return {
      available: false,
      renderer: 'CPU Software (Headless)',
      vendor: 'Standard',
      glVersion: 'None',
      maxTextureSize: 0,
      maxArrayLayers: 0,
    };
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const gl = canvas.getContext('webgl2', {
      powerPreference,
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
    }) as WebGL2RenderingContext | null;
    if (!gl) {
      return {
        available: false,
        renderer: 'Canvas 2D (WebGL2 Unavailable)',
        vendor: 'Standard',
        glVersion: 'None',
        maxTextureSize: 0,
        maxArrayLayers: 0,
      };
    }

    let renderer = 'WebGL2 Hardware GPU';
    let vendor = 'Generic';
    if (typeof gl.getExtension === 'function') {
      const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
      if (debugExt) {
        renderer = String(gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) || renderer);
        vendor = String(gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) || vendor);
      }
    }
    const glVersion = String(gl.getParameter(gl.VERSION) || 'WebGL 2.0');
    const maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096;
    const maxArrayLayers = Number(gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS)) || 256;

    // Immediately free probe WebGL context so we don't leak context slots
    const loseExt = gl.getExtension?.('WEBGL_lose_context');
    loseExt?.loseContext?.();
    canvas.width = 0;
    canvas.height = 0;

    return {
      available: true,
      renderer,
      vendor,
      glVersion,
      maxTextureSize,
      maxArrayLayers,
    };
  } catch {
    return {
      available: false,
      renderer: 'Canvas 2D Fallback',
      vendor: 'Standard',
      glVersion: 'None',
      maxTextureSize: 0,
      maxArrayLayers: 0,
    };
  }
}

export interface RegisteredCompositorHooks {
  getTelemetry: () => CompositorTelemetry;
  flushGpuCaches: () => void;
}

/** Result of a tile purge: freed bytes, plus whether it already dropped the GPU tile pool. */
export interface PurgeTilesOutcome {
  freedBytes: number;
  flushedGpu: boolean;
}

export interface RegisteredMemoryHooks {
  getActiveTileBytes: () => number;
  getTileBudgetBytes: () => number;
  getUndoStats: () => { ramSteps: number; diskSteps: number; compressedRamBytes: number };
  getActiveSessionIds: () => string[];
  purgeTiles: () => Promise<number | PurgeTilesOutcome>;
  purgeUndo: () => Promise<number>;
  /** Fallback GPU flush when no compositor hooks are registered (no canvas mounted). */
  flushBrushGpuCaches?: () => void;
  refreshNativeMemoryStats?: () => Promise<{
    ramTotalBytes: number;
    ramBudgetBytes: number;
    vramUsedBytes: number;
    vramSlotsUsed: number;
    vramSlotsCapacity: number;
    /** Undo history entries across all open documents. */
    historyEntryCount?: number;
  } | null>;
}

type PerfListener = (config: RuntimePerformanceConfig) => void;

/**
 * Builds the startup config persisted to Rust `performance.json` (applied on next launch).
 * The canvas engine and the WebView2 interface are configured separately: software mode
 * (`renderBackend: 'canvas2d'`) puts only the DX12 canvas engine on WARP, while
 * `desktopGraphicsApi` picks the interface's ANGLE backend.
 */
export function buildStartupPerformanceConfig(settings: AppSettings): StartupPerformanceConfig {
  return {
    gpuPowerPreference: settings.gpuPowerPreference,
    desktopGraphicsApi: settings.desktopGraphicsApi,
    engineSoftwareAdapter: settings.renderBackend === 'canvas2d',
    scratchDiskPath: settings.scratchDiskPath || '',
    scratchDiskCompression: settings.scratchDiskCompression,
    cpuWorkerThreads: settings.cpuWorkerThreads,
    // Sent only when changed from `auto`, so other platforms send exactly what they did.
    ...(settings.webkitDmabufRenderer === 'disable' ? { webkitDmabuf: 'disable' as const } : {}),
  };
}

class PerformanceManager {
  private config: RuntimePerformanceConfig = extractPerformanceConfig(DEFAULT_APP_SETTINGS);
  private listeners: Set<PerfListener> = new Set();
  private purgeListeners: Set<() => void> = new Set();
  private cachedHardwareInfo: SystemHardwareInfo | null = null;
  private compositorHooks: RegisteredCompositorHooks | null = null;
  private memoryHooks: RegisteredMemoryHooks | null = null;
  private invokePromise: Promise<typeof import('@tauri-apps/api/core').invoke> | null = null;
  private lastAppliedStartupConfig: StartupPerformanceConfig | null = null;
  private nativeAdapterHint: NativeAdapterHint | null = null;

  private getInvoke(): Promise<typeof import('@tauri-apps/api/core').invoke> {
    if (!this.invokePromise) {
      this.invokePromise = import('@tauri-apps/api/core').then((m) => m.invoke);
    }
    return this.invokePromise;
  }

  public getConfig(): RuntimePerformanceConfig {
    return this.config;
  }

  public subscribe(listener: PerfListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public applySettings(settings: AppSettings): RuntimePerformanceConfig {
    const next = extractPerformanceConfig(settings);
    this.config = next;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(next);
      } catch (err) {
        console.warn('[PerformanceManager] listener error:', err);
      }
    }
    return next;
  }

  /**
   * The adapter the native canvas engine runs on (from `native_engine_get_status`), or `null`
   * on the web and before the engine has started. The last known value is kept.
   */
  public async getNativeAdapterHint(): Promise<NativeAdapterHint | null> {
    if (!isTauriEnvironment()) return null;
    try {
      const invoke = await this.getInvoke();
      const status = await invoke<{ active?: boolean; adapterName?: string }>(
        'native_engine_get_status'
      );
      const hint = nativeAdapterHintFromStatus(status);
      if (hint) this.nativeAdapterHint = hint;
    } catch {
      // Engine unavailable: keep the last known adapter.
    }
    return this.nativeAdapterHint;
  }

  /** Calls `listener` after every purge of tile or GPU caches. */
  public subscribePurge(listener: () => void): () => void {
    this.purgeListeners.add(listener);
    return () => {
      this.purgeListeners.delete(listener);
    };
  }

  public registerCompositorHooks(hooks: RegisteredCompositorHooks | null): void {
    this.compositorHooks = hooks;
  }

  public registerMemoryHooks(hooks: RegisteredMemoryHooks | null): void {
    this.memoryHooks = hooks;
  }

  public needsRestartForDesktopGpuFlags(settings: AppSettings): boolean {
    if (!isTauriEnvironment() || !this.lastAppliedStartupConfig) return false;
    const applied = this.lastAppliedStartupConfig;
    const next = buildStartupPerformanceConfig(settings);
    // The power preference only chooses between GPUs: with one (or no) hardware adapter, as on
    // most iGPU laptops, changing it changes nothing, so it must not ask for a restart.
    const hardwareGpuCount = (this.cachedHardwareInfo?.gpus ?? []).filter(
      (g) => g.kind !== 'software'
    ).length;
    const powerPreferenceChanged =
      hardwareGpuCount > 1 && applied.gpuPowerPreference !== next.gpuPowerPreference;
    return (
      powerPreferenceChanged ||
      applied.desktopGraphicsApi !== next.desktopGraphicsApi ||
      Boolean(applied.engineSoftwareAdapter) !== Boolean(next.engineSoftwareAdapter) ||
      (applied.webkitDmabuf ?? 'auto') !== (next.webkitDmabuf ?? 'auto')
    );
  }

  public async detectHardwareInfo(forceRefresh = false): Promise<SystemHardwareInfo> {
    if (this.cachedHardwareInfo && !forceRefresh) {
      return this.cachedHardwareInfo;
    }

    const compositorRendererName = this.compositorHooks?.getTelemetry()?.rendererName;

    if (isTauriEnvironment()) {
      try {
        const invoke = await this.getInvoke();
        const native = await invoke<{
          totalRamMb: number;
          availableRamMb: number;
          cpuLogicalCores: number;
          osPlatform: string;
          gpus: GpuAdapterInfo[];
          scratchDiskPath: string;
          scratchDiskFreeMb: number;
          scratchDiskTotalMb: number;
          scratchDiskUsedBytes: number;
          undoCacheUsedBytes: number;
          activeCpuWorkerThreads: number;
          startupConfig: StartupPerformanceConfig;
        }>('get_system_hardware_info');

        if (!this.lastAppliedStartupConfig && native.startupConfig) {
          this.lastAppliedStartupConfig = { ...native.startupConfig };
        }

        // On Windows desktop (native DX12 engine) or whenever Rust reports OS GPU adapters,
        // avoid spinning up a WebGL2/ANGLE context in WebView2 on startup (+80-200 MiB GPU process RAM).
        const hasNativeGpus = Array.isArray(native.gpus) && native.gpus.length > 0;
        const isWin = isWindowsPlatform(native.osPlatform);
        const skipWebGlProbe = isWin || hasNativeGpus;
        const activeWebGl = skipWebGlProbe
          ? deriveDesktopGpuInfo(native.gpus, compositorRendererName, native.osPlatform)
          : probeWebGlRenderer(this.config.gpuPowerPreference);

        const gpus: GpuAdapterInfo[] = hasNativeGpus
          ? native.gpus
          : activeWebGl.available
            ? [
                {
                  id: skipWebGlProbe ? (isWin ? 'dx12-active' : 'native-gpu-active') : 'webgl-active',
                  name: activeWebGl.renderer,
                  vendor: activeWebGl.vendor,
                  vramMb: 0,
                  kind: 'unknown',
                  isPrimary: true,
                },
              ]
            : [];

        const info: SystemHardwareInfo = {
          totalRamMb: native.totalRamMb || 8192,
          availableRamMb: native.availableRamMb || 4096,
          cpuLogicalCores: native.cpuLogicalCores || 4,
          osPlatform: native.osPlatform || 'desktop',
          isDesktop: true,
          gpus,
          activeWebGl,
          scratchDiskPath: native.scratchDiskPath || '',
          scratchDiskFreeMb: native.scratchDiskFreeMb || 0,
          scratchDiskTotalMb: native.scratchDiskTotalMb || 0,
          scratchDiskUsedBytes: native.scratchDiskUsedBytes || 0,
          undoCacheUsedBytes: native.undoCacheUsedBytes || 0,
          activeCpuWorkerThreads: native.activeCpuWorkerThreads || 0,
          startupConfig: native.startupConfig || {
            gpuPowerPreference: this.config.gpuPowerPreference,
            desktopGraphicsApi: this.config.desktopGraphicsApi,
            scratchDiskPath: this.config.scratchDiskPath,
            scratchDiskCompression: this.config.scratchDiskCompression,
            cpuWorkerThreads: this.config.cpuWorkerThreads,
          },
        };
        this.cachedHardwareInfo = info;
        return info;
      } catch (err) {
        console.warn('[PerformanceManager] Failed to query native hardware info:', err);
      }
    }

    // Web / Browser fallback telemetry (avoid eager WebGL2 probe if running inside Windows Tauri)
    const activeWebGl =
      isTauriEnvironment() && isWindowsPlatform()
        ? deriveDesktopGpuInfo([], compositorRendererName)
        : probeWebGlRenderer(this.config.gpuPowerPreference);
    const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }) : null;
    const deviceMemGb = typeof nav?.deviceMemory === 'number' && nav.deviceMemory > 0 ? nav.deviceMemory : 8;
    const totalRamMb = Math.round(deviceMemGb * 1024);
    const cores = typeof nav?.hardwareConcurrency === 'number' && nav.hardwareConcurrency > 0 ? nav.hardwareConcurrency : 4;

    const webGpus: GpuAdapterInfo[] = activeWebGl.available
      ? [
          {
            id: 'webgl-primary',
            name: activeWebGl.renderer,
            vendor: activeWebGl.vendor,
            vramMb: 0,
            kind: 'unknown',
            isPrimary: true,
          },
        ]
      : [];

    const webInfo: SystemHardwareInfo = {
      totalRamMb,
      availableRamMb: Math.round(totalRamMb * 0.65),
      cpuLogicalCores: cores,
      osPlatform: 'web',
      isDesktop: false,
      gpus: webGpus,
      activeWebGl,
      scratchDiskPath: 'Browser In-Memory (IndexedDB / LZ4)',
      scratchDiskFreeMb: 0,
      scratchDiskTotalMb: 0,
      scratchDiskUsedBytes: 0,
      undoCacheUsedBytes: 0,
      activeCpuWorkerThreads: 0,
      startupConfig: {
        gpuPowerPreference: this.config.gpuPowerPreference,
        desktopGraphicsApi: this.config.desktopGraphicsApi,
        scratchDiskPath: '',
        scratchDiskCompression: this.config.scratchDiskCompression,
        cpuWorkerThreads: this.config.cpuWorkerThreads,
      },
    };
    this.cachedHardwareInfo = webInfo;
    return webInfo;
  }

  public async syncDesktopBackendConfig(
    settings: AppSettings
  ): Promise<{ ok: boolean; info?: SystemHardwareInfo; error?: string }> {
    if (!isTauriEnvironment()) {
      return { ok: true };
    }
    try {
      const invoke = await this.getInvoke();
      const payload = buildStartupPerformanceConfig(settings);
      const native = await invoke<{
        totalRamMb: number;
        availableRamMb: number;
        cpuLogicalCores: number;
        osPlatform: string;
        gpus: GpuAdapterInfo[];
        scratchDiskPath: string;
        scratchDiskFreeMb: number;
        scratchDiskTotalMb: number;
        scratchDiskUsedBytes: number;
        undoCacheUsedBytes: number;
        activeCpuWorkerThreads: number;
        startupConfig: StartupPerformanceConfig;
      }>('apply_performance_config', { config: payload });

      const hasNativeGpus = Array.isArray(native.gpus) && native.gpus.length > 0;
      const skipWebGlProbe = isWindowsPlatform(native.osPlatform) || hasNativeGpus;
      const activeWebGl = skipWebGlProbe
        ? deriveDesktopGpuInfo(
            native.gpus,
            this.compositorHooks?.getTelemetry()?.rendererName,
            native.osPlatform
          )
        : (this.cachedHardwareInfo?.activeWebGl ?? probeWebGlRenderer(settings.gpuPowerPreference));
      const info: SystemHardwareInfo = {
        ...native,
        isDesktop: true,
        activeWebGl,
      };
      this.cachedHardwareInfo = info;
      return { ok: true, info };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async getMemoryTelemetry(): Promise<LiveMemoryTelemetry> {
    let nativeStats: {
      ramTotalBytes: number;
      ramBudgetBytes: number;
      vramUsedBytes: number;
      vramSlotsUsed: number;
      vramSlotsCapacity: number;
      historyEntryCount?: number;
    } | null = null;
    if (this.memoryHooks?.refreshNativeMemoryStats) {
      try {
        nativeStats = await this.memoryHooks.refreshNativeMemoryStats();
      } catch {
        // Ignore transient native stats errors
      }
    }

    const activeTileBytes = nativeStats?.ramTotalBytes ?? this.memoryHooks?.getActiveTileBytes() ?? 0;
    const tileBudgetBytes =
      (nativeStats && nativeStats.ramBudgetBytes > 0 ? nativeStats.ramBudgetBytes : null) ??
      this.memoryHooks?.getTileBudgetBytes() ??
      this.config.tileMemoryBudgetMb * 1024 * 1024;
    const undoStats = this.memoryHooks?.getUndoStats() ?? {
      ramSteps: 0,
      diskSteps: 0,
      compressedRamBytes: 0,
    };

    let scratchDiskUsedBytes = this.cachedHardwareInfo?.scratchDiskUsedBytes ?? 0;
    let undoDiskUsedBytes = this.cachedHardwareInfo?.undoCacheUsedBytes ?? 0;

    if (isTauriEnvironment()) {
      try {
        const invoke = await this.getInvoke();
        const usage = await invoke<{
          scratchDiskUsedBytes: number;
          undoCacheUsedBytes: number;
          scratchDiskFreeMb: number;
          scratchDiskTotalMb: number;
          scratchDiskPath: string;
        }>('get_scratch_disk_usage');
        scratchDiskUsedBytes = usage.scratchDiskUsedBytes;
        undoDiskUsedBytes = usage.undoCacheUsedBytes;
        if (this.cachedHardwareInfo) {
          this.cachedHardwareInfo = {
            ...this.cachedHardwareInfo,
            scratchDiskPath: usage.scratchDiskPath,
            scratchDiskFreeMb: usage.scratchDiskFreeMb,
            scratchDiskTotalMb: usage.scratchDiskTotalMb,
            scratchDiskUsedBytes: usage.scratchDiskUsedBytes,
            undoCacheUsedBytes: usage.undoCacheUsedBytes,
          };
        }
      } catch {
        // Ignore transient telemetry errors
      }
    }

    const perfMem =
      typeof performance !== 'undefined'
        ? (performance as Performance & {
            memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number };
          }).memory
        : undefined;

    const poolPreset = this.config.gpuTexturePoolPreset;
    const poolSpec =
      (poolPreset && GPU_TEXTURE_POOL_CONFIGS[poolPreset]) || GPU_TEXTURE_POOL_CONFIGS.high;

    const compositor: CompositorTelemetry = this.compositorHooks?.getTelemetry() ?? {
      backend: nativeStats
        ? 'dx12'
        : this.config.renderBackend === 'canvas2d'
          ? 'canvas2d'
          : 'webgl2',
      rendererName: nativeStats
        ? nativeEngineGenericName()
        : this.config.renderBackend === 'canvas2d'
          ? 'Canvas 2D (CPU)'
          : this.cachedHardwareInfo?.activeWebGl?.renderer || 'WebGL2',
      arrayPoolUsed: nativeStats?.vramSlotsUsed ?? 0,
      arrayPoolCapacity: nativeStats?.vramSlotsCapacity || poolSpec.arrayLayers,
      texture2DPoolUsed: 0,
      estimatedVramMb: nativeStats
        ? Math.round((nativeStats.vramUsedBytes / (1024 * 1024)) * 10) / 10
        : 0,
      stackCacheHits: 0,
      stackCacheRebuilds: 0,
    };

    const activeTileMb = Math.round((activeTileBytes / (1024 * 1024)) * 10) / 10;
    const tileBudgetMb = Math.max(1, Math.round(tileBudgetBytes / (1024 * 1024)));

    return {
      activeTileMb,
      tileBudgetMb,
      tilePercent: Math.min(100, Math.round((activeTileMb / tileBudgetMb) * 100)),
      ramUndoSteps:
        typeof nativeStats?.historyEntryCount === 'number'
          ? nativeStats.historyEntryCount
          : undoStats.ramSteps,
      diskUndoSteps: undoStats.diskSteps,
      compressedRamUndoMb: Math.round((undoStats.compressedRamBytes / (1024 * 1024)) * 10) / 10,
      scratchDiskUsedMb: Math.round((scratchDiskUsedBytes / (1024 * 1024)) * 10) / 10,
      undoDiskUsedMb: Math.round((undoDiskUsedBytes / (1024 * 1024)) * 10) / 10,
      jsHeapUsedMb: perfMem ? Math.round((perfMem.usedJSHeapSize / (1024 * 1024)) * 10) / 10 : null,
      jsHeapLimitMb: perfMem ? Math.round((perfMem.jsHeapSizeLimit / (1024 * 1024)) * 10) / 10 : null,
      compositor,
    };
  }

  public async purgeMemory(scope: PurgeScope = 'all'): Promise<PurgeResult> {
    let freedTileBytes = 0;
    let offloadedUndoSteps = 0;
    let flushedGpuTextures = false;
    let freedScratchBytes = 0;

    let gpuFlushedByTilePurge = false;
    if ((scope === 'tiles' || scope === 'all') && this.memoryHooks) {
      const outcome = await this.memoryHooks.purgeTiles();
      if (typeof outcome === 'number') {
        freedTileBytes = outcome;
      } else {
        freedTileBytes = outcome.freedBytes;
        gpuFlushedByTilePurge = outcome.flushedGpu;
      }
    }

    if ((scope === 'undo' || scope === 'all') && this.memoryHooks) {
      offloadedUndoSteps = await this.memoryHooks.purgeUndo();
    }

    if (scope === 'gpu' || scope === 'all') {
      // One flush only: each flush evicts every resident GPU tile, and the next frames re-upload
      // the visible ones. The native tile purge already flushed when it ran.
      if (gpuFlushedByTilePurge) {
        flushedGpuTextures = true;
      } else if (this.compositorHooks) {
        this.compositorHooks.flushGpuCaches();
        flushedGpuTextures = true;
      } else if (this.memoryHooks?.flushBrushGpuCaches) {
        this.memoryHooks.flushBrushGpuCaches();
        flushedGpuTextures = true;
      }
    }

    if ((scope === 'scratch' || scope === 'all') && isTauriEnvironment()) {
      try {
        const invoke = await this.getInvoke();
        const activeSessionIds = this.memoryHooks?.getActiveSessionIds() ?? [];
        freedScratchBytes = await invoke<number>('purge_unused_scratch_files', {
          activeSessionIds,
        });
      } catch (err) {
        console.warn('[PerformanceManager] Failed to purge unused scratch files:', err);
      }
    }

    if (scope === 'tiles' || scope === 'gpu' || scope === 'all') {
      this.purgeListeners.forEach((listener) => listener());
    }

    return {
      freedTileMb: Math.round((freedTileBytes / (1024 * 1024)) * 10) / 10,
      offloadedUndoSteps,
      flushedGpuTextures,
      freedScratchDiskMb: Math.round((freedScratchBytes / (1024 * 1024)) * 10) / 10,
    };
  }
}

export const performanceManager = new PerformanceManager();
