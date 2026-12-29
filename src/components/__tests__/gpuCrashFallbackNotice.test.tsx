import { describe, expect, it } from 'vitest';
import { isGpuCrashFallback } from '../canvasArea/GpuCrashFallbackNotice';
import { ES_COMMON } from '../../i18n/es/common';
import { JA_COMMON } from '../../i18n/ja/common';
import type { NativeEngineStatus } from '../../utils/nativeEngineBridge';

const baseStatus: NativeEngineStatus = {
  active: true,
  initializing: false,
  initError: null,
  adapterName: 'CPU compatibility renderer',
  backend: 'CPU',
  compositionMode: 'DirectComposition (Underlay)',
  logPath: 'C:\\engine.log',
  previousLogPath: 'C:\\engine.prev.log',
  gpuCrashFallback: true,
};

describe('GPU start-up crash fallback notice', () => {
  it('shows only while the engine runs on the CPU after an earlier DX12 crash', () => {
    expect(isGpuCrashFallback(baseStatus)).toBe(true);
    expect(isGpuCrashFallback({ ...baseStatus, gpuCrashFallback: false })).toBe(false);
    expect(isGpuCrashFallback({ ...baseStatus, active: false })).toBe(false);
    expect(isGpuCrashFallback({ ...baseStatus, gpuCrashFallback: undefined })).toBe(false);
    expect(isGpuCrashFallback(null)).toBe(false);
  });

  it('has Spanish and Japanese text for every new string', () => {
    const keys = [
      'Canvas is running in CPU Compatibility Mode',
      'Ink Studio closed unexpectedly while starting your graphics card last time, so the canvas is now drawn on the processor. Many brushes will look like plain stamps: bristles, paper grain, wet edges, color mixing, dual brushes and ribbons do not work in this mode. Try the graphics card again to get them back.',
      'Try Graphics Card Again & Restart',
      'Please restart Ink Studio to use the graphics card again.',
      'Restarting...',
    ];
    for (const key of keys) {
      expect(ES_COMMON[key], key).toBeTruthy();
      expect(JA_COMMON[key], key).toBeTruthy();
    }
  });
});
