import type { ConversionOptions, FileItem } from '../types/converter';
import { parseHexColor } from './binaryCodecs';
import { encodeMultiPagePdf, rgbaToRgbBytes, type PdfImagePage } from './pdfCodec';
import { rasterizePdfPage } from './pdfRasterizer';
import { outputStorage } from './storage';
import { rasterizeSvgFile } from './svgRasterizer';

/**
 * Merges multiple images (or PDF pages) from the queue into a single multi-page PDF document
 * completely client-side, streaming one page at a time to keep RAM usage bounded.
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

async function preparePageForPdf(
  item: FileItem,
  options: ConversionOptions,
  matteRgb: [number, number, number],
): Promise<PdfImagePage> {
  // Fast path: if already converted to a JPEG and not requesting lossless, embed JPEG bytes directly!
  if (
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

  // Otherwise decode to canvas (using converted raster output if available and raster, else source)
  let sourceBlob: Blob | null = null;
  if (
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
      width = bitmap.width;
      height = bitmap.height;
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.fillStyle = options.matteColor;
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
    } else if (item.detectedFormat === 'pdf') {
      const raster = await rasterizePdfPage(
        item.file,
        item.pdfPage ?? 1,
        options.pdfDpi,
        options.matteColor,
      );
      width = raster.width;
      height = raster.height;
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.putImageData(new ImageData(new Uint8ClampedArray(raster.rgba), width, height), 0, 0);
    } else if (item.detectedFormat === 'svg') {
      const raster = await rasterizeSvgFile(item.file, options);
      width = raster.width;
      height = raster.height;
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.fillStyle = options.matteColor;
      ctx.fillRect(0, 0, width, height);
      const tmp = document.createElement('canvas');
      tmp.width = width;
      tmp.height = height;
      tmp.getContext('2d')!.putImageData(
        new ImageData(new Uint8ClampedArray(raster.rgba), width, height),
        0,
        0,
      );
      ctx.drawImage(tmp, 0, 0);
      tmp.width = 0;
      tmp.height = 0;
    } else {
      // Try native browser decode on source file
      const bitmap = await createImageBitmap(item.file, { imageOrientation: 'from-image' });
      width = bitmap.width;
      height = bitmap.height;
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.fillStyle = options.matteColor;
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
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
