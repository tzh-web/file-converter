import type { ConversionOptions, FileItem, InputFormat, RotationDegrees } from '../types/converter';
import { rasterizePdfPage } from './pdfRasterizer';
import { rasterizeSvgFile } from './svgRasterizer';
import type { ConversionWorkerPool } from './workerPool';
import {
  DEFAULT_INSET_QUAD,
  FULL_FRAME_QUAD,
  cloneQuad,
  isValidQuad,
  rotateQuad90CW,
  type ScanAspectPreset,
  type ScanEdgeSegment,
  type ScanEnhanceSettings,
  type ScanExportQuality,
  type ScanFilterMode,
  type ScanPoint,
  type ScanQuad,
} from './scannerMath';

export {
  DEFAULT_INSET_QUAD,
  FULL_FRAME_QUAD,
  cloneQuad,
  isValidQuad,
  rotateQuad90CW,
  type ScanAspectPreset,
  type ScanEdgeSegment,
  type ScanEnhanceSettings,
  type ScanExportQuality,
  type ScanFilterMode,
  type ScanPoint,
  type ScanQuad,
};

let scannerDecodeSequence = 0;

/** Returns a new canvas rotated 90 degrees clockwise from `source`. */
export function rotateCanvas90(source: HTMLCanvasElement): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = source.height;
  out.height = source.width;
  const ctx = out.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable for rotation.');
  }
  ctx.translate(out.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(source, 0, 0);
  return out;
}

async function rgbaToBitmap(
  rgba: ArrayBuffer,
  width: number,
  height: number,
): Promise<ImageBitmap> {
  const imageData = new ImageData(new Uint8ClampedArray(rgba), width, height);
  try {
    return await createImageBitmap(imageData);
  } catch {
    const tmp = document.createElement('canvas');
    tmp.width = width;
    tmp.height = height;
    try {
      const tctx = tmp.getContext('2d');
      if (!tctx) throw new Error('Failed to acquire staging canvas 2D context.');
      tctx.putImageData(imageData, 0, 0);
      return await createImageBitmap(tmp);
    } finally {
      tmp.width = 0;
      tmp.height = 0;
    }
  }
}

async function decodeViaWorkerToBitmap(
  item: FileItem,
  workerPool: ConversionWorkerPool,
  conversionOptions: ConversionOptions,
): Promise<ImageBitmap> {
  const syntheticItem: FileItem = {
    ...item,
    id: `scanner-decode-${item.id}-${++scannerDecodeSequence}`,
    rotation: 0,
  };
  const decodeOptions: ConversionOptions = {
    ...conversionOptions,
    format: 'png',
    optimizePng: false,
    resizeMode: 'original',
    stripMetadata: true,
    icoSizes: [...conversionOptions.icoSizes],
  };

  const result = await workerPool.enqueue(syntheticItem, decodeOptions, () => {});
  const pngBlob = new Blob([result.outputBuffer], { type: 'image/png' });
  return createImageBitmap(pngBlob);
}

/**
 * Decodes any of PixelForge's 12 supported queue formats into a memory-safe canvas,
 * baking `item.rotation` and proportionally capping the longest edge at `maxEdge`.
 */
export async function loadScannerSourceCanvas(
  item: FileItem,
  workerPool: ConversionWorkerPool,
  conversionOptions: ConversionOptions,
  maxEdge = 3200,
): Promise<HTMLCanvasElement> {
  let bitmap: ImageBitmap | null = null;

  try {
    if (item.detectedFormat === 'pdf') {
      const raster = await rasterizePdfPage(
        item.file,
        item.pdfPage ?? 1,
        conversionOptions.pdfDpi || 200,
        '#ffffff',
      );
      bitmap = await rgbaToBitmap(raster.rgba, raster.width, raster.height);
    } else if (item.detectedFormat === 'svg') {
      const svgOpts: ConversionOptions = {
        ...conversionOptions,
        resizeMode: 'original',
      };
      const raster = await rasterizeSvgFile(item.file, svgOpts);
      bitmap = await rgbaToBitmap(raster.rgba, raster.width, raster.height);
    } else if (
      item.detectedFormat === 'heic' ||
      item.detectedFormat === 'tiff' ||
      item.detectedFormat === 'jxl' ||
      item.detectedFormat === 'ico'
    ) {
      bitmap = await decodeViaWorkerToBitmap(item, workerPool, conversionOptions);
    } else {
      try {
        bitmap = await createImageBitmap(item.file, { imageOrientation: 'from-image' });
      } catch {
        bitmap = await decodeViaWorkerToBitmap(item, workerPool, conversionOptions);
      }
    }

    const srcW = bitmap.width;
    const srcH = bitmap.height;
    const scale =
      maxEdge > 0 && Math.max(srcW, srcH) > maxEdge
        ? maxEdge / Math.max(srcW, srcH)
        : 1;
    const drawW = Math.max(1, Math.round(srcW * scale));
    const drawH = Math.max(1, Math.round(srcH * scale));

    const rotation: RotationDegrees = item.rotation ?? 0;
    const swapAxes = rotation === 90 || rotation === 270;

    const canvas = document.createElement('canvas');
    canvas.width = swapAxes ? drawH : drawW;
    canvas.height = swapAxes ? drawW : drawH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable for scanner.');
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.save();
    if (rotation === 90) {
      ctx.translate(drawH, 0);
      ctx.rotate(Math.PI / 2);
    } else if (rotation === 180) {
      ctx.translate(drawW, drawH);
      ctx.rotate(Math.PI);
    } else if (rotation === 270) {
      ctx.translate(0, drawW);
      ctx.rotate(-Math.PI / 2);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, drawW, drawH);
    ctx.restore();

    return canvas;
  } finally {
    bitmap?.close();
  }
}

/**
 * Convenience wrapper to load a raw File or Blob (with detected InputFormat) into a canvas.
 */
export async function loadScannerBlobCanvas(
  blob: Blob,
  name: string,
  detectedFormat: InputFormat,
  workerPool: ConversionWorkerPool,
  conversionOptions: ConversionOptions,
  rotation: RotationDegrees = 0,
  maxEdge = 3200,
): Promise<HTMLCanvasElement> {
  const file =
    blob instanceof File
      ? blob
      : new File([blob], name, { type: blob.type || 'image/jpeg' });
  const syntheticItem: FileItem = {
    id: `scanner-blob-${++scannerDecodeSequence}`,
    file,
    name,
    size: file.size,
    detectedFormat,
    width: null,
    height: null,
    exif: { hasExif: false },
    status: 'queued',
    stage: 'Queued',
    progress: 0,
    isBigFile: false,
    rotation,
  };
  return loadScannerSourceCanvas(syntheticItem, workerPool, conversionOptions, maxEdge);
}

export async function exportScannedCanvasToBlob(
  canvas: HTMLCanvasElement,
  filter: ScanFilterMode,
  jpegQuality = 0.88,
): Promise<{ blob: Blob; mime: 'image/png' | 'image/jpeg'; ext: 'png' | 'jpg' }> {
  const usePng = filter === 'bw';
  const mime: 'image/png' | 'image/jpeg' = usePng ? 'image/png' : 'image/jpeg';
  const ext: 'png' | 'jpg' = usePng ? 'png' : 'jpg';

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error('Failed to export scanned document image.'));
      },
      mime,
      usePng ? undefined : Math.max(0.5, Math.min(0.98, jpegQuality)),
    );
  });

  return { blob, mime, ext };
}

export async function exportScannedCanvasToFile(
  canvas: HTMLCanvasElement,
  originalName: string,
  filter: ScanFilterMode,
  jpegQuality = 0.9,
): Promise<File> {
  const { blob, mime, ext } = await exportScannedCanvasToBlob(canvas, filter, jpegQuality);
  const base = originalName.replace(/\.[^.]+$/, '') || 'document';
  const stem = base.endsWith('-scan') ? base : `${base}-scan`;
  return new File([blob], `${stem}.${ext}`, { type: mime });
}

export async function renderCanvasThumbnailBlob(
  canvas: HTMLCanvasElement,
  maxEdge = 220,
): Promise<Blob | null> {
  const scale = Math.min(1, maxEdge / Math.max(canvas.width, canvas.height, 1));
  const w = Math.max(1, Math.round(canvas.width * scale));
  const h = Math.max(1, Math.round(canvas.height * scale));
  const tmp = document.createElement('canvas');
  tmp.width = w;
  tmp.height = h;
  try {
    const ctx = tmp.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';
    ctx.drawImage(canvas, 0, 0, w, h);
    return await new Promise<Blob | null>((resolve) =>
      tmp.toBlob((b) => resolve(b), 'image/jpeg', 0.8),
    );
  } finally {
    tmp.width = 0;
    tmp.height = 0;
  }
}
