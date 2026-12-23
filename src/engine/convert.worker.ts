/// <reference lib="webworker" />

import {
  FORMAT_SPECS,
  type ConversionOptions,
  type InputFormat,
  type RotationDegrees,
  type WorkerConvertRequest,
  type WorkerResponseMessage,
} from '../types/converter';
import {
  encodeBmp,
  encodeSvgWrapper,
  extractBestIcoFrame,
  packPngFramesToIco,
  parseHexColor,
} from './binaryCodecs';
import { extractJpegExifSegment, injectJpegExifSegment } from './exif';
import { encodeSinglePagePdf, rgbaToRgbBytes } from './pdfCodec';
import {
  decodeAvifWasm,
  decodeHeicWasm,
  decodeJpegWasm,
  decodeJxlWasm,
  decodeTiffJs,
  decodeWebpWasm,
  encodeAvifWasm,
  encodeGifJs,
  encodeJxlWasm,
  encodeMozJpegWasm,
  encodeTiffJs,
  encodeWebpWasm,
  optimizePngWasm,
} from './wasmCodecs';

const workerScope = self as unknown as DedicatedWorkerGlobalScope;

function postProgress(jobId: string, stage: string, progress: number): void {
  const msg: WorkerResponseMessage = {
    type: 'progress',
    jobId,
    stage,
    progress,
  };
  workerScope.postMessage(msg);
}

interface DecodedSurface {
  width: number;
  height: number;
  bitmap?: ImageBitmap;
  imageData?: ImageData;
  decoderLabel: string;
}

async function decodeInput(
  req: WorkerConvertRequest,
): Promise<DecodedSurface> {
  const { inputFormat, inputMime, buffer } = req;

  // Pre-decoded SVG RGBA passed from main thread
  if (req.preDecodedRgba && req.preDecodedWidth && req.preDecodedHeight) {
    const clamped = new Uint8ClampedArray(req.preDecodedRgba);
    return {
      width: req.preDecodedWidth,
      height: req.preDecodedHeight,
      imageData: new ImageData(clamped, req.preDecodedWidth, req.preDecodedHeight),
      decoderLabel: 'SVG Vector Rasterizer',
    };
  }

  const bytes = new Uint8Array(buffer);

  if (inputFormat === 'heic') {
    const imageData = await decodeHeicWasm(bytes);
    return {
      width: imageData.width,
      height: imageData.height,
      imageData,
      decoderLabel: 'libheif WASM',
    };
  }

  if (inputFormat === 'tiff') {
    const imageData = await decodeTiffJs(buffer);
    return {
      width: imageData.width,
      height: imageData.height,
      imageData,
      decoderLabel: 'UTIF2 Decoder',
    };
  }

  if (inputFormat === 'jxl') {
    // Try native first (Safari/Chrome with JXL flag), fallback to libjxl WASM
    try {
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jxl' }), {
        imageOrientation: 'from-image',
      });
      return {
        width: bmp.width,
        height: bmp.height,
        bitmap: bmp,
        decoderLabel: 'Native JXL',
      };
    } catch {
      const imageData = await decodeJxlWasm(bytes);
      return {
        width: imageData.width,
        height: imageData.height,
        imageData,
        decoderLabel: 'libjxl WASM',
      };
    }
  }

  if (inputFormat === 'ico') {
    const frame = extractBestIcoFrame(buffer);
    if (frame.kind === 'png') {
      const bmp = await createImageBitmap(new Blob([frame.pngBytes.buffer as ArrayBuffer], { type: 'image/png' }));
      return {
        width: bmp.width,
        height: bmp.height,
        bitmap: bmp,
        decoderLabel: 'ICO PNG Frame',
      };
    }
    const imageData = new ImageData(new Uint8ClampedArray(frame.rgba), frame.width, frame.height);
    return {
      width: frame.width,
      height: frame.height,
      imageData,
      decoderLabel: 'ICO DIB Frame',
    };
  }

  // Fast native browser decode path for PNG, JPEG, WebP, AVIF, GIF, BMP
  try {
    const blob = new Blob([bytes], { type: inputMime || mimeFromInput(inputFormat) });
    const bmp = await createImageBitmap(blob, {
      imageOrientation: 'from-image',
    });
    return {
      width: bmp.width,
      height: bmp.height,
      bitmap: bmp,
      decoderLabel: 'Native Hardware Decode',
    };
  } catch (nativeErr) {
    // Graceful WASM decode fallbacks if browser lacks native support
    if (inputFormat === 'avif') {
      const imageData = await decodeAvifWasm(bytes);
      return {
        width: imageData.width,
        height: imageData.height,
        imageData,
        decoderLabel: 'libavif WASM',
      };
    }
    if (inputFormat === 'webp') {
      const imageData = await decodeWebpWasm(bytes);
      return {
        width: imageData.width,
        height: imageData.height,
        imageData,
        decoderLabel: 'libwebp WASM',
      };
    }
    if (inputFormat === 'jpeg') {
      const imageData = await decodeJpegWasm(bytes);
      return {
        width: imageData.width,
        height: imageData.height,
        imageData,
        decoderLabel: 'MozJPEG WASM',
      };
    }
    throw new Error(
      `Unsupported or corrupted image (${inputFormat}): ${
        nativeErr instanceof Error ? nativeErr.message : String(nativeErr)
      }`,
    );
  }
}

function mimeFromInput(format: InputFormat): string {
  if (format === 'heic') return 'image/heic';
  if (format === 'unknown') return 'application/octet-stream';
  return FORMAT_SPECS[format].mime;
}

interface DrawGeometry {
  targetWidth: number;
  targetHeight: number;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
}

function computeGeometry(
  srcW: number,
  srcH: number,
  opts: ConversionOptions,
): DrawGeometry {
  let targetW = srcW;
  let targetH = srcH;
  let sx = 0;
  let sy = 0;
  let sw = srcW;
  let sh = srcH;
  let dx = 0;
  let dy = 0;
  let dw = srcW;
  let dh = srcH;

  if (opts.resizeMode === 'percent') {
    const factor = Math.max(0.05, Math.min(4, opts.scalePercent / 100));
    targetW = Math.max(1, Math.round(srcW * factor));
    targetH = Math.max(1, Math.round(srcH * factor));
    dw = targetW;
    dh = targetH;
  } else if (opts.resizeMode === 'fit') {
    const maxW = Math.max(1, opts.maxWidth || srcW);
    const maxH = Math.max(1, opts.maxHeight || srcH);
    const ratio = Math.min(1, maxW / srcW, maxH / srcH);
    targetW = Math.max(1, Math.round(srcW * ratio));
    targetH = Math.max(1, Math.round(srcH * ratio));
    dw = targetW;
    dh = targetH;
  } else if (opts.resizeMode === 'exact') {
    targetW = Math.max(1, opts.maxWidth || srcW);
    targetH = Math.max(1, opts.maxHeight || srcH);

    if (opts.fitStrategy === 'stretch') {
      dw = targetW;
      dh = targetH;
    } else if (opts.fitStrategy === 'contain') {
      const ratio = Math.min(targetW / srcW, targetH / srcH);
      dw = Math.max(1, Math.round(srcW * ratio));
      dh = Math.max(1, Math.round(srcH * ratio));
      dx = Math.round((targetW - dw) / 2);
      dy = Math.round((targetH - dh) / 2);
    } else {
      // cover: center-crop source
      const srcAspect = srcW / srcH;
      const dstAspect = targetW / targetH;
      if (srcAspect > dstAspect) {
        sw = Math.round(srcH * dstAspect);
        sx = Math.round((srcW - sw) / 2);
      } else {
        sh = Math.round(srcW / dstAspect);
        sy = Math.round((srcH - sh) / 2);
      }
      dw = targetW;
      dh = targetH;
    }
  }

  // Browser OffscreenCanvas safe dimension clamp (prevents silent GPU canvas crashes)
  const MAX_DIM = 16384;
  if (targetW > MAX_DIM || targetH > MAX_DIM) {
    const clampRatio = Math.min(MAX_DIM / targetW, MAX_DIM / targetH);
    targetW = Math.max(1, Math.round(targetW * clampRatio));
    targetH = Math.max(1, Math.round(targetH * clampRatio));
    dx = Math.round(dx * clampRatio);
    dy = Math.round(dy * clampRatio);
    dw = Math.max(1, Math.round(dw * clampRatio));
    dh = Math.max(1, Math.round(dh * clampRatio));
  }

  return { targetWidth: targetW, targetHeight: targetH, sx, sy, sw, sh, dx, dy, dw, dh };
}

async function renderToCanvas(
  surface: DecodedSurface,
  geom: DrawGeometry,
  fillMatte: boolean,
  matteColor: string,
  rotation: RotationDegrees = 0,
): Promise<OffscreenCanvas> {
  const canvas = new OffscreenCanvas(geom.targetWidth, geom.targetHeight);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('OffscreenCanvas 2D context is unavailable.');

  if (fillMatte) {
    ctx.fillStyle = matteColor;
    ctx.fillRect(0, 0, geom.targetWidth, geom.targetHeight);
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  let rawSource: ImageBitmap | OffscreenCanvas;
  let tempBitmap: ImageBitmap | null = null;
  let tempCanvas: OffscreenCanvas | null = null;
  let rotatedCanvas: OffscreenCanvas | null = null;

  try {
    if (surface.bitmap) {
      rawSource = surface.bitmap;
    } else if (surface.imageData) {
      try {
        tempBitmap = await createImageBitmap(surface.imageData);
        rawSource = tempBitmap;
      } catch {
        tempCanvas = new OffscreenCanvas(surface.width, surface.height);
        const tctx = tempCanvas.getContext('2d');
        if (!tctx) throw new Error('Failed to create staging canvas.');
        tctx.putImageData(surface.imageData, 0, 0);
        rawSource = tempCanvas;
      }
    } else {
      throw new Error('Decoded image contains no pixel surface.');
    }

    let drawSource: ImageBitmap | OffscreenCanvas = rawSource;

    if (rotation === 90 || rotation === 180 || rotation === 270) {
      const rotW = rotation === 90 || rotation === 270 ? surface.height : surface.width;
      const rotH = rotation === 90 || rotation === 270 ? surface.width : surface.height;
      rotatedCanvas = new OffscreenCanvas(rotW, rotH);
      const rctx = rotatedCanvas.getContext('2d');
      if (!rctx) throw new Error('Failed to create rotated staging canvas.');
      rctx.imageSmoothingEnabled = false;
      if (rotation === 90) {
        rctx.translate(rotW, 0);
        rctx.rotate(Math.PI / 2);
      } else if (rotation === 180) {
        rctx.translate(rotW, rotH);
        rctx.rotate(Math.PI);
      } else {
        rctx.translate(0, rotH);
        rctx.rotate(-Math.PI / 2);
      }
      rctx.drawImage(rawSource, 0, 0);
      drawSource = rotatedCanvas;
    }

    ctx.drawImage(
      drawSource,
      geom.sx,
      geom.sy,
      geom.sw,
      geom.sh,
      geom.dx,
      geom.dy,
      geom.dw,
      geom.dh,
    );
  } finally {
    if (tempBitmap) tempBitmap.close();
    if (tempCanvas) {
      tempCanvas.width = 0;
      tempCanvas.height = 0;
    }
    if (rotatedCanvas) {
      rotatedCanvas.width = 0;
      rotatedCanvas.height = 0;
    }
  }

  return canvas;
}

async function encodeIcoFromCanvas(
  sourceCanvas: OffscreenCanvas,
  sizes: number[],
): Promise<ArrayBuffer> {
  const validSizes = [...new Set(sizes.filter((s) => s >= 16 && s <= 256))].sort(
    (a, b) => a - b,
  );
  const targetSizes = validSizes.length > 0 ? validSizes : [16, 32, 48, 64, 128, 256];
  const frames: Array<{ size: number; png: Uint8Array }> = [];

  for (const size of targetSizes) {
    const iconCanvas = new OffscreenCanvas(size, size);
    const ctx = iconCanvas.getContext('2d');
    if (!ctx) throw new Error('Could not initialize ICO canvas.');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // Fit preserving aspect ratio centered inside square icon
    const ratio = Math.min(size / sourceCanvas.width, size / sourceCanvas.height);
    const dw = Math.max(1, Math.round(sourceCanvas.width * ratio));
    const dh = Math.max(1, Math.round(sourceCanvas.height * ratio));
    const dx = Math.round((size - dw) / 2);
    const dy = Math.round((size - dh) / 2);
    ctx.drawImage(sourceCanvas, dx, dy, dw, dh);

    const blob = await iconCanvas.convertToBlob({ type: 'image/png' });
    const buf = await blob.arrayBuffer();
    frames.push({ size, png: new Uint8Array(buf) });
    iconCanvas.width = 0;
    iconCanvas.height = 0;
  }

  return packPngFramesToIco(frames);
}

async function handleConvert(req: WorkerConvertRequest): Promise<void> {
  const startTime = performance.now();
  const { jobId, options, inputFormat } = req;
  const spec = FORMAT_SPECS[options.format];
  const rotation: RotationDegrees = req.rotation ?? 0;

  // Preserve EXIF segment before buffer is consumed if JPEG -> JPEG and user disabled stripping
  // Skip preserving stale EXIF orientation tag when user explicitly rotated pixels
  let preservedExif: Uint8Array | null = null;
  if (!options.stripMetadata && rotation === 0 && inputFormat === 'jpeg' && options.format === 'jpeg') {
    preservedExif = extractJpegExifSegment(req.buffer);
  }

  postProgress(jobId, 'Decoding source pixels', 15);
  const surface = await decodeInput(req);

  const sourceWidth = surface.width;
  const sourceHeight = surface.height;
  const isQuarterTurn = rotation === 90 || rotation === 270;
  const effectiveWidth = isQuarterTurn ? sourceHeight : sourceWidth;
  const effectiveHeight = isQuarterTurn ? sourceWidth : sourceHeight;

  postProgress(jobId, 'Resizing & compositing', 42);
  const geom = computeGeometry(effectiveWidth, effectiveHeight, options);
  const needsOpaqueMatte = !spec.supportsAlpha || (options.resizeMode === 'exact' && options.fitStrategy === 'contain' && !spec.supportsAlpha);

  const canvas = await renderToCanvas(
    surface,
    geom,
    needsOpaqueMatte,
    options.matteColor,
    rotation,
  );

  // Immediately free source bitmap to keep peak big-file RAM minimal
  if (surface.bitmap) {
    surface.bitmap.close();
    surface.bitmap = undefined;
  }
  surface.imageData = undefined;

  postProgress(jobId, `Encoding ${spec.label}`, 68);

  let outputBuffer: ArrayBuffer;
  let codecUsed = spec.engineLabel;
  let metadataStripped = true;

  const isLargeImage = geom.targetWidth * geom.targetHeight > 12_000_000;

  try {
    switch (options.format) {
      case 'jpeg': {
        if (options.useMozJpeg) {
          const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
          const imgData = ctx.getImageData(0, 0, geom.targetWidth, geom.targetHeight);
          outputBuffer = await encodeMozJpegWasm(imgData, options.quality);
          codecUsed = 'MozJPEG WASM';
        } else {
          const blob = await canvas.convertToBlob({
            type: 'image/jpeg',
            quality: options.quality / 100,
          });
          outputBuffer = await blob.arrayBuffer();
          codecUsed = 'Native JPEG';
        }
        if (preservedExif && !options.stripMetadata) {
          outputBuffer = injectJpegExifSegment(outputBuffer, preservedExif);
          metadataStripped = false;
        }
        break;
      }

      case 'png': {
        const blob = await canvas.convertToBlob({ type: 'image/png' });
        const rawBuf = await blob.arrayBuffer();
        if (options.optimizePng) {
          postProgress(jobId, 'Running OxiPNG lossless compression', 84);
          const level = isLargeImage ? 1 : Math.min(3, Math.max(1, Math.round(options.effort / 3)));
          outputBuffer = await optimizePngWasm(new Uint8Array(rawBuf), level);
          codecUsed = `OxiPNG WASM (L${level})`;
        } else {
          outputBuffer = rawBuf;
          codecUsed = 'Native PNG';
        }
        break;
      }

      case 'webp': {
        // Use fast native WebP for non-lossless when effort <= 5; use libwebp WASM for lossless, high effort, or Safari fallback
        let nativeBuf: ArrayBuffer | null = null;
        if (!options.lossless && options.effort <= 5) {
          const blob = await canvas.convertToBlob({
            type: 'image/webp',
            quality: options.quality / 100,
          });
          if (blob.type === 'image/webp') {
            nativeBuf = await blob.arrayBuffer();
          }
        }
        if (nativeBuf) {
          outputBuffer = nativeBuf;
          codecUsed = 'Native WebP';
        } else {
          const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
          const imgData = ctx.getImageData(0, 0, geom.targetWidth, geom.targetHeight);
          outputBuffer = await encodeWebpWasm(
            imgData,
            options.quality,
            options.lossless,
            options.effort,
            isLargeImage,
          );
          codecUsed = options.lossless ? 'libwebp WASM (Lossless)' : 'libwebp WASM';
        }
        break;
      }

      case 'avif': {
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        const imgData = ctx.getImageData(0, 0, geom.targetWidth, geom.targetHeight);
        outputBuffer = await encodeAvifWasm(
          imgData,
          options.quality,
          options.lossless,
          options.effort,
        );
        codecUsed = options.lossless ? 'libavif WASM (Lossless)' : 'libavif WASM';
        break;
      }

      case 'jxl': {
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        const imgData = ctx.getImageData(0, 0, geom.targetWidth, geom.targetHeight);
        outputBuffer = await encodeJxlWasm(
          imgData,
          options.quality,
          options.lossless,
          options.effort,
        );
        codecUsed = options.lossless ? 'libjxl WASM (Lossless)' : 'libjxl WASM';
        break;
      }

      case 'tiff': {
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        const imgData = ctx.getImageData(0, 0, geom.targetWidth, geom.targetHeight);
        outputBuffer = await encodeTiffJs(imgData.data, geom.targetWidth, geom.targetHeight);
        codecUsed = 'UTIF2 RGBA TIFF';
        break;
      }

      case 'gif': {
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        const imgData = ctx.getImageData(0, 0, geom.targetWidth, geom.targetHeight);
        outputBuffer = await encodeGifJs(imgData.data, geom.targetWidth, geom.targetHeight);
        codecUsed = 'gifenc 256-color';
        break;
      }

      case 'bmp': {
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        const imgData = ctx.getImageData(0, 0, geom.targetWidth, geom.targetHeight);
        outputBuffer = encodeBmp(
          imgData.data,
          geom.targetWidth,
          geom.targetHeight,
          options.matteColor,
        );
        codecUsed = 'Native 24-bit BMP';
        break;
      }

      case 'ico': {
        outputBuffer = await encodeIcoFromCanvas(canvas, options.icoSizes);
        codecUsed = `Multi-Size ICO (${options.icoSizes.length} sizes)`;
        break;
      }

      case 'svg': {
        const blob = await canvas.convertToBlob({ type: 'image/png' });
        const pngBuf = await blob.arrayBuffer();
        outputBuffer = encodeSvgWrapper(
          new Uint8Array(pngBuf),
          geom.targetWidth,
          geom.targetHeight,
        );
        codecUsed = 'Self-Contained SVG';
        break;
      }

      case 'pdf': {
        const pageLabel =
          options.pdfPageSize === 'a4'
            ? 'A4'
            : options.pdfPageSize === 'a5'
              ? 'A5'
              : options.pdfPageSize === 'letter'
                ? 'Letter'
                : 'Fit';
        if (options.lossless) {
          const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
          const imgData = ctx.getImageData(0, 0, geom.targetWidth, geom.targetHeight);
          const rgb = rgbaToRgbBytes(imgData.data, parseHexColor(options.matteColor));
          outputBuffer = encodeSinglePagePdf(
            {
              encoding: 'flate-rgb',
              rgbBytes: rgb,
              width: geom.targetWidth,
              height: geom.targetHeight,
            },
            options.pdfPageSize,
          );
          codecUsed = `PDF 1.4 Lossless (${pageLabel})`;
        } else {
          const blob = await canvas.convertToBlob({
            type: 'image/jpeg',
            quality: options.quality / 100,
          });
          const jpegBuf = await blob.arrayBuffer();
          outputBuffer = encodeSinglePagePdf(
            {
              encoding: 'jpeg',
              bytes: new Uint8Array(jpegBuf),
              width: geom.targetWidth,
              height: geom.targetHeight,
            },
            options.pdfPageSize,
          );
          codecUsed = `PDF 1.4 (${pageLabel})`;
        }
        break;
      }

      default:
        throw new Error(`Unsupported output format: ${String(options.format)}`);
    }
  } finally {
    // Release GPU/RAM backing store of OffscreenCanvas immediately
    canvas.width = 0;
    canvas.height = 0;
  }

  postProgress(jobId, 'Finalizing output', 96);

  const durationMs = Math.max(1, Math.round(performance.now() - startTime));
  const resultMsg: WorkerResponseMessage = {
    type: 'result',
    jobId,
    outputBuffer,
    outputMime: spec.mime,
    outputExt: spec.ext,
    width: options.format === 'ico' ? Math.max(...options.icoSizes, 256) : geom.targetWidth,
    height: options.format === 'ico' ? Math.max(...options.icoSizes, 256) : geom.targetHeight,
    sourceWidth,
    sourceHeight,
    codecUsed,
    metadataStripped,
    durationMs,
  };

  // Zero-copy transfer back to main thread
  workerScope.postMessage(resultMsg, [outputBuffer]);
}

workerScope.onmessage = (event: MessageEvent<WorkerConvertRequest>) => {
  const data = event.data;
  if (data.type !== 'convert') return;
  handleConvert(data).catch((err: unknown) => {
    const msg: WorkerResponseMessage = {
      type: 'error',
      jobId: data.jobId,
      error: err instanceof Error ? err.message : String(err),
    };
    workerScope.postMessage(msg);
  });
};
