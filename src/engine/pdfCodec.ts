import { zlibSync } from 'fflate';
import type {
  BookMarginPreset,
  BookOptions,
  PdfPageSize,
  PreparedBookPage,
} from '../types/converter';
import { parseHexColor } from './binaryCodecs';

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

const MAX_PDF_PT = 14000;

const MARGIN_PT: Record<BookMarginPreset, number> = {
  none: 0,
  tight: 14,
  classic: 28,
  wide: 46,
};

function getStandardPageSizePt(pageSize: Exclude<PdfPageSize, 'fit'>): [number, number] {
  if (pageSize === 'a5') return [419.53, 595.28];
  if (pageSize === 'letter') return [612, 792];
  return [595.28, 841.89]; // a4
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
    if (pageW > MAX_PDF_PT || pageH > MAX_PDF_PT) {
      const clamp = Math.min(MAX_PDF_PT / pageW, MAX_PDF_PT / pageH);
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
  const [baseW, baseH] = getStandardPageSizePt(pageSize);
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

/**
 * Formats a PDF string safely: printable ASCII uses literal `(escaped)` syntax,
 * while Unicode strings use PDF 1.4 UTF-16BE hex string `<FEFF...>` syntax.
 */
function encodePdfString(value: string): string {
  const isPrintableAscii = /^[\x20-\x7e]*$/.test(value);
  if (isPrintableAscii) {
    const escaped = value
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
    return `(${escaped})`;
  }

  let hex = 'FEFF';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    hex += code.toString(16).toUpperCase().padStart(4, '0');
  }
  return `<${hex}>`;
}

function formatPdfDate(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `D:${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

interface PlacedSlot {
  page: PreparedBookPage;
  pageNumber: number | null; // null on cover or when page numbers disabled
  drawX: number;
  drawY: number;
  drawW: number;
  drawH: number;
  footerCenterX: number;
  footerY: number;
}

interface BookSheet {
  widthPt: number;
  heightPt: number;
  slots: PlacedSlot[];
}

function fitInRect(
  imgW: number,
  imgH: number,
  rectX: number,
  rectY: number,
  rectW: number,
  rectH: number,
): { drawX: number; drawY: number; drawW: number; drawH: number } {
  const safeW = Math.max(1, rectW);
  const safeH = Math.max(1, rectH);
  const scale = Math.min(safeW / Math.max(1, imgW), safeH / Math.max(1, imgH));
  const drawW = imgW * scale;
  const drawH = imgH * scale;
  const drawX = rectX + (safeW - drawW) / 2;
  const drawY = rectY + (safeH - drawH) / 2;
  return { drawX, drawY, drawW, drawH };
}

function clampFitPt(widthPx: number, heightPx: number): [number, number] {
  let w = Math.max(1, widthPx * 0.75);
  let h = Math.max(1, heightPx * 0.75);
  if (w > MAX_PDF_PT || h > MAX_PDF_PT) {
    const clamp = Math.min(MAX_PDF_PT / w, MAX_PDF_PT / h);
    w *= clamp;
    h *= clamp;
  }
  return [w, h];
}

function buildSingleSheet(
  page: PreparedBookPage,
  pageNumber: number | null,
  bookOptions: BookOptions,
): BookSheet {
  const margin = page.isCover ? 0 : MARGIN_PT[bookOptions.margin];
  const showNum = bookOptions.showPageNumbers && !page.isCover && pageNumber !== null;
  const bottomMargin = showNum ? Math.max(margin, 24) : margin;
  const footerY = Math.max(8, bottomMargin / 2 - 3);

  if (bookOptions.pageSize === 'fit') {
    const [imgW, imgH] = clampFitPt(page.width, page.height);
    let sheetW = imgW + margin * 2;
    let sheetH = imgH + margin + bottomMargin;
    if (sheetW > MAX_PDF_PT || sheetH > MAX_PDF_PT) {
      const clamp = Math.min(MAX_PDF_PT / sheetW, MAX_PDF_PT / sheetH);
      sheetW *= clamp;
      sheetH *= clamp;
    }
    const rectW = Math.max(1, sheetW - margin * 2);
    const rectH = Math.max(1, sheetH - margin - bottomMargin);
    const placed = fitInRect(page.width, page.height, margin, bottomMargin, rectW, rectH);
    return {
      widthPt: sheetW,
      heightPt: sheetH,
      slots: [
        {
          page,
          pageNumber: showNum ? pageNumber : null,
          ...placed,
          footerCenterX: sheetW / 2,
          footerY,
        },
      ],
    };
  }

  const [baseW, baseH] = getStandardPageSizePt(bookOptions.pageSize);
  const sheetW = baseW;
  const sheetH = baseH;
  const rectW = Math.max(1, sheetW - margin * 2);
  const rectH = Math.max(1, sheetH - margin - bottomMargin);
  const placed = fitInRect(page.width, page.height, margin, bottomMargin, rectW, rectH);

  return {
    widthPt: sheetW,
    heightPt: sheetH,
    slots: [
      {
        page,
        pageNumber: showNum ? pageNumber : null,
        ...placed,
        footerCenterX: sheetW / 2,
        footerY,
      },
    ],
  };
}

function buildSpreadSheet(
  leftPage: PreparedBookPage | null,
  leftNum: number | null,
  rightPage: PreparedBookPage | null,
  rightNum: number | null,
  bookOptions: BookOptions,
): BookSheet {
  const margin = MARGIN_PT[bookOptions.margin];
  const showNum = bookOptions.showPageNumbers;
  const bottomMargin = showNum ? Math.max(margin, 24) : margin;
  const gutter = margin > 0 ? Math.max(12, Math.round(margin * 0.85)) : 8;
  const footerY = Math.max(8, bottomMargin / 2 - 3);

  let sheetW: number;
  let sheetH: number;

  if (bookOptions.pageSize === 'fit') {
    const [lw, lh] = leftPage ? clampFitPt(leftPage.width, leftPage.height) : [0, 0];
    const [rw, rh] = rightPage ? clampFitPt(rightPage.width, rightPage.height) : [0, 0];
    const halfW = Math.max(lw, rw, 200);
    const contentH = Math.max(lh, rh, 200);
    sheetW = halfW * 2 + margin * 2 + gutter;
    sheetH = contentH + margin + bottomMargin;
    if (sheetW > MAX_PDF_PT || sheetH > MAX_PDF_PT) {
      const clamp = Math.min(MAX_PDF_PT / sheetW, MAX_PDF_PT / sheetH);
      sheetW *= clamp;
      sheetH *= clamp;
    }
  } else {
    // Landscape spread sheet (e.g. A4 landscape 841.89 x 595.28 pt)
    const [baseW, baseH] = getStandardPageSizePt(bookOptions.pageSize);
    sheetW = baseH;
    sheetH = baseW;
  }

  const effectiveMargin = Math.min(margin, Math.floor(Math.min(sheetW, sheetH) * 0.12));
  const effectiveBottom = showNum ? Math.max(effectiveMargin, 22) : effectiveMargin;
  const effectiveGutter = effectiveMargin > 0 ? Math.max(10, Math.round(effectiveMargin * 0.8)) : 6;
  const slotW = Math.max(1, (sheetW - effectiveMargin * 2 - effectiveGutter) / 2);
  const slotH = Math.max(1, sheetH - effectiveMargin - effectiveBottom);

  const slots: PlacedSlot[] = [];

  if (leftPage) {
    const rectX = effectiveMargin;
    const placed = fitInRect(leftPage.width, leftPage.height, rectX, effectiveBottom, slotW, slotH);
    slots.push({
      page: leftPage,
      pageNumber: showNum && !leftPage.isCover ? leftNum : null,
      ...placed,
      footerCenterX: rectX + slotW / 2,
      footerY,
    });
  }

  if (rightPage) {
    const rectX = effectiveMargin + slotW + effectiveGutter;
    const placed = fitInRect(rightPage.width, rightPage.height, rectX, effectiveBottom, slotW, slotH);
    slots.push({
      page: rightPage,
      pageNumber: showNum && !rightPage.isCover ? rightNum : null,
      ...placed,
      footerCenterX: rectX + slotW / 2,
      footerY,
    });
  }

  return { widthPt: sheetW, heightPt: sheetH, slots };
}

/**
 * Pure TypeScript Book-grade PDF 1.4 encoder supporting A4/A5/Letter/Fit,
 * Single Page & 2-Up Spreads, LTR & RTL reading order, paper tint backgrounds,
 * configurable margins, crisp vector Type1 Helvetica page numbers, and
 * PDF `/Info` + `/ViewerPreferences` metadata.
 */
export function encodeBookPdf(
  pages: PreparedBookPage[],
  bookOptions: BookOptions,
): ArrayBuffer {
  if (pages.length === 0) {
    throw new Error('Cannot generate a PDF book with zero pages.');
  }

  // Group PreparedBookPage[] into BookSheet[]
  const sheets: BookSheet[] = [];
  const hasLeadingCover = pages[0].isCover;
  let contentStartIdx = 0;

  if (bookOptions.layout === 'spread-2up') {
    if (hasLeadingCover) {
      sheets.push(buildSingleSheet(pages[0], null, bookOptions));
      contentStartIdx = 1;
    }

    for (let i = contentStartIdx; i < pages.length; i += 2) {
      const first = pages[i];
      const second = i + 1 < pages.length ? pages[i + 1] : null;
      const firstNum = i - contentStartIdx + 1;
      const secondNum = second ? i - contentStartIdx + 2 : null;

      if (bookOptions.direction === 'rtl') {
        sheets.push(buildSpreadSheet(second, secondNum, first, firstNum, bookOptions));
      } else {
        sheets.push(buildSpreadSheet(first, firstNum, second, secondNum, bookOptions));
      }
    }
  } else {
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      const pageNum = p.isCover ? null : hasLeadingCover ? i : i + 1;
      sheets.push(buildSingleSheet(p, pageNum, bookOptions));
    }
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

  // Dynamic object allocator:
  // 1: Catalog
  // 2: Pages root (written after sheets once pageObjIds are known)
  // 3: Info metadata
  // 4: Type1 Helvetica font (only allocated if any slot renders a page number)
  const needsFont = sheets.some((s) => s.slots.some((slot) => slot.pageNumber !== null));
  let nextObjId = needsFont ? 5 : 4;
  const allocObj = (): number => nextObjId++;
  const offsets: number[] = [];

  const catalogExtras: string[] = [];
  if (bookOptions.layout === 'spread-2up') {
    const pageLayout =
      hasLeadingCover || bookOptions.direction === 'rtl' ? '/TwoPageRight' : '/TwoPageLeft';
    catalogExtras.push(`/PageLayout ${pageLayout}`);
  }
  if (bookOptions.direction === 'rtl') {
    catalogExtras.push('/ViewerPreferences << /Direction /R2L >>');
  }

  // Object 1: Catalog
  offsets[1] = cursor;
  pushText(
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R${
      catalogExtras.length > 0 ? ' ' + catalogExtras.join(' ') : ''
    } >>\nendobj\n`,
  );

  // Object 3: Info dictionary
  offsets[3] = cursor;
  const infoParts: string[] = [];
  const safeTitle = bookOptions.title.trim() || 'PixelForge Book';
  infoParts.push(`/Title ${encodePdfString(safeTitle)}`);
  if (bookOptions.author.trim()) {
    infoParts.push(`/Author ${encodePdfString(bookOptions.author.trim())}`);
  }
  infoParts.push('/Creator (PixelForge)');
  infoParts.push('/Producer (PixelForge Book Studio)');
  infoParts.push(`/CreationDate (${formatPdfDate(new Date())})`);
  pushText(`3 0 obj\n<< ${infoParts.join(' ')} >>\nendobj\n`);

  // Object 4: Type1 Helvetica font for crisp vector page numbers
  const fontObjId = needsFont ? 4 : -1;
  if (needsFont) {
    offsets[fontObjId] = cursor;
    pushText(
      `${fontObjId} 0 obj\n` +
        `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\n` +
        `endobj\n`,
    );
  }

  const paperHex = bookOptions.paperColor.toLowerCase();
  const hasTintedPaper = paperHex !== '#ffffff';
  const [pr, pg, pb] = parseHexColor(bookOptions.paperColor);
  const paperBgCmd = `${(pr / 255).toFixed(4)} ${(pg / 255).toFixed(4)} ${(pb / 255).toFixed(4)} rg`;
  const isDarkPaper = paperHex === '#11141a';
  const pageNumInkCmd = isDarkPaper ? '0.78 0.81 0.86 rg' : '0.32 0.34 0.38 rg';

  const pageObjIds: number[] = [];

  for (const sheet of sheets) {
    const xObjectRefs: string[] = [];
    const cmdLines: string[] = [];
    let sheetUsesFont = false;

    if (hasTintedPaper) {
      cmdLines.push(
        `q`,
        paperBgCmd,
        `0 0 ${sheet.widthPt.toFixed(2)} ${sheet.heightPt.toFixed(2)} re f`,
        `Q`,
      );
    }

    for (let sIdx = 0; sIdx < sheet.slots.length; sIdx++) {
      const slot = sheet.slots[sIdx];
      const imgObjId = allocObj();
      const imName = `/Im${sIdx}`;
      xObjectRefs.push(`${imName} ${imgObjId} 0 R`);

      let streamBytes: Uint8Array;
      let filterName: string;
      if (bookOptions.lossless && slot.page.rgbBytes) {
        streamBytes = zlibSync(slot.page.rgbBytes, { level: 6 });
        filterName = '/FlateDecode';
      } else if (slot.page.mime === 'image/jpeg') {
        streamBytes = slot.page.bytes;
        filterName = '/DCTDecode';
      } else if (slot.page.rgbBytes) {
        streamBytes = zlibSync(slot.page.rgbBytes, { level: 6 });
        filterName = '/FlateDecode';
      } else {
        throw new Error(
          `Page "${slot.page.label}" is missing JPEG or RGB pixel data for PDF embedding.`,
        );
      }

      offsets[imgObjId] = cursor;
      pushText(
        `${imgObjId} 0 obj\n` +
          `<< /Type /XObject /Subtype /Image ` +
          `/Width ${slot.page.width} /Height ${slot.page.height} ` +
          `/ColorSpace /DeviceRGB /BitsPerComponent 8 ` +
          `/Filter ${filterName} /Length ${streamBytes.byteLength} >>\n` +
          `stream\n`,
      );
      pushBytes(streamBytes);
      pushText('\nendstream\nendobj\n');

      cmdLines.push(
        `q`,
        `${slot.drawW.toFixed(2)} 0 0 ${slot.drawH.toFixed(2)} ${slot.drawX.toFixed(2)} ${slot.drawY.toFixed(2)} cm`,
        `${imName} Do`,
        `Q`,
      );

      if (slot.pageNumber !== null && needsFont) {
        sheetUsesFont = true;
        const label = String(slot.pageNumber);
        // Helvetica 9pt numeral width is ~5.0pt per digit
        const approxW = label.length * 5.0;
        const tx = Math.max(6, slot.footerCenterX - approxW / 2);
        cmdLines.push(
          `BT`,
          `/F1 9 Tf`,
          pageNumInkCmd,
          `1 0 0 1 ${tx.toFixed(2)} ${slot.footerY.toFixed(2)} Tm`,
          `(${label}) Tj`,
          `ET`,
        );
      }
    }

    const contentObjId = allocObj();
    const contentBytes = encoder.encode(cmdLines.join('\n') + '\n');
    offsets[contentObjId] = cursor;
    pushText(`${contentObjId} 0 obj\n<< /Length ${contentBytes.byteLength} >>\nstream\n`);
    pushBytes(contentBytes);
    pushText('endstream\nendobj\n');

    const pageObjId = allocObj();
    pageObjIds.push(pageObjId);

    const fontRes = sheetUsesFont ? ` /Font << /F1 ${fontObjId} 0 R >>` : '';
    offsets[pageObjId] = cursor;
    pushText(
      `${pageObjId} 0 obj\n` +
        `<< /Type /Page /Parent 2 0 R ` +
        `/MediaBox [0 0 ${sheet.widthPt.toFixed(2)} ${sheet.heightPt.toFixed(2)}] ` +
        `/Resources << /XObject << ${xObjectRefs.join(' ')} >>${fontRes} >> ` +
        `/Contents ${contentObjId} 0 R >>\n` +
        `endobj\n`,
    );
  }

  // Object 2: Pages root
  offsets[2] = cursor;
  const kidsList = pageObjIds.map((id) => `${id} 0 R`).join(' ');
  pushText(
    `2 0 obj\n<< /Type /Pages /Kids [${kidsList}] /Count ${pageObjIds.length} >>\nendobj\n`,
  );

  const totalObjects = nextObjId - 1;

  // Cross-reference table
  const xrefStart = cursor;
  pushText(`xref\n0 ${totalObjects + 1}\n`);
  pushText('0000000000 65535 f \n');
  for (let objId = 1; objId <= totalObjects; objId++) {
    pushText(`${String(offsets[objId]).padStart(10, '0')} 00000 n \n`);
  }

  // Trailer
  pushText(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R /Info 3 0 R >>\n` +
      `startxref\n${xrefStart}\n%%EOF\n`,
  );

  const out = new Uint8Array(cursor);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out.buffer;
}
