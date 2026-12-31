import type { CanvasColorMode } from './editor';

export type PageSide = 'left' | 'right';

/** Print guides in millimetres, centered on the paper. */
export interface PrintGuides {
  trimWidthMm: number;
  trimHeightMm: number;
  bleedMm: number;
  innerWidthMm: number;
  innerHeightMm: number;
}

/** Settings every new page of a project is created with. */
export interface ProjectPageSpec {
  width: number;
  height: number;
  dpi: number;
  colorMode: CanvasColorMode;
  backgroundColor: string;
  toneFrequency: number;
  frameFolder: boolean;
  guides: PrintGuides | null;
}

export interface ProjectLayout {
  /** Show pages in pairs, as in a bound book. */
  facing: boolean;
  binding: PageSide;
  /** Side of the spread the first page is on. */
  startSide: PageSide;
}

/** Numbers shown over the pages and drawn on export. The page files do not contain them. */
export interface PageNumbers {
  enabled: boolean;
  /** Number of the first page of the project. */
  start: number;
  /** First page that shows its number, counted from 1. A spread counts as two pages. */
  firstPage: number;
  fontFamily: string;
  /** Height of the digits. */
  sizeMm: number;
  color: 'black' | 'white';
  /** Outline in the opposite color. */
  outline: boolean;
  edge: 'top' | 'bottom';
  /** Horizontal place, seen from the binding of the book. */
  place: 'outer' | 'center' | 'inner';
  marginXMm: number;
  marginYMm: number;
}

/** The drawn number of one page, as the export takes it. */
export interface NumberStamp extends Pick<PageNumbers, 'edge' | 'marginXMm' | 'marginYMm'> {
  /** Page id. */
  id: string;
  /** Bytes of a PNG file. */
  png: number[];
  dpi: number;
  /** The half of a spread the number belongs to. */
  half: PageSide | null;
  align: 'left' | 'center' | 'right';
}

export interface ProjectPage {
  id: string;
  path: string;
  missing: boolean;
  /** Two pages on one canvas. */
  spread?: boolean;
}

export interface ComicProject {
  path: string;
  title: string;
  layout: ProjectLayout;
  page: ProjectPageSpec;
  pageNumbers: PageNumbers | null;
  pages: ProjectPage[];
}

/** A project made from a Clip Studio Paint multi-page work. */
export interface ClipImportResult {
  project: ComicProject;
  /** Correction layers of all pages that were left out. */
  skippedCorrectionLayers: number;
}

export type ExportContainer = 'images' | 'cbz' | 'pdf';
export type ExportCrop = 'paper' | 'bleed' | 'trim';

export interface PageExportOptions {
  container: ExportContainer;
  /** `png` is lossless in every container. */
  image: 'png' | 'jpeg';
  /** JPEG quality from 0 to 1. */
  quality: number;
  crop: ExportCrop;
}

export interface PageExportProgress {
  done: number;
  total: number;
}

export interface NewProjectOptions {
  name: string;
  layout: ProjectLayout;
  page: ProjectPageSpec;
  pageCount: number;
}
