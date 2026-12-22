import { zlibSync } from 'fflate';
import type { PdfPageSize } from '../types/converter';

export interface PdfJpegPage {
  encoding: 'jpeg';
  bytes: Uint8Array;
  width: number;
  height: number;
}

export interface PdfFlateRgbPage {
  encoding: 'flate-rgb';
  rgbBytes: Uint8Array;
  width: number;
  height: number;
}

export type PdfImagePage = PdfJpegPage | PdfFlateRgbPage;

interface PageLayout {
  pageWidthPt: number;
  pageHeightPt: number;
  drawX: number;
  drawY: number;
  drawW: number;
  drawH: number;
}

function computePageLayout(
  imgWidth: number,
  imgHeight: number,
  pageSize: PdfPageSize,
): PageLayout {
  if (pageSize === 'fit') {
    // Standard 96 DPI -> 72 pt/in (0.75 pt per px), clamped to PDF 1.4 page limit (14400 pt)
    let pageW = Math.max(1, imgWidth * 0.75);
    let pageH = Math.max(1, imgHeight * 0.75);
    const MAX_PT = 14000;
    if (pageW > MAX_PT || pageH > MAX_PT) {
      const clamp = Math.min(MAX_PT / pageW, MAX_PT / pageH);
      pageW *= clamp;
      pageH *= clamp;
    }
    return {
      pageWidthPt: pageW,
      pageHeightPt: pageH,
      drawX: 0,
      drawY: 0,
      drawW: pageW,
      drawH: pageH,
    };
  }

  // Standard print paper sizes in PDF points (1/72 inch)
  const baseW = pageSize === 'letter' ? 612 : 595.28;
  const baseH = pageSize === 'letter' ? 792 : 841.89;
  const isLandscape = imgWidth > imgHeight;
  const pageWidthPt = isLandscape ? baseH : baseW;
  const pageHeightPt = isLandscape ? baseW : baseH;

  const margin = 24;
  const availW = pageWidthPt - margin * 2;
  const availH = pageHeightPt - margin * 2;
  const scale = Math.min(availW / imgWidth, availH / imgHeight);
  const drawW = imgWidth * scale;
  const drawH = imgHeight * scale;
  const drawX = (pageWidthPt - drawW) / 2;
  const drawY = (pageHeightPt - drawH) / 2;

  return {
    pageWidthPt,
    pageHeightPt,
    drawX,
    drawY,
    drawW,
    drawH,
  };
}

/**
 * Converts RGBA pixels to 24-bit opaque RGB composited onto a matte color for lossless PDF embedding.
 */
export function rgbaToRgbBytes(
  rgba: Uint8ClampedArray | Uint8Array,
  matteRgb: [number, number, number] = [255, 255, 255],
): Uint8Array {
  const pixelCount = Math.floor(rgba.length / 4);
  const rgb = new Uint8Array(pixelCount * 3);
  const [mr, mg, mb] = matteRgb;

  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    const a = rgba[i + 3];
    if (a === 255) {
      rgb[j] = rgba[i];
      rgb[j + 1] = rgba[i + 1];
      rgb[j + 2] = rgba[i + 2];
    } else if (a === 0) {
      rgb[j] = mr;
      rgb[j + 1] = mg;
      rgb[j + 2] = mb;
    } else {
      const af = a / 255;
      const inv = 1 - af;
      rgb[j] = Math.round(rgba[i] * af + mr * inv);
      rgb[j + 1] = Math.round(rgba[i + 1] * af + mg * inv);
      rgb[j + 2] = Math.round(rgba[i + 2] * af + mb * inv);
    }
  }

  return rgb;
}

/**
 * Pure TypeScript PDF 1.4 generator supporting both compact JPEG (DCTDecode) and
 * lossless FlateDecode RGB image streams across one or many pages.
 * Zero external PDF library overhead, zero network calls, instant on big files.
 */
export function encodeMultiPagePdf(
  pages: PdfImagePage[],
  pageSize: PdfPageSize = 'fit',
): ArrayBuffer {
  if (pages.length === 0) {
    throw new Error('Cannot generate a PDF with zero pages.');
  }

  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let cursor = 0;

  const pushBytes = (data: Uint8Array): void => {
    chunks.push(data);
    cursor += data.byteLength;
  };

  const pushText = (str: string): void => {
    pushBytes(encoder.encode(str));
  };

  // PDF 1.4 header + 4-byte binary marker comment
  pushText('%PDF-1.4\n');
  pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  // Object numbering plan:
  // 1: Catalog
  // 2: Pages root
  // For each page i (0..N-1):
  //   imgObj     = 3 + i * 3
  //   contentObj = 4 + i * 3
  //   pageObj    = 5 + i * 3
  const totalObjects = 2 + pages.length * 3;
  const offsets: number[] = new Array(totalObjects + 1).fill(0);

  const pageObjIds: number[] = [];
  for (let i = 0; i < pages.length; i++) {
    pageObjIds.push(5 + i * 3);
  }

  // Object 1: Catalog
  offsets[1] = cursor;
  pushText('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // Object 2: Pages
  offsets[2] = cursor;
  const kidsList = pageObjIds.map((id) => `${id} 0 R`).join(' ');
  pushText(`2 0 obj\n<< /Type /Pages /Kids [${kidsList}] /Count ${pages.length} >>\nendobj\n`);

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const imgObj = 3 + i * 3;
    const contentObj = 4 + i * 3;
    const pageObj = 5 + i * 3;
    const layout = computePageLayout(page.width, page.height, pageSize);

    // Prepare image stream bytes and filter
    let streamBytes: Uint8Array;
    let filterName: string;
    if (page.encoding === 'jpeg') {
      streamBytes = page.bytes;
      filterName = '/DCTDecode';
    } else {
      streamBytes = zlibSync(page.rgbBytes, { level: 6 });
      filterName = '/FlateDecode';
    }

    // Image XObject
    offsets[imgObj] = cursor;
    pushText(
      `${imgObj} 0 obj\n` +
        `<< /Type /XObject /Subtype /Image ` +
        `/Width ${page.width} /Height ${page.height} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 ` +
        `/Filter ${filterName} /Length ${streamBytes.byteLength} >>\n` +
        `stream\n`,
    );
    pushBytes(streamBytes);
    pushText('\nendstream\nendobj\n');

    // Content stream drawing the image at exact layout coordinates
    const contentCmd =
      `q\n` +
      `${layout.drawW.toFixed(2)} 0 0 ${layout.drawH.toFixed(2)} ` +
      `${layout.drawX.toFixed(2)} ${layout.drawY.toFixed(2)} cm\n` +
      `/Im0 Do\n` +
      `Q\n`;
    const contentBytes = encoder.encode(contentCmd);

    offsets[contentObj] = cursor;
    pushText(
      `${contentObj} 0 obj\n<< /Length ${contentBytes.byteLength} >>\nstream\n`,
    );
    pushBytes(contentBytes);
    pushText('endstream\nendobj\n');

    // Page object
    offsets[pageObj] = cursor;
    pushText(
      `${pageObj} 0 obj\n` +
        `<< /Type /Page /Parent 2 0 R ` +
        `/MediaBox [0 0 ${layout.pageWidthPt.toFixed(2)} ${layout.pageHeightPt.toFixed(2)}] ` +
        `/Resources << /XObject << /Im0 ${imgObj} 0 R >> >> ` +
        `/Contents ${contentObj} 0 R >>\n` +
        `endobj\n`,
    );
  }

  // Cross-reference table
  const xrefStart = cursor;
  pushText(`xref\n0 ${totalObjects + 1}\n`);
  pushText('0000000000 65535 f \n');
  for (let objId = 1; objId <= totalObjects; objId++) {
    pushText(`${String(offsets[objId]).padStart(10, '0')} 00000 n \n`);
  }

  // Trailer
  pushText(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\n` +
      `startxref\n${xrefStart}\n%%EOF\n`,
  );

  // Concatenate into single contiguous ArrayBuffer
  const out = new Uint8Array(cursor);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out.buffer;
}

export function encodeSinglePagePdf(
  page: PdfImagePage,
  pageSize: PdfPageSize = 'fit',
): ArrayBuffer {
  return encodeMultiPagePdf([page], pageSize);
}
