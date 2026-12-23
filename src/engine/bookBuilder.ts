import type {
  BookBuildResult,
  BookOptions,
  ConversionOptions,
  FileItem,
  PreparedBookPage,
} from '../types/converter';
import { loadBookPage, renderTitlePage } from './bookPageLoader';
import { buildCbzBook } from './cbzBuilder';
import { buildEpubBook } from './epubBuilder';
import { stitchBookImages } from './imageStitcher';
import { encodeBookPdf } from './pdfCodec';
import type { ConversionWorkerPool } from './workerPool';

export const DEFAULT_BOOK_OPTIONS: BookOptions = {
  format: 'pdf',
  title: 'My Photo Book',
  author: '',
  pageSize: 'a4',
  layout: 'single',
  direction: 'ltr',
  coverMode: 'first-image',
  margin: 'classic',
  showPageNumbers: true,
  paperColor: '#ffffff',
  quality: 88,
  lossless: false,
  maxPageEdge: 2400,
  imageFormat: 'jpeg',
  stitchDirection: 'vertical',
  stitchMatchSize: true,
  stitchGap: 12,
  stitchBackground: '#ffffff',
};

/**
 * Produces a clean, cross-platform download filename from a book title and extension.
 */
export function sanitizeBookFileName(title: string, ext: string): string {
  const cleanExt = ext.replace(/^\.+/, '').trim() || 'pdf';
  const cleaned = title
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80);

  const base = cleaned || 'pixelforge-book';
  return `${base}.${cleanExt}`;
}

/**
 * Unified Book & Merge Studio orchestrator.
 * Streams and prepares one page at a time to keep RAM bounded on large phone photo batches,
 * then builds a PDF Book, EPUB 3.0 E-Book, CBZ Comic Archive, or Stitched Long Image.
 */
export async function buildBook(
  items: FileItem[],
  bookOptions: BookOptions,
  workerPool: ConversionWorkerPool,
  conversionOptions: ConversionOptions,
  onProgress?: (completed: number, total: number, stage: string) => void,
): Promise<BookBuildResult> {
  if (items.length === 0) {
    throw new Error('Add at least one image or PDF page before building a book.');
  }

  const isStitch = bookOptions.format === 'stitch';
  const includeTitlePage = !isStitch && bookOptions.coverMode === 'title-page';
  const totalSteps = items.length + (includeTitlePage ? 1 : 0);
  let completed = 0;

  const pages: PreparedBookPage[] = [];

  if (includeTitlePage) {
    onProgress?.(completed, totalSteps, 'Rendering title page…');
    const titlePage = await renderTitlePage(
      bookOptions.title || 'My Photo Book',
      bookOptions.author,
      items.length,
      bookOptions,
    );
    pages.push(titlePage);
    completed += 1;
    onProgress?.(completed, totalSteps, 'Title page ready');
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    onProgress?.(completed, totalSteps, `Preparing page ${i + 1} of ${items.length}…`);
    const prepared = await loadBookPage(item, bookOptions, workerPool, conversionOptions);
    if (!isStitch && bookOptions.coverMode === 'first-image' && i === 0) {
      prepared.isCover = true;
    }
    pages.push(prepared);
    completed += 1;
    onProgress?.(completed, totalSteps, `Prepared ${completed} of ${totalSteps}`);
  }

  switch (bookOptions.format) {
    case 'pdf': {
      onProgress?.(totalSteps, totalSteps, 'Compiling PDF book…');
      const pdfBuffer = encodeBookPdf(pages, bookOptions);
      const blob = new Blob([pdfBuffer], { type: 'application/pdf' });
      return {
        blob,
        fileName: sanitizeBookFileName(bookOptions.title, 'pdf'),
        mime: 'application/pdf',
        pageCount: pages.length,
      };
    }

    case 'epub': {
      onProgress?.(totalSteps, totalSteps, 'Packaging EPUB 3.0 book…');
      const blob = await buildEpubBook(pages, bookOptions);
      return {
        blob,
        fileName: sanitizeBookFileName(bookOptions.title, 'epub'),
        mime: 'application/epub+zip',
        pageCount: pages.length,
      };
    }

    case 'cbz': {
      onProgress?.(totalSteps, totalSteps, 'Packaging CBZ archive…');
      const blob = await buildCbzBook(pages, bookOptions);
      return {
        blob,
        fileName: sanitizeBookFileName(bookOptions.title, 'cbz'),
        mime: 'application/vnd.comicbook+zip',
        pageCount: pages.length,
      };
    }

    case 'stitch': {
      onProgress?.(totalSteps, totalSteps, 'Stitching images…');
      const stitched = await stitchBookImages(pages, bookOptions);
      return {
        blob: stitched.blob,
        fileName: sanitizeBookFileName(bookOptions.title || 'stitched-image', stitched.ext),
        mime: stitched.mime,
        pageCount: pages.length,
        warning: stitched.warning,
      };
    }
  }
}
