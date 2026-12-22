import type { InputFormat } from '../types/converter';

const NATIVE_THUMB_FORMATS = new Set<InputFormat>([
  'png',
  'jpeg',
  'webp',
  'avif',
  'gif',
  'bmp',
  'svg',
]);

/**
 * Generates a small 104x104 JPEG thumbnail ObjectURL for queue display without keeping
 * full-resolution bitmaps in memory. Skips massive files (> 60 MB) until converted so
 * adding huge files stays instantaneous and RAM-safe.
 */
export async function createSafeThumbnail(
  file: File,
  format: InputFormat,
): Promise<string | undefined> {
  if (!NATIVE_THUMB_FORMATS.has(format)) return undefined;
  if (file.size > 60 * 1024 * 1024) return undefined;

  try {
    if (format === 'svg') {
      return URL.createObjectURL(file);
    }

    const bitmap = await createImageBitmap(file, {
      resizeWidth: 104,
      resizeQuality: 'medium',
      imageOrientation: 'from-image',
    });

    const canvas = document.createElement('canvas');
    const maxSide = 104;
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close();
      return undefined;
    }

    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();

    const thumbBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.78),
    );
    canvas.width = 0;
    canvas.height = 0;

    return thumbBlob ? URL.createObjectURL(thumbBlob) : undefined;
  } catch {
    return undefined;
  }
}

export async function createThumbnailFromBlob(blob: Blob): Promise<string | undefined> {
  try {
    if (blob.type === 'image/svg+xml') {
      return URL.createObjectURL(blob);
    }
    const bitmap = await createImageBitmap(blob, {
      resizeWidth: 104,
      resizeQuality: 'medium',
    });
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close();
      return undefined;
    }
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const out = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.8),
    );
    canvas.width = 0;
    canvas.height = 0;
    return out ? URL.createObjectURL(out) : undefined;
  } catch {
    return undefined;
  }
}
