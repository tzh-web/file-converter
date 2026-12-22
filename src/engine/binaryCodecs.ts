/**
 * Pure TypeScript binary codecs for BMP, ICO (decode + multi-size PNG-in-ICO encode),
 * and self-contained SVG wrapper export. Zero external dependencies, zero WASM overhead.
 */

export function parseHexColor(hex: string): [number, number, number] {
  const cleaned = hex.replace('#', '').trim();
  if (cleaned.length === 3) {
    return [
      parseInt(cleaned[0] + cleaned[0], 16) || 255,
      parseInt(cleaned[1] + cleaned[1], 16) || 255,
      parseInt(cleaned[2] + cleaned[2], 16) || 255,
    ];
  }
  const num = parseInt(cleaned.slice(0, 6), 16);
  if (Number.isNaN(num)) return [255, 255, 255];
  return [(num >> 16) & 0xff, (num >> 8) & 0xff, num & 0xff];
}

/**
 * Encodes RGBA pixel data into a standard uncompressed 24-bit Windows BMP.
 * Alpha pixels are blended onto the selected matte background color.
 */
export function encodeBmp(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  matteHex = '#ffffff',
): ArrayBuffer {
  const [mr, mg, mb] = parseHexColor(matteHex);
  const rowSize = Math.ceil((width * 3) / 4) * 4;
  const pixelArraySize = rowSize * height;
  const fileSize = 54 + pixelArraySize;
  const buffer = new ArrayBuffer(fileSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // BITMAPFILEHEADER (14 bytes)
  bytes[0] = 0x42; // 'B'
  bytes[1] = 0x4d; // 'M'
  view.setUint32(2, fileSize, true);
  view.setUint32(6, 0, true);
  view.setUint32(10, 54, true);

  // BITMAPINFOHEADER (40 bytes)
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true); // bottom-up
  view.setUint16(26, 1, true); // planes
  view.setUint16(28, 24, true); // 24-bit BGR
  view.setUint32(30, 0, true); // BI_RGB
  view.setUint32(34, pixelArraySize, true);
  view.setInt32(38, 2835, true); // ~72 DPI
  view.setInt32(42, 2835, true);
  view.setUint32(46, 0, true);
  view.setUint32(50, 0, true);

  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width * 4;
    const dstRow = 54 + y * rowSize;
    for (let x = 0; x < width; x++) {
      const si = srcRow + x * 4;
      const di = dstRow + x * 3;
      const a = rgba[si + 3];
      if (a === 255) {
        bytes[di] = rgba[si + 2]; // B
        bytes[di + 1] = rgba[si + 1]; // G
        bytes[di + 2] = rgba[si]; // R
      } else if (a === 0) {
        bytes[di] = mb;
        bytes[di + 1] = mg;
        bytes[di + 2] = mr;
      } else {
        const af = a / 255;
        const inv = 1 - af;
        bytes[di] = Math.round(rgba[si + 2] * af + mb * inv);
        bytes[di + 1] = Math.round(rgba[si + 1] * af + mg * inv);
        bytes[di + 2] = Math.round(rgba[si] * af + mr * inv);
      }
    }
  }

  return buffer;
}

export interface DecodedIcoResult {
  kind: 'png';
  pngBytes: Uint8Array;
}

export interface DecodedIcoRgbaResult {
  kind: 'rgba';
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

/**
 * Decodes an .ico file by extracting its highest-resolution icon entry.
 * Supports modern PNG-compressed ICO frames and classic 32-bit/24-bit DIB frames.
 */
export function extractBestIcoFrame(
  buffer: ArrayBuffer,
): DecodedIcoResult | DecodedIcoRgbaResult {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 22) {
    throw new Error('ICO file is too small or corrupted.');
  }

  const count = view.getUint16(4, true);
  if (count === 0) {
    throw new Error('ICO file contains no icon entries.');
  }

  let bestScore = -1;
  let bestEntry = { width: 0, height: 0, size: 0, offset: 0 };

  for (let i = 0; i < count; i++) {
    const pos = 6 + i * 16;
    if (pos + 16 > bytes.length) break;
    const w = bytes[pos] === 0 ? 256 : bytes[pos];
    const h = bytes[pos + 1] === 0 ? 256 : bytes[pos + 1];
    const bpp = view.getUint16(pos + 6, true);
    const size = view.getUint32(pos + 8, true);
    const offset = view.getUint32(pos + 12, true);
    const score = w * h * 100 + bpp;
    if (score > bestScore && offset + size <= bytes.length) {
      bestScore = score;
      bestEntry = { width: w, height: h, size, offset };
    }
  }

  if (bestScore < 0) {
    throw new Error('Could not locate a valid frame inside the ICO file.');
  }

  const slice = bytes.subarray(bestEntry.offset, bestEntry.offset + bestEntry.size);

  // PNG-in-ICO check
  if (
    slice.length >= 8 &&
    slice[0] === 0x89 &&
    slice[1] === 0x50 &&
    slice[2] === 0x4e &&
    slice[3] === 0x47
  ) {
    return { kind: 'png', pngBytes: slice.slice() };
  }

  // DIB (BMP without file header)
  const dibView = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  const headerSize = dibView.getUint32(0, true);
  const width = Math.abs(dibView.getInt32(4, true)) || bestEntry.width;
  const rawHeight = dibView.getInt32(8, true);
  const height = Math.floor(Math.abs(rawHeight) / 2) || bestEntry.height;
  const bpp = dibView.getUint16(14, true);

  if (bpp !== 32 && bpp !== 24) {
    throw new Error(`Unsupported legacy ${bpp}-bit BMP frame inside ICO.`);
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  const bytesPerPixel = bpp / 8;
  const rowStride = Math.ceil((width * bytesPerPixel) / 4) * 4;
  const pixelOffset = headerSize;

  for (let y = 0; y < height; y++) {
    const srcY = rawHeight > 0 ? height - 1 - y : y;
    const srcRow = pixelOffset + srcY * rowStride;
    for (let x = 0; x < width; x++) {
      const si = srcRow + x * bytesPerPixel;
      const di = (y * width + x) * 4;
      rgba[di] = slice[si + 2] ?? 0;
      rgba[di + 1] = slice[si + 1] ?? 0;
      rgba[di + 2] = slice[si] ?? 0;
      rgba[di + 3] = bpp === 32 ? (slice[si + 3] ?? 255) : 255;
    }
  }

  return { kind: 'rgba', width, height, rgba };
}

/**
 * Packs multiple resized PNG frames into a standard multi-resolution .ico file.
 */
export function packPngFramesToIco(
  frames: Array<{ size: number; png: Uint8Array }>,
): ArrayBuffer {
  const count = frames.length;
  const headerSize = 6 + count * 16;
  const totalBytes = frames.reduce((acc, f) => acc + f.png.byteLength, headerSize);
  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);
  const out = new Uint8Array(buffer);

  // ICONDIR header
  view.setUint16(0, 0, true); // reserved
  view.setUint16(2, 1, true); // type 1 = ICO
  view.setUint16(4, count, true);

  let dataOffset = headerSize;
  for (let i = 0; i < count; i++) {
    const { size, png } = frames[i];
    const entryPos = 6 + i * 16;
    const dim = size >= 256 ? 0 : size;
    out[entryPos] = dim; // width
    out[entryPos + 1] = dim; // height
    out[entryPos + 2] = 0; // color palette
    out[entryPos + 3] = 0; // reserved
    view.setUint16(entryPos + 4, 1, true); // planes
    view.setUint16(entryPos + 6, 32, true); // 32-bit RGBA
    view.setUint32(entryPos + 8, png.byteLength, true);
    view.setUint32(entryPos + 12, dataOffset, true);

    out.set(png, dataOffset);
    dataOffset += png.byteLength;
  }

  return buffer;
}

/**
 * Wraps an encoded PNG inside a clean, crisp, self-contained SVG container with exact viewBox.
 */
export function encodeSvgWrapper(
  pngBytes: Uint8Array,
  width: number,
  height: number,
): ArrayBuffer {
  // Chunked base64 conversion avoids call-stack overflow on large images
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < pngBytes.length; i += chunkSize) {
    const sub = pngBytes.subarray(i, Math.min(i + chunkSize, pngBytes.length));
    let bin = '';
    for (let j = 0; j < sub.length; j++) {
      bin += String.fromCharCode(sub[j]);
    }
    parts.push(btoa(bin));
  }
  const b64 = parts.join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n` +
    `  <image width="${width}" height="${height}" href="data:image/png;base64,${b64}" preserveAspectRatio="xMidYMid meet"/>\n` +
    `</svg>\n`;
  return new TextEncoder().encode(svg).buffer;
}
