import { afterEach, describe, expect, it } from 'vitest';
import { getCursorStyle, type CursorStyleParams } from '../components/canvasArea/types';

/**
 * TASK-214 follow-up regression — desktop mouse hover (`buttons: 0`) over the
 * canvas must never leave the user without a visible cursor.
 *
 * Root cause this pins: on web with the engine running, `nativeCanvasActive`
 * is true, so the DOM brush ring is hidden for native stroke tools
 * (brush/decoration/eraser/select-pen/select-eraser) and the engine-drawn tip
 * only follows PEN hover. A mouse hover therefore had `cursor: none` applied
 * with no custom cursor tracking it — the cursor vanished exactly while moving
 * without pressing. `getCursorStyle` now gates `cursor: none` on
 * `customCursorActive` (the ring actually being active) and falls back to a
 * visible cursor otherwise.
 */

const CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const FIREFOX_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0';
const ORIGINAL_UA = navigator.userAgent;

function stubUA(ua: string) {
  Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
}

const hoverParams: CursorStyleParams = {
  // Desktop mouse hovering over the canvas: pointer is over the interaction
  // surface, nothing pressed (buttons: 0), no modifier/nav state.
  isOverCanvas: true,
  isResizingBrush: false,
  heldModifierAction: 'none',
  isZoomDragging: false,
  isRotating: false,
  isRotateModifier: false,
  isPanning: false,
  isSpaceDown: false,
  tool: 'brush',
  customCursorActive: true,
};

// Tools whose cursor used to be `none` whenever the pointer was over the canvas.
const NONE_TOOLS: CursorStyleParams['tool'][] = [
  'brush',
  'decoration',
  'eraser',
  'select-pen',
  'select-eraser',
  'liquify',
  'retouch',
];

describe('TASK-214 desktop hover cursor (buttons: 0) regression', () => {
  afterEach(() => {
    stubUA(ORIGINAL_UA);
  });

  it('hides the OS cursor only while the custom brush cursor is active', () => {
    stubUA(CHROME_UA);
    expect(getCursorStyle({ ...hoverParams, customCursorActive: true }).cursor).toBe('none');
  });

  it('never returns cursor:none during a mouse hover when the custom cursor is inactive', () => {
    stubUA(CHROME_UA);
    for (const tool of NONE_TOOLS) {
      const style = getCursorStyle({ ...hoverParams, tool, customCursorActive: false });
      expect(style.cursor, `tool=${tool} must keep a visible cursor on hover`).not.toBe('none');
      expect(style.cursor).toBeTruthy();
    }
  });

  it('falls back to a visible crosshair over the canvas for stroke tools', () => {
    stubUA(CHROME_UA);
    for (const tool of ['brush', 'decoration', 'eraser', 'liquify', 'retouch'] as const) {
      expect(getCursorStyle({ ...hoverParams, tool, customCursorActive: false }).cursor).toBe('crosshair');
    }
  });

  it('falls back to a visible cursor for the unfilled paint-bucket tool', () => {
    stubUA(CHROME_UA);
    const style = getCursorStyle({
      ...hoverParams,
      tool: 'fill',
      fillMethod: 'paint-unfilled',
      customCursorActive: false,
    });
    expect(style.cursor).not.toBe('none');
    expect(style.cursor).toBe('crosshair');
  });

  it('keeps the OS cursor visible on Firefox even when the custom cursor is active', () => {
    stubUA(FIREFOX_UA);
    // Firefox keeps its plain default cursor regardless of the custom cursor.
    expect(getCursorStyle({ ...hoverParams, customCursorActive: true }).cursor).toBe('default');
    expect(getCursorStyle({ ...hoverParams, customCursorActive: false }).cursor).toBe('default');
  });

  it('does not regress the viewport-level (outside interaction surface) style', () => {
    stubUA(CHROME_UA);
    // isOverCanvas:false is the <main> level style; it must stay default.
    expect(
      getCursorStyle({ ...hoverParams, isOverCanvas: false, customCursorActive: true }).cursor
    ).toBe('default');
    expect(
      getCursorStyle({ ...hoverParams, isOverCanvas: false, customCursorActive: false }).cursor
    ).toBe('default');
  });

  it('leaves non-stroke tools untouched by the gating', () => {
    stubUA(CHROME_UA);
    expect(getCursorStyle({ ...hoverParams, tool: 'pen', customCursorActive: false }).cursor).toBe('crosshair');
    expect(getCursorStyle({ ...hoverParams, tool: 'text', customCursorActive: false }).cursor).toBe('text');
    expect(getCursorStyle({ ...hoverParams, tool: 'transform', customCursorActive: false }).cursor).toBe('default');
  });
});