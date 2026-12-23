import type { ConversionOptions, FileItem, RotationDegrees } from '../types/converter';
import { parseHexColor } from './binaryCodecs';
import { encodeMultiPagePdf, rgbaToRgbBytes, type PdfImagePage } from './pdfCodec';
import { rasterizePdfPage } from './pdfRasterizer';
import { outputStorage } from './storage';
import { rasterizeSvgFile } from './svgRasterizer';

/**
 * Merges multiple images (or PDF pages) from the queue into a single multi-page PDF document
 * completely client-side, streaming one page at a time to keep RAM usage bounded.
 * Kept backwards-compatible alongside the full Book & Merge Studio (`bookBuilder.ts`).
 */
export async function mergeQueueToPdf(
  items: FileItem[],
  options: ConversionOptions,
  onProgress?: (completed: number, total: number) => void,
): Promise<Blob> {
  if (items.length === 0) {
    throw new Error('No files in queue to merge into a PDF.');
  }

  const pages: PdfImagePage[] = [];
  const matteRgb = parseHexColor(options.matteColor);

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const page = await preparePageForPdf(item, options, matteRgb);
    pages.push(page);
    onProgress?.(i + 1, items.length);
  }

  const pdfBuffer = encodeMultiPagePdf(pages, options.pdfPageSize);
  return new Blob([pdfBuffer], { type: 'application/pdf' });
}

function drawRotatedToCanvas(
  canvas: HTMLCanvasElement,
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  rotation: RotationDegrees,
  matteColor: string,
): { width: number; height: number } {
  const isQuarter = rotation === 90 || rotation === 270;
  const width = isQuarter ? srcH : srcW;
  const height = isQuarter ? srcW : srcH;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable.');

  ctx.fillStyle = matteColor;
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  if (rotation === 90) {
    ctx.translate(width, 0);
    ctx.rotate(Math.PI / 2);
  } else if (rotation === 180) {
    ctx.translate(width, height);
    ctx.rotate(Math.PI);
  } else if (rotation === 270) {
    ctx.translate(0, height);
    ctx.rotate(-Math.PI / 2);
  }
  ctx.drawImage(source, 0, 0, srcW, srcH);
  ctx.restore();

  return { width, height };
}

async function preparePageForPdf(
  item: FileItem,
  options: ConversionOptions,
  matteRgb: [number, number, number],
): Promise<PdfImagePage> {
  const rotation: RotationDegrees = item.rotation ?? 0;

  // Fast path: if already converted to a JPEG, unrotated, and not requesting lossless, embed JPEG bytes directly
  if (
    rotation === 0 &&
    !options.lossless &&
    item.status === 'done' &&
    item.storageKey &&
    item.outputMime === 'image/jpeg' &&
    item.outputWidth &&
    item.outputHeight
  ) {
    const jpegBytes = await outputStorage.readUint8Array(item.storageKey);
    if (jpegBytes) {
      return {
        encoding: 'jpeg',
        bytes: jpegBytes,
        width: item.outputWidth,
        height: item.outputHeight,
      };
    }
  }

  // Otherwise decode to canvas (using converted raster output if unrotated and raster, else source)
  let sourceBlob: Blob | null = null;
  if (
    rotation === 0 &&
    item.status === 'done' &&
    item.storageKey &&
    item.outputMime &&
    item.outputMime !== 'application/pdf' &&
    item.outputMime !== 'image/svg+xml' &&
    item.outputMime !== 'image/x-icon' &&
    item.outputMime !== 'image/tiff' &&
    item.outputMime !== 'image/jxl'
  ) {
    sourceBlob = await outputStorage.readBlob(item.storageKey, item.outputMime);
  }

  const canvas = document.createElement('canvas');
  let width = 1;
  let height = 1;

  try {
    if (sourceBlob) {
      const bitmap = await createImageBitmap(sourceBlob, { imageOrientation: 'from-image' });
      try {
        ({ width, height } = drawRotatedToCanvas(
          canvas,
          bitmap,
          bitmap.width,
          bitmap.height,
          rotation,
          options.matteColor,
        ));
      } finally {
        bitmap.close();
      }
    } else if (item.detectedFormat === 'pdf') {
      const raster = await rasterizePdfPage(
        item.file,
        item.pdfPage ?? 1,
        options.pdfDpi,
        options.matteColor,
      );
      const tmp = document.createElement('canvas');
      tmp.width = raster.width;
      tmp.height = raster.height;
      try {
        tmp.getContext('2d')!.putImageData(
          new ImageData(new Uint8ClampedArray(raster.rgba), raster.width, raster.height),
          0,
          0,
        );
        ({ width, height } = drawRotatedToCanvas(
          canvas,
          tmp,
          raster.width,
          raster.height,
          rotation,
          options.matteColor,
        ));
      } finally {
        tmp.width = 0;
        tmp.height = 0;
      }
    } else if (item.detectedFormat === 'svg') {
      const raster = await rasterizeSvgFile(item.file, options);
      const tmp = document.createElement('canvas');
      tmp.width = raster.width;
      tmp.height = raster.height;
      try {
        tmp.getContext('2d')!.putImageData(
          new ImageData(new Uint8ClampedArray(raster.rgba), raster.width, raster.height),
          0,
          0,
        );
        ({ width, height } = drawRotatedToCanvas(
          canvas,
          tmp,
          raster.width,
          raster.height,
          rotation,
          options.matteColor,
        ));
      } finally {
        tmp.width = 0;
        tmp.height = 0;
      }
    } else {
      const bitmap = await createImageBitmap(item.file, { imageOrientation: 'from-image' });
      try {
        ({ width, height } = drawRotatedToCanvas(
          canvas,
          bitmap,
          bitmap.width,
          bitmap.height,
          rotation,
          options.matteColor,
        ));
      } finally {
        bitmap.close();
      }
    }

    if (options.lossless) {
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      const imgData = ctx.getImageData(0, 0, width, height);
      return {
        encoding: 'flate-rgb',
        rgbBytes: rgbaToRgbBytes(imgData.data, matteRgb),
        width,
        height,
      };
    }

    const jpegBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error(`Failed to encode page for ${item.name}`))),
        'image/jpeg',
        options.quality / 100,
      );
    });
    const jpegBuf = await jpegBlob.arrayBuffer();
    return {
      encoding: 'jpeg',
      bytes: new Uint8Array(jpegBuf),
      width,
      height,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
