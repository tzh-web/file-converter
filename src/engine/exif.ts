import type { ExifSummary } from '../types/converter';

/**
 * Reads only the leading 128 KB of a file to inspect JPEG EXIF / PNG tEXt / WebP EXIF metadata.
 * Never loads the entire multi-hundred-MB file into memory just to detect metadata.
 */
export async function inspectExifMetadata(file: File): Promise<ExifSummary> {
  const sliceLen = Math.min(file.size, 131072);
  const buffer = await file.slice(0, sliceLen).arrayBuffer();
  const bytes = new Uint8Array(buffer);

  // JPEG APP1 EXIF parsing
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return parseJpegExif(buffer);
  }

  // PNG metadata chunk detection (eXIf, tEXt, iTXt, zTXt)
  if (
    bytes.length > 16 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return detectPngMetadata(buffer);
  }

  // WebP EXIF/XMP chunk detection
  if (
    bytes.length > 16 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46
  ) {
    const ascii = decodeAscii(bytes, 0, Math.min(bytes.length, 4096));
    if (ascii.includes('EXIF') || ascii.includes('XMP ')) {
      return { hasExif: true };
    }
  }

  return { hasExif: false };
}

function decodeAscii(bytes: Uint8Array, offset: number, length: number): string {
  let s = '';
  const end = Math.min(bytes.length, offset + length);
  for (let i = offset; i < end; i++) {
    const c = bytes[i];
    if (c === 0) break;
    if (c >= 32 && c <= 126) s += String.fromCharCode(c);
  }
  return s.trim();
}

function detectPngMetadata(buffer: ArrayBuffer): ExifSummary {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  let offset = 8;
  let metaBytes = 0;

  while (offset + 8 <= bytes.length) {
    const len = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    if (type === 'eXIf' || type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      metaBytes += len;
    }
    if (type === 'IDAT' || type === 'IEND') break;
    offset += 12 + len;
  }

  return metaBytes > 0 ? { hasExif: true, exifBytes: metaBytes } : { hasExif: false };
}

function parseJpegExif(buffer: ArrayBuffer): ExifSummary {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  let offset = 2;

  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > bytes.length) break;
    const segLen = view.getUint16(offset, false);
    if (segLen < 2) break;

    // APP1 marker (0xE1) starting with "Exif\0\0"
    if (
      marker === 0xe1 &&
      offset + 8 < bytes.length &&
      bytes[offset + 2] === 0x45 &&
      bytes[offset + 3] === 0x78 &&
      bytes[offset + 4] === 0x69 &&
      bytes[offset + 5] === 0x66 &&
      bytes[offset + 6] === 0x00 &&
      bytes[offset + 7] === 0x00
    ) {
      const tiffStart = offset + 8;
      if (tiffStart + 8 > bytes.length) {
        return { hasExif: true, exifBytes: segLen };
      }

      const littleEndian =
        bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
      const ifdOffset = view.getUint32(tiffStart + 4, littleEndian);
      const ifdStart = tiffStart + ifdOffset;

      const summary: ExifSummary = {
        hasExif: true,
        exifBytes: segLen,
      };

      if (ifdStart + 2 <= bytes.length) {
        const entries = view.getUint16(ifdStart, littleEndian);
        for (let i = 0; i < entries; i++) {
          const entryPos = ifdStart + 2 + i * 12;
          if (entryPos + 12 > bytes.length) break;
          const tag = view.getUint16(entryPos, littleEndian);
          const count = view.getUint32(entryPos + 4, littleEndian);
          const valOffset = view.getUint32(entryPos + 8, littleEndian);

          if (tag === 0x0112) {
            summary.orientation = view.getUint16(entryPos + 8, littleEndian);
          } else if (tag === 0x8825) {
            summary.hasGps = true;
          } else if (tag === 0x010f || tag === 0x0110 || tag === 0x0131 || tag === 0x0132) {
            const strStart = count <= 4 ? entryPos + 8 : tiffStart + valOffset;
            if (strStart >= 0 && strStart < bytes.length) {
              const value = decodeAscii(bytes, strStart, Math.min(count, 64));
              if (tag === 0x010f) summary.make = value;
              if (tag === 0x0110) summary.model = value;
              if (tag === 0x0131) summary.software = value;
              if (tag === 0x0132) summary.dateTime = value;
            }
          }
        }
      }
      return summary;
    }

    offset += segLen;
  }

  return { hasExif: false };
}

/**
 * Extracts raw JPEG APP1 EXIF segment (including FF E1 + length) so it can be
 * cleanly re-injected into a newly encoded JPEG when user disables metadata stripping.
 * Automatically resets EXIF Orientation tag (0x0112) to 1 because pixels are already upright.
 */
export function extractJpegExifSegment(buffer: ArrayBuffer): Uint8Array | null {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes.length < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) break;
    const markerStart = offset;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > bytes.length) break;
    const segLen = view.getUint16(offset, false);
    if (segLen < 2 || offset + segLen > bytes.length) break;

    if (
      marker === 0xe1 &&
      offset + 8 < bytes.length &&
      bytes[offset + 2] === 0x45 &&
      bytes[offset + 3] === 0x78 &&
      bytes[offset + 4] === 0x69 &&
      bytes[offset + 5] === 0x66 &&
      bytes[offset + 6] === 0x00 &&
      bytes[offset + 7] === 0x00
    ) {
      const segBytes = bytes.slice(markerStart, offset + segLen);
      normalizeExifOrientationInSegment(segBytes);
      return segBytes;
    }

    offset += segLen;
  }
  return null;
}

function normalizeExifOrientationInSegment(segment: Uint8Array): void {
  // segment starts with FF E1 <lenHi> <lenLo> E x i f 0 0 <TIFF header>
  if (segment.length < 24) return;
  const tiffStart = 10;
  const view = new DataView(segment.buffer, segment.byteOffset, segment.byteLength);
  const littleEndian =
    segment[tiffStart] === 0x49 && segment[tiffStart + 1] === 0x49;
  const ifdOffset = view.getUint32(tiffStart + 4, littleEndian);
  const ifdStart = tiffStart + ifdOffset;
  if (ifdStart + 2 > segment.length) return;

  const entries = view.getUint16(ifdStart, littleEndian);
  for (let i = 0; i < entries; i++) {
    const pos = ifdStart + 2 + i * 12;
    if (pos + 12 > segment.length) break;
    const tag = view.getUint16(pos, littleEndian);
    if (tag === 0x0112) {
      view.setUint16(pos + 8, 1, littleEndian);
      break;
    }
  }
}

/**
 * Splices an APP1 EXIF segment immediately after the JPEG SOI marker (FF D8).
 */
export function injectJpegExifSegment(
  jpegBuffer: ArrayBuffer,
  exifSegment: Uint8Array,
): ArrayBuffer {
  const src = new Uint8Array(jpegBuffer);
  if (src.length < 4 || src[0] !== 0xff || src[1] !== 0xd8) {
    return jpegBuffer;
  }

  const out = new Uint8Array(src.length + exifSegment.length);
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(exifSegment, 2);
  out.set(src.subarray(2), 2 + exifSegment.length);
  return out.buffer;
}
