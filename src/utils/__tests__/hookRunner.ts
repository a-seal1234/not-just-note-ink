/**
 * Minimal hook runner for the node test environment: React hooks become slot-based stand-ins, so
 * a hook can be called as a function across "renders" with persistent state, memo and effects.
 *
 * Usage: `vi.mock('react', async (orig) => (await import('<path>/hookRunner')).mockReact(await orig()))`
 */
interface EffectSlot {
  deps?: readonly unknown[];
  cleanup?: () => void;
}

let slots: Array<{ v: unknown }> = [];
let index = 0;
let pendingEffects: Array<() => void> = [];

// jsdom lacks requestAnimationFrame; the compositor viewport scheduler needs it.
if (typeof globalThis.requestAnimationFrame !== 'function') {
  globalThis.requestAnimationFrame = (cb: (t: number) => void) =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number;
  globalThis.cancelAnimationFrame = (id: number) => clearTimeout(id);
}

function slot<T>(init: () => T): { v: T } {
  const k = index++;
  slots[k] ??= { v: init() };
  return slots[k] as { v: T };
}

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  return !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));
}

function useMemo<T>(fn: () => T, deps?: readonly unknown[]): T {
  const s = slot<{ deps?: readonly unknown[]; val?: T }>(() => ({}));
  if (depsChanged(s.v.deps, deps)) s.v = { deps, val: fn() };
  return s.v.val as T;
}

const hooks = {
  useState<T>(init: T | (() => T)) {
    const s = slot<T>(() => (typeof init === 'function' ? (init as () => T)() : init));
    const set = (n: T | ((p: T) => T)) => {
      s.v = typeof n === 'function' ? (n as (p: T) => T)(s.v) : n;
    };
    return [s.v, set];
  },
  useRef: <T>(v: T) => slot(() => ({ current: v })).v,
  useMemo,
  useCallback: <T>(fn: T, deps?: readonly unknown[]) => useMemo(() => fn, deps),
  useSyncExternalStore: <T>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
  useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
    const s = slot<EffectSlot>(() => ({}));
    if (!depsChanged(s.v.deps, deps)) return;
    s.v.deps = deps;
    pendingEffects.push(() => {
      s.v.cleanup?.();
      s.v.cleanup = fn() || undefined;
    });
  },
};

export function mockReact(actual: object): object {
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
}

/** Drops all state, as if the component were mounted anew. */
export function resetHooks(): void {
  slots = [];
}

/** Calls the hook once and runs the effects whose dependencies changed. */
export function renderHook<T>(hook: () => T): T {
  index = 0;
  pendingEffects = [];
  const result = hook();
  for (const effect of pendingEffects) effect();
  return result;
}
