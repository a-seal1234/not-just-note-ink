/**
 * Automatic build version badge — string formatting.
 *
 * `__APP_BUILD_INFO__` is injected by vite.config.ts via `define` at build/dev
 * time. Vitest uses the dedicated vitest.config.ts (no define), so these tests
 * also verify the runtime fallback keeps formatting safe outside Vite builds.
 */
import { describe, expect, it } from 'vitest';
import {
  appBuildInfo,
  formatAppVersion,
  formatBuildInfoClipboard,
  type AppBuildInfo,
} from '../buildInfo';

const BETA: AppBuildInfo = {
  version: '2.1.0',
  commitCount: '148',
  sha: 'ce7ff74',
  channel: 'beta',
  builtAt: '2026-12-20T12:00:00.000Z',
};

const STABLE: AppBuildInfo = { ...BETA, channel: 'stable' };

describe('formatAppVersion', () => {
  it('formats beta builds as v<version>-beta.<count> (<sha>)', () => {
    expect(formatAppVersion(BETA)).toBe('v2.1.0-beta.148 (ce7ff74)');
  });

  it('formats stable builds as v<version> (<sha>)', () => {
    expect(formatAppVersion(STABLE)).toBe('v2.1.0 (ce7ff74)');
  });

  it('clipboard payload carries the full build info', () => {
    const text = formatBuildInfoClipboard(BETA);
    expect(text).toContain('not-just-note-ink v2.1.0-beta.148 (ce7ff74)');
    expect(text).toContain('version: 2.1.0');
    expect(text).toContain('channel: beta');
    expect(text).toContain('sha: ce7ff74');
    expect(text).toContain('commitCount: 148');
    expect(text).toContain('builtAt: 2026-12-20T12:00:00.000Z');
  });

  it('falls back safely when __APP_BUILD_INFO__ is not injected (vitest)', () => {
    // No vite `define` under vitest — the runtime guard must produce a usable
    // fallback instead of throwing on the undeclared constant.
    expect(appBuildInfo).toBeTruthy();
    expect(typeof appBuildInfo.version).toBe('string');
    const formatted = formatAppVersion();
    expect(typeof formatted).toBe('string');
    expect(formatted.startsWith('v')).toBe(true);
    expect(formatted.length).toBeGreaterThan(1);
  });
});