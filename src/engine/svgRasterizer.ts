import type { ConversionOptions } from '../types/converter';

export interface RasterizedSvg {
  rgba: ArrayBuffer;
  width: number;
  height: number;
}

/**
 * Rasterizes an SVG file on the main thread (where DOM SVG rendering is universally supported)
 * at crisp resolution respecting user resize settings, then returns a transferable RGBA buffer
 * for encoding in the Web Worker pool.
 */
export async function rasterizeSvgFile(
  file: File,
  options: ConversionOptions,
): Promise<RasterizedSvg> {
  const rawText = await file.text();
  const blob = new Blob([rawText], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.decoding = 'async';
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to parse SVG document.'));
      el.src = url;
    });

    let baseW = img.naturalWidth || 1024;
    let baseH = img.naturalHeight || 1024;

    // Parse viewBox if naturalWidth defaulted to 300x150 or 0
    const vbMatch = rawText.match(
      /viewBox=["'][\d.\-]+\s+[\d.\-]+\s+([\d.]+)\s+([\d.]+)["']/i,
    );
    if (vbMatch) {
      const vbw = parseFloat(vbMatch[1]);
      const vbh = parseFloat(vbMatch[2]);
      if (vbw > 0 && vbh > 0) {
        baseW = Math.round(vbw);
        baseH = Math.round(vbh);
      }
    }

    // Compute crisp rasterization target
    let targetW = baseW;
    let targetH = baseH;
    if (options.resizeMode === 'percent') {
      const f = Math.max(0.1, Math.min(8, options.scalePercent / 100));
      targetW = Math.max(1, Math.round(baseW * f));
      targetH = Math.max(1, Math.round(baseH * f));
    } else if (options.resizeMode === 'fit' || options.resizeMode === 'exact') {
      const maxW = Math.max(1, options.maxWidth || baseW);
      const maxH = Math.max(1, options.maxHeight || baseH);
      const ratio = Math.min(maxW / baseW, maxH / baseH);
      targetW = Math.max(1, Math.round(baseW * ratio));
      targetH = Math.max(1, Math.round(baseH * ratio));
    } else if (baseW < 512 && baseH < 512) {
      // Rasterize small vector icons at 2x so output stays sharp unless ICO handles sizing
      const scale = options.format === 'ico' ? Math.max(1, Math.ceil(512 / Math.max(baseW, baseH))) : 2;
      targetW = Math.round(baseW * scale);
      targetH = Math.round(baseH * scale);
    }

    const MAX_DIM = 8192;
    if (targetW > MAX_DIM || targetH > MAX_DIM) {
      const clamp = Math.min(MAX_DIM / targetW, MAX_DIM / targetH);
      targetW = Math.max(1, Math.round(targetW * clamp));
      targetH = Math.max(1, Math.round(targetH * clamp));
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Could not acquire 2D canvas context for SVG rasterization.');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const imageData = ctx.getImageData(0, 0, targetW, targetH);
    canvas.width = 0;
    canvas.height = 0;

    return {
      rgba: imageData.data.buffer,
      width: targetW,
      height: targetH,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}
