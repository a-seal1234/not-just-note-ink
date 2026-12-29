import { afterEach, describe, expect, it } from 'vitest';
import { getCursorStyle, isFirefoxBrowser, type CursorStyleParams } from '../components/canvasArea/types';

const FIREFOX_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0';
const CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const ORIGINAL_UA = navigator.userAgent;

function stubUA(ua: string) {
  Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
}

const baseParams: CursorStyleParams = {
  isOverCanvas: true,
  isResizingBrush: false,
  heldModifierAction: 'none',
  isZoomDragging: false,
  isRotating: false,
  isRotateModifier: false,
  isPanning: false,
  isSpaceDown: false,
  tool: 'brush',
  // The custom brush cursor (DOM ring) is active in these scenarios; the
  // TASK-214 hover-cursor regression lives in desktopHoverCursor.test.ts.
  customCursorActive: true,
};

describe('Firefox canvas cursor guard', () => {
  afterEach(() => {
    stubUA(ORIGINAL_UA);
  });

  it('detects Firefox but not Chromium', () => {
    stubUA(FIREFOX_UA);
    expect(isFirefoxBrowser()).toBe(true);
    stubUA(CHROME_UA);
    expect(isFirefoxBrowser()).toBe(false);
  });

  it('hides the OS cursor over the canvas on Chromium (engine draws the ring)', () => {
    stubUA(CHROME_UA);
    expect(getCursorStyle({ ...baseParams }).cursor).toBe('none');
  });

  it('keeps the OS cursor visible on Firefox (engine present is broken there)', () => {
    stubUA(FIREFOX_UA);
    expect(getCursorStyle({ ...baseParams }).cursor).toBe('default');
  });
});