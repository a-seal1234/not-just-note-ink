import { describe, it, expect, beforeEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AppSettings,
  DEFAULT_APP_SETTINGS,
  loadAppSettings,
  saveAppSettings,
} from '../../types/settings';
import { PerformanceSettingsTab } from '../../components/PerformanceSettingsTab';
import {
  GPU_TEXTURE_POOL_CONFIGS,
  buildPerformancePreset,
  computeAdobeMemoryLimits,
  computeRecommendedSettings,
  computeCompactRamBudgetMb,
  memoryMbToPercent,
  memoryPercentToMb,
  nativeAdapterHintFromStatus,
  performanceManager,
  resolveEffectiveDpr,
} from '../performanceManager';
import { DocumentStore } from '../documentStore';

describe('Performance & Optimization System', () => {
  beforeEach(() => {
    const storage: Record<string, string> = {};
    (globalThis as any).localStorage = {
      getItem: (k: string) => storage[k] || null,
      setItem: (k: string, v: string) => {
        storage[k] = String(v);
      },
      removeItem: (k: string) => {
        delete storage[k];
      },
      clear: () => {
        Object.keys(storage).forEach((k) => delete storage[k]);
      },
    };
    performanceManager.applySettings(DEFAULT_APP_SETTINGS);
  });

  it('sanitizes and persists all new performance settings cleanly across legacy & corrupt storage', () => {
    const defaults = loadAppSettings();
    expect(defaults.renderBackend).toBe('auto');
    expect(defaults.gpuPowerPreference).toBe('high-performance');
    expect(defaults.desktopGraphicsApi).toBe('auto');
    expect(defaults.gpuBrushAcceleration).toBe(true);
    expect(defaults.gpuTexturePoolPreset).toBe('balanced');
    expect(defaults.layerStackCaching).toBe(true);
    expect(defaults.viewportResolutionScale).toBe('capped-2x');
    expect(defaults.canvasFilteringQuality).toBe('auto');
    expect(defaults.memoryAllocationPercent).toBe(25);
    expect(defaults.undoRamSteps).toBe(15);
    expect(defaults.offloadInactiveTabs).toBe(true);
    expect(defaults.scratchDiskCompression).toBe('lz4');
    expect(defaults.cpuWorkerThreads).toBe(0);
    expect(defaults.useNativeRustAcceleration).toBe(true);
    expect(defaults.preview3DMaxResolution).toBe(1920);
    expect(defaults.preview3DAntialias).toBe(true);

    // Corrupt values fall back safely
    localStorage.setItem(
      'ink_studio_app_settings',
      JSON.stringify({
        renderBackend: 'invalid-backend',
        gpuPowerPreference: 'turbo',
        desktopGraphicsApi: 'metal99',
        gpuTexturePoolPreset: 'massive',
        viewportResolutionScale: '8x',
        canvasFilteringQuality: 'blurry',
        scratchDiskCompression: 'bzip',
        tileMemoryBudgetMb: 999999,
        memoryAllocationPercent: 5,
        maxHistorySteps: 5000,
        undoRamSteps: 1,
        cpuWorkerThreads: -3,
        preview3DMaxResolution: 9999,
      })
    );
    const sanitized = loadAppSettings();
    expect(sanitized.renderBackend).toBe('auto');
    expect(sanitized.gpuPowerPreference).toBe('high-performance');
    expect(sanitized.desktopGraphicsApi).toBe('auto');
    expect(sanitized.gpuTexturePoolPreset).toBe('balanced');
    expect(sanitized.viewportResolutionScale).toBe('capped-2x');
    expect(sanitized.canvasFilteringQuality).toBe('auto');
    expect(sanitized.scratchDiskCompression).toBe('lz4');
    expect(sanitized.tileMemoryBudgetMb).toBe(1024);
    expect(sanitized.memoryAllocationPercent).toBe(20);
    expect(sanitized.maxHistorySteps).toBe(200);
    expect(sanitized.undoRamSteps).toBe(4);
    expect(sanitized.cpuWorkerThreads).toBe(0);
    expect(sanitized.preview3DMaxResolution).toBe(1920);

    // Valid high-RAM workstation settings round-trip cleanly
    saveAppSettings({
      ...DEFAULT_APP_SETTINGS,
      tileMemoryBudgetMb: 16384,
      memoryAllocationPercent: 65,
      maxHistorySteps: 150,
      undoRamSteps: 30,
      renderBackend: 'canvas2d',
      gpuPowerPreference: 'low-power',
      desktopGraphicsApi: 'vulkan',
      gpuTexturePoolPreset: 'ultra',
      viewportResolutionScale: '1x',
      canvasFilteringQuality: 'pixelated',
      scratchDiskCompression: 'none',
      cpuWorkerThreads: 8,
      preview3DMaxResolution: 2560,
      preview3DAntialias: false,
    });

    const loaded = loadAppSettings();
    expect(loaded.tileMemoryBudgetMb).toBe(16384);
    expect(loaded.memoryAllocationPercent).toBe(65);
    expect(loaded.maxHistorySteps).toBe(150);
    expect(loaded.undoRamSteps).toBe(30);
    expect(loaded.renderBackend).toBe('canvas2d');
    expect(loaded.gpuPowerPreference).toBe('low-power');
    expect(loaded.desktopGraphicsApi).toBe('vulkan');
    expect(loaded.gpuTexturePoolPreset).toBe('ultra');
    expect(loaded.viewportResolutionScale).toBe('1x');
    expect(loaded.canvasFilteringQuality).toBe('pixelated');
    expect(loaded.scratchDiskCompression).toBe('none');
    expect(loaded.cpuWorkerThreads).toBe(8);
    expect(loaded.preview3DMaxResolution).toBe(2560);
    expect(loaded.preview3DAntialias).toBe(false);

    // Legacy software mode (canvas2d + interface 'warp') keeps the canvas on WARP but gives the
    // interface its GPU back; the legacy 'webgl2' backend becomes 'auto'.
    saveAppSettings({
      ...DEFAULT_APP_SETTINGS,
      renderBackend: 'canvas2d',
      desktopGraphicsApi: 'warp',
    });
    const migrated = loadAppSettings();
    expect(migrated.renderBackend).toBe('canvas2d');
    expect(migrated.desktopGraphicsApi).toBe('auto');
    saveAppSettings({ ...DEFAULT_APP_SETTINGS, renderBackend: 'webgl2' });
    expect(loadAppSettings().renderBackend).toBe('auto');
  });

  it('computes Adobe-style memory limits and converts cleanly between % and MB', () => {
    const limits16g = computeAdobeMemoryLimits(16384);
    expect(limits16g.minMb).toBe(256);
    expect(limits16g.idealMinMb).toBe(3200); // floor(16384 * 0.2 / 128) * 128
    expect(limits16g.idealMaxMb).toBe(6528); // floor(16384 * 0.4 / 128) * 128
    expect(limits16g.warnAboveMb).toBe(11392); // floor(16384 * 0.7 / 128) * 128
    expect(limits16g.maxMb).toBe(13824); // floor(16384 * 0.85 / 128) * 128

    // Auto budget: a quarter of RAM, 1-4 GB (512 MB floor under 4 GB)
    expect(computeCompactRamBudgetMb(2048)).toBe(512);
    expect(computeCompactRamBudgetMb(4096)).toBe(1024);
    expect(computeCompactRamBudgetMb(8192)).toBe(2048);
    expect(computeCompactRamBudgetMb(16384)).toBe(4096);
    expect(computeCompactRamBudgetMb(65536)).toBe(4096);

    const mbAt60 = memoryPercentToMb(60, 16384);
    expect(mbAt60 % 128).toBe(0);
    expect(memoryMbToPercent(mbAt60, 16384)).toBe(60);

    // 64GB workstation clamps safely at 32GB ceiling
    const limits64g = computeAdobeMemoryLimits(65536);
    expect(limits64g.maxMb).toBe(32768);
  });

  it('resolves viewport HiDPI resolution scaling modes accurately', () => {
    expect(resolveEffectiveDpr(2.5, 'native')).toBe(2.5);
    expect(resolveEffectiveDpr(2.5, 'capped-2x')).toBe(2);
    expect(resolveEffectiveDpr(1.5, 'capped-2x')).toBe(1.5);
    expect(resolveEffectiveDpr(2.0, '1x')).toBe(1);
    expect(resolveEffectiveDpr(2.0, '0.75x')).toBe(0.75);
  });

  it('generates calibrated optimization presets for battery, balanced, maximum, and compatibility', () => {
    const battery = buildPerformancePreset('battery', 16384);
    expect(battery.gpuPowerPreference).toBe('low-power');
    expect(battery.gpuTexturePoolPreset).toBe('low');
    expect(battery.viewportResolutionScale).toBe('1x');
    expect(battery.memoryAllocationPercent).toBe(25);
    expect(battery.renderBackend).toBe('auto');
    expect(battery.desktopGraphicsApi).toBe('auto');

    const max = buildPerformancePreset('maximum', 32768);
    expect(max.renderBackend).toBe('auto');
    expect(max.desktopGraphicsApi).toBe('auto');
    expect(max.gpuPowerPreference).toBe('high-performance');
    expect(max.gpuTexturePoolPreset).toBe('ultra');
    expect(max.viewportResolutionScale).toBe('native');

    const compat = buildPerformancePreset('compatibility', 8192);
    expect(compat.renderBackend).toBe('canvas2d');
    expect(compat.gpuBrushAcceleration).toBe(false);
    // The 3-slice stack cache saves the most work on a CPU rasterizer
    expect(compat.layerStackCaching).toBe(true);
    // CPU Safe moves only the canvas engine; it leaves the interface API alone
    expect(compat.desktopGraphicsApi).toBeUndefined();
  });

  it('DocumentStore and performanceManager purge tiles, undo steps, and GPU caches', async () => {
    const store = new DocumentStore();
    store.getOrCreateSession('doc-a');
    store.getOrCreateSession('doc-b');
    store.setActiveDocument('doc-b');

    let gpuFlushed = false;
    performanceManager.registerCompositorHooks({
      getTelemetry: () => ({
        backend: 'dx12',
        rendererName: 'Mock RTX DX12',
        arrayPoolUsed: 12,
        arrayPoolCapacity: GPU_TEXTURE_POOL_CONFIGS.high.arrayLayers,
        texture2DPoolUsed: 0,
        estimatedVramMb: 128,
        stackCacheHits: 42,
        stackCacheRebuilds: 2,
      }),
      flushGpuCaches: () => {
        gpuFlushed = true;
      },
    });
    performanceManager.registerMemoryHooks({
      getActiveTileBytes: () => 0,
      getTileBudgetBytes: () => 64 * 1024 * 1024,
      getUndoStats: () => store.getUndoMemoryStats(),
      getActiveSessionIds: () => store.getActiveSessionIds(),
      purgeTiles: () => store.purgeTileMemory(),
      purgeUndo: () => store.purgeUndoMemory(),
    });

    const beforeTelemetry = await performanceManager.getMemoryTelemetry();
    expect(beforeTelemetry.compositor.rendererName).toBe('Mock RTX DX12');
    expect(beforeTelemetry.tileBudgetMb).toBe(64);

    const purgeRes = await performanceManager.purgeMemory('all');
    expect(purgeRes.flushedGpuTextures).toBe(true);
    expect(gpuFlushed).toBe(true);

    performanceManager.registerCompositorHooks(null);
    performanceManager.registerMemoryHooks(null);
    await store.clearAllSessions();
  });

  it('reports real freed bytes, real undo count, and flushes the GPU pool only once', async () => {
    let flushes = 0;
    performanceManager.registerCompositorHooks({
      getTelemetry: () => ({
        backend: 'dx12',
        rendererName: 'Mock DX12',
        arrayPoolUsed: 0,
        arrayPoolCapacity: 0,
        texture2DPoolUsed: 0,
        estimatedVramMb: 0,
        stackCacheHits: 0,
        stackCacheRebuilds: 0,
      }),
      flushGpuCaches: () => {
        flushes += 1;
      },
    });
    performanceManager.registerMemoryHooks({
      getActiveTileBytes: () => 0,
      getTileBudgetBytes: () => 64 * 1024 * 1024,
      getUndoStats: () => ({ ramSteps: 0, diskSteps: 0, compressedRamBytes: 0 }),
      getActiveSessionIds: () => [],
      // Native purge: frees 48 MB and already drops the GPU tile pool itself
      purgeTiles: async () => ({ freedBytes: 48 * 1024 * 1024, flushedGpu: true }),
      purgeUndo: async () => 0,
      flushBrushGpuCaches: () => {
        flushes += 1;
      },
      refreshNativeMemoryStats: async () => ({
        ramTotalBytes: 10 * 1024 * 1024,
        ramBudgetBytes: 64 * 1024 * 1024,
        vramUsedBytes: 0,
        vramSlotsUsed: 0,
        vramSlotsCapacity: 0,
        historyEntryCount: 37,
      }),
    });

    const telemetry = await performanceManager.getMemoryTelemetry();
    expect(telemetry.ramUndoSteps).toBe(37);

    const all = await performanceManager.purgeMemory('all');
    expect(all.freedTileMb).toBe(48);
    expect(all.flushedGpuTextures).toBe(true);
    expect(flushes).toBe(0);

    const gpuOnly = await performanceManager.purgeMemory('gpu');
    expect(gpuOnly.flushedGpuTextures).toBe(true);
    expect(flushes).toBe(1);

    performanceManager.registerCompositorHooks(null);
    performanceManager.registerMemoryHooks(null);
  });

  it('renders PerformanceSettingsTab safely even with stale/partial pre-HMR settings in desktop and web modes', () => {
    const staleLegacySettings = {
      themePreset: 'modern',
      modernAccent: 'purple',
      tileMemoryBudgetMb: 1024,
    } as unknown as AppSettings;

    const htmlDesktop = renderToStaticMarkup(
      React.createElement(PerformanceSettingsTab, {
        settings: staleLegacySettings,
        isDesktopTauri: true,
        onUpdateSettings: () => {},
        onShowToast: () => {},
      })
    );
    expect(htmlDesktop).toContain('performance-settings-tab');
    expect(htmlDesktop).toContain('Automatic Settings');
    expect(htmlDesktop).toContain('Memory Usage (Max RAM)');
    expect(htmlDesktop).toContain('Graphics &amp; Rendering');
    expect(htmlDesktop).toContain('Advanced Settings');

    const htmlWeb = renderToStaticMarkup(
      React.createElement(PerformanceSettingsTab, {
        settings: DEFAULT_APP_SETTINGS,
        isDesktopTauri: false,
        onUpdateSettings: () => {},
        onShowToast: () => {},
      })
    );
    expect(htmlWeb).toContain('performance-settings-tab');
    expect(htmlWeb).toContain('Automatic Settings');
    expect(htmlWeb).toContain('Free Memory');
  });

  it('auto-calibrates recommended settings for low-RAM, workstation, and software-only GPUs', () => {
    // 4 GB laptop with integrated GPU
    const lowRam = computeRecommendedSettings({
      totalRamMb: 4096,
      cpuLogicalCores: 4,
      gpus: [{ id: 'g0', name: 'Intel UHD 620', vendor: 'Intel', vramMb: 128, kind: 'integrated', isPrimary: true }],
      activeWebGl: {
        available: true,
        renderer: 'ANGLE (Intel UHD 620)',
        vendor: 'Intel',
        glVersion: 'WebGL 2.0',
        maxTextureSize: 8192,
        maxArrayLayers: 256,
      },
    });
    expect(lowRam.settings.autoOptimizePerformance).toBe(true);
    expect(lowRam.settings.gpuTexturePoolPreset).toBe('low');
    expect(lowRam.settings.viewportResolutionScale).toBe('1x');
    expect(lowRam.settings.tileMemoryBudgetMb).toBe(1024);

    // 32 GB workstation with discrete RTX GPU
    const workstation = computeRecommendedSettings({
      totalRamMb: 32768,
      cpuLogicalCores: 16,
      gpus: [{ id: 'g0', name: 'NVIDIA GeForce RTX 4080', vendor: 'NVIDIA', vramMb: 16384, kind: 'discrete', isPrimary: true }],
      activeWebGl: {
        available: true,
        renderer: 'ANGLE (NVIDIA GeForce RTX 4080)',
        vendor: 'NVIDIA',
        glVersion: 'WebGL 2.0',
        maxTextureSize: 16384,
        maxArrayLayers: 2048,
      },
    });
    expect(workstation.settings.gpuTexturePoolPreset).toBe('ultra');
    expect(workstation.settings.gpuPowerPreference).toBe('high-performance');
    expect(workstation.settings.preview3DMaxResolution).toBe(2560);
    expect(workstation.settings.undoRamSteps).toBe(25);

    // Software-only / no hardware GPU
    const softwareOnly = computeRecommendedSettings({
      totalRamMb: 8192,
      cpuLogicalCores: 4,
      gpus: [{ id: 'g0', name: 'Microsoft Basic Render Driver', vendor: 'Microsoft', vramMb: 0, kind: 'software', isPrimary: true }],
      activeWebGl: {
        available: true,
        renderer: 'Google SwiftShader',
        vendor: 'Google',
        glVersion: 'WebGL 2.0',
        maxTextureSize: 4096,
        maxArrayLayers: 256,
      },
    });
    // Stays 'auto': the engine falls back to WARP by itself and recovers after a driver update
    expect(softwareOnly.settings.renderBackend).toBe('auto');
    expect(softwareOnly.settings.gpuBrushAcceleration).toBe(false);
    expect(softwareOnly.settings.layerStackCaching).toBe(true);
    expect(softwareOnly.settings.gpuTexturePoolPreset).toBe('low');
    expect(softwareOnly.settings.viewportResolutionScale).toBe('1x');
  });

  it('calibrates Auto from the adapter the canvas engine really runs on', () => {
    // Issue #8 class: Haswell iGPU + pre-DX12 GeForce; the engine ended up on WARP
    const hybridOld = {
      totalRamMb: 8192,
      cpuLogicalCores: 4,
      gpus: [
        { id: 'g0', name: 'Intel(R) HD Graphics 4600', vendor: 'Intel', vramMb: 0, kind: 'integrated' as const, isPrimary: true },
        { id: 'g1', name: 'NVIDIA GeForce 820M', vendor: 'NVIDIA', vramMb: 2048, kind: 'discrete' as const, isPrimary: false },
      ],
      activeWebGl: {
        available: true,
        renderer: 'NVIDIA GeForce 820M',
        vendor: 'NVIDIA',
        glVersion: 'DirectX 12 (Native)',
        maxTextureSize: 16384,
        maxArrayLayers: 2048,
      },
    };
    const onWarp = computeRecommendedSettings(
      hybridOld,
      nativeAdapterHintFromStatus({ active: true, adapterName: 'Microsoft Basic Render Driver' })
    );
    expect(onWarp.settings.gpuTexturePoolPreset).toBe('low');
    expect(onWarp.settings.viewportResolutionScale).toBe('1x');
    expect(onWarp.settings.renderBackend).toBe('auto');
    // Same as the Rust default, so no restart banner
    expect(onWarp.settings.gpuPowerPreference).toBe('high-performance');

    // Engine on the Intel iGPU of a hybrid laptop: integrated profile, not the dGPU's pool
    const onIgpu = computeRecommendedSettings(
      {
        ...hybridOld,
        gpus: [
          { id: 'g0', name: 'Intel(R) UHD Graphics 630', vendor: 'Intel', vramMb: 0, kind: 'integrated', isPrimary: true },
          { id: 'g1', name: 'NVIDIA GeForce GTX 1650', vendor: 'NVIDIA', vramMb: 4096, kind: 'discrete', isPrimary: false },
        ],
      },
      nativeAdapterHintFromStatus({ active: true, adapterName: 'Intel(R) UHD Graphics 630' })
    );
    expect(onIgpu.settings.gpuTexturePoolPreset).toBe('low');
    expect(onIgpu.settings.viewportResolutionScale).toBe('1x');

    // Dedicated GPU: VRAM pool from the card's real VRAM
    const dgpu = (vramMb: number) =>
      computeRecommendedSettings({
        ...hybridOld,
        totalRamMb: 16384,
        gpus: [{ id: 'g1', name: 'NVIDIA GeForce GTX', vendor: 'NVIDIA', vramMb, kind: 'discrete', isPrimary: true }],
      }).settings.gpuTexturePoolPreset;
    expect(dgpu(1024)).toBe('low');
    expect(dgpu(2048)).toBe('balanced');
    expect(dgpu(4096)).toBe('high');
    expect(dgpu(8192)).toBe('ultra');
    expect(dgpu(0)).toBe('high');

    // Apple Silicon: unified memory, so the pool follows the machine's RAM
    const apple = (totalRamMb: number) =>
      computeRecommendedSettings(
        {
          ...hybridOld,
          totalRamMb,
          gpus: [{ id: 'mtl-0', name: 'Apple M2 Max', vendor: 'Apple', vramMb: totalRamMb, kind: 'integrated', isPrimary: true }],
        },
        nativeAdapterHintFromStatus({ active: true, adapterName: 'Apple M2 Max' })
      ).settings.gpuTexturePoolPreset;
    expect(apple(8192)).toBe('low');
    expect(apple(16384)).toBe('high');
    expect(apple(32768)).toBe('ultra');

    // Engine not up yet: no hint
    expect(nativeAdapterHintFromStatus({ active: false, adapterName: '' })).toBeNull();
  });
});
