import type { ConversionOptions, FileItem, RotationDegrees } from '../types/converter';
import { rasterizePdfPage } from './pdfRasterizer';
import { rasterizeSvgFile } from './svgRasterizer';
import type { ConversionWorkerPool } from './workerPool';

/** Normalized point in source image space (`0..1`). */
export interface ScanPoint {
  x: number;
  y: number;
}

/** Ordered document corner quadrilateral: Top-Left, Top-Right, Bottom-Right, Bottom-Left. */
export type ScanQuad = [ScanPoint, ScanPoint, ScanPoint, ScanPoint];

export type ScanFilterMode = 'original' | 'magic-color' | 'grayscale' | 'bw';

export interface ScanEnhanceOptions {
  filter: ScanFilterMode;
  /** User contrast adjustment in `-50..50` (default `0`). */
  contrast: number;
  /** User brightness adjustment in `-50..50` (default `0`). */
  brightness: number;
}

export const FULL_FRAME_QUAD: ScanQuad = [
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 1, y: 1 },
  { x: 0, y: 1 },
];

export const DEFAULT_INSET_QUAD: ScanQuad = [
  { x: 0.06, y: 0.06 },
  { x: 0.94, y: 0.06 },
  { x: 0.94, y: 0.94 },
  { x: 0.06, y: 0.94 },
];

let scannerDecodeSequence = 0;

/** Creates a fresh copy of a ScanQuad so callers never mutate shared constants. */
export function cloneQuad(quad: ScanQuad): ScanQuad {
  return [
    { x: quad[0].x, y: quad[0].y },
    { x: quad[1].x, y: quad[1].y },
    { x: quad[2].x, y: quad[2].y },
    { x: quad[3].x, y: quad[3].y },
  ];
}

function quadShoelaceArea(quad: ScanQuad): number {
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum * 0.5;
}

/**
 * Validates that a normalized quad lies inside `[0, 1]`, is strictly convex with
 * clockwise winding in screen space (y-down), covers at least 1% area, and has
 * every edge length >= 4% of the frame.
 */
export function isValidQuad(quad: ScanQuad): boolean {
  for (let i = 0; i < 4; i++) {
    const p = quad[i];
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
    if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return false;
  }

  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];

    const edgeLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (edgeLen < 0.04) return false;

    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const bcx = c.x - b.x;
    const bcy = c.y - b.y;
    const cross = abx * bcy - aby * bcx;
    if (cross <= 1e-6) return false;
  }

  const area = quadShoelaceArea(quad);
  return area >= 0.01;
}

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

interface EdgeCoord {
  x: number;
  y: number;
  score: number;
}

function pickCornerCluster(
  points: EdgeCoord[],
  ascending: boolean,
): ScanPoint | null {
  if (points.length < 4) return null;
  points.sort((a, b) => (ascending ? a.score - b.score : b.score - a.score));
  const startIdx = Math.min(Math.floor(points.length * 0.004), 8);
  const windowSize = Math.min(Math.max(4, Math.floor(points.length * 0.01)), 18);
  const endIdx = Math.min(points.length, startIdx + windowSize);

  let sx = 0;
  let sy = 0;
  let count = 0;
  for (let i = startIdx; i < endIdx; i++) {
    sx += points[i].x;
    sy += points[i].y;
    count++;
  }
  return count > 0 ? { x: sx / count, y: sy / count } : null;
}

/**
 * Estimates a document quadrilateral from Sobel edge magnitudes on a downscaled copy.
 * Falls back cleanly to `DEFAULT_INSET_QUAD` if no high-contrast border is found.
 */
export function detectDocumentQuad(sourceCanvas: HTMLCanvasElement): ScanQuad {
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;
  if (srcW < 32 || srcH < 32) return cloneQuad(DEFAULT_INSET_QUAD);

  const maxSide = 280;
  const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
  const w = Math.max(24, Math.round(srcW * scale));
  const h = Math.max(24, Math.round(srcH * scale));

  const scratch = document.createElement('canvas');
  scratch.width = w;
  scratch.height = h;

  try {
    const ctx = scratch.getContext('2d', { willReadFrequently: true });
    if (!ctx) return cloneQuad(DEFAULT_INSET_QUAD);

    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);

    const lum = new Float32Array(w * h);
    for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
      lum[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }

    const grad = new Float32Array(w * h);
    let sum = 0;
    let sumSq = 0;
    let interiorCount = 0;

    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        const tl = lum[idx - w - 1];
        const tc = lum[idx - w];
        const tr = lum[idx - w + 1];
        const ml = lum[idx - 1];
        const mr = lum[idx + 1];
        const bl = lum[idx + w - 1];
        const bc = lum[idx + w];
        const br = lum[idx + w + 1];

        const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
        const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
        const mag = Math.hypot(gx, gy);
        grad[idx] = mag;

        if (x >= 2 && x < w - 2 && y >= 2 && y < h - 2) {
          sum += mag;
          sumSq += mag * mag;
          interiorCount++;
        }
      }
    }

    if (interiorCount === 0) return cloneQuad(DEFAULT_INSET_QUAD);

    const mean = sum / interiorCount;
    const variance = Math.max(0, sumSq / interiorCount - mean * mean);
    const stdDev = Math.sqrt(variance);
    const threshold = Math.max(28, Math.min(115, mean + 1.5 * stdDev));

    const strong = new Uint8Array(w * h);
    for (let y = 2; y < h - 2; y++) {
      const row = y * w;
      for (let x = 2; x < w - 2; x++) {
        if (grad[row + x] >= threshold) {
          strong[row + x] = 1;
        }
      }
    }

    const edgeSumPoints: EdgeCoord[] = [];
    const edgeDiffPoints: EdgeCoord[] = [];

    for (let y = 2; y < h - 2; y++) {
      const row = y * w;
      for (let x = 2; x < w - 2; x++) {
        const idx = row + x;
        if (strong[idx] === 0) continue;

        let neighbors = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const nRow = (y + dy) * w;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            neighbors += strong[nRow + x + dx];
          }
        }
        if (neighbors < 2) continue;

        edgeSumPoints.push({ x, y, score: x + y });
        edgeDiffPoints.push({ x, y, score: x - y });
      }
    }

    if (edgeSumPoints.length < 40) return cloneQuad(DEFAULT_INSET_QUAD);

    const tl = pickCornerCluster(edgeSumPoints, true);
    const br = pickCornerCluster(edgeSumPoints, false);
    const tr = pickCornerCluster(edgeDiffPoints, false);
    const bl = pickCornerCluster(edgeDiffPoints, true);

    if (!tl || !tr || !br || !bl) return cloneQuad(DEFAULT_INSET_QUAD);

    const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
    const candidate: ScanQuad = [
      { x: clamp01(tl.x / (w - 1)), y: clamp01(tl.y / (h - 1)) },
      { x: clamp01(tr.x / (w - 1)), y: clamp01(tr.y / (h - 1)) },
      { x: clamp01(br.x / (w - 1)), y: clamp01(br.y / (h - 1)) },
      { x: clamp01(bl.x / (w - 1)), y: clamp01(bl.y / (h - 1)) },
    ];

    if (!isValidQuad(candidate)) return cloneQuad(DEFAULT_INSET_QUAD);

    const area = quadShoelaceArea(candidate);
    if (area < 0.15 || area > 0.95) return cloneQuad(DEFAULT_INSET_QUAD);

    return candidate;
  } finally {
    scratch.width = 0;
    scratch.height = 0;
  }
}

/**
 * Solves an 8x8 linear system `A * x = b` via Gaussian elimination with partial pivoting.
 * Returns null if the system is singular.
 */
function solveHomography(
  dstPts: [ScanPoint, ScanPoint, ScanPoint, ScanPoint],
  srcPts: [ScanPoint, ScanPoint, ScanPoint, ScanPoint],
): Float64Array | null {
  const mat: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const u = dstPts[i].x;
    const v = dstPts[i].y;
    const x = srcPts[i].x;
    const y = srcPts[i].y;

    mat.push([u, v, 1, 0, 0, 0, -u * x, -v * x, x]);
    mat.push([0, 0, 0, u, v, 1, -u * y, -v * y, y]);
  }

  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(mat[col][col]);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(mat[row][col]);
      if (val > pivotAbs) {
        pivotAbs = val;
        pivotRow = row;
      }
    }

    if (pivotAbs < 1e-12) return null;

    if (pivotRow !== col) {
      const tmp = mat[col];
      mat[col] = mat[pivotRow];
      mat[pivotRow] = tmp;
    }

    const pivot = mat[col][col];
    for (let j = col; j <= n; j++) {
      mat[col][j] /= pivot;
    }

    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = mat[row][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        mat[row][j] -= factor * mat[col][j];
      }
    }
  }

  const h = new Float64Array(8);
  for (let i = 0; i < 8; i++) {
    h[i] = mat[i][8];
  }
  return h;
}

/**
 * Applies a 3x3 projective homography from normalized `quad` into a flat rectangular canvas
 * using bilinear resampling for crisp text edges.
 */
export function warpPerspective(
  sourceCanvas: HTMLCanvasElement,
  quad: ScanQuad,
  maxOutputEdge?: number,
): HTMLCanvasElement {
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;
  const maxX = Math.max(0, srcW - 1);
  const maxY = Math.max(0, srcH - 1);

  const srcPts: [ScanPoint, ScanPoint, ScanPoint, ScanPoint] = [
    { x: quad[0].x * maxX, y: quad[0].y * maxY },
    { x: quad[1].x * maxX, y: quad[1].y * maxY },
    { x: quad[2].x * maxX, y: quad[2].y * maxY },
    { x: quad[3].x * maxX, y: quad[3].y * maxY },
  ];

  const topLen = Math.hypot(srcPts[1].x - srcPts[0].x, srcPts[1].y - srcPts[0].y);
  const botLen = Math.hypot(srcPts[2].x - srcPts[3].x, srcPts[2].y - srcPts[3].y);
  const leftLen = Math.hypot(srcPts[3].x - srcPts[0].x, srcPts[3].y - srcPts[0].y);
  const rightLen = Math.hypot(srcPts[2].x - srcPts[1].x, srcPts[2].y - srcPts[1].y);

  const rawW = Math.max(16, Math.max(topLen, botLen));
  const rawH = Math.max(16, Math.max(leftLen, rightLen));
  const capScale =
    maxOutputEdge && maxOutputEdge > 0 && Math.max(rawW, rawH) > maxOutputEdge
      ? maxOutputEdge / Math.max(rawW, rawH)
      : 1;

  const outW = Math.max(16, Math.round(rawW * capScale));
  const outH = Math.max(16, Math.round(rawH * capScale));

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) {
    throw new Error('Canvas 2D context unavailable for perspective warp.');
  }

  const dstPts: [ScanPoint, ScanPoint, ScanPoint, ScanPoint] = [
    { x: 0, y: 0 },
    { x: outW - 1, y: 0 },
    { x: outW - 1, y: outH - 1 },
    { x: 0, y: outH - 1 },
  ];

  const h = solveHomography(dstPts, srcPts);
  if (!h) {
    outCtx.drawImage(sourceCanvas, 0, 0, outW, outH);
    return outCanvas;
  }

  const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  if (!srcCtx) {
    outCtx.drawImage(sourceCanvas, 0, 0, outW, outH);
    return outCanvas;
  }

  const srcData = srcCtx.getImageData(0, 0, srcW, srcH).data;
  const dstImageData = outCtx.createImageData(outW, outH);
  const dstData = dstImageData.data;

  const h0 = h[0];
  const h1 = h[1];
  const h2 = h[2];
  const h3 = h[3];
  const h4 = h[4];
  const h5 = h[5];
  const h6 = h[6];
  const h7 = h[7];

  let dstIdx = 0;
  for (let v = 0; v < outH; v++) {
    const rowX = h1 * v + h2;
    const rowY = h4 * v + h5;
    const rowW = h7 * v + 1;

    for (let u = 0; u < outW; u++) {
      const denom = h6 * u + rowW;
      let sx = (h0 * u + rowX) / denom;
      let sy = (h3 * u + rowY) / denom;

      if (sx < 0) sx = 0;
      else if (sx > maxX) sx = maxX;
      if (sy < 0) sy = 0;
      else if (sy > maxY) sy = maxY;

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const fx = sx - x0;
      const fy = sy - y0;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * srcW + x0) << 2;
      const i10 = (y0 * srcW + x1) << 2;
      const i01 = (y1 * srcW + x0) << 2;
      const i11 = (y1 * srcW + x1) << 2;

      dstData[dstIdx] =
        srcData[i00] * w00 +
        srcData[i10] * w10 +
        srcData[i01] * w01 +
        srcData[i11] * w11;
      dstData[dstIdx + 1] =
        srcData[i00 + 1] * w00 +
        srcData[i10 + 1] * w10 +
        srcData[i01 + 1] * w01 +
        srcData[i11 + 1] * w11;
      dstData[dstIdx + 2] =
        srcData[i00 + 2] * w00 +
        srcData[i10 + 2] * w10 +
        srcData[i01 + 2] * w01 +
        srcData[i11 + 2] * w11;
      dstData[dstIdx + 3] = 255;
      dstIdx += 4;
    }
  }

  outCtx.putImageData(dstImageData, 0, 0);
  return outCanvas;
}

function buildLuminanceIntegral(
  data: Uint8ClampedArray,
  w: number,
  h: number,
): Float64Array {
  const stride = w + 1;
  const integral = new Float64Array(stride * (h + 1));

  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    const prevRow = y * stride;
    const curRow = (y + 1) * stride;
    let p = y * w * 4;
    for (let x = 0; x < w; x++) {
      rowSum += 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
      integral[curRow + x + 1] = integral[prevRow + x + 1] + rowSum;
      p += 4;
    }
  }

  return integral;
}

function sampleLocalMean(
  integral: Float64Array,
  stride: number,
  w: number,
  h: number,
  x: number,
  y: number,
  radius: number,
): number {
  const x0 = x - radius > 0 ? x - radius : 0;
  const y0 = y - radius > 0 ? y - radius : 0;
  const x1 = x + radius < w - 1 ? x + radius : w - 1;
  const y1 = y + radius < h - 1 ? y + radius : h - 1;

  const area = (x1 - x0 + 1) * (y1 - y0 + 1);
  const sum =
    integral[(y1 + 1) * stride + (x1 + 1)] -
    integral[y0 * stride + (x1 + 1)] -
    integral[(y1 + 1) * stride + x0] +
    integral[y0 * stride + x0];

  return sum / area;
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : v;
}

/**
 * Applies a document scan enhancement filter plus user brightness/contrast adjustments
 * directly to `canvas` in place.
 */
export function applyScanFilter(
  canvas: HTMLCanvasElement,
  options: ScanEnhanceOptions,
): void {
  const { filter, contrast, brightness } = options;
  if (filter === 'original' && contrast === 0 && brightness === 0) {
    return;
  }

  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;

  const imgData = ctx.getImageData(0, 0, w, h);
  const data = imgData.data;

  const bOffset = brightness * 1.6;
  const cScaled = Math.max(-120, Math.min(120, contrast * 1.8));
  const cFactor = (259 * (cScaled + 255)) / (255 * (259 - cScaled));
  const hasUserTone = contrast !== 0 || brightness !== 0;

  if (filter === 'original') {
    for (let i = 0; i < data.length; i += 4) {
      data[i] = clampByte(cFactor * (data[i] - 128) + 128 + bOffset);
      data[i + 1] = clampByte(cFactor * (data[i + 1] - 128) + 128 + bOffset);
      data[i + 2] = clampByte(cFactor * (data[i + 2] - 128) + 128 + bOffset);
      data[i + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
    return;
  }

  const stride = w + 1;
  const integral = buildLuminanceIntegral(data, w, h);

  if (filter === 'magic-color') {
    const radius = Math.max(16, Math.round(Math.min(w, h) / 16));
    let p = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const bg = Math.max(24, sampleLocalMean(integral, stride, w, h, x, y, radius));
        const gain = Math.min(3.0, 245 / bg);

        let r = data[p] * gain;
        let g = data[p + 1] * gain;
        let b = data[p + 2] * gain;

        r = (r - 128) * 1.2 + 132;
        g = (g - 128) * 1.2 + 132;
        b = (b - 128) * 1.2 + 132;

        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        r = lum + (r - lum) * 1.15;
        g = lum + (g - lum) * 1.15;
        b = lum + (b - lum) * 1.15;

        if (hasUserTone) {
          r = cFactor * (r - 128) + 128 + bOffset;
          g = cFactor * (g - 128) + 128 + bOffset;
          b = cFactor * (b - 128) + 128 + bOffset;
        }

        data[p] = clampByte(r);
        data[p + 1] = clampByte(g);
        data[p + 2] = clampByte(b);
        data[p + 3] = 255;
        p += 4;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return;
  }

  if (filter === 'grayscale') {
    const radius = Math.max(16, Math.round(Math.min(w, h) / 16));
    let p = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const bg = Math.max(24, sampleLocalMean(integral, stride, w, h, x, y, radius));
        const gain = Math.min(3.0, 245 / bg);
        const lum = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) * gain;

        let val = (lum - 130) * 1.38 + 146;
        if (hasUserTone) {
          val = cFactor * (val - 128) + 128 + bOffset;
        }

        const byte = clampByte(val);
        data[p] = byte;
        data[p + 1] = byte;
        data[p + 2] = byte;
        data[p + 3] = 255;
        p += 4;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return;
  }

  // B&W Scan: Bradley-style adaptive thresholding with blank-paper noise guard and soft ramp
  const radius = Math.max(10, Math.round(Math.min(w, h) / 28));
  const bias = Math.max(0.65, Math.min(0.98, 0.87 - brightness * 0.002 + contrast * 0.001));
  const whiteGuard = Math.max(180, Math.min(245, 218 - brightness * 0.35));

  let p = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
      let out: number;
      if (lum >= whiteGuard) {
        out = 255;
      } else {
        const localBg = sampleLocalMean(integral, stride, w, h, x, y, radius);
        const thresh = localBg * bias;
        const diff = lum - thresh;
        if (diff <= -3) {
          out = 0;
        } else if (diff >= 3) {
          out = 255;
        } else {
          out = ((diff + 3) / 6) * 255;
        }
      }

      data[p] = out;
      data[p + 1] = out;
      data[p + 2] = out;
      data[p + 3] = 255;
      p += 4;
    }
  }
  ctx.putImageData(imgData, 0, 0);
}

/**
 * Encodes a scanned canvas to a File: lossless PNG for `bw` text clarity,
 * high-quality JPEG (`0.92`) for `original`, `magic-color`, and `grayscale`.
 */
export async function exportScannedCanvasToFile(
  canvas: HTMLCanvasElement,
  originalName: string,
  filter: ScanFilterMode,
): Promise<File> {
  const usePng = filter === 'bw';
  const mime = usePng ? 'image/png' : 'image/jpeg';
  const ext = usePng ? 'png' : 'jpg';

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error('Failed to export scanned document image.'));
      },
      mime,
      usePng ? undefined : 0.92,
    );
  });

  const base = originalName.replace(/\.[^.]+$/, '') || 'document';
  const stem = base.endsWith('-scan') ? base : `${base}-scan`;
  return new File([blob], `${stem}.${ext}`, { type: mime });
}
