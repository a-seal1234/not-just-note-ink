/**
 * D4.3 — Poster Capture Bridge unit tests.
 */
import { describe, it, expect } from 'vitest';
import { injectPosterBridge, POSTER_BRIDGE_SCRIPT } from '../posterCapture';

describe('posterCapture bridge', () => {
  it('injects bridge script before </body>', () => {
    const html = '<html><body><div>hello</div></body></html>';
    const result = injectPosterBridge(html);
    expect(result).toContain('capture-poster');
    expect(result.indexOf('capture-poster')).toBeLessThan(result.indexOf('</body>'));
  });

  it('appends bridge when no </body> exists', () => {
    const html = '<div>no body tag</div>';
    const result = injectPosterBridge(html);
    expect(result).toContain('capture-poster');
    expect(result.startsWith(html)).toBe(true);
  });

  it('bridge script listens for capture-poster messages', () => {
    expect(POSTER_BRIDGE_SCRIPT).toContain("msg.type !== 'capture-poster'");
    expect(POSTER_BRIDGE_SCRIPT).toContain('capture-poster-result');
    expect(POSTER_BRIDGE_SCRIPT).toContain('canvas.toBlob');
    expect(POSTER_BRIDGE_SCRIPT).toContain('XMLSerializer');
    expect(POSTER_BRIDGE_SCRIPT).toContain('foreignObject');
  });

  it('bridge script posts result with requestId correlation', () => {
    expect(POSTER_BRIDGE_SCRIPT).toContain('requestId: requestId');
    expect(POSTER_BRIDGE_SCRIPT).toContain("parent.postMessage");
  });
});
