/**
 * Lazy-loaded client-side PDF reader and page rasterizer powered by Mozilla PDF.js (pdfjs-dist).
 *
 * - Zero CDN dependencies: worker URL is bundled by Vite (`?url`) with relative `./` paths so
 *   GitHub Pages subpaths and offline PWA caching work reliably with no COOP/COEP headers.
 * - Big-file safe: inspects page metadata without rendering every page, and renders only one page
 *   at a time on demand when the memory-budgeted worker pool assigns a slot.
 */

type PdfJsLib = typeof import('pdfjs-dist');

let pdfJsPromise: Promise<PdfJsLib> | null = null;

async function loadPdfJs(): Promise<PdfJsLib> {
  if (!pdfJsPromise) {
    pdfJsPromise = (async () => {
      const [pdfjsLib, { default: workerUrl }] = await Promise.all([
        import('pdfjs-dist'),
        import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
      ]);
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
      return pdfjsLib;
    })();
  }
  return pdfJsPromise;
}

export interface PdfInspectionResult {
  pageCount: number;
  pages: Array<{
    pageNumber: number;
    widthPt: number;
    heightPt: number;
  }>;
}

export interface RasterizedPdfPage {
  rgba: ArrayBuffer;
  width: number;
  height: number;
}

/**
 * Inspects a PDF file to retrieve its page count and page dimensions (in PDF points, 72 pt = 1 in)
 * without rendering any page canvases.
 */
export async function inspectPdfFile(file: File): Promise<PdfInspectionResult> {
  const pdfjsLib = await loadPdfJs();
  const data = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({
    data,
    useSystemFonts: true,
  });

  const doc = await loadingTask.promise;
  try {
    const pages: PdfInspectionResult['pages'] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      pages.push({
        pageNumber: p,
        widthPt: Math.round(viewport.width),
        heightPt: Math.round(viewport.height),
      });
      page.cleanup();
    }
    return {
      pageCount: doc.numPages,
      pages,
    };
  } finally {
    await loadingTask.destroy();
  }
}

/**
 * Renders a single 1-indexed PDF page at the requested DPI (default 150 DPI) onto an off-DOM
 * white-backed canvas, returning a transferable RGBA ArrayBuffer and immediately freeing canvas RAM.
 */
export async function rasterizePdfPage(
  file: File,
  pageNumber: number,
  dpi = 150,
  matteColor = '#ffffff',
): Promise<RasterizedPdfPage> {
  const pdfjsLib = await loadPdfJs();
  const data = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({
    data,
    useSystemFonts: true,
  });

  const doc = await loadingTask.promise;
  try {
    const clampedPage = Math.max(1, Math.min(doc.numPages, pageNumber));
    const page = await doc.getPage(clampedPage);

    const baseViewport = page.getViewport({ scale: 1 });
    let scale = Math.max(0.5, Math.min(6, dpi / 72));

    // Clamp rendered dimensions to keep big architectural/poster PDFs RAM-safe
    const MAX_DIM = 8192;
    if (baseViewport.width * scale > MAX_DIM || baseViewport.height * scale > MAX_DIM) {
      scale = Math.min(MAX_DIM / baseViewport.width, MAX_DIM / baseViewport.height);
    }

    const viewport = page.getViewport({ scale });
    const width = Math.max(1, Math.round(viewport.width));
    const height = Math.max(1, Math.round(viewport.height));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable for PDF page rendering.');
    }

    ctx.fillStyle = matteColor;
    ctx.fillRect(0, 0, width, height);

    await page.render({
      canvasContext: ctx,
      viewport,
      canvas,
    }).promise;

    const imageData = ctx.getImageData(0, 0, width, height);
    page.cleanup();
    canvas.width = 0;
    canvas.height = 0;

    return {
      rgba: imageData.data.buffer,
      width,
      height,
    };
  } finally {
    await loadingTask.destroy();
  }
}

/**
 * Renders a lightweight 104px thumbnail for a PDF page in the queue list.
 */
export async function createPdfPageThumbnail(
  file: File,
  pageNumber: number,
): Promise<string | undefined> {
  try {
    const pdfjsLib = await loadPdfJs();
    const data = new Uint8Array(await file.arrayBuffer());
    const loadingTask = pdfjsLib.getDocument({
      data,
      useSystemFonts: true,
    });
    const doc = await loadingTask.promise;
    try {
      const page = await doc.getPage(Math.max(1, Math.min(doc.numPages, pageNumber)));
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(1, 104 / Math.max(base.width, base.height));
      const viewport = page.getViewport({ scale: Math.max(0.1, scale) });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        page.cleanup();
        return undefined;
      }

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({
        canvasContext: ctx,
        viewport,
        canvas,
      }).promise;

      page.cleanup();

      const thumbBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.8),
      );
      canvas.width = 0;
      canvas.height = 0;
      return thumbBlob ? URL.createObjectURL(thumbBlob) : undefined;
    } finally {
      await loadingTask.destroy();
    }
  } catch {
    return undefined;
  }
}
