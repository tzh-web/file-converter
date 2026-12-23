export type OutputFormat =
  | 'webp'
  | 'avif'
  | 'jpeg'
  | 'png'
  | 'jxl'
  | 'tiff'
  | 'gif'
  | 'bmp'
  | 'ico'
  | 'svg'
  | 'pdf';

export type InputFormat =
  | OutputFormat
  | 'heic'
  | 'unknown';

export type ResizeMode = 'original' | 'fit' | 'exact' | 'percent';

export type FitStrategy = 'contain' | 'cover' | 'stretch';

export type RotationDegrees = 0 | 90 | 180 | 270;

export type PdfPageSize = 'fit' | 'a4' | 'a5' | 'letter';

export type BookFormat = 'pdf' | 'epub' | 'cbz' | 'stitch';

export type BookLayout = 'single' | 'spread-2up';

export type BookDirection = 'ltr' | 'rtl';

export type BookCoverMode = 'first-image' | 'title-page' | 'none';

export type BookMarginPreset = 'none' | 'tight' | 'classic' | 'wide';

export type BookPaperColor = '#ffffff' | '#faf6ee' | '#11141a';

export type StitchDirection = 'vertical' | 'horizontal' | 'grid-2' | 'grid-3';

export interface FormatSpec {
  id: OutputFormat;
  label: string;
  ext: string;
  mime: string;
  supportsQuality: boolean;
  supportsLossless: boolean;
  supportsAlpha: boolean;
  category: 'core' | 'extended';
  engineLabel: string;
  hint: string;
}

export const FORMAT_SPECS: Record<OutputFormat, FormatSpec> = {
  webp: {
    id: 'webp',
    label: 'WebP',
    ext: 'webp',
    mime: 'image/webp',
    supportsQuality: true,
    supportsLossless: true,
    supportsAlpha: true,
    category: 'core',
    engineLabel: 'libwebp WASM',
    hint: 'Fast, compact modern web standard',
  },
  avif: {
    id: 'avif',
    label: 'AVIF',
    ext: 'avif',
    mime: 'image/avif',
    supportsQuality: true,
    supportsLossless: true,
    supportsAlpha: true,
    category: 'core',
    engineLabel: 'libavif WASM',
    hint: 'Smallest file size, best compression',
  },
  jpeg: {
    id: 'jpeg',
    label: 'JPEG',
    ext: 'jpg',
    mime: 'image/jpeg',
    supportsQuality: true,
    supportsLossless: false,
    supportsAlpha: false,
    category: 'core',
    engineLabel: 'MozJPEG / Native',
    hint: 'Universal compatibility for photos',
  },
  png: {
    id: 'png',
    label: 'PNG',
    ext: 'png',
    mime: 'image/png',
    supportsQuality: false,
    supportsLossless: true,
    supportsAlpha: true,
    category: 'core',
    engineLabel: 'Native + OxiPNG',
    hint: 'Lossless graphics with transparency',
  },
  jxl: {
    id: 'jxl',
    label: 'JPEG XL',
    ext: 'jxl',
    mime: 'image/jxl',
    supportsQuality: true,
    supportsLossless: true,
    supportsAlpha: true,
    category: 'extended',
    engineLabel: 'libjxl WASM',
    hint: 'Next-gen lossless & high fidelity',
  },
  tiff: {
    id: 'tiff',
    label: 'TIFF',
    ext: 'tiff',
    mime: 'image/tiff',
    supportsQuality: false,
    supportsLossless: true,
    supportsAlpha: true,
    category: 'extended',
    engineLabel: 'UTIF2 Engine',
    hint: 'Print & archival uncompressed raster',
  },
  gif: {
    id: 'gif',
    label: 'GIF',
    ext: 'gif',
    mime: 'image/gif',
    supportsQuality: false,
    supportsLossless: false,
    supportsAlpha: true,
    category: 'extended',
    engineLabel: 'gifenc 256-color',
    hint: 'Indexed 256-color palette image',
  },
  bmp: {
    id: 'bmp',
    label: 'BMP',
    ext: 'bmp',
    mime: 'image/bmp',
    supportsQuality: false,
    supportsLossless: true,
    supportsAlpha: false,
    category: 'extended',
    engineLabel: 'Native 24-bit BMP',
    hint: 'Raw uncompressed bitmap',
  },
  ico: {
    id: 'ico',
    label: 'ICO',
    ext: 'ico',
    mime: 'image/x-icon',
    supportsQuality: false,
    supportsLossless: true,
    supportsAlpha: true,
    category: 'extended',
    engineLabel: 'Multi-Size Favicon',
    hint: 'Multi-resolution icon (16–256px)',
  },
  svg: {
    id: 'svg',
    label: 'SVG',
    ext: 'svg',
    mime: 'image/svg+xml',
    supportsQuality: false,
    supportsLossless: true,
    supportsAlpha: true,
    category: 'extended',
    engineLabel: 'Embedded ViewBox',
    hint: 'Self-contained SVG wrapper',
  },
  pdf: {
    id: 'pdf',
    label: 'PDF',
    ext: 'pdf',
    mime: 'application/pdf',
    supportsQuality: true,
    supportsLossless: true,
    supportsAlpha: false,
    category: 'extended',
    engineLabel: 'PDF 1.4 Engine',
    hint: 'Print-ready document (Fit / A4 / A5 / Letter)',
  },
};

export interface ConversionOptions {
  format: OutputFormat;
  quality: number; // 1-100
  lossless: boolean;
  effort: number; // 1-9 (mapped per codec)
  useMozJpeg: boolean;
  optimizePng: boolean;
  resizeMode: ResizeMode;
  maxWidth: number;
  maxHeight: number;
  scalePercent: number;
  fitStrategy: FitStrategy;
  matteColor: string;
  stripMetadata: boolean;
  icoSizes: number[];
  pdfPageSize: PdfPageSize;
  pdfDpi: number;
}

export interface ExifSummary {
  hasExif: boolean;
  make?: string;
  model?: string;
  orientation?: number;
  software?: string;
  dateTime?: string;
  hasGps?: boolean;
  exifBytes?: number;
}

export interface FileItem {
  id: string;
  file: File;
  name: string;
  size: number;
  detectedFormat: InputFormat;
  width: number | null;
  height: number | null;
  exif: ExifSummary;
  status: 'queued' | 'processing' | 'done' | 'error';
  stage: string;
  progress: number; // 0-100
  error?: string;
  outputName?: string;
  outputMime?: string;
  outputSize?: number;
  outputWidth?: number;
  outputHeight?: number;
  durationMs?: number;
  codecUsed?: string;
  storageKey?: string;
  metadataStripped?: boolean;
  thumbUrl?: string;
  isBigFile: boolean;
  pdfPage?: number;
  pdfTotalPages?: number;
  rotation: RotationDegrees;
}

export interface EngineSettings {
  maxWorkers: number;
  memoryBudgetMB: number;
}

export interface WorkerConvertRequest {
  type: 'convert';
  jobId: string;
  fileName: string;
  inputFormat: InputFormat;
  inputMime: string;
  buffer: ArrayBuffer;
  preDecodedRgba?: ArrayBuffer;
  preDecodedWidth?: number;
  preDecodedHeight?: number;
  rotation?: RotationDegrees;
  options: ConversionOptions;
}

export interface WorkerProgressMessage {
  type: 'progress';
  jobId: string;
  stage: string;
  progress: number;
}

export interface WorkerResultMessage {
  type: 'result';
  jobId: string;
  outputBuffer: ArrayBuffer;
  outputMime: string;
  outputExt: string;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  codecUsed: string;
  metadataStripped: boolean;
  durationMs: number;
}

export interface WorkerErrorMessage {
  type: 'error';
  jobId: string;
  error: string;
}

export type WorkerResponseMessage =
  | WorkerProgressMessage
  | WorkerResultMessage
  | WorkerErrorMessage;

export interface BookOptions {
  format: BookFormat;
  title: string;
  author: string;
  pageSize: PdfPageSize;
  layout: BookLayout;
  direction: BookDirection;
  coverMode: BookCoverMode;
  margin: BookMarginPreset;
  showPageNumbers: boolean;
  paperColor: BookPaperColor;
  quality: number;
  lossless: boolean;
  maxPageEdge: number;
  imageFormat: 'jpeg' | 'webp' | 'png';
  stitchDirection: StitchDirection;
  stitchMatchSize: boolean;
  stitchGap: number;
  stitchBackground: string;
}

export interface PreparedBookPage {
  bytes: Uint8Array;
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  ext: 'jpg' | 'png' | 'webp';
  width: number;
  height: number;
  isCover: boolean;
  label: string;
  rgbBytes?: Uint8Array;
}

export interface BookBuildResult {
  blob: Blob;
  fileName: string;
  mime: string;
  pageCount: number;
  warning?: string;
}
