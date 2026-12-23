import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import type { BookMarginPreset, BookOptions, PreparedBookPage } from '../types/converter';

const textEncoder = new TextEncoder();

/**
 * Packages prepared book pages into a spec-compliant EPUB 3.0 Fixed-Layout e-book (.epub).
 *
 * Strictly enforces the EPUB OCF container rule:
 * 1. The very first ZIP entry is `mimetype` with exact ASCII content `application/epub+zip`
 *    stored uncompressed (`ZipPassThrough` / ZIP_STORED).
 * 2. Image assets are stored via `ZipPassThrough` (zero recompression, fast).
 * 3. XML/XHTML/CSS manifests and page wrappers are compressed via `ZipDeflate`.
 */
export async function buildEpubBook(
  pages: PreparedBookPage[],
  options: BookOptions,
): Promise<Blob> {
  if (pages.length === 0) {
    throw new Error('Cannot build EPUB: at least one page is required.');
  }

  const title = options.title.trim() || 'Untitled Book';
  const author = options.author.trim();
  const bookId = `urn:uuid:${generateUuidV4()}`;
  const modifiedIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const padWidth = Math.max(3, String(pages.length).length);
  const hasCover = Boolean(pages[0]?.isCover);

  const chunks: Uint8Array[] = [];
  let finishResolve!: () => void;
  let finishReject!: (err: Error) => void;
  const donePromise = new Promise<void>((resolve, reject) => {
    finishResolve = resolve;
    finishReject = reject;
  });

  const zip = new Zip((err, data, final) => {
    if (err) {
      finishReject(err);
      return;
    }
    if (data && data.byteLength > 0) {
      chunks.push(data);
    }
    if (final) {
      finishResolve();
    }
  });

  const addStored = (name: string, data: Uint8Array): void => {
    const entry = new ZipPassThrough(name);
    zip.add(entry);
    entry.push(data, true);
  };

  const addDeflatedText = (name: string, content: string): void => {
    const entry = new ZipDeflate(name, { level: 6 });
    zip.add(entry);
    entry.push(textEncoder.encode(content), true);
  };

  // 1. CRITICAL EPUB 3.0 SPEC: `mimetype` MUST be the very first entry, uncompressed (ZIP_STORED).
  addStored('mimetype', textEncoder.encode('application/epub+zip'));

  // 2. OCF Container descriptor
  addDeflatedText('META-INF/container.xml', buildContainerXml());

  // 3. Package document (EPUB 3.0 OPF)
  addDeflatedText(
    'OEBPS/content.opf',
    buildContentOpf({
      bookId,
      title,
      author,
      modifiedIso,
      pages,
      options,
      padWidth,
      hasCover,
    }),
  );

  // 4. EPUB 3 Navigation Document & EPUB 2 NCX for legacy readers
  addDeflatedText('OEBPS/nav.xhtml', buildNavXhtml(title, pages, padWidth, hasCover));
  addDeflatedText('OEBPS/toc.ncx', buildTocNcx(bookId, title, author, pages, padWidth));

  // 5. Shared fixed-layout stylesheet
  addDeflatedText('OEBPS/style.css', buildStyleCss(options.paperColor, options.margin));

  // 6. Per-page XHTML wrappers and stored image assets
  let bodyPageCounter = 0;
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const num = padPageNumber(i + 1, padWidth);
    const isCoverPage = i === 0 && page.isCover;
    if (!isCoverPage) {
      bodyPageCounter += 1;
    }

    const pageXhtml = buildPageXhtml({
      page,
      num,
      isCoverPage,
      displayPageNumber: options.showPageNumbers && !isCoverPage ? bodyPageCounter : null,
      fallbackLabel: isCoverPage ? 'Cover' : `Page ${bodyPageCounter}`,
    });

    addDeflatedText(`OEBPS/pages/page-${num}.xhtml`, pageXhtml);
    addStored(`OEBPS/images/img-${num}.${page.ext}`, page.bytes);

    // Yield periodically so large books keep the UI responsive
    if ((i + 1) % 8 === 0) {
      await yieldToEventLoop();
    }
  }

  zip.end();
  await donePromise;

  const blobParts: BlobPart[] = chunks.map(
    (c) => c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) as ArrayBuffer,
  );
  return new Blob(blobParts, { type: 'application/epub+zip' });
}

function buildContainerXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">',
    '  <rootfiles>',
    '    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>',
    '  </rootfiles>',
    '</container>',
    '',
  ].join('\n');
}

interface OpfBuildParams {
  bookId: string;
  title: string;
  author: string;
  modifiedIso: string;
  pages: PreparedBookPage[];
  options: BookOptions;
  padWidth: number;
  hasCover: boolean;
}

function buildContentOpf(params: OpfBuildParams): string {
  const { bookId, title, author, modifiedIso, pages, options, padWidth, hasCover } = params;
  const spreadValue = options.layout === 'spread-2up' ? 'landscape' : 'auto';
  const firstNum = padPageNumber(1, padWidth);

  const metadataLines: string[] = [
    `    <dc:identifier id="bookid">${escapeXml(bookId)}</dc:identifier>`,
    `    <dc:title>${escapeXml(title)}</dc:title>`,
  ];
  if (author) {
    metadataLines.push(`    <dc:creator>${escapeXml(author)}</dc:creator>`);
  }
  metadataLines.push(
    '    <dc:language>en</dc:language>',
    `    <meta property="dcterms:modified">${escapeXml(modifiedIso)}</meta>`,
    '    <meta property="rendition:layout">pre-paginated</meta>',
    '    <meta property="rendition:orientation">auto</meta>',
    `    <meta property="rendition:spread">${spreadValue}</meta>`,
  );
  if (hasCover) {
    metadataLines.push(`    <meta name="cover" content="img-${firstNum}"/>`);
  }

  const manifestLines: string[] = [
    '    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '    <item id="css" href="style.css" media-type="text/css"/>',
  ];

  const spineLines: string[] = [];

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const num = padPageNumber(i + 1, padWidth);
    const isCoverPage = i === 0 && page.isCover;
    const imgProps = isCoverPage ? ' properties="cover-image"' : '';
    const spineProps = isCoverPage ? ' properties="rendition:page-spread-center"' : '';

    manifestLines.push(
      `    <item id="img-${num}" href="images/img-${num}.${page.ext}" media-type="${page.mime}"${imgProps}/>`,
    );
    manifestLines.push(
      `    <item id="page-${num}" href="pages/page-${num}.xhtml" media-type="application/xhtml+xml"/>`,
    );
    spineLines.push(`    <itemref idref="page-${num}"${spineProps}/>`);
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" prefix="rendition: http://www.idpf.org/vocab/rendition/#">',
    '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
    ...metadataLines,
    '  </metadata>',
    '  <manifest>',
    ...manifestLines,
    '  </manifest>',
    `  <spine toc="ncx" page-progression-direction="${options.direction}">`,
    ...spineLines,
    '  </spine>',
    '</package>',
    '',
  ].join('\n');
}

function buildNavXhtml(
  title: string,
  pages: PreparedBookPage[],
  padWidth: number,
  hasCover: boolean,
): string {
  const tocItems: string[] = [];
  let bodyNum = 0;
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const num = padPageNumber(i + 1, padWidth);
    const isCoverPage = i === 0 && page.isCover;
    if (!isCoverPage) {
      bodyNum += 1;
    }
    const label = page.label.trim() || (isCoverPage ? 'Cover' : `Page ${bodyNum}`);
    tocItems.push(
      `      <li><a href="pages/page-${num}.xhtml">${escapeXml(label)}</a></li>`,
    );
  }

  const firstPageNum = padPageNumber(1, padWidth);
  const startBodyIndex = hasCover && pages.length > 1 ? 2 : 1;
  const startBodyNum = padPageNumber(startBodyIndex, padWidth);

  const landmarkItems: string[] = [];
  if (hasCover) {
    landmarkItems.push(
      `      <li><a epub:type="cover" href="pages/page-${firstPageNum}.xhtml">Cover</a></li>`,
    );
  }
  landmarkItems.push(
    `      <li><a epub:type="bodymatter" href="pages/page-${startBodyNum}.xhtml">Start of Content</a></li>`,
  );

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE html>',
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en" lang="en">',
    '<head>',
    '  <meta charset="utf-8"/>',
    `  <title>${escapeXml(title)}</title>`,
    '</head>',
    '<body>',
    '  <nav epub:type="toc" id="toc">',
    `    <h1>${escapeXml(title)}</h1>`,
    '    <ol>',
    ...tocItems,
    '    </ol>',
    '  </nav>',
    '  <nav epub:type="landmarks" id="landmarks" hidden="hidden">',
    '    <ol>',
    ...landmarkItems,
    '    </ol>',
    '  </nav>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

function buildTocNcx(
  bookId: string,
  title: string,
  author: string,
  pages: PreparedBookPage[],
  padWidth: number,
): string {
  const navPoints: string[] = [];
  let bodyNum = 0;
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const num = padPageNumber(i + 1, padWidth);
    const isCoverPage = i === 0 && page.isCover;
    if (!isCoverPage) {
      bodyNum += 1;
    }
    const label = page.label.trim() || (isCoverPage ? 'Cover' : `Page ${bodyNum}`);
    const order = i + 1;
    navPoints.push(
      `    <navPoint id="navPoint-${order}" playOrder="${order}">`,
      `      <navLabel><text>${escapeXml(label)}</text></navLabel>`,
      `      <content src="pages/page-${num}.xhtml"/>`,
      '    </navPoint>',
    );
  }

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">',
    '  <head>',
    `    <meta name="dtb:uid" content="${escapeXml(bookId)}"/>`,
    '    <meta name="dtb:depth" content="1"/>',
    `    <meta name="dtb:totalPageCount" content="${pages.length}"/>`,
    `    <meta name="dtb:maxPageNumber" content="${pages.length}"/>`,
    '  </head>',
    `  <docTitle><text>${escapeXml(title)}</text></docTitle>`,
  ];
  if (author) {
    lines.push(`  <docAuthor><text>${escapeXml(author)}</text></docAuthor>`);
  }
  lines.push('  <navMap>', ...navPoints, '  </navMap>', '</ncx>', '');

  return lines.join('\n');
}

function buildStyleCss(paperColor: string, margin: BookMarginPreset): string {
  const safeBg = sanitizeCssColor(paperColor, '#ffffff');
  const isDark = isDarkHexColor(safeBg);
  const footerColor = isDark ? 'rgba(241, 245, 249, 0.72)' : 'rgba(15, 23, 42, 0.62)';
  const footerBg = isDark ? 'rgba(17, 20, 26, 0.55)' : 'rgba(255, 255, 255, 0.65)';
  const paddingPct = marginPresetToPercent(margin);

  return [
    'html, body {',
    '  margin: 0;',
    '  padding: 0;',
    '  width: 100%;',
    '  height: 100%;',
    '  overflow: hidden;',
    `  background-color: ${safeBg};`,
    '}',
    '.page-wrap {',
    '  box-sizing: border-box;',
    '  width: 100%;',
    '  height: 100%;',
    `  padding: ${paddingPct};`,
    '  display: flex;',
    '  align-items: center;',
    '  justify-content: center;',
    '  position: relative;',
    `  background-color: ${safeBg};`,
    '}',
    '.page-wrap.page-cover {',
    '  padding: 0;',
    '}',
    '.page-img {',
    '  max-width: 100%;',
    '  max-height: 100%;',
    '  width: 100%;',
    '  height: 100%;',
    '  object-fit: contain;',
    '  display: block;',
    '}',
    '.page-num {',
    '  position: absolute;',
    '  bottom: 1.5%;',
    '  left: 50%;',
    '  transform: translateX(-50%);',
    '  padding: 0.15em 0.6em;',
    '  border-radius: 999px;',
    '  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;',
    '  line-height: 1.2;',
    `  color: ${footerColor};`,
    `  background-color: ${footerBg};`,
    '  pointer-events: none;',
    '}',
    '',
  ].join('\n');
}

interface PageXhtmlParams {
  page: PreparedBookPage;
  num: string;
  isCoverPage: boolean;
  displayPageNumber: number | null;
  fallbackLabel: string;
}

function buildPageXhtml(params: PageXhtmlParams): string {
  const { page, num, isCoverPage, displayPageNumber, fallbackLabel } = params;
  const w = Math.max(1, Math.round(page.width));
  const h = Math.max(1, Math.round(page.height));
  const label = page.label.trim() || fallbackLabel;
  const wrapClass = isCoverPage ? 'page-wrap page-cover' : 'page-wrap';
  const fontPx = Math.max(12, Math.round(Math.min(w, h) * 0.02));

  const footerLine =
    displayPageNumber !== null
      ? `    <div class="page-num" style="font-size:${fontPx}px">${displayPageNumber}</div>`
      : '';

  const bodyLines = [
    `  <div class="${wrapClass}">`,
    `    <img class="page-img" src="../images/img-${num}.${page.ext}" alt="${escapeXml(label)}"/>`,
  ];
  if (footerLine) {
    bodyLines.push(footerLine);
  }
  bodyLines.push('  </div>');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE html>',
    '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en">',
    '<head>',
    '  <meta charset="utf-8"/>',
    `  <meta name="viewport" content="width=${w}, height=${h}"/>`,
    `  <title>${escapeXml(label)}</title>`,
    '  <link rel="stylesheet" type="text/css" href="../style.css"/>',
    '</head>',
    '<body>',
    ...bodyLines,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

function marginPresetToPercent(margin: BookMarginPreset): string {
  switch (margin) {
    case 'tight':
      return '2.5%';
    case 'classic':
      return '5%';
    case 'wide':
      return '8%';
    case 'none':
    default:
      return '0';
  }
}

function padPageNumber(num: number, width: number): string {
  return String(num).padStart(width, '0');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeCssColor(color: string, fallback: string): string {
  const trimmed = color.trim();
  if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed)) {
    return trimmed;
  }
  return fallback;
}

function isDarkHexColor(hex: string): boolean {
  const raw = hex.replace('#', '');
  const full =
    raw.length === 3
      ? raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2]
      : raw.slice(0, 6);
  const r = Number.parseInt(full.slice(0, 2), 16);
  const g = Number.parseInt(full.slice(2, 4), 16);
  const b = Number.parseInt(full.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
    return false;
  }
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
  return luminance < 128;
}

function generateUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
