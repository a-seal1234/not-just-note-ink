import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CanvasArtboardOverlays } from '../canvasArea/CanvasArtboardOverlays';
import type { CanvasAreaProps } from '../canvasArea/types';
import type { FrameEditOverlay } from '../../utils/frameEditGeometry';

const square = [
  { x: 100, y: 100 },
  { x: 300, y: 100 },
  { x: 300, y: 300 },
  { x: 100, y: 300 },
];

function render(frameEditOverlay: FrameEditOverlay | null, liveZoom = 1): string {
  return renderToStaticMarkup(
    <CanvasArtboardOverlays
      canvasProps={
        {
          dimensions: { width: 800, height: 600, dpi: 300 },
          tool: 'frame',
          frameEditOverlay,
        } as unknown as CanvasAreaProps
      }
      artboardRef={createRef<HTMLDivElement>()}
      livePan={{ x: 0, y: 0 }}
      liveZoom={liveZoom}
      liveRotation={0}
      liveFlipX={false}
      liveFlipY={false}
    />
  );
}

const svgOf = (html: string) =>
  html.match(/<svg[^>]*data-testid="frame-edit-overlay-svg".*?<\/svg>/s)?.[0] ?? '';
const count = (html: string, re: RegExp) => html.match(re)?.length ?? 0;

/** Corner points of each extend triangle, in document pixels. */
const extendHandles = (svg: string) =>
  [...svg.matchAll(/<polygon data-testid="frame-extend-handle" points="([^"]+)"/g)].map((m) =>
    m[1].split(' ').map((p) => p.split(',').map(Number))
  );

describe('frame edit overlay on the artboard', () => {
  it('is absent outside Edit mode', () => {
    expect(svgOf(render(null))).toBe('');
  });

  it('draws the outline, a corner handle and an extend handle per panel side', () => {
    const svg = svgOf(render({ selectedPolygon: square, previewPolygons: [] }));
    expect(svg).toContain('viewBox="0 0 800 600"');
    expect(svg).toContain('points="100,100 300,100 300,300 100,300"');
    expect(count(svg, /<rect /g)).toBe(4);
    expect(extendHandles(svg)).toHaveLength(4);
  });

  it('points the extend handle of the top side upwards', () => {
    const svg = svgOf(render({ selectedPolygon: square, previewPolygons: [] }));
    const [tip, a, b] = extendHandles(svg)[0];
    expect(tip[0]).toBeCloseTo(200);
    expect(tip[1]).toBeLessThan(Math.min(a[1], b[1]));
  });

  it('keeps the handles the same size on screen at any zoom', () => {
    const width = (zoom: number) => {
      const svg = svgOf(render({ selectedPolygon: square, previewPolygons: [] }, zoom));
      return Number(svg.match(/<rect [^>]* width="([\d.]+)"/)![1]) * zoom;
    };
    for (const zoom of [0.25, 1, 4]) expect(width(zoom)).toBeCloseTo(12);
  });

  it('draws the panels that a drag changes, also without a selection', () => {
    const svg = svgOf(render({ selectedPolygon: null, previewPolygons: [square, square] }));
    expect(count(svg, /stroke-dasharray/g)).toBe(2);
    expect(count(svg, /<rect /g)).toBe(0);
  });
});
