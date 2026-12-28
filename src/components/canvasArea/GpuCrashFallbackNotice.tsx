import React, { useEffect, useState } from 'react';
import { Cpu, RotateCw, X } from 'lucide-react';
import {
  getNativeEngineStatus,
  isTauriDesktopRuntime,
  NativeEngineStatus,
  retryNativeEngineGpu,
  subscribeNativeEngineReady,
} from '../../utils/nativeEngineBridge';
import { t } from '../../i18n';

/** Set once the user closes the notice; cleared when the CPU fallback is no longer active. */
export const GPU_CRASH_NOTICE_DISMISSED_KEY = 'ink.gpuCrashFallbackNoticeDismissed';

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(GPU_CRASH_NOTICE_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(value: boolean): void {
  try {
    if (value) window.localStorage.setItem(GPU_CRASH_NOTICE_DISMISSED_KEY, '1');
    else window.localStorage.removeItem(GPU_CRASH_NOTICE_DISMISSED_KEY);
  } catch {
    // Storage may be unavailable; the notice then shows again next launch.
  }
}

/** True when the engine runs on the CPU renderer because an earlier launch crashed in DX12. */
export function isGpuCrashFallback(status: NativeEngineStatus | null | undefined): boolean {
  return Boolean(status?.active && status.gpuCrashFallback);
}

/**
 * Small, non-blocking notice: the previous launch closed while the graphics card was starting,
 * so this launch draws the canvas on the CPU. Offers to try the graphics card again.
 */
export const GpuCrashFallbackNotice: React.FC = () => {
  const isDesktop = isTauriDesktopRuntime();
  const [status, setStatus] = useState<NativeEngineStatus | null>(null);
  const [dismissed, setDismissed] = useState<boolean>(() => readDismissed());
  const [isRestarting, setIsRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isDesktop) return;
    let cancelled = false;
    const apply = (next: NativeEngineStatus | null) => {
      if (cancelled || !next) return;
      setStatus(next);
      // A later crash should show the notice again, even if an older one was dismissed.
      if (next.active && !next.gpuCrashFallback) writeDismissed(false);
    };
    void getNativeEngineStatus().then(apply);
    const unsub = subscribeNativeEngineReady(apply);
    return () => {
      cancelled = true;
      unsub();
    };
  }, [isDesktop]);

  if (!isDesktop || dismissed || !isGpuCrashFallback(status)) return null;

  const handleDismiss = () => {
    writeDismissed(true);
    setDismissed(true);
  };

  const handleRetryGpu = async () => {
    setIsRestarting(true);
    setError(null);
    const retryError = await retryNativeEngineGpu();
    if (retryError) {
      setIsRestarting(false);
      setError(retryError);
      return;
    }
    writeDismissed(false);
    try {
      const { relaunch } = await import('@tauri-apps/plugin-process');
      await relaunch();
    } catch (err) {
      setIsRestarting(false);
      setError(
        err instanceof Error
          ? err.message
          : t('Please restart Ink Studio to use the graphics card again.')
      );
    }
  };

  return (
    <div
      data-testid="gpu-crash-fallback-notice"
      data-native-occluder="true"
      className="absolute bottom-4 right-4 z-30 max-w-sm pointer-events-auto"
    >
      <div className="rounded-ui-lg bg-ui-panel/95 border border-ui-warning/50 shadow-xl p-4 space-y-3 text-ui-primary">
        <div className="flex items-start gap-3">
          <div className="p-1.5 rounded-ui-md bg-ui-warning/15 border border-ui-warning/35 shrink-0">
            <Cpu className="w-4 h-4 text-ui-warning" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-xs font-semibold text-ui-primary">
              {t('Canvas is running in CPU Compatibility Mode')}
            </h2>
            <p className="text-[11px] text-ui-secondary leading-relaxed">
              {t(
                'Ink Studio closed unexpectedly while starting your graphics card last time, so the canvas is now drawn on the processor. Many brushes will look like plain stamps: bristles, paper grain, wet edges, color mixing, dual brushes and ribbons do not work in this mode. Try the graphics card again to get them back.'
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={handleDismiss}
            aria-label={t('Close')}
            className="p-1 rounded-ui-sm text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {error && (
          <div className="text-[11px] text-ui-warning bg-ui-warning/10 border border-ui-warning/30 rounded-ui-sm px-3 py-2 break-words">
            {error}
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="button"
            disabled={isRestarting}
            onClick={() => void handleRetryGpu()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default text-xs text-ui-primary cursor-pointer disabled:opacity-50 transition-colors"
          >
            <RotateCw className={`w-3.5 h-3.5 ${isRestarting ? 'animate-spin' : ''}`} />
            <span>
              {isRestarting ? t('Restarting...') : t('Try Graphics Card Again & Restart')}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
