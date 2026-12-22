import type { InputFormat } from '../types/converter';

export interface QuickHeaderInfo {
  format: InputFormat;
  width: number | null;
  height: number | null;
}

const EXT_MAP: Record<string, InputFormat> = {
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  jfif: 'jpeg',
  webp: 'webp',
  avif: 'avif',
  jxl: 'jxl',
  tif: 'tiff',
  tiff: 'tiff',
  gif: 'gif',
  bmp: 'bmp',
  dib: 'bmp',
  ico: 'ico',
  svg: 'svg',
  heic: 'heic',
  heif: 'heic',
  hif: 'heic',
  pdf: 'pdf',
};

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let out = '';
  const end = Math.min(bytes.length, start + len);
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

/**
 * Inspects only the leading header slice (up to 64 KB) to identify format and
 * fast image dimensions without decoding multi-hundred-megabyte files.
 */
export async function inspectImageHeader(file: File): Promise<QuickHeaderInfo> {
  const sliceSize = Math.min(file.size, 65536);
  const buf = await file.slice(0, sliceSize).arrayBuffer();
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  const format = detectFormatFromBytes(bytes, file.name, file.type);
  const dims = extractFastDimensions(format, bytes, view);

  return {
    format,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
  };
}

export function detectFormatFromBytes(
  bytes: Uint8Array,
  fileName: string,
  mimeType = '',
): InputFormat {
  if (bytes.length >= 5) {
    // PDF: %PDF-
    if (readAscii(bytes, 0, 5) === '%PDF-') {
      return 'pdf';
    }
  }

  if (bytes.length >= 12) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      return 'png';
    }
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return 'jpeg';
    }
    // GIF: GIF87a / GIF89a
    if (readAscii(bytes, 0, 3) === 'GIF') {
      return 'gif';
    }
    // WebP: RIFF....WEBP
    if (
      readAscii(bytes, 0, 4) === 'RIFF' &&
      readAscii(bytes, 8, 4) === 'WEBP'
    ) {
      return 'webp';
    }
    // BMP: BM
    if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
      return 'bmp';
    }
    // TIFF: II*\0 or MM\0*
    if (
      (bytes[0] === 0x49 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x2a &&
        bytes[3] === 0x00) ||
      (bytes[0] === 0x4d &&
        bytes[1] === 0x4d &&
        bytes[2] === 0x00 &&
        bytes[3] === 0x2a)
    ) {
      return 'tiff';
    }
    // ICO: 00 00 01 00
    if (
      bytes[0] === 0x00 &&
      bytes[1] === 0x00 &&
      bytes[2] === 0x01 &&
      bytes[3] === 0x00
    ) {
      return 'ico';
    }
    // JPEG XL codestream: FF 0A or ISOBMFF container: 00 00 00 0C 4A 58 4C 20 0D 0A 87 0A
    if (
      (bytes[0] === 0xff && bytes[1] === 0x0a) ||
      (bytes[4] === 0x4a &&
        bytes[5] === 0x58 &&
        bytes[6] === 0x4c &&
        bytes[7] === 0x20)
    ) {
      return 'jxl';
    }
    // ISOBMFF (AVIF / HEIC / HEIF): ....ftyp<brand>
    if (readAscii(bytes, 4, 4) === 'ftyp') {
      const major = readAscii(bytes, 8, 4).toLowerCase();
      const compat = readAscii(bytes, 16, Math.min(32, bytes.length - 16)).toLowerCase();
      if (major === 'avif' || major === 'avis' || compat.includes('avif')) {
        return 'avif';
      }
      if (
        major === 'heic' ||
        major === 'heix' ||
        major === 'hevc' ||
        major === 'hevx' ||
        major === 'mif1' ||
        major === 'msf1' ||
        compat.includes('heic') ||
        compat.includes('mif1')
      ) {
        return 'heic';
      }
    }
  }

  // SVG check (text-based XML)
  const headText = readAscii(bytes, 0, Math.min(512, bytes.length)).trimStart();
  if (
    headText.startsWith('<svg') ||
    (headText.startsWith('<?xml') && headText.includes('<svg')) ||
    (headText.startsWith('<!DOCTYPE svg'))
  ) {
    return 'svg';
  }

  // Fallback to extension or MIME
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  if (ext && EXT_MAP[ext]) {
    return EXT_MAP[ext];
  }
  const normalizedMime = mimeType.toLowerCase();
  if (normalizedMime.includes('pdf')) return 'pdf';
  if (normalizedMime.includes('svg')) return 'svg';
  if (normalizedMime.includes('heic') || normalizedMime.includes('heif')) return 'heic';
  if (normalizedMime.includes('avif')) return 'avif';
  if (normalizedMime.includes('jxl')) return 'jxl';
  if (normalizedMime.includes('webp')) return 'webp';
  if (normalizedMime.includes('png')) return 'png';
  if (normalizedMime.includes('jpeg') || normalizedMime.includes('jpg')) return 'jpeg';
  if (normalizedMime.includes('tiff')) return 'tiff';
  if (normalizedMime.includes('gif')) return 'gif';
  if (normalizedMime.includes('bmp')) return 'bmp';
  if (normalizedMime.includes('icon')) return 'ico';

  return 'unknown';
}

function extractFastDimensions(
  format: InputFormat,
  bytes: Uint8Array,
  view: DataView,
): { width: number; height: number } | null {
  try {
    if (format === 'png' && bytes.length >= 24) {
      return {
        width: view.getUint32(16, false),
        height: view.getUint32(20, false),
      };
    }

    if (format === 'gif' && bytes.length >= 10) {
      return {
        width: view.getUint16(6, true),
        height: view.getUint16(8, true),
      };
    }

    if (format === 'bmp' && bytes.length >= 26) {
      return {
        width: Math.abs(view.getInt32(18, true)),
        height: Math.abs(view.getInt32(22, true)),
      };
    }

    if (format === 'webp' && bytes.length >= 30) {
      const chunk = readAscii(bytes, 12, 4);
      if (chunk === 'VP8X' && bytes.length >= 30) {
        const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
        const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
        return { width: w, height: h };
      }
      if (chunk === 'VP8 ' && bytes.length >= 30) {
        const w = view.getUint16(26, true) & 0x3fff;
        const h = view.getUint16(28, true) & 0x3fff;
        return { width: w, height: h };
      }
      if (chunk === 'VP8L' && bytes.length >= 25) {
        const bits = view.getUint32(21, true);
        const w = (bits & 0x3fff) + 1;
        const h = ((bits >> 14) & 0x3fff) + 1;
        return { width: w, height: h };
      }
    }

    if (format === 'jpeg' && bytes.length >= 4) {
      let offset = 2;
      while (offset + 4 < bytes.length) {
        if (bytes[offset] !== 0xff) break;
        while (offset < bytes.length && bytes[offset] === 0xff) offset++;
        if (offset >= bytes.length) break;
        const marker = bytes[offset++];
        if (marker === 0xd9 || marker === 0xda) break;
        if (offset + 2 > bytes.length) break;
        const segLen = view.getUint16(offset, false);
        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && offset + 7 < bytes.length) {
          const height = view.getUint16(offset + 3, false);
          const width = view.getUint16(offset + 5, false);
          return { width, height };
        }
        if (segLen < 2) break;
        offset += segLen;
      }
    }

    if (format === 'svg') {
      const text = readAscii(bytes, 0, Math.min(2048, bytes.length));
      const vbMatch = text.match(/viewBox=["'][\d.\-]+\s+[\d.\-]+\s+([\d.]+)\s+([\d.]+)["']/i);
      if (vbMatch) {
        return {
          width: Math.round(parseFloat(vbMatch[1])),
          height: Math.round(parseFloat(vbMatch[2])),
        };
      }
      const wMatch = text.match(/\bwidth=["']([\d.]+)(?:px)?["']/i);
      const hMatch = text.match(/\bheight=["']([\d.]+)(?:px)?["']/i);
      if (wMatch && hMatch) {
        return {
          width: Math.round(parseFloat(wMatch[1])),
          height: Math.round(parseFloat(hMatch[1])),
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(Math.abs(bytes)) / Math.log(k)));
  const value = bytes / Math.pow(k, i);
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[i]}`;
}
