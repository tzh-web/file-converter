import type { BookOptions, PreparedBookPage } from '../types/converter';

const MAX_CANVAS_EDGE = 16384;
const MAX_CANVAS_AREA = 80_000_000; // ~80 MP safety ceiling

interface PlacementRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface LayoutPlan {
  totalW: number;
  totalH: number;
  rects: PlacementRect[];
}

export interface StitchedImageResult {
  blob: Blob;
  width: number;
  height: number;
  ext: 'jpg' | 'png' | 'webp';
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  warning?: string;
}

/**
 * Stitches prepared book pages into a single continuous image (vertical strip, horizontal strip,
 * 2-column grid, or 3-column grid).
 *
 * Includes a Big-File Canvas Safety Guard clamping dimensions to <= 16,384 px per edge and
 * <= 80 MP total area, and decodes/draws pages strictly one at a time via ImageBitmap to keep
 * peak RAM usage minimal.
 */
export async function stitchBookImages(
  pages: PreparedBookPage[],
  options: BookOptions,
): Promise<StitchedImageResult> {
  if (pages.length === 0) {
    throw new Error('Cannot stitch images: at least one page is required.');
  }

  const gap = clampInt(options.stitchGap, 0, 64);
  const layout = computeLayout(pages, options.stitchDirection, options.stitchMatchSize, gap);

  // Big-File Canvas Safety Guard: compute proportional downscale upfront
  let scale = 1;
  if (layout.totalW > MAX_CANVAS_EDGE) {
    scale = Math.min(scale, MAX_CANVAS_EDGE / layout.totalW);
  }
  if (layout.totalH > MAX_CANVAS_EDGE) {
    scale = Math.min(scale, MAX_CANVAS_EDGE / layout.totalH);
  }
  const rawArea = layout.totalW * layout.totalH;
  if (rawArea * scale * scale > MAX_CANVAS_AREA) {
    scale = Math.min(scale, Math.sqrt(MAX_CANVAS_AREA / rawArea));
  }

  let finalW =
    scale < 1
      ? Math.max(1, Math.min(MAX_CANVAS_EDGE, Math.floor(layout.totalW * scale)))
      : layout.totalW;
  let finalH =
    scale < 1
      ? Math.max(1, Math.min(MAX_CANVAS_EDGE, Math.floor(layout.totalH * scale)))
      : layout.totalH;

  // Defensive post-floor check to guarantee area never exceeds MAX_CANVAS_AREA
  if (finalW * finalH > MAX_CANVAS_AREA) {
    const refine = Math.sqrt(MAX_CANVAS_AREA / (finalW * finalH));
    finalW = Math.max(1, Math.floor(finalW * refine));
    finalH = Math.max(1, Math.floor(finalH * refine));
    scale = Math.min(finalW / layout.totalW, finalH / layout.totalH);
  }

  const warning =
    scale < 1
      ? `Scaled down from ${layout.totalW}×${layout.totalH} to ${finalW}×${finalH} to stay within browser canvas limits.`
      : undefined;

  const targetSpec = resolveOutputFormat(options.imageFormat);
  const rawBg = (options.stitchBackground || options.paperColor || '#ffffff').trim();
  const isTransparentBg = rawBg.toLowerCase() === 'transparent';
  const fillBg = isTransparentBg && targetSpec.ext === 'jpg' ? '#ffffff' : rawBg || '#ffffff';

  const canvas = document.createElement('canvas');
  canvas.width = finalW;
  canvas.height = finalH;

  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize 2D canvas context for image stitching.');
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    if (!isTransparentBg || targetSpec.ext === 'jpg') {
      ctx.fillStyle = fillBg;
      ctx.fillRect(0, 0, finalW, finalH);
    }

    // Draw pages one at a time and release each ImageBitmap immediately
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      const baseRect = layout.rects[i];
      const dx = scale < 1 ? Math.min(finalW - 1, Math.round(baseRect.x * scale)) : baseRect.x;
      const dy = scale < 1 ? Math.min(finalH - 1, Math.round(baseRect.y * scale)) : baseRect.y;
      const dw =
        scale < 1
          ? Math.max(1, Math.min(finalW - dx, Math.round(baseRect.w * scale)))
          : baseRect.w;
      const dh =
        scale < 1
          ? Math.max(1, Math.min(finalH - dy, Math.round(baseRect.h * scale)))
          : baseRect.h;

      const pageBuffer = page.bytes.buffer.slice(
        page.bytes.byteOffset,
        page.bytes.byteOffset + page.bytes.byteLength,
      ) as ArrayBuffer;
      const bitmap = await createImageBitmap(new Blob([pageBuffer], { type: page.mime }));
      try {
        ctx.drawImage(bitmap, dx, dy, dw, dh);
      } finally {
        bitmap.close();
      }
    }

    const qualityParam =
      targetSpec.mime === 'image/png'
        ? undefined
        : Math.max(0.01, Math.min(1, (Number.isFinite(options.quality) ? options.quality : 85) / 100));

    const blob = await canvasToBlob(canvas, targetSpec.mime, qualityParam);

    // Ensure returned ext/mime match the actual browser-encoded Blob type (e.g. Safari WebP fallback)
    const actualSpec = reconcileEncodedFormat(blob.type, targetSpec);

    return {
      blob,
      width: finalW,
      height: finalH,
      ext: actualSpec.ext,
      mime: actualSpec.mime,
      ...(warning ? { warning } : {}),
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function computeLayout(
  pages: PreparedBookPage[],
  direction: BookOptions['stitchDirection'],
  matchSize: boolean,
  gap: number,
): LayoutPlan {
  const dims = pages.map((p) => ({
    w: Math.max(1, Math.round(p.width)),
    h: Math.max(1, Math.round(p.height)),
  }));

  if (direction === 'vertical') {
    const maxW = Math.max(...dims.map((d) => d.w));
    const rects: PlacementRect[] = [];
    let y = 0;

    for (let i = 0; i < dims.length; i++) {
      const { w: srcW, h: srcH } = dims[i];
      const w = matchSize ? maxW : srcW;
      const h = matchSize ? Math.max(1, Math.round((srcH * maxW) / srcW)) : srcH;
      const x = matchSize ? 0 : Math.round((maxW - w) / 2);
      rects.push({ x, y, w, h });
      y += h + (i < dims.length - 1 ? gap : 0);
    }

    return { totalW: maxW, totalH: Math.max(1, y), rects };
  }

  if (direction === 'horizontal') {
    const maxH = Math.max(...dims.map((d) => d.h));
    const rects: PlacementRect[] = [];
    let x = 0;

    for (let i = 0; i < dims.length; i++) {
      const { w: srcW, h: srcH } = dims[i];
      const h = matchSize ? maxH : srcH;
      const w = matchSize ? Math.max(1, Math.round((srcW * maxH) / srcH)) : srcW;
      const y = matchSize ? 0 : Math.round((maxH - h) / 2);
      rects.push({ x, y, w, h });
      x += w + (i < dims.length - 1 ? gap : 0);
    }

    return { totalW: Math.max(1, x), totalH: maxH, rects };
  }

  // Grid layout: 'grid-2' or 'grid-3'
  const requestedCols = direction === 'grid-3' ? 3 : 2;
  const cols = Math.min(requestedCols, dims.length);
  const rows = Math.ceil(dims.length / cols);
  const maxW = Math.max(...dims.map((d) => d.w));

  const sized = dims.map(({ w: srcW, h: srcH }) =>
    matchSize
      ? { w: maxW, h: Math.max(1, Math.round((srcH * maxW) / srcW)) }
      : { w: srcW, h: srcH },
  );

  const colWidths = new Array<number>(cols).fill(0);
  const rowHeights = new Array<number>(rows).fill(0);

  for (let i = 0; i < sized.length; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    colWidths[c] = Math.max(colWidths[c], sized[i].w);
    rowHeights[r] = Math.max(rowHeights[r], sized[i].h);
  }

  const colOffsets = new Array<number>(cols).fill(0);
  for (let c = 1; c < cols; c++) {
    colOffsets[c] = colOffsets[c - 1] + colWidths[c - 1] + gap;
  }

  const rowOffsets = new Array<number>(rows).fill(0);
  for (let r = 1; r < rows; r++) {
    rowOffsets[r] = rowOffsets[r - 1] + rowHeights[r - 1] + gap;
  }

  const totalW = colOffsets[cols - 1] + colWidths[cols - 1];
  const totalH = rowOffsets[rows - 1] + rowHeights[rows - 1];

  const rects: PlacementRect[] = sized.map((item, i) => {
    const c = i % cols;
    const r = Math.floor(i / cols);
    const x = colOffsets[c] + Math.round((colWidths[c] - item.w) / 2);
    const y = rowOffsets[r] + Math.round((rowHeights[r] - item.h) / 2);
    return { x, y, w: item.w, h: item.h };
  });

  return {
    totalW: Math.max(1, totalW),
    totalH: Math.max(1, totalH),
    rects,
  };
}

function resolveOutputFormat(format: BookOptions['imageFormat']): {
  ext: 'jpg' | 'png' | 'webp';
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
} {
  switch (format) {
    case 'webp':
      return { ext: 'webp', mime: 'image/webp' };
    case 'png':
      return { ext: 'png', mime: 'image/png' };
    case 'jpeg':
    default:
      return { ext: 'jpg', mime: 'image/jpeg' };
  }
}

function reconcileEncodedFormat(
  actualMime: string,
  requested: { ext: 'jpg' | 'png' | 'webp'; mime: 'image/jpeg' | 'image/png' | 'image/webp' },
): { ext: 'jpg' | 'png' | 'webp'; mime: 'image/jpeg' | 'image/png' | 'image/webp' } {
  if (actualMime === 'image/webp') return { ext: 'webp', mime: 'image/webp' };
  if (actualMime === 'image/png') return { ext: 'png', mime: 'image/png' };
  if (actualMime === 'image/jpeg') return { ext: 'jpg', mime: 'image/jpeg' };
  return requested;
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: string,
  quality?: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error(`Failed to encode stitched image as ${mime}.`));
        }
      },
      mime,
      quality,
    );
  });
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}
