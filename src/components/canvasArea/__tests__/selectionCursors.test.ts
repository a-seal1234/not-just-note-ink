import { describe, it, expect } from 'vitest';
import {
  getCursorStyle,
  PIPETTE_CURSOR_CSS,
  SELECT_ERASER_CURSOR_CSS,
  SELECT_LASSO_CURSOR_CSS,
  SELECT_PEN_CURSOR_CSS,
  SELECT_RECT_CURSOR_CSS,
  SELECT_WAND_CURSOR_CSS,
  SELECTION_COMBINE_CURSORS,
  type SelectionCombineCursorMode,
  type SelectionCombineCursorTool,
} from '../types';

const baseParams = {
  isOverCanvas: true,
  isResizingBrush: false,
  heldModifierAction: 'none' as const,
  isZoomDragging: false,
  isRotating: false,
  isRotateModifier: false,
  isPanning: false,
  isSpaceDown: false,
  customCursorActive: false,
};

function decodeCursorSvg(css: string): string {
  const match = css.match(/^url\("data:image\/svg\+xml,([^"]+)"\)/);
  expect(match).toBeTruthy();
  return decodeURIComponent(match![1]);
}

describe('Selection tool high-contrast cursors', () => {
  it('returns distinct dual-stroke SVG cursors for all five selection tools', () => {
    const rectCursor = getCursorStyle({ ...baseParams, tool: 'select-rect' }).cursor!;
    const lassoCursor = getCursorStyle({ ...baseParams, tool: 'select-lasso' }).cursor!;
    const wandCursor = getCursorStyle({ ...baseParams, tool: 'select-wand' }).cursor!;
    const penCursor = getCursorStyle({ ...baseParams, tool: 'select-pen' }).cursor!;
    const eraserCursor = getCursorStyle({ ...baseParams, tool: 'select-eraser' }).cursor!;

    expect(rectCursor).toBe(SELECT_RECT_CURSOR_CSS);
    expect(lassoCursor).toBe(SELECT_LASSO_CURSOR_CSS);
    expect(wandCursor).toBe(SELECT_WAND_CURSOR_CSS);
    expect(penCursor).toBe(SELECT_PEN_CURSOR_CSS);
    expect(eraserCursor).toBe(SELECT_ERASER_CURSOR_CSS);

    // Every selection tool has a distinct visual indicator
    const unique = new Set([rectCursor, lassoCursor, wandCursor, penCursor, eraserCursor]);
    expect(unique.size).toBe(5);

    // Every cursor uses dual-stroke black+white SVG for high contrast on gray/light/dark backgrounds
    for (const css of unique) {
      expect(css).toContain(', crosshair');
      const svg = decodeCursorSvg(css);
      expect(svg).toContain("stroke='#000000'");
      expect(svg).toContain("stroke='#ffffff'");
      expect(svg).not.toContain('%23');
    }
  });

  it('uses the high-contrast lasso cursor for lasso fill modes', () => {
    expect(getCursorStyle({ ...baseParams, tool: 'fill', fillMethod: 'lasso' }).cursor).toBe(
      SELECT_LASSO_CURSOR_CSS
    );
    expect(getCursorStyle({ ...baseParams, tool: 'fill', fillMethod: 'lasso-erase' }).cursor).toBe(
      SELECT_LASSO_CURSOR_CSS
    );
    expect(
      getCursorStyle({ ...baseParams, tool: 'fill', fillMethod: 'enclose-and-fill' }).cursor
    ).toBe(SELECT_LASSO_CURSOR_CSS);
    expect(getCursorStyle({ ...baseParams, tool: 'fill', fillMethod: 'refer-all' }).cursor).toBe(
      'crosshair'
    );
  });

  it('returns default cursor outside canvas for select-pen and select-eraser', () => {
    expect(getCursorStyle({ ...baseParams, isOverCanvas: false, tool: 'select-pen' }).cursor).toBe(
      'default'
    );
    expect(
      getCursorStyle({ ...baseParams, isOverCanvas: false, tool: 'select-eraser' }).cursor
    ).toBe('default');
  });

  it('preserves modifier precedence and non-selection tool cursors', () => {
    expect(
      getCursorStyle({ ...baseParams, tool: 'select-lasso', isSpaceDown: true }).cursor
    ).toBe('grab');
    expect(
      getCursorStyle({ ...baseParams, tool: 'select-lasso', isPanning: true }).cursor
    ).toBe('grabbing');
    expect(
      getCursorStyle({ ...baseParams, tool: 'select-lasso', heldModifierAction: 'eyedropper' })
        .cursor
    ).toBe(PIPETTE_CURSOR_CSS);
    expect(getCursorStyle({ ...baseParams, tool: 'frame' }).cursor).toBe('crosshair');
    expect(getCursorStyle({ ...baseParams, tool: 'brush', customCursorActive: true }).cursor).toBe('none');
    expect(getCursorStyle({ ...baseParams, tool: 'eraser', customCursorActive: true }).cursor).toBe('none');
    expect(getCursorStyle({ ...baseParams, tool: 'transform' }).cursor).toBe('default');
  });

  it('renders distinct high-contrast +, -, and intersecting-squares cursor badges for Marquee, Lasso, and Magic Wand', () => {
    const tools: SelectionCombineCursorTool[] = ['select-rect', 'select-lasso', 'select-wand'];
    const modes: SelectionCombineCursorMode[] = ['replace', 'add', 'subtract', 'intersect'];

    for (const tool of tools) {
      const variants = modes.map((mode) => {
        const css = getCursorStyle({
          ...baseParams,
          tool,
          selectionCombineMode: mode,
        }).cursor!;
        expect(css).toBe(SELECTION_COMBINE_CURSORS[tool][mode]);
        expect(css).toContain(', crosshair');
        const svg = decodeCursorSvg(css);
        expect(svg).toContain("stroke='#000000'");
        expect(svg).toContain("stroke='#ffffff'");
        expect(svg).not.toContain('%23');
        return { mode, css, svg };
      });

      // All 4 modes produce distinct cursor SVGs for each tool
      expect(new Set(variants.map((v) => v.css)).size).toBe(4);

      const addSvg = variants.find((v) => v.mode === 'add')!.svg;
      const subtractSvg = variants.find((v) => v.mode === 'subtract')!.svg;
      const intersectSvg = variants.find((v) => v.mode === 'intersect')!.svg;

      // Add (+) has both horizontal and vertical arms; Subtract (-) has only horizontal bar
      expect(addSvg).toContain("d='M22 6h6M25 3v6'");
      expect(subtractSvg).toContain("d='M22 6h6'");
      expect(subtractSvg).not.toContain('M25 3v6');

      // Intersect renders two overlapping squares plus the solid filled intersection center
      expect(intersectSvg).toContain("<rect x='20.5' y='2' width='6' height='6' rx='0.8'/>");
      expect(intersectSvg).toContain("<rect x='24' y='5.5' width='6' height='6' rx='0.8'/>");
      expect(intersectSvg).toContain(
        "<rect x='24' y='5.5' width='2.5' height='2.5' fill='#ffffff' stroke='none'/>"
      );
    }

    // Lasso fill modes ignore selectionCombineMode and stay on the base lasso cursor
    for (const fillMethod of ['lasso', 'lasso-erase', 'enclose-and-fill'] as const) {
      expect(
        getCursorStyle({
          ...baseParams,
          tool: 'fill',
          fillMethod,
          selectionCombineMode: 'add',
        }).cursor
      ).toBe(SELECT_LASSO_CURSOR_CSS);
    }

    // Active navigation / modifier overrides still take precedence over combine badges
    expect(
      getCursorStyle({
        ...baseParams,
        tool: 'select-rect',
        selectionCombineMode: 'subtract',
        isSpaceDown: true,
      }).cursor
    ).toBe('grab');
    expect(
      getCursorStyle({
        ...baseParams,
        tool: 'select-rect',
        selectionCombineMode: 'add',
        heldModifierAction: 'eyedropper',
      }).cursor
    ).toBe(PIPETTE_CURSOR_CSS);
  });
});
