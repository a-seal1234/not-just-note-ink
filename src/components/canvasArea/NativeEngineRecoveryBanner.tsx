import React, { useEffect, useState } from 'react';
import { AlertTriangle, Copy, Check, Loader2, RotateCw } from 'lucide-react';
import {
  getNativeEngineCrashMessage,
  getNativeEngineStatus,
  isTauriDesktopRuntime,
  NativeEngineStatus,
  subscribeNativeEngineReady,
} from '../../utils/nativeEngineBridge';
import { performanceManager } from '../../utils/performanceManager';
import { loadAppSettings, saveAppSettings } from '../../types/settings';
import { t } from '../../i18n';
import { isLinuxDesktopApp, isMacDesktopApp, nativeGpuBackendLabel } from '../../utils/nativeGpuApi';

interface NativeEngineRecoveryBannerProps {
  nativeActive: boolean;
  hasOpenDocument: boolean;
}

/**
 * Non-canvas HTML recovery overlay shown ONLY on Tauri desktop when the native Windows DX12
 * graphics engine is still initializing (after splash watchdog) or failed to initialize,
 * preventing a silent blank gray viewport and offering one-click CPU Compatibility Mode.
 */
export const NativeEngineRecoveryBanner: React.FC<NativeEngineRecoveryBannerProps> = ({
  nativeActive,
  hasOpenDocument,
}) => {
  const [status, setStatus] = useState<NativeEngineStatus | null>(null);
  const [isRestarting, setIsRestarting] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [crashMessage, setCrashMessage] = useState<string | null>(() =>
    getNativeEngineCrashMessage()
  );

  const isDesktop = isTauriDesktopRuntime();
  const shouldProbe = isDesktop && hasOpenDocument && !nativeActive;

  useEffect(() => {
    if (!isDesktop || typeof window === 'undefined') return;
    const onCrash = () => setCrashMessage(getNativeEngineCrashMessage());
    window.addEventListener('ink:native-engine-crashed', onCrash);
    return () => window.removeEventListener('ink:native-engine-crashed', onCrash);
  }, [isDesktop]);

  useEffect(() => {
    if (!shouldProbe) {
      setStatus(null);
      return;
    }

    let cancelled = false;
    const pollStatus = async () => {
      const next = await getNativeEngineStatus();
      if (!cancelled && next) {
        setStatus(next);
      }
    };

    void pollStatus();
    const unsubReady = subscribeNativeEngineReady((next) => {
      if (!cancelled) {
        setStatus(next);
      }
    });

    return () => {
      cancelled = true;
      unsubReady();
    };
  }, [shouldProbe]);

  if (!shouldProbe || !status || status.active) {
    return null;
  }

  const isCrash = crashMessage !== null;
  // Windows keeps its DirectX 12 wording; Linux names its Vulkan renderer, macOS its Metal one.
  const isLinux = isLinuxDesktopApp();
  const isMac = isMacDesktopApp();
  const backendLabel = nativeGpuBackendLabel();
  // Already on the CPU renderer (or legacy WARP): switching again would only replay the failure.
  const alreadySoftware = /basic render|warp|software/i.test(status.adapterName || '');

  if (status.initializing && !isCrash) {
    return (
      <div
        data-testid="native-engine-initializing-banner"
        data-native-occluder="true"
        className="absolute inset-0 z-30 flex items-center justify-center pointer-events-none p-6"
      >
        <div className="flex items-center gap-3 px-4 py-3 rounded-ui-md bg-ui-panel/95 border border-ui-default shadow-xl text-ui-primary text-xs">
          <Loader2 className="w-4 h-4 text-ui-accent animate-spin shrink-0" />
          <span>
            {isMac
              ? t('Initializing Metal graphics engine...')
              : isLinux
              ? t('Initializing Vulkan graphics engine...')
              : t('Initializing DirectX 12 graphics engine...')}
          </span>
        </div>
      </div>
    );
  }

  const handleSwitchToCpuAndRestart = async () => {
    setIsRestarting(true);
    setRestartError(null);
    try {
      const current = loadAppSettings();
      const updated = {
        ...current,
        autoOptimizePerformance: false,
        // Moves only the canvas engine to its CPU renderer; the interface keeps its graphics API.
        renderBackend: 'canvas2d' as const,
      };
      saveAppSettings(updated);
      const syncRes = await performanceManager.syncDesktopBackendConfig(updated);
      if (!syncRes.ok) {
        throw new Error(syncRes.error || 'Failed to persist software compatibility config');
      }
      const { relaunch } = await import('@tauri-apps/plugin-process');
      await relaunch();
    } catch (err) {
      setIsRestarting(false);
      setRestartError(
        err instanceof Error
          ? err.message
          : t('Please restart Ink Studio manually to apply CPU Compatibility Mode.')
      );
    }
  };

  const handleRestart = async () => {
    setIsRestarting(true);
    setRestartError(null);
    try {
      const { relaunch } = await import('@tauri-apps/plugin-process');
      await relaunch();
    } catch (err) {
      setIsRestarting(false);
      setRestartError(
        err instanceof Error ? err.message : t('Please restart Ink Studio manually.')
      );
    }
  };

  const handleCopyDiagnostics = async () => {
    const diagText = [
      isCrash
        ? `InkStudio Native ${backendLabel} Render Thread Crash`
        : `InkStudio Native ${backendLabel} Startup Diagnostics`,
      `Active: ${status.active}`,
      `Adapter: ${status.adapterName || 'none'}`,
      `Backend: ${status.backend || backendLabel}`,
      `Composition: ${status.compositionMode || 'unknown'}`,
      isCrash
        ? `Crash: ${crashMessage}`
        : `Error: ${status.initError || 'Unknown initialization failure'}`,
      `Log File: ${status.logPath || 'unavailable'}`,
      `Previous Launch Log: ${status.previousLogPath || 'unavailable'}`,
    ].join('\n');
    try {
      await navigator.clipboard.writeText(diagText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard may be restricted; log path is still visible on screen
    }
  };

  return (
    <div
      data-testid="native-engine-recovery-banner"
      data-native-occluder="true"
      className="absolute inset-0 z-30 flex items-center justify-center p-6 pointer-events-auto"
    >
      <div className="max-w-lg w-full rounded-ui-lg bg-ui-panel border border-ui-warning/50 shadow-2xl p-5 space-y-4 text-ui-primary">
        <div className="flex items-start gap-3">
          <div className="p-2 rounded-ui-md bg-ui-warning/15 border border-ui-warning/35 shrink-0">
            <AlertTriangle className="w-5 h-5 text-ui-warning" />
          </div>
          <div className="min-w-0 space-y-1">
            <h2 className="text-sm font-semibold text-ui-primary">
              {isCrash
                ? t('Graphics Engine Stopped')
                : t('Graphics Engine Failed to Initialize')}
            </h2>
            <p className="text-xs text-ui-secondary leading-relaxed">
              {isMac
                ? isCrash
                  ? t(
                      'The Metal canvas renderer stopped unexpectedly, so the canvas can no longer be drawn on. Save your work if you can, then restart Ink Studio.'
                    )
                  : t(
                      'Ink Studio could not start its Metal canvas renderer. Restart Ink Studio; if it keeps happening, send the copied diagnostics to the developer.'
                    )
                : isCrash && isLinux
                ? t(
                    'The Vulkan canvas renderer stopped unexpectedly, so the canvas can no longer be drawn on. Save your work if you can, then restart Ink Studio. If it keeps happening, CPU Compatibility Mode draws the canvas without the graphics card and avoids GPU driver problems.'
                  )
                : isLinux
                ? t(
                    'Ink Studio could not start its Vulkan canvas renderer on your graphics driver. Switching to CPU Compatibility Mode draws the canvas on the processor instead and avoids GPU driver or overlay conflicts.'
                  )
                : isCrash
                ? t(
                    'The DirectX 12 canvas renderer stopped unexpectedly, so the canvas can no longer be drawn on. Save your work if you can, then restart Ink Studio. If it keeps happening, CPU Compatibility Mode draws the canvas without the graphics card and avoids GPU driver problems.'
                  )
                : t(
                    'Ink Studio could not start its DirectX 12 canvas renderer on your graphics driver. Switching to CPU Compatibility Mode draws the canvas on the processor instead and avoids GPU driver or overlay conflicts.'
                  )}
            </p>
          </div>
        </div>

        <div className="rounded-ui-sm bg-ui-header border border-ui-subtle p-3 space-y-1.5 text-[11px] font-ui-mono">
          <div className="text-ui-warning break-words">
            {isCrash
              ? crashMessage
              : status.initError ||
                (isMac
                  ? t('Metal renderer did not become active.')
                  : isLinux
                  ? t('Vulkan renderer did not become active.')
                  : t('DirectX 12 renderer did not become active.'))}
          </div>
          {status.logPath && (
            <div className="text-ui-muted break-all">
              {t('Diagnostic log')}: {status.logPath}
            </div>
          )}
        </div>

        {restartError && (
          <div className="text-[11px] text-ui-warning bg-ui-warning/10 border border-ui-warning/30 rounded-ui-sm px-3 py-2">
            {restartError}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => void handleCopyDiagnostics()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default text-xs text-ui-primary cursor-pointer transition-colors"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-ui-success" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? t('Copied') : t('Copy Diagnostics')}</span>
          </button>
          {isCrash && (
            <button
              type="button"
              disabled={isRestarting}
              onClick={() => void handleRestart()}
              className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast text-xs font-medium cursor-pointer hover:opacity-90 disabled:opacity-50 transition-opacity"
            >
              <RotateCw className={`w-3.5 h-3.5 ${isRestarting ? 'animate-spin' : ''}`} />
              <span>{isRestarting ? t('Restarting...') : t('Restart Ink Studio')}</span>
            </button>
          )}
          {/* macOS has no CPU renderer to switch to. */}
          {!alreadySoftware && !isMac && (
          <button
            type="button"
            disabled={isRestarting}
            onClick={() => void handleSwitchToCpuAndRestart()}
            className={
              isCrash
                ? 'flex items-center gap-1.5 px-3 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default text-xs text-ui-primary cursor-pointer disabled:opacity-50 transition-colors'
                : 'flex items-center gap-1.5 px-3.5 py-1.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast text-xs font-medium cursor-pointer hover:opacity-90 disabled:opacity-50 transition-opacity'
            }
          >
            <RotateCw className={`w-3.5 h-3.5 ${isRestarting ? 'animate-spin' : ''}`} />
            <span>
              {isRestarting
                ? t('Restarting...')
                : t('Switch to CPU Compatibility Mode & Restart')}
            </span>
          </button>
          )}
        </div>
      </div>
    </div>
  );
};
