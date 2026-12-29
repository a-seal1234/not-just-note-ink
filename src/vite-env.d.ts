/// <reference types="vite/client" />

/**
 * Build-time info injected by vite.config.ts via `define` (see src/utils/buildInfo.ts).
 * Absent outside Vite builds/dev (test runners, plain tsc) — consumers must guard
 * with `typeof __APP_BUILD_INFO__ !== 'undefined'`.
 */
declare const __APP_BUILD_INFO__: {
  version: string;
  commitCount: string;
  sha: string;
  channel: 'beta' | 'stable';
  builtAt: string;
};
