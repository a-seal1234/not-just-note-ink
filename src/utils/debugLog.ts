/**
 * Temporary debug log for the GPU vector pass investigation.
 * Ring buffer in memory — no persistence. Export via the "Export Debug Log" button.
 */

const MAX_LOG_LINES = 200;
const ringBuffer: string[] = [];

function pushLog(line: string): void {
  ringBuffer.push(line);
  if (ringBuffer.length > MAX_LOG_LINES) {
    ringBuffer.shift();
  }
}

/** Log a vector mesh sync event. */
export function logVectorMeshSync(message: string, ...args: unknown[]): void {
  const line = `[vectorMeshSync] ${message}${args.length ? ' ' + JSON.stringify(args) : ''}`;
  pushLog(line);
  console.log(line);
}

/** Log a layer type change or creation. */
export function logLayerType(message: string, ...args: unknown[]): void {
  const line = `[layerType] ${message}${args.length ? ' ' + JSON.stringify(args) : ''}`;
  pushLog(line);
  console.log(line);
}

/** Log a WASM/engine event. */
export function logEngine(message: string, ...args: unknown[]): void {
  const line = `[engine] ${message}${args.length ? ' ' + JSON.stringify(args) : ''}`;
  pushLog(line);
  console.log(line);
}

/** Capture console.warn/error into the ring buffer. */
export function installConsoleCapture(): void {
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args: unknown[]) => {
    pushLog(`[WARN] ${args.map(String).join(' ')}`);
    origWarn.apply(console, args);
  };
  console.error = (...args: unknown[]) => {
    pushLog(`[ERROR] ${args.map(String).join(' ')}`);
    origError.apply(console, args);
  };
}

/** Capture WebGPU uncaptured errors. */
export function installWebGPUCapture(): void {
  if (typeof window !== 'undefined') {
    window.addEventListener('uncapturederror', (event) => {
      const error = (event as unknown as { error?: Error }).error;
      pushLog(`[WebGPU] ${error?.message || String(event)}`);
    });
  }
}

/** Get all logged lines as a single string. */
export function getDebugLog(): string {
  return ringBuffer.join('\n');
}

/** Download the debug log as a .txt file. */
export function exportDebugLog(): void {
  const blob = new Blob([getDebugLog()], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ink-debug-log-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.txt`;
  a.click();
  URL.revokeObjectURL(url);
}