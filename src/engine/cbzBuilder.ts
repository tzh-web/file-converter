import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import type { BookOptions, PreparedBookPage } from '../types/converter';

const textEncoder = new TextEncoder();

/**
 * Packages prepared book pages into a Comic Book ZIP (.cbz) archive with ComicInfo.xml metadata.
 *
 * Uses `ZipPassThrough` (store-only, zero recompression) for all image pages for instant packaging,
 * and `ZipDeflate` for the UTF-8 `ComicInfo.xml` metadata manifest.
 */
export async function buildCbzBook(
  pages: PreparedBookPage[],
  options: BookOptions,
): Promise<Blob> {
  if (pages.length === 0) {
    throw new Error('Cannot build CBZ: at least one page is required.');
  }

  const padWidth = Math.max(3, String(pages.length).length);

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

  // Add ComicInfo.xml metadata (compressed)
  const comicInfoXml = buildComicInfoXml(pages, options);
  const metaEntry = new ZipDeflate('ComicInfo.xml', { level: 6 });
  zip.add(metaEntry);
  metaEntry.push(textEncoder.encode(comicInfoXml), true);

  // Add ordered page images (store-only / ZIP_STORED for zero recompression)
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const fileName = `${String(i + 1).padStart(padWidth, '0')}.${page.ext}`;
    const imgEntry = new ZipPassThrough(fileName);
    zip.add(imgEntry);
    imgEntry.push(page.bytes, true);

    if ((i + 1) % 12 === 0) {
      await yieldToEventLoop();
    }
  }

  zip.end();
  await donePromise;

  const blobParts: BlobPart[] = chunks.map(
    (c) => c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) as ArrayBuffer,
  );
  return new Blob(blobParts, { type: 'application/vnd.comicbook+zip' });
}

function buildComicInfoXml(pages: PreparedBookPage[], options: BookOptions): string {
  const title = options.title.trim() || 'Untitled Book';
  const author = options.author.trim();
  const mangaTag = options.direction === 'rtl' ? 'YesAndRightToLeft' : 'No';

  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<ComicInfo xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">',
    `  <Title>${escapeXml(title)}</Title>`,
  ];

  if (author) {
    lines.push(`  <Writer>${escapeXml(author)}</Writer>`);
  }

  lines.push(
    `  <PageCount>${pages.length}</PageCount>`,
    `  <Manga>${mangaTag}</Manga>`,
    '  <Notes>Created with PixelForge Book Studio</Notes>',
    '  <Pages>',
  );

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const width = Math.max(1, Math.round(page.width));
    const height = Math.max(1, Math.round(page.height));
    const typeAttr = i === 0 && page.isCover ? ' Type="FrontCover"' : '';
    lines.push(
      `    <Page Image="${i}"${typeAttr} ImageSize="${page.bytes.byteLength}" ImageWidth="${width}" ImageHeight="${height}"/>`,
    );
  }

  lines.push('  </Pages>', '</ComicInfo>', '');
  return lines.join('\n');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
