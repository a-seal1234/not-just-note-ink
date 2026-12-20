/**
 * Build-time version/commit badge info.
 *
 * `__APP_BUILD_INFO__` is injected by vite.config.ts via `define` at build/dev
 * time: version from package.json, `git rev-list --count HEAD`, short sha,
 * release channel ('beta' for /beta/ bases & non-main branches, else 'stable'),
 * and the ISO build timestamp. The runtime guard keeps the app working when the
 * constant is absent (plain tsc, test runners without the define, etc.).
 */

export interface AppBuildInfo {
  version: string;
  commitCount: string;
  sha: string;
  channel: 'beta' | 'stable';
  builtAt: string;
}

const FALLBACK_BUILD_INFO: AppBuildInfo = {
  version: '0.0.0',
  commitCount: '0',
  sha: 'dev',
  channel: 'stable',
  builtAt: '',
};

export const appBuildInfo: AppBuildInfo =
  typeof __APP_BUILD_INFO__ !== 'undefined' && __APP_BUILD_INFO__ !== null
    ? __APP_BUILD_INFO__
    : FALLBACK_BUILD_INFO;

/** Formats the badge string, e.g. `v2.1.0-beta.148 (ce7ff74)` / `v2.1.0 (ce7ff74)`. */
export function formatAppVersion(info: AppBuildInfo = appBuildInfo): string {
  const base = `v${info.version}`;
  return info.channel === 'beta'
    ? `${base}-beta.${info.commitCount} (${info.sha})`
    : `${base} (${info.sha})`;
}

/** Multi-line payload copied to the clipboard by the WelcomeScreen badge. */
export function formatBuildInfoClipboard(info: AppBuildInfo = appBuildInfo): string {
  return [
    `not-just-note-ink ${formatAppVersion(info)}`,
    `version: ${info.version}`,
    `channel: ${info.channel}`,
    `sha: ${info.sha}`,
    `commitCount: ${info.commitCount}`,
    `builtAt: ${info.builtAt}`,
  ].join('\n');
}