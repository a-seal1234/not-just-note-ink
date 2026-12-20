export {
  PdfRendererClient,
  getPdfRendererClient,
  toTransferableArrayBuffer,
  type PdfRendererClientOptions,
  type PdfSourceByteLoader,
} from './pdfRendererClient';
export {
  PDF_MAX_TILE_DIMENSION,
  PDF_ZOOM_TIERS,
  computePdfPageFitBox,
  formatPdfLayerCssTransform,
  makePdfTileCacheKey,
  mapTextSpanToOverlayRect,
  quantizeZoomTier,
  resolveEffectiveCropRect,
  type OverlayTextSpanRect,
} from './pdfCoordinates';
export type {
  PdfRect,
  PdfRenderBackend,
  PdfRenderedTile,
  PdfRenderRequest,
  PdfTextSpan,
  PdfWorkerRequest,
  PdfWorkerResponse,
} from './types';
