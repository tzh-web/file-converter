import type {
  BookOptions,
  ConversionOptions,
  FileItem,
  PreparedBookPage,
  RotationDegrees,
} from '../types/converter';
import { parseHexColor } from './binaryCodecs';
import { rgbaToRgbBytes } from './pdfCodec';
import { rasterizePdfPage } from './pdfRasterizer';
import { outputStorage } from './storage';
import { rasterizeSvgFile } from './svgRasterizer';
import type { ConversionWorkerPool } from './workerPool';

const MAX_CANVAS_EDGE = 16384;
let decodeSequence = 0;

interface TargetEncoding {
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  ext: 'jpg' | 'png' | 'webp';
  opaqueBg: string | null;
  quality: number;
  needRgbBytes: boolean;
}

function resolveTargetEncoding(
  bookOptions: BookOptions,
  itemFormat?: FileItem['detectedFormat'],
): TargetEncoding {
  const q = Math.max(0.1, Math.min(1, bookOptions.quality / 100));

  if (bookOptions.format === 'pdf') {
    if (bookOptions.lossless) {
      return {
        mime: 'image/png',
        ext: 'png',
        opaqueBg: bookOptions.paperColor,
        quality: 1,
        needRgbBytes: true,
      };
    }
    return {
      mime: 'image/jpeg',
      ext: 'jpg',
      opaqueBg: bookOptions.paperColor,
      quality: q,
      needRgbBytes: false,
    };
  }

  if (bookOptions.format === 'epub') {
    if (bookOptions.lossless) {
      return {
        mime: 'image/png',
        ext: 'png',
        opaqueBg: null,
        quality: 1,
        needRgbBytes: false,
      };
    }
    return {
      mime: 'image/jpeg',
      ext: 'jpg',
      opaqueBg: bookOptions.paperColor,
      quality: q,
      needRgbBytes: false,
    };
  }

  if (bookOptions.format === 'cbz') {
    if (bookOptions.imageFormat === 'png') {
      return {
        mime: 'image/png',
        ext: 'png',
        opaqueBg: null,
        quality: 1,
        needRgbBytes: false,
      };
    }
    if (bookOptions.imageFormat === 'webp') {
      return {
        mime: 'image/webp',
        ext: 'webp',
        opaqueBg: null,
        quality: q,
        needRgbBytes: false,
      };
    }
    return {
      mime: 'image/jpeg',
      ext: 'jpg',
      opaqueBg: bookOptions.paperColor,
      quality: q,
      needRgbBytes: false,
    };
  }

  // format === 'stitch'
  const mayHaveAlpha =
    !itemFormat ||
    itemFormat === 'png' ||
    itemFormat === 'webp' ||
    itemFormat === 'avif' ||
    itemFormat === 'gif' ||
    itemFormat === 'svg' ||
    itemFormat === 'ico' ||
    itemFormat === 'tiff' ||
    itemFormat === 'jxl';

  if (bookOptions.imageFormat === 'png' || (bookOptions.imageFormat === 'webp' && mayHaveAlpha)) {
    return {
      mime: 'image/png',
      ext: 'png',
      opaqueBg: null,
      quality: 1,
      needRgbBytes: false,
    };
  }

  if (bookOptions.imageFormat === 'webp') {
    return {
      mime: 'image/webp',
      ext: 'webp',
      opaqueBg: null,
      quality: Math.max(0.92, q),
      needRgbBytes: false,
    };
  }

  return {
    mime: 'image/jpeg',
    ext: 'jpg',
    opaqueBg: bookOptions.stitchBackground || '#ffffff',
    quality: Math.max(0.92, q),
    needRgbBytes: false,
  };
}

function canvasToEncodedBlob(
  canvas: HTMLCanvasElement,
  mime: 'image/jpeg' | 'image/png' | 'image/webp',
  quality: number,
): Promise<{ blob: Blob; mime: 'image/jpeg' | 'image/png' | 'image/webp'; ext: 'jpg' | 'png' | 'webp' }> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (!b) {
          reject(new Error(`Failed to encode canvas to ${mime}.`));
          return;
        }
        // Safari fallback: toBlob('image/webp') can return image/png silently
        if (mime === 'image/webp' && b.type !== 'image/webp') {
          canvas.toBlob(
            (fallback) => {
              if (!fallback) {
                reject(new Error('Failed to encode fallback PNG page.'));
                return;
              }
              resolve({ blob: fallback, mime: 'image/png', ext: 'png' });
            },
            'image/png',
          );
          return;
        }
        const resolvedMime: 'image/jpeg' | 'image/png' | 'image/webp' =
          b.type === 'image/png'
            ? 'image/png'
            : b.type === 'image/webp'
              ? 'image/webp'
              : 'image/jpeg';
        const resolvedExt: 'jpg' | 'png' | 'webp' =
          resolvedMime === 'image/png'
            ? 'png'
            : resolvedMime === 'image/webp'
              ? 'webp'
              : 'jpg';
        resolve({ blob: b, mime: resolvedMime, ext: resolvedExt });
      },
      mime,
      mime === 'image/png' ? undefined : quality,
    );
  });
}

async function decodeViaWorkerToBitmap(
  item: FileItem,
  workerPool: ConversionWorkerPool,
  conversionOptions: ConversionOptions,
): Promise<ImageBitmap> {
  const syntheticItem: FileItem = {
    ...item,
    id: `book-decode-${item.id}-${++decodeSequence}`,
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

async function decodeItemToBitmap(
  item: FileItem,
  bookOptions: BookOptions,
  workerPool: ConversionWorkerPool,
  conversionOptions: ConversionOptions,
): Promise<ImageBitmap> {
  const rotation: RotationDegrees = item.rotation ?? 0;

  // Reuse converted OPFS raster blob when unrotated so orientation stays exact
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
    const convertedBlob = await outputStorage.readBlob(item.storageKey, item.outputMime);
    if (convertedBlob) {
      try {
        return await createImageBitmap(convertedBlob, { imageOrientation: 'from-image' });
      } catch {
        // Fall through to source decoding
      }
    }
  }

  // Decode HEIC, TIFF, JXL, ICO cleanly via the WASM/JS worker pool
  if (
    item.detectedFormat === 'heic' ||
    item.detectedFormat === 'tiff' ||
    item.detectedFormat === 'jxl' ||
    item.detectedFormat === 'ico'
  ) {
    return decodeViaWorkerToBitmap(item, workerPool, conversionOptions);
  }

  // Decode PDF page via PDF.js rasterizer
  if (item.detectedFormat === 'pdf') {
    const pdfBg =
      bookOptions.format === 'stitch'
        ? bookOptions.stitchBackground || '#ffffff'
        : bookOptions.paperColor;
    const raster = await rasterizePdfPage(
      item.file,
      item.pdfPage ?? 1,
      conversionOptions.pdfDpi || 150,
      pdfBg,
    );
    return rgbaToBitmap(raster.rgba, raster.width, raster.height);
  }

  // Decode SVG via DOM vector rasterizer
  if (item.detectedFormat === 'svg') {
    const svgOpts: ConversionOptions = {
      ...conversionOptions,
      resizeMode: 'original',
    };
    const raster = await rasterizeSvgFile(item.file, svgOpts);
    return rgbaToBitmap(raster.rgba, raster.width, raster.height);
  }

  // Fast native browser decode for PNG, JPEG, WebP, AVIF, GIF, BMP, with worker fallback
  try {
    return await createImageBitmap(item.file, { imageOrientation: 'from-image' });
  } catch {
    return decodeViaWorkerToBitmap(item, workerPool, conversionOptions);
  }
}

/**
 * Loads, decodes (all 12 input formats), rotates, optionally downscales, composites,
 * and encodes a single queue item into a memory-safe `PreparedBookPage`.
 */
export async function loadBookPage(
  item: FileItem,
  bookOptions: BookOptions,
  workerPool: ConversionWorkerPool,
  conversionOptions: ConversionOptions,
): Promise<PreparedBookPage> {
  const rotation: RotationDegrees = item.rotation ?? 0;
  const target = resolveTargetEncoding(bookOptions, item.detectedFormat);
  const label = item.name.replace(/\.[^.]+$/, '') || item.name;

  // Zero-recompression fast path when already a JPEG in OPFS matching PDF constraints
  if (
    rotation === 0 &&
    !target.needRgbBytes &&
    target.mime === 'image/jpeg' &&
    item.status === 'done' &&
    item.storageKey &&
    item.outputMime === 'image/jpeg' &&
    item.outputWidth &&
    item.outputHeight &&
    (bookOptions.maxPageEdge === 0 ||
      Math.max(item.outputWidth, item.outputHeight) <= bookOptions.maxPageEdge)
  ) {
    const cachedBytes = await outputStorage.readUint8Array(item.storageKey);
    if (cachedBytes) {
      return {
        bytes: cachedBytes,
        mime: 'image/jpeg',
        ext: 'jpg',
        width: item.outputWidth,
        height: item.outputHeight,
        isCover: false,
        label,
      };
    }
  }

  let bitmap: ImageBitmap | null = null;
  const canvas = document.createElement('canvas');

  try {
    bitmap = await decodeItemToBitmap(item, bookOptions, workerPool, conversionOptions);
    const isQuarterTurn = rotation === 90 || rotation === 270;
    const rotatedW = isQuarterTurn ? bitmap.height : bitmap.width;
    const rotatedH = isQuarterTurn ? bitmap.width : bitmap.height;

    let outW = rotatedW;
    let outH = rotatedH;

    if (bookOptions.maxPageEdge > 0 && Math.max(outW, outH) > bookOptions.maxPageEdge) {
      const scale = bookOptions.maxPageEdge / Math.max(outW, outH);
      outW = Math.max(1, Math.round(outW * scale));
      outH = Math.max(1, Math.round(outH * scale));
    }

    if (outW > MAX_CANVAS_EDGE || outH > MAX_CANVAS_EDGE) {
      const clamp = Math.min(MAX_CANVAS_EDGE / outW, MAX_CANVAS_EDGE / outH);
      outW = Math.max(1, Math.round(outW * clamp));
      outH = Math.max(1, Math.round(outH * clamp));
    }

    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d', { willReadFrequently: target.needRgbBytes });
    if (!ctx) {
      throw new Error(`Could not acquire 2D canvas context while preparing ${item.name}.`);
    }

    if (target.opaqueBg) {
      ctx.fillStyle = target.opaqueBg;
      ctx.fillRect(0, 0, outW, outH);
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    ctx.save();
    if (rotation === 90) {
      ctx.translate(outW, 0);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(bitmap, 0, 0, outH, outW);
    } else if (rotation === 180) {
      ctx.translate(outW, outH);
      ctx.rotate(Math.PI);
      ctx.drawImage(bitmap, 0, 0, outW, outH);
    } else if (rotation === 270) {
      ctx.translate(0, outH);
      ctx.rotate(-Math.PI / 2);
      ctx.drawImage(bitmap, 0, 0, outH, outW);
    } else {
      ctx.drawImage(bitmap, 0, 0, outW, outH);
    }
    ctx.restore();

    let rgbBytes: Uint8Array | undefined;
    if (target.needRgbBytes) {
      const imgData = ctx.getImageData(0, 0, outW, outH);
      rgbBytes = rgbaToRgbBytes(imgData.data, parseHexColor(bookOptions.paperColor));
    }

    const encoded = await canvasToEncodedBlob(canvas, target.mime, target.quality);
    const arrayBuf = await encoded.blob.arrayBuffer();

    return {
      bytes: new Uint8Array(arrayBuf),
      mime: encoded.mime,
      ext: encoded.ext,
      width: outW,
      height: outH,
      isCover: false,
      label,
      rgbBytes,
    };
  } finally {
    if (bitmap) {
      bitmap.close();
    }
    canvas.width = 0;
    canvas.height = 0;
  }
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const words = trimmed.split(/\s+/);
  const lines: string[] = [];
  let current = '';

  const pushWordByChars = (word: string): void => {
    let chunk = '';
    for (const ch of Array.from(word)) {
      const next = chunk + ch;
      if (chunk && ctx.measureText(next).width > maxWidth) {
        lines.push(chunk);
        chunk = ch;
        if (lines.length >= maxLines) return;
      } else {
        chunk = next;
      }
    }
    if (chunk && lines.length < maxLines) {
      current = chunk;
    }
  };

  for (const word of words) {
    if (lines.length >= maxLines) break;
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else if (!current) {
      pushWordByChars(word);
    } else {
      lines.push(current);
      current = '';
      if (lines.length >= maxLines) break;
      if (ctx.measureText(word).width <= maxWidth) {
        current = word;
      } else {
        pushWordByChars(word);
      }
    }
  }

  if (current && lines.length < maxLines) {
    lines.push(current);
  }

  return lines.slice(0, maxLines);
}

/**
 * Renders a crisp, Unicode-safe Title Page onto an HTMLCanvasElement.
 * Caller is responsible for shrinking canvas dimensions to 0x0 after use.
 */
export function renderTitlePageCanvas(
  title: string,
  author: string,
  pageCount: number,
  paperColor: string,
  width = 1200,
  height = 1600,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Could not initialize 2D canvas for Title Page.');
  }

  const normalizedPaper = paperColor.toLowerCase();
  const isDark = normalizedPaper === '#11141a';
  const isCream = normalizedPaper === '#faf6ee';

  const primaryInk = isDark ? '#f4f6fa' : isCream ? '#1e1b18' : '#12151c';
  const secondaryInk = isDark ? '#a8b2c4' : isCream ? '#5e554c' : '#525b6d';
  const accentColor = isDark ? '#818cf8' : isCream ? '#a8763e' : '#4f46e5';
  const borderOuter = isDark
    ? 'rgba(244, 246, 250, 0.20)'
    : isCream
      ? 'rgba(30, 27, 24, 0.22)'
      : 'rgba(18, 21, 28, 0.16)';
  const borderInner = isDark
    ? 'rgba(244, 246, 250, 0.10)'
    : isCream
      ? 'rgba(30, 27, 24, 0.11)'
      : 'rgba(18, 21, 28, 0.08)';

  // Paper fill
  ctx.fillStyle = paperColor;
  ctx.fillRect(0, 0, width, height);

  // Tasteful double-line editorial border
  const insetOuter = Math.round(Math.min(width, height) * 0.065);
  const insetInner = insetOuter + 14;
  ctx.strokeStyle = borderOuter;
  ctx.lineWidth = 2;
  ctx.strokeRect(insetOuter, insetOuter, width - insetOuter * 2, height - insetOuter * 2);

  ctx.strokeStyle = borderInner;
  ctx.lineWidth = 1;
  ctx.strokeRect(insetInner, insetInner, width - insetInner * 2, height - insetInner * 2);

  // Ornamental top accent bar
  const centerX = width / 2;
  ctx.fillStyle = accentColor;
  ctx.fillRect(centerX - 44, Math.round(height * 0.30), 88, 5);

  // Title typography (Unicode-safe serif stack)
  const displayTitle = title.trim() || 'My Photo Book';
  const maxTextW = width - insetInner * 2 - 120;
  let fontSize = displayTitle.length > 42 ? 56 : displayTitle.length > 24 ? 66 : 78;
  ctx.font = `700 ${fontSize}px Georgia, "Times New Roman", "Noto Serif", serif`;
  let titleLines = wrapCanvasText(ctx, displayTitle, maxTextW, 4);
  if (titleLines.length >= 4 && fontSize > 52) {
    fontSize = 52;
    ctx.font = `700 ${fontSize}px Georgia, "Times New Roman", "Noto Serif", serif`;
    titleLines = wrapCanvasText(ctx, displayTitle, maxTextW, 4);
  }

  ctx.fillStyle = primaryInk;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const lineHeight = Math.round(fontSize * 1.28);
  const totalTitleH = titleLines.length * lineHeight;
  const titleStartY = Math.round(height * 0.43 - totalTitleH / 2 + lineHeight / 2);

  for (let i = 0; i < titleLines.length; i++) {
    ctx.fillText(titleLines[i], centerX, titleStartY + i * lineHeight, maxTextW);
  }

  // Subtle horizontal divider below title
  const dividerY = Math.min(Math.round(height * 0.62), titleStartY + totalTitleH + 46);
  ctx.strokeStyle = borderOuter;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(centerX - 72, dividerY);
  ctx.lineTo(centerX + 72, dividerY);
  ctx.stroke();

  // Author line
  const cleanAuthor = author.trim();
  if (cleanAuthor) {
    ctx.fillStyle = secondaryInk;
    ctx.font = '500 34px Inter, system-ui, -apple-system, "Segoe UI", sans-serif';
    const authorLines = wrapCanvasText(ctx, cleanAuthor, maxTextW, 2);
    for (let i = 0; i < authorLines.length; i++) {
      ctx.fillText(authorLines[i], centerX, dividerY + 62 + i * 44, maxTextW);
    }
  }

  // Footer colophon
  const pageNoun = pageCount === 1 ? 'Page' : 'Pages';
  const year = new Date().getFullYear();
  ctx.fillStyle = secondaryInk;
  ctx.font = '500 22px Inter, system-ui, -apple-system, "Segoe UI", sans-serif';
  ctx.fillText(`${pageCount} ${pageNoun}  ·  ${year}`, centerX, height - insetInner - 58);

  return canvas;
}

/**
 * Generates a crisp, Unicode-safe Title Page encoded as a `PreparedBookPage` (`isCover: true`).
 */
export async function renderTitlePage(
  title: string,
  author: string,
  pageCount: number,
  bookOptions: BookOptions,
): Promise<PreparedBookPage> {
  const width = 1200;
  const height = 1600;
  const target = resolveTargetEncoding(bookOptions);
  const canvas = renderTitlePageCanvas(
    title,
    author,
    pageCount,
    bookOptions.paperColor,
    width,
    height,
  );

  try {
    let rgbBytes: Uint8Array | undefined;
    if (target.needRgbBytes) {
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        const imgData = ctx.getImageData(0, 0, width, height);
        rgbBytes = rgbaToRgbBytes(imgData.data, parseHexColor(bookOptions.paperColor));
      }
    }

    const encoded = await canvasToEncodedBlob(canvas, target.mime, Math.max(0.92, target.quality));
    const arrayBuf = await encoded.blob.arrayBuffer();

    return {
      bytes: new Uint8Array(arrayBuf),
      mime: encoded.mime,
      ext: encoded.ext,
      width,
      height,
      isCover: true,
      label: 'Title Page',
      rgbBytes,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
